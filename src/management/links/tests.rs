use std::collections::{BTreeMap, HashMap, HashSet};

use axum::{
    body::to_bytes,
    extract::{Path, Query, State},
    Json,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::db::Node;

use super::{
    graph::{add_starts, derive, LatencyProbe, Managed},
    watch::{record, status, tasks_for, tick, Series},
    *,
};

struct Scratch(std::path::PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn scratch_db() -> (Scratch, Db) {
    let path = std::env::temp_dir().join(format!("node-links-test-{}", crate::auth::random_token()));
    std::fs::create_dir(&path).unwrap();
    let dir = Scratch(path);
    let db = Db::open(dir.0.join("hub.db").to_str().unwrap()).unwrap();
    (dir, db)
}

fn node(id: i64, name: &str, ip: &str) -> Node {
    Node { id, name: name.into(), ipv4: ip.into(), ..Default::default() }
}

fn stored_samples(db: &Db, probe: i64) -> Vec<(i64, i64)> {
    db.conn()
        .prepare("SELECT ts, latency FROM link_record WHERE probe=?1 ORDER BY ts")
        .unwrap()
        .query_map([probe], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn manual_probe(app: &App, from: i64, measurer: i64) -> i64 {
    let layout = Layout {
        externals: vec![External {
            id: "landing".into(),
            name: "落地".into(),
            host: "192.0.2.20".into(),
            label: String::new(),
            country: String::new(),
        }],
        edges: vec![ManualEdge {
            id: "sample".into(),
            from: format!("n:{from}"),
            to: "x:landing".into(),
            port: 443,
            measurer,
        }],
        ..Default::default()
    };
    build(app, Some(layout)).unwrap().0.edges[0].probe.unwrap()
}

fn snapshot(services: &[(u16, &str)], forwards: &[(u16, &str, u16)]) -> Managed {
    snapshot_fresh(services, forwards, true)
}

fn snapshot_fresh(services: &[(u16, &str)], forwards: &[(u16, &str, u16)], fresh: bool) -> Managed {
    Managed::parse(
        &json!({
            "resources": services.iter().map(|(p, h)| json!({"port": p, "public_port": p, "name": p.to_string(), "host": h})).collect::<Vec<_>>(),
            "runtime": services.iter().map(|(p, _)| (p.to_string(), json!("active"))).collect::<serde_json::Map<_, _>>(),
            "modules": {"fw": {"resources": forwards.iter().map(|(p, h, t)| json!({"port": p, "name": format!("fw{p}"), "target_host": h, "target_port": t})).collect::<Vec<_>>()}}
        }),
        fresh,
    )
}

#[test]
fn chains_follow_realm_rules_to_the_landing_service() {
    let nodes = [node(1, "入口", "1.1.1.1"), node(2, "中转", "2.2.2.2"), node(3, "落地", "3.3.3.3")];
    let managed = HashMap::from([
        (1, snapshot(&[], &[(10001, "2.2.2.2", 20001), (10002, "9.9.9.9", 443)])),
        (2, snapshot(&[], &[(20001, "3.3.3.3", 443)])),
        (3, snapshot(&[(443, "3.3.3.3")], &[])),
    ]);
    let g = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &Layout::default());
    let hops: Vec<_> = g.edges.iter().map(|e| (e.from.as_str(), e.to.as_str(), e.service, e.issue)).collect();
    assert_eq!(
        hops,
        [
            ("n:1", "n:2", Some("realm 转发"), None),
            ("n:1", "h:9.9.9.9", None, None),
            ("n:2", "n:3", Some("Snell"), None),
        ]
    );
    assert_eq!(g.edges[0].target, "2.2.2.2:20001");
    assert_eq!(g.nodes.len(), 4);
}

#[test]
fn shared_addresses_do_not_pick_a_node_from_the_panel_order() {
    let mut nodes =
        [node(1, "入口", "1.1.1.1"), node(2, "同公网 A", "10.0.0.2"), node(3, "同公网 B", "10.0.0.3")];
    nodes[1].ip = "2.2.2.2".into();
    nodes[2].ip = "2.2.2.2".into();
    let managed = HashMap::from([
        (1, snapshot(&[], &[(100, "2.2.2.2", 200)])),
        (2, snapshot(&[], &[(200, "8.8.8.8", 443)])),
        (3, snapshot(&[], &[(200, "9.9.9.9", 443)])),
    ]);
    let layout = Layout {
        edges: vec![ManualEdge {
            id: "shared".into(),
            from: "n:1".into(),
            to: "n:2".into(),
            port: 200,
            measurer: 1,
        }],
        ..Layout::default()
    };
    for _ in 0..2 {
        let g = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &layout);
        let auto = g.edges.iter().find(|e| e.key == "a:1:100").unwrap();
        assert_eq!(auto.to, "h:2.2.2.2");
        assert_eq!(auto.target, "2.2.2.2:200");
        assert_eq!((auto.issue, auto.service), (Some("ambiguous_target"), None));
        let manual = g.edges.iter().find(|e| e.key == "m:shared").unwrap();
        assert_eq!(manual.to, "n:2");
        assert_eq!((manual.issue, manual.service), (Some("ambiguous_target"), None));
        nodes.swap(1, 2);
    }

    // A node owning an address on its interface takes it from one that only
    // connects from it, such as a NAT box leaving through that node.
    nodes[1].ipv4 = "2.2.2.2".into();
    let g = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &layout);
    let auto = g.edges.iter().find(|e| e.key == "a:1:100").unwrap();
    let owner = if nodes[1].id == 2 { "n:2" } else { "n:3" };
    assert_eq!((auto.to.as_str(), auto.issue), (owner, None));
    // A manual hop to the NAT box would dial the owner's address instead.
    let to_nat = Layout {
        edges: vec![ManualEdge {
            to: if owner == "n:2" { "n:3".into() } else { "n:2".into() },
            ..layout.edges[0].clone()
        }],
        ..Layout::default()
    };
    let g = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &to_nat);
    assert_eq!(g.edges.iter().find(|e| e.key == "m:shared").unwrap().issue, Some("ambiguous_target"));
}

#[test]
fn realm_impact_retains_ambiguous_alias_candidates_and_marks_stale_targets() {
    let mut nodes = [node(1, "入口", "1.1.1.1"), node(2, "NAT A", "10.0.0.2"), node(3, "NAT B", "10.0.0.3")];
    nodes[1].ip = "2.2.2.2".into();
    nodes[2].ip = "2.2.2.2".into();
    let stale_target = snapshot_fresh(&[(200, "2.2.2.2")], &[], false);
    let managed = HashMap::from([
        (1, snapshot(&[], &[(100, "2.2.2.2", 200)])),
        (2, stale_target),
        (3, snapshot(&[(200, "2.2.2.2")], &[])),
    ]);
    let sources = realm_sources(&nodes, &managed, &HashSet::new());
    assert_eq!(sources.len(), 1);
    assert_eq!(sources[0].candidates, std::collections::BTreeSet::from([2, 3]));
    assert!(sources[0].ambiguous);
    assert_eq!(sources[0].stale, Some("target"));
    assert_eq!((sources[0].node, sources[0].listen, sources[0].target.as_str()), (1, 100, "2.2.2.2:200"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn realm_impact_endpoint_includes_ignored_rules_through_service_aliases_without_writes() {
    let (_dir, db) = scratch_db();
    let source = db.create_node(&node(0, "入口", "1.1.1.1"), "source-token").unwrap();
    let target = db.create_node(&node(0, "落地", "2.2.2.2"), "target-token").unwrap();
    let app = std::sync::Arc::new(App::for_test(db));
    {
        let c = app.db.conn();
        let key = super::super::key_on(&c).unwrap();
        let now = super::super::now();
        for (id, state) in [
            (
                source,
                json!({"resources": [], "modules": {"fw": {"resources": [
                    {"name": "hop", "port": 10001, "target_host": "relay.example", "target_port": 443}
                ]}}}),
            ),
            (
                target,
                json!({"resources": [
                    {"name": "snell", "port": 8443, "public_port": 443, "host": "relay.example"}
                ]}),
            ),
        ] {
            let cipher = super::super::seal(&key, id, &state).unwrap();
            c.execute(
                "INSERT INTO managed_node (node,credential,last_seen,protocol,snapshot)
                 VALUES (?1,'test',?2,?3,?4)",
                params![id, now, super::super::PROTOCOL, cipher],
            )
            .unwrap();
        }
        crate::db::put_setting(&c, LAYOUT, &json!({"ignored": [format!("a:{source}:10001")]}).to_string())
            .unwrap();
    }

    let query = async |port| {
        let response = realm_impact(
            Admin,
            State(app.clone()),
            Path(target),
            Query(RealmImpactQuery { module: Some("snell".into()), port: Some(port) }),
        )
        .await;
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        serde_json::from_slice::<Value>(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
    };
    // The source targets public port 443. The management UI queries by listener.
    assert_eq!(query(443).await, json!({"sources":[]}));
    let value = query(8443).await;
    assert_eq!(
        value,
        json!({"sources": [{
            "node": source, "name": "入口", "listen": 10001,
            "target": "relay.example:443", "ambiguous": false
        }]})
    );
    assert_eq!(
        app.db.conn().query_row("SELECT count(*) FROM link_probe", [], |row| row.get::<_, i64>(0)).unwrap(),
        0,
        "the read-only endpoint does not create link probes"
    );
}

#[test]
fn loopback_and_local_addresses_stay_on_the_source_and_follow_ports() {
    let nodes = [node(1, "local A", "10.0.0.2"), node(2, "local B", "10.0.0.2")];
    let managed = HashMap::from([
        (1, snapshot(&[], &[(100, "127.0.0.1", 200), (200, "10.0.0.2", 300), (300, "8.8.8.8", 443)])),
        (2, snapshot(&[], &[(100, "10.0.0.2", 200), (200, "127.0.0.1", 100)])),
    ]);
    let graph = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &Layout::default());
    for edge in &graph.edges[..2] {
        assert_eq!((edge.from.as_str(), edge.to.as_str(), edge.issue), ("n:1", "n:1", None));
        assert_eq!(edge.service, Some("realm 转发"));
    }
    for edge in &graph.edges[3..] {
        assert_eq!((edge.from.as_str(), edge.to.as_str(), edge.issue), ("n:2", "n:2", Some("loop")));
    }
}

#[test]
fn domain_targets_link_by_name_and_are_probed_as_configured() {
    let mut backend = node(2, "backend", "192.0.2.2");
    backend.ip = "Relay.Example.com".into();
    let managed = HashMap::from([
        (1, snapshot(&[], &[(100, "relay.example.com", 200), (101, "external.example.com", 443)])),
        (2, snapshot(&[], &[(200, "192.0.2.3", 443)])),
    ]);
    let graph = derive(
        &[node(1, "entry", "192.0.2.1"), backend],
        &managed,
        &HashSet::new(),
        &HashSet::new(),
        &Layout::default(),
    );
    assert_eq!(graph.edges[0].to, "n:2");
    assert_eq!(graph.edges[0].target, "relay.example.com:200");
    assert_eq!(graph.edges[0].service, Some("realm 转发"));
    assert_eq!(graph.edges[1].to, "h:external.example.com");
    assert_eq!(graph.edges[1].target, "external.example.com:443");
}

#[test]
fn localhost_ipv6_loopback_and_the_nodes_own_ipv6_stay_on_the_source() {
    let mut relay = node(1, "relay", "10.0.0.2");
    relay.ipv6 = "2001:db8::2".into();
    let managed = HashMap::from([(
        1,
        snapshot(
            &[],
            &[(100, "localhost", 200), (200, "::1", 300), (300, "2001:DB8::2", 400), (400, "8.8.8.8", 443)],
        ),
    )]);
    let graph = derive(&[relay], &managed, &HashSet::new(), &HashSet::new(), &Layout::default());
    let local: Vec<_> = graph.edges.iter().map(|e| (e.to.as_str(), e.service)).collect();
    assert_eq!(&local[..3], &[("n:1", Some("realm 转发")); 3]);
    assert_eq!(graph.nodes.iter().filter(|n| n.kind == "target").count(), 1);
}

#[test]
fn chosen_latency_monitors_start_chains_at_the_entries_running_them() {
    let nodes = [node(1, "入口", "1.1.1.1"), node(2, "中转", "2.2.2.2"), node(3, "落地", "3.3.3.3")];
    let managed = HashMap::from([
        (1, snapshot(&[], &[(1000, "2.2.2.2", 2000)])),
        (2, snapshot(&[], &[(2000, "3.3.3.3", 443)])),
        (3, snapshot(&[(443, "3.3.3.3")], &[])),
    ]);
    let probe = |task, name: &str, nodes: Vec<i64>| LatencyProbe {
        task,
        name: name.into(),
        target: "192.0.2.9:80".into(),
        interval: 60,
        nodes,
    };
    let probes = [
        probe(7, "广州移动", vec![1, 2, 3]),
        probe(8, "北京联通", vec![1]),
        // Run only by a relay and a landing, it reaches no entry by itself.
        probe(9, "上海电信", vec![2, 3]),
    ];
    let online = HashSet::from([1]);
    let mut unchosen = derive(&nodes, &managed, &HashSet::new(), &online, &Layout::default());
    add_starts(&mut unchosen, &online, &Layout::default(), &probes);
    assert!(unchosen.edges.iter().all(|e| e.ping.is_none()), "starts are drawn only once chosen");
    let offered: Vec<_> = unchosen.candidates.iter().map(|c| (c.id, c.name.as_str())).collect();
    assert_eq!(
        offered,
        [(7, "广州移动"), (8, "北京联通"), (9, "上海电信")],
        "any monitor a node runs can be linked"
    );

    let chosen = Layout { starts: vec![7, 9], ..Layout::default() };
    let mut graph = derive(&nodes, &managed, &HashSet::new(), &online, &chosen);
    add_starts(&mut graph, &online, &chosen, &probes);
    let starts: Vec<_> = graph
        .edges
        .iter()
        .filter_map(|e| e.ping.map(|p| (e.key.as_str(), e.from.as_str(), e.to.as_str(), e.measurer, p.task)))
        .collect();
    assert_eq!(starts, [("p:7:1", "l:7", "n:1", 1, 7)], "only the entry measures the region's users");
    let card = graph.nodes.iter().find(|n| n.key == "l:7").unwrap();
    assert_eq!((card.kind, card.name.as_str()), ("origin", "广州移动"));
    assert!(graph.nodes.iter().any(|n| n.key == "l:9"), "a start without a hop is drawn, to be linked");

    // An entry that only lets listed addresses in borrows a node in its data centre.
    let linked = Layout {
        starts: vec![7, 9],
        start_hops: vec![
            StartHop { task: 7, node: 1, measurer: 2 },
            StartHop { task: 9, node: 1, measurer: 2 },
            StartHop { task: 9, node: 99, measurer: 2 },
        ],
        ..Layout::default()
    };
    let mut graph = derive(&nodes, &managed, &HashSet::new(), &online, &linked);
    add_starts(&mut graph, &online, &linked, &probes);
    let starts: Vec<_> = graph
        .edges
        .iter()
        .filter_map(|e| {
            e.ping.map(|p| (e.key.as_str(), e.to.as_str(), e.measurer, p.linked, e.measurer_online))
        })
        .collect();
    assert_eq!(
        starts,
        [("p:7:1", "n:1", 2, false, false), ("p:9:1", "n:1", 2, true, false)],
        "a link sets the measuring node; one to a card not drawn is left out"
    );
    assert!(
        graph.edges.iter().filter(|e| e.ping.is_some()).all(|e| e.probe.is_none()),
        "a start has no probe of its own"
    );
}

#[test]
fn a_first_hop_reads_its_state_from_the_latency_probe_records() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let id = app.db.create_node(&node(0, "广州移动", "192.0.2.1"), "token").unwrap();
    let now = 10_000;
    for (ts, latency) in [(now - 240, 30), (now - 180, 31), (now - 120, -1), (now - 60, 33)] {
        app.db
            .conn()
            .execute(
                "INSERT INTO ping_record (node_id, task_id, ts, latency) VALUES (?1, 7, ?2, ?3)",
                params![id, ts, latency],
            )
            .unwrap();
    }
    let series = Series::Ping { node: id, task: 7, interval: 60 };
    let live = status(&app.db, series, Some(30), now).unwrap();
    assert_eq!((live.state, live.latency, live.loss), ("ok", Some(31), Some(25)));
    assert_eq!(
        status(&app.db, Series::Ping { node: id, task: 8, interval: 60 }, None, now).unwrap().state,
        "unknown"
    );
    // Read every five minutes, one timeout among five readings is no outage.
    for (ts, latency) in [(now - 1_200, 40), (now - 900, 41), (now - 600, -1), (now - 300, 42), (now, 43)] {
        app.db
            .conn()
            .execute(
                "INSERT INTO ping_record (node_id, task_id, ts, latency) VALUES (?1, 9, ?2, ?3)",
                params![id, ts, latency],
            )
            .unwrap();
    }
    let sparse = status(&app.db, Series::Ping { node: id, task: 9, interval: 300 }, None, now).unwrap();
    assert_eq!((sparse.state, sparse.latency, sparse.loss), ("ok", Some(42), Some(20)));
}

#[test]
fn hourly_buckets_read_only_their_own_series() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let a = app.db.create_node(&node(0, "入口", "192.0.2.1"), "a").unwrap();
    let b = app.db.create_node(&node(0, "中转", "192.0.2.2"), "b").unwrap();
    let probe = manual_probe(&app, a, a);
    let insert = |sql: &str, rows: &[(i64, i64, i64)]| {
        for row in rows {
            app.db.conn().execute(sql, params![row.0, row.1, row.2]).unwrap();
        }
    };
    insert(
        "INSERT INTO link_record (probe, ts, latency) VALUES (?1, ?2, ?3)",
        &[(probe, 3_600, 10), (probe, 3_700, 20), (probe, 7_200, -1)],
    );
    insert(
        "INSERT INTO ping_record (node_id, task_id, ts, latency) VALUES (?1, 7, ?2, ?3)",
        &[(a, 3_600, 50), (b, 3_600, 90), (a, 7_300, 70), (a, 7_400, -1)],
    );
    insert(
        "INSERT INTO ping_record (node_id, task_id, ts, latency) VALUES (?1, 8, ?2, ?3)",
        &[(a, 3_600, 99)],
    );
    let c = app.db.conn();
    assert_eq!(
        Series::Link(probe).buckets(&c, 0, 3_600).unwrap(),
        [(3_600, Some(15), 0, Some(10), 20), (7_200, None, 100, None, -1)]
    );
    assert_eq!(
        Series::Ping { node: a, task: 7, interval: 60 }.buckets(&c, 3_601, 3_600).unwrap(),
        [(7_200, Some(70), 50, Some(70), 70)],
        "another node's or monitor's records and those before `since` stay out"
    );
}

#[test]
fn public_service_mapping_owns_only_its_address_and_port() {
    let nodes = [node(1, "entry", "1.1.1.1"), node(2, "backend", "2.2.2.2")];
    let backend = Managed::parse(
        &json!({
            "resources": [{"port":8443, "public_port":443, "host":"8.8.8.8"}],
            "runtime": {"8443":"active"},
            "modules":{"fw":{"resources":[{"port":443,"target_host":"9.9.9.9","target_port":8443}]}}
        }),
        true,
    );
    let managed = HashMap::from([
        (1, snapshot(&[], &[(100, "8.8.8.8", 443), (101, "8.8.8.8", 999), (102, "2.2.2.2", 443)])),
        (2, backend),
    ]);
    let graph = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &Layout::default());
    let answers: Vec<_> = graph.edges.iter().map(|edge| (edge.to.as_str(), edge.service)).collect();
    assert_eq!(&answers[..3], &[("n:2", Some("Snell")), ("h:8.8.8.8", None), ("n:2", Some("realm 转发"))]);
}

#[test]
fn stale_management_preserves_configuration_without_claiming_a_runtime_failure() {
    let nodes = [node(1, "entry", "1.1.1.1"), node(2, "backend", "2.2.2.2")];
    let source = json!({"modules":{"fw":{
        "resources":[{"port":100,"target_host":"2.2.2.2","target_port":443}],
        "runtime":{"100":"failed"}
    }}});
    let target = json!({"resources":[{"port":443,"host":"2.2.2.2"}],"runtime":{"443":"inactive"}});
    for (fresh_source, fresh_target, expected_state, expected_issue) in [
        (false, false, "both", None),
        (false, true, "source", Some("service_down")),
        (true, false, "target", Some("forward_down")),
    ] {
        let managed = HashMap::from([
            (1, Managed::parse(&source, fresh_source)),
            (2, Managed::parse(&target, fresh_target)),
        ]);
        let graph = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &Layout::default());
        assert_eq!(graph.edges[0].management_stale, Some(expected_state));
        assert_eq!(graph.edges[0].issue, expected_issue);
        assert_eq!(graph.edges[0].service, Some("Snell"));
        assert_eq!(graph.edges[0].to, "n:2");
    }
}

#[test]
fn only_confirmed_stopped_units_mark_a_hop_as_down() {
    let nodes = [node(1, "relay", "1.1.1.1"), node(2, "landing", "2.2.2.2")];
    for state in [
        None,
        Some("active"),
        Some("activating"),
        Some("deactivating"),
        Some("unknown"),
        Some("inactive"),
        Some("failed"),
    ] {
        let forward = |state| {
            Managed::parse(
                &json!({"modules": {"fw": {
                    "resources": [{"port": 10001, "target_host": "2.2.2.2", "target_port": 443}],
                    "runtime": {"10001": state}
                }}}),
                true,
            )
        };
        let snell = |state| {
            Managed::parse(
                &json!({
                    "resources": [{"port": 443, "host": "2.2.2.2"}],
                    "runtime": {"443": state}
                }),
                true,
            )
        };
        let contains = |managed| {
            derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &Layout::default()).edges[0].issue
        };
        let stopped = matches!(state, Some("inactive" | "failed"));
        assert_eq!(
            contains(HashMap::from([(1, forward(state)), (2, snell(Some("active")))])),
            stopped.then_some("forward_down"),
            "{state:?}"
        );
        assert_eq!(
            contains(HashMap::from([(1, forward(Some("active"))), (2, snell(state))])),
            stopped.then_some("service_down"),
            "{state:?}"
        );
    }
}

#[test]
fn a_rule_to_a_port_with_nothing_behind_it_and_a_cycle_are_marked() {
    let nodes = [node(1, "a", "1.1.1.1"), node(2, "b", "2.2.2.2")];
    let managed = HashMap::from([
        (1, snapshot(&[], &[(100, "2.2.2.2", 200), (101, "2.2.2.2", 999)])),
        (2, snapshot(&[], &[(200, "1.1.1.1", 100)])),
    ]);
    let g = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &Layout::default());
    let issues: Vec<_> = g.edges.iter().map(|e| e.issue).collect();
    assert_eq!(issues, [Some("loop"), Some("no_service"), Some("loop")]);

    // a:300 → b:400 and b:500 → a:600 are two separate paths, not a cycle.
    let managed = HashMap::from([
        (1, snapshot(&[(600, "1.1.1.1")], &[(300, "2.2.2.2", 400)])),
        (2, snapshot(&[(400, "2.2.2.2")], &[(500, "1.1.1.1", 600)])),
    ]);
    let g = derive(&nodes, &managed, &HashSet::new(), &HashSet::new(), &Layout::default());
    assert!(g.edges.iter().all(|e| e.issue.is_none()));
}

#[test]
fn a_named_external_replaces_the_bare_address_and_takes_manual_hops() {
    let nodes = [node(1, "广州", "1.1.1.1"), node(2, "测量节点", "192.0.2.1")];
    let managed = HashMap::from([(1, snapshot(&[], &[(100, "8.8.8.8", 443)]))]);
    let layout = Layout {
        externals: vec![External {
            id: "hk".into(),
            name: "合租落地".into(),
            host: "8.8.8.8".into(),
            label: String::new(),
            country: String::new(),
        }],
        edges: vec![ManualEdge {
            id: "e".into(),
            from: "n:1".into(),
            to: "x:hk".into(),
            port: 8443,
            measurer: 2,
        }],
        ..Default::default()
    };
    layout.validate(&HashSet::from([1, 2]), &HashMap::new()).unwrap();
    let g = derive(&nodes, &managed, &HashSet::new(), &HashSet::from([2]), &layout);
    assert!(!g.edges[0].measurer_online);
    assert!(g.edges[1].measurer_online);
    assert!(g.nodes.iter().all(|node| node.id != Some(2)));
    assert_eq!(g.edges[0].to, "x:hk");
    assert_eq!(g.edges[1].target, "8.8.8.8:8443");
    assert!(g.nodes.iter().all(|n| n.kind != "target"));
    let bad = Layout { edges: vec![ManualEdge { measurer: 7, ..layout.edges[0].clone() }], ..layout };
    assert!(bad.validate(&HashSet::from([1]), &HashMap::new()).is_err());
    let start = Layout { starts: vec![7], ..Layout::default() };
    let runs = HashMap::from([(7, HashSet::from([2]))]);
    assert!(start.validate(&HashSet::new(), &runs).is_ok());
    assert!(start.validate(&HashSet::new(), &HashMap::new()).is_err(), "a deleted monitor is no start");
    let twice = Layout { starts: vec![7, 7], ..Layout::default() };
    assert!(twice.validate(&HashSet::new(), &runs).is_err());
    // A start hop is read from a node running the monitor, into a node that exists.
    let hop = |node, measurer| Layout {
        starts: vec![7],
        start_hops: vec![StartHop { task: 7, node, measurer }],
        ..Layout::default()
    };
    assert!(hop(1, 2).validate(&HashSet::from([1, 2]), &runs).is_ok());
    assert!(hop(1, 1).validate(&HashSet::from([1, 2]), &runs).is_err(), "the measurer must run the monitor");
    assert!(hop(9, 2).validate(&HashSet::from([1, 2]), &runs).is_err());
    let unchosen = Layout { starts: vec![], ..hop(1, 2) };
    assert!(unchosen.validate(&HashSet::from([1, 2]), &runs).is_err(), "a hop needs its start chosen");
}

#[test]
fn a_manual_hop_becomes_a_negative_probe_whose_results_are_filed_and_judged() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let id = app
        .db
        .create_node(
            &Node { name: "广州".into(), traffic_reset_day: 1, ..Default::default() },
            &crate::auth::random_token(),
        )
        .unwrap();
    let layout = Layout {
        externals: vec![External {
            id: "hk".into(),
            name: "落地".into(),
            host: "8.8.8.8".into(),
            label: String::new(),
            country: String::new(),
        }],
        edges: vec![ManualEdge {
            id: "e".into(),
            from: format!("n:{id}"),
            to: "x:hk".into(),
            port: 443,
            measurer: id,
        }],
        ..Default::default()
    };
    app.db.set(LAYOUT, &serde_json::to_string(&layout).unwrap()).unwrap();
    let (graph, _) = build(&app, None).unwrap();
    let probe = graph.edges[0].probe.unwrap();
    let tasks = tasks_for(&app.db, id).unwrap();
    assert_eq!(tasks, [json!({"id": -probe, "target": "8.8.8.8:443", "interval": INTERVAL})]);

    let now = chrono::Utc::now().timestamp();
    let generation = app.db.restore_generation();
    let results: Vec<_> =
        (0..10).map(|i| (-probe, now - 270 + i * 30, if i < 6 { -1 } else { 40 })).collect();
    record(&app.db, id, generation, &results).unwrap();
    // Another node cannot write under this probe.
    record(&app.db, id + 1, generation, &[(-probe, now, 1)]).unwrap();
    let s = status(&app.db, probe, None, now).unwrap();
    assert_eq!((s.state, s.loss, s.latency), ("down", Some(60), Some(40)));

    // Removing the hop removes the probe and its samples.
    app.db.set(LAYOUT, &serde_json::to_string(&Layout::default()).unwrap()).unwrap();
    build(&app, None).unwrap();
    assert!(tasks_for(&app.db, id).unwrap().is_empty());
    assert!(stored_samples(&app.db, probe).is_empty());
}

#[test]
fn a_probe_can_pause_and_resume_without_losing_history_or_replaying_it_as_live() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let id = app.db.create_node(&node(0, "入口", "192.0.2.10"), "token").unwrap();
    let probe = manual_probe(&app, id, id);
    let generation = app.db.restore_generation();
    let now = chrono::Utc::now().timestamp();
    record(&app.db, id, generation, &[(-probe, now - 1, 12)]).unwrap();
    {
        let c = app.db.conn();
        for task in 1..=Db::MAX_PROBES_PER_NODE {
            c.execute(
                "INSERT INTO ping_task (id, name, target) VALUES (?1, '普通探测', '192.0.2.30:443')",
                [task],
            )
            .unwrap();
            c.execute("INSERT INTO ping_node (task_id, node_id) VALUES (?1, ?2)", params![task, id]).unwrap();
        }
    }
    let paused = view(&app, build(&app, None).unwrap()).unwrap();
    assert_eq!(paused["edges"][0]["probe"], probe);
    assert_eq!(paused["edges"][0]["probe_paused"], true);
    assert_eq!(paused["edges"][0]["issue"], "over_limit");
    assert_eq!(paused["edges"][0]["state"], "unknown");
    assert!(paused["edges"][0]["latency"].is_null());
    assert!(tasks_for(&app.db, id).unwrap().is_empty());
    assert_eq!(stored_samples(&app.db, probe), [(now - 1, 12)]);

    app.db.conn().execute("DELETE FROM ping_node WHERE task_id=1", []).unwrap();
    let resumed = view(&app, build(&app, None).unwrap()).unwrap();
    assert_eq!(resumed["edges"][0]["probe"], probe);
    assert_eq!(resumed["edges"][0]["probe_paused"], false);
    assert_eq!(resumed["edges"][0]["state"], "unknown");
    assert_eq!(tasks_for(&app.db, id).unwrap()[0]["id"], -probe);
    let resumed_at = app
        .db
        .conn()
        .query_row("SELECT resumed_at FROM link_probe WHERE id=?1", [probe], |r| r.get::<_, i64>(0))
        .unwrap();
    record(&app.db, id, generation, &[(-probe, resumed_at, -1), (-probe, resumed_at + 1, 14)]).unwrap();
    assert_eq!(stored_samples(&app.db, probe), [(now - 1, 12), (resumed_at + 1, 14)]);
    let live = status(&app.db, probe, None, resumed_at + 1).unwrap();
    assert_eq!((live.state, live.latency, live.loss), ("ok", Some(14), Some(0)));
}

#[test]
fn the_current_probe_window_counts_five_minutes_and_requires_recent_samples() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let id = app.db.create_node(&node(0, "入口", "192.0.2.10"), "token").unwrap();
    let probe = manual_probe(&app, id, id);
    record(
        &app.db,
        id,
        app.db.restore_generation(),
        &[(-probe, 610, -1), (-probe, 611, -1), (-probe, 899, 42), (-probe, 910, 23), (-probe, 1060, -1)],
    )
    .unwrap();
    // The newest sample, at 910, is just recent enough: one filing batch and one round late.
    let now = 910 + FILING_LAG + INTERVAL;
    let live = status(&app.db, probe, Some(10), now).unwrap();
    assert_eq!((live.state, live.last, live.latency, live.loss), ("ok", Some(23), Some(42), Some(33)));
    assert_eq!(status(&app.db, probe, None, now + 1).unwrap().state, "unknown");
}

#[test]
fn a_delegated_alert_names_its_measurement_source_and_does_not_set_live_latency() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let from = app.db.create_node(&node(0, "逻辑入口", "192.0.2.10"), "entry-token").unwrap();
    let measurer = app.db.create_node(&node(0, "实际测量点", "192.0.2.30"), "measurer-token").unwrap();
    let probe = manual_probe(&app, from, measurer);
    let online = HashSet::from([measurer]);
    let now = chrono::Utc::now().timestamp();
    let generation = app.db.restore_generation();
    // A full window of handshakes, all lost.
    let lost: Vec<_> = (0..WINDOW / INTERVAL).map(|i| (-probe, now - i * INTERVAL, -1)).collect();
    record(&app.db, measurer, generation, &lost).unwrap();
    let notes = tick(&app, &online, true, now).unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].event, "link");
    assert!(notes[0].title.contains("实际测量点 → 落地:443（代测 逻辑入口 → 落地）"));

    let back: Vec<_> = (1..=9).map(|i| (-probe, now + WINDOW + i * INTERVAL, 12)).collect();
    record(&app.db, measurer, generation, &back).unwrap();
    let last = back.last().unwrap().1;
    assert!(tick(&app, &online, true, last).unwrap().is_empty());
    let live = status(&app.db, probe, None, last).unwrap();
    assert_eq!((live.state, live.latency, live.loss), ("ok", Some(12), Some(0)));

    // Recovery waits for three quarters of its longer window, counted with the nine above.
    let needed = (latency::RECOVERY_WINDOW.max(WINDOW) / INTERVAL) * 3 / 4;
    let enough: Vec<_> = (1..=needed - 9).map(|i| (-probe, last + i * INTERVAL, 12)).collect();
    record(&app.db, measurer, generation, &enough).unwrap();
    let notes = tick(&app, &online, true, enough.last().unwrap().1).unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].event, "link_recovered");
    assert!(notes[0].title.contains("实际测量点 → 落地:443（代测 逻辑入口 → 落地）"));
}

/// A machine that is down has its own alert; its hops start afresh once it is back.
#[test]
fn an_offline_destination_leaves_the_alert_to_the_node() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let from = app.db.create_node(&node(0, "入口", "1.1.1.1"), "entry-token").unwrap();
    let landing = node(0, "落地", "");
    let to = app.db.create_node(&landing, "landing-token").unwrap();
    app.db
        .conn()
        .execute("UPDATE node SET notify=1, last_seen=1, ipv4_pin='8.8.8.8' WHERE id=?1", [to])
        .unwrap();
    let layout = Layout {
        edges: vec![ManualEdge {
            id: "e".into(),
            from: format!("n:{from}"),
            to: format!("n:{to}"),
            port: 443,
            measurer: from,
        }],
        ..Default::default()
    };
    app.db.set(LAYOUT, &serde_json::to_string(&layout).unwrap()).unwrap();
    let probe = build(&app, None).unwrap().0.edges[0].probe.unwrap();
    let now = chrono::Utc::now().timestamp();
    let generation = app.db.restore_generation();
    let fill = |since: i64, latency: i64| {
        let samples: Vec<_> =
            (1..=WINDOW / INTERVAL).map(|i| (-probe, since + i * INTERVAL, latency)).collect();
        record(&app.db, from, generation, &samples).unwrap();
        since + WINDOW
    };
    let (down, up) = (HashSet::from([from]), HashSet::from([from, to]));

    let at = fill(now, -1);
    assert!(tick(&app, &down, true, at).unwrap().is_empty(), "the node's own alert covers it");
    // Back online with the outage still filling the window.
    assert!(tick(&app, &up, true, at + 60).unwrap().is_empty());
    // Its port still failing after the return is the hop's own fault.
    let at = fill(at, -1);
    assert_eq!(tick(&app, &up, true, at).unwrap()[0].event, "link");

    // An announced hop waits out an outage and recovers once, after it.
    let at = fill(at, 12);
    assert!(tick(&app, &down, true, at).unwrap().is_empty());
    let at = fill(fill(at, 12), 12);
    assert_eq!(tick(&app, &up, true, at).unwrap()[0].event, "link_recovered");

    // Without an offline alert of its own, the hop is the only notice.
    app.db.conn().execute("UPDATE node SET notify=0 WHERE id=?1", [to]).unwrap();
    let at = fill(fill(fill(at, -1), -1), -1);
    assert_eq!(tick(&app, &down, true, at).unwrap()[0].event, "link");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_ignored_forward_stays_ignored_when_its_listen_port_moves() {
    let (_dir, db) = scratch_db();
    let id = db.create_node(&node(0, "relay", "1.1.1.1"), "monitor-token").unwrap();
    db.set("management_enabled", "on").unwrap();
    let credential = "a".repeat(64);
    db.conn()
        .execute(
            "INSERT INTO managed_node (node, credential) VALUES (?1, ?2)",
            params![id, crate::auth::sha256(&credential)],
        )
        .unwrap();
    let app = std::sync::Arc::new(App::for_test(db));
    let rule =
        |port: u16| json!({"name": "kept", "port": port, "target_host": "8.8.8.8", "target_port": 443});
    let poll = |port: u16, result: Value| {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(axum::http::header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
        let input = serde_json::from_value(json!({"result": result, "snapshot": {
            "installed": false, "blocked": false, "revision": "b".repeat(64), "resources": [],
            "modules": {"fw": {
                "installed": true, "blocked": false, "revision": "c".repeat(64), "resources": [rule(port)]
            }}
        }}))
        .unwrap();
        super::super::tasks::poll(State(app.clone()), headers, Json(input))
    };
    assert_eq!(poll(10001, Value::Null).await.status(), axum::http::StatusCode::OK);
    let (_, base) = build(&app, None).unwrap();
    let ignored = Layout { ignored: vec![format!("a:{id}:10001")], ..base };
    let (_, saved) = build(&app, Some(ignored)).unwrap();

    let mut payload = rule(10001);
    payload["new_port"] = json!(10002);
    for (task, status, port) in [("d", "rolled_back", 10001), ("e", "succeeded", 10002)] {
        let operation = serde_json::from_value(json!({
            "id": task.repeat(32), "module": "fw", "action": "apply", "intent": "update",
            "revision": "c".repeat(64), "payload": payload,
        }))
        .unwrap();
        let sent = super::super::tasks::submit(Admin, State(app.clone()), Path(id), Json(operation)).await;
        let sent = to_bytes(sent.into_body(), 4096).await.unwrap();
        assert_eq!(sent, json!({"id": task.repeat(32)}).to_string());
        assert_eq!(poll(10001, Value::Null).await.status(), axum::http::StatusCode::OK);
        let receipt = json!({"id": task.repeat(32), "status": status, "message": "", "revision": ""});
        assert_eq!(poll(port, receipt).await.status(), axum::http::StatusCode::OK);
        let (graph, layout) = build(&app, None).unwrap();
        assert!(graph.edges.is_empty(), "{status}");
        assert_eq!(layout.ignored, [format!("a:{id}:{port}")]);
        assert!(tasks_for(&app.db, id).unwrap().is_empty());
        // A draft opened before the move is reconciled rather than undoing it.
        assert_eq!(layout.rev > saved.rev, status == "succeeded");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restored_realm_history_waits_for_the_component_to_confirm_its_rules() {
    let (dir, db) = scratch_db();
    let id = db.create_node(&node(0, "relay", "1.1.1.1"), "monitor-token").unwrap();
    let credential = "a".repeat(64);
    db.conn()
        .execute(
            "INSERT INTO managed_node (node, credential) VALUES (?1, ?2)",
            params![id, crate::auth::sha256(&credential)],
        )
        .unwrap();
    let app = std::sync::Arc::new(App::for_test(db));
    let report = |forwards: Vec<Value>| {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(axum::http::header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
        let input = serde_json::from_value(json!({"snapshot": {
            "installed": false, "blocked": false, "revision": "b".repeat(64), "resources": [],
            "modules": {"fw": {
                "installed": true, "blocked": false, "revision": "c".repeat(64), "resources": forwards
            }}
        }}))
        .unwrap();
        super::super::tasks::poll(State(app.clone()), headers, Json(input))
    };
    let first = json!({"name": "kept", "port": 10001, "target_host": "8.8.8.8", "target_port": 443});
    let second = json!({"name": "removed", "port": 10002, "target_host": "9.9.9.9", "target_port": 443});
    assert_eq!(report(vec![first.clone(), second]).await.status(), axum::http::StatusCode::OK);
    let (fresh, _) = build(&app, None).unwrap();
    assert!(fresh.edges.iter().all(|edge| edge.management_stale.is_none()));
    let now = super::super::now();
    for (last_seen, protocol) in [(now - 31, super::super::PROTOCOL), (now, super::super::PROTOCOL + 1)] {
        app.db
            .conn()
            .execute(
                "UPDATE managed_node SET last_seen=?1, protocol=?2 WHERE node=?3",
                params![last_seen, protocol, id],
            )
            .unwrap();
        let (stale, _) = build(&app, None).unwrap();
        assert_eq!(stale.edges.len(), fresh.edges.len());
        assert!(stale.edges.iter().all(|edge| edge.management_stale == Some("source")));
    }

    // An ignored rule is left out: neither drawn nor probed, but listed to restore.
    let (_, base) = build(&app, None).unwrap();
    let ignore = Layout { ignored: vec![format!("a:{id}:10002")], ..base };
    let (graph, saved) = build(&app, Some(ignore)).unwrap();
    assert!(graph.edges.iter().all(|e| e.listen != Some(10002)));
    assert_eq!(graph.ignored.iter().map(|e| e.listen).collect::<Vec<_>>(), [Some(10002)]);
    assert_eq!(tasks_for(&app.db, id).unwrap().len(), 1, "the ignored rule's probe is removed");
    let invalid = Layout { ignored: vec!["m:1".into()], ..saved.clone() };
    assert!(build(&app, Some(invalid)).is_err(), "only derived hops are ignored");
    let (graph, base) = build(&app, Some(Layout { ignored: Vec::new(), ..saved })).unwrap();
    assert!(graph.ignored.is_empty() && graph.edges.iter().any(|e| e.listen == Some(10002)));
    assert_eq!(tasks_for(&app.db, id).unwrap().len(), 2);

    let positions = BTreeMap::from([
        (format!("n:{id}"), [1.0, 2.0]),
        ("h:8.8.8.8".into(), [4.0, 8.0]),
        ("h:9.9.9.9".into(), [5.0, 10.0]),
    ]);
    let layout = Layout { positions: positions.clone(), ..base };
    let (graph, _) = build(&app, Some(layout)).unwrap();
    let kept = graph.edges.iter().find(|e| e.listen == Some(10001)).unwrap().probe.unwrap();
    let removed = graph.edges.iter().find(|e| e.listen == Some(10002)).unwrap().probe.unwrap();
    let now = chrono::Utc::now().timestamp();
    record(
        &app.db,
        id,
        app.db.restore_generation(),
        &[(-kept, now - 10, 40), (-kept, now - KEEP - 1, 50), (-removed, now - 10, 60)],
    )
    .unwrap();

    let backup = dir.0.join("backup.db");
    let backup = backup.to_str().unwrap();
    app.db.backup_into(backup).unwrap();
    // The original chain schema in an older backup had no suspension flag.
    Connection::open(backup)
        .unwrap()
        .execute_batch(
            "ALTER TABLE link_probe DROP COLUMN suspended;
             ALTER TABLE link_probe DROP COLUMN resumed_at;",
        )
        .unwrap();
    app.db.check_backup(backup).unwrap();
    app.db.restore_from(backup).unwrap();
    assert!(tasks_for(&app.db, id).unwrap().is_empty(), "nothing stale is dispatched on reconnect");
    record(&app.db, id, app.db.restore_generation(), &[(-kept, now, 123)]).unwrap();

    let response = links(Admin, State(app.clone())).await;
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    tick(&app, &HashSet::new(), false, now).unwrap();
    assert_eq!(stored_samples(&app.db, kept), [(now - 10, 40)]);
    assert_eq!(stored_samples(&app.db, removed), [(now - 10, 60)]);
    assert!(tasks_for(&app.db, id).unwrap().is_empty());
    let (_, draft) = build(&app, None).unwrap();
    let (_, saved) = build(&app, Some(draft)).unwrap();
    assert_eq!(
        saved.positions, positions,
        "a save keeps invisible automatic positions while awaiting reports"
    );

    assert_eq!(report(vec![first]).await.status(), axum::http::StatusCode::OK);
    let (graph, saved) = build(&app, Some(saved)).unwrap();
    assert_eq!(graph.edges.len(), 1);
    assert_eq!(graph.edges[0].probe, Some(kept));
    assert!(!saved.positions.contains_key("h:9.9.9.9"));
    assert_eq!(saved.positions["h:8.8.8.8"], [4.0, 8.0]);
    assert_eq!(
        tasks_for(&app.db, id).unwrap(),
        [json!({"id": -kept, "target": "8.8.8.8:443", "interval": INTERVAL})]
    );
    assert_eq!(stored_samples(&app.db, kept), [(now - 10, 40)]);
    assert!(stored_samples(&app.db, removed).is_empty());
}

#[test]
fn a_hop_whose_measuring_node_was_deleted_is_dropped_rather_than_failing_the_page() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let layout = Layout {
        externals: vec![External {
            id: "hk".into(),
            name: "落地".into(),
            host: "8.8.8.8".into(),
            label: String::new(),
            country: String::new(),
        }],
        edges: vec![ManualEdge {
            id: "e".into(),
            from: "n:99".into(),
            to: "x:hk".into(),
            port: 443,
            measurer: 99,
        }],
        positions: BTreeMap::from([("n:99".into(), [0.0, 0.0])]),
        ..Default::default()
    };
    app.db.set(LAYOUT, &serde_json::to_string(&layout).unwrap()).unwrap();
    let (graph, kept) = build(&app, None).unwrap();
    assert!(graph.edges.is_empty() && kept.edges.is_empty());
    assert_eq!(graph.nodes.len(), 1, "the external stays");
}

#[test]
fn a_saved_start_hop_falls_back_when_its_measurer_stops_running_the_monitor() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let entry = app.db.create_node(&node(0, "入口", "192.0.2.1"), "a").unwrap();
    let measurer = app.db.create_node(&node(0, "代测", "192.0.2.2"), "b").unwrap();
    let landing = app.db.create_node(&node(0, "落地", "192.0.2.3"), "c").unwrap();
    let task = app
        .db
        .save_ping_task(&crate::db::PingTask {
            id: 0,
            name: "延迟".into(),
            target: "192.0.2.4:443".into(),
            interval: 60,
            nodes: vec![entry, measurer],
            auto_join: false,
            base: None,
        })
        .unwrap();
    let entry_key = format!("n:{entry}");
    let landing_key = format!("n:{landing}");
    let (initial, old_draft) = build(
        &app,
        Some(Layout {
            edges: vec![ManualEdge {
                id: "edge".into(),
                from: entry_key.clone(),
                to: landing_key.clone(),
                port: 443,
                measurer: entry,
            }],
            starts: vec![task],
            start_hops: vec![
                StartHop { task, node: entry, measurer },
                StartHop { task, node: landing, measurer: entry },
            ],
            ..Default::default()
        }),
    )
    .unwrap();
    let start_measurer = |graph: &Graph, to: &str| {
        graph.edges.iter().find(|e| e.ping.is_some() && e.to == to).unwrap().measurer
    };
    assert_eq!(start_measurer(&initial, &entry_key), measurer);

    assert!(app.db.set_node_ping_tasks(measurer, &[], &[task]).unwrap());
    let (graph, mut draft) = build(&app, None).unwrap();
    assert_eq!(start_measurer(&graph, &entry_key), entry);
    assert_eq!(start_measurer(&graph, &landing_key), entry);
    assert_eq!(draft.starts, [task]);
    assert_eq!(draft.start_hops.len(), 1);
    assert_eq!(draft.start_hops[0].node, landing);

    let error = build(&app, Some(old_draft)).err().unwrap();
    assert!(error.to_string().contains("测量节点没有运行这个延迟监控"));
    draft.positions.insert(landing_key.clone(), [2.0, 3.0]);
    let (_, saved) = build(&app, Some(draft)).unwrap();
    assert_eq!(saved.positions[&landing_key], [2.0, 3.0]);
}

#[test]
fn a_layout_saved_in_an_earlier_format_starts_afresh() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    app.db.set(LAYOUT, r#"{"rev":3,"points":[1,2]}"#).unwrap();
    let (_, saved) = build(&app, None).unwrap();
    assert_eq!(saved.rev, 0);
}

#[test]
fn layout_writes_reject_removed_endpoints_and_only_accept_identical_stale_retries() {
    let app = App::for_test(Db::open(":memory:").unwrap());
    let create = |name: &str| {
        app.db
            .create_node(
                &Node { name: name.into(), traffic_reset_day: 1, ..Default::default() },
                &crate::auth::random_token(),
            )
            .unwrap()
    };
    let id = create("入口");
    let deleted = create("落地");
    let (_, base) = build(&app, None).unwrap();
    let mut draft = base.clone();
    draft.edges.push(ManualEdge {
        id: "pending".into(),
        from: format!("n:{id}"),
        to: format!("n:{deleted}"),
        port: 443,
        measurer: id,
    });
    assert!(app.db.delete_node(deleted).unwrap());
    let error = build(&app, Some(draft.clone())).err().unwrap();
    assert!(error.to_string().contains("连线的起点或终点已不存在"));
    assert_eq!(build(&app, None).unwrap().1.rev, base.rev);

    draft.externals.push(External {
        id: "target".into(),
        name: "外部落地".into(),
        host: "192.0.2.1".into(),
        label: String::new(),
        country: String::new(),
    });
    draft.edges[0].to = "x:target".into();
    let (_, saved) = build(&app, Some(draft.clone())).unwrap();
    let (_, retried) = build(&app, Some(draft.clone())).unwrap();
    assert_eq!(saved.rev, retried.rev);
    assert!(saved.same_content(&retried));

    draft.edges[0].port = 8443;
    assert!(build(&app, Some(draft)).err().unwrap().is::<LayoutChanged>());
    assert_eq!(build(&app, None).unwrap().1.edges[0].port, 443);
}
