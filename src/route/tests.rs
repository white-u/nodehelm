use serde_json::json;

use super::*;
use crate::db::{Db, Node};

fn app() -> App {
    App::for_test(Db::open(":memory:").unwrap())
}

fn node(app: &App, country: &str) -> i64 {
    let id = app
        .db
        .create_node(
            &Node { name: "n".into(), traffic_reset_day: 1, ..Default::default() },
            &crate::auth::random_token(),
        )
        .unwrap();
    app.db.conn().execute("UPDATE node SET country=?2 WHERE id=?1", params![id, country]).unwrap();
    id
}

fn task(nodes: Vec<i64>) -> RouteTask {
    RouteTask {
        name: "电信".into(),
        target: "202.96.209.133:53".into(),
        interval: 1800,
        nodes,
        notify: true,
        ..Default::default()
    }
}

fn trace(task: i64, hops: serde_json::Value, reached: bool) -> Incoming {
    serde_json::from_value(
        json!({"task_id": task, "address": "202.96.209.133", "reached": reached, "hops": hops}),
    )
    .unwrap()
}

fn hops(ips: &[&str]) -> serde_json::Value {
    ips.iter()
        .enumerate()
        .map(|(i, ip)| {
            if ip.is_empty() {
                json!({"ttl": i + 1, "ips": [], "sent": 3, "recv": 0})
            } else {
                json!({"ttl": i + 1, "ips": [ip], "sent": 3, "recv": 3, "best": 10.0 * (i + 1) as f64, "avg": 11.0})
            }
        })
        .collect()
}

#[test]
fn tasks_are_assigned_capped_and_joined_by_new_nodes() {
    let app = app();
    let a = node(&app, "SG");
    let id = save_task(&app.db, &RouteTask { auto_join: true, ..task(vec![a]) }).unwrap();
    assert_eq!(
        tasks_for(&app.db, a).unwrap(),
        [json!({"id": id, "target": "202.96.209.133:53", "interval": 1800, "revision": 0})]
    );
    let b = node(&app, "");
    assert_eq!(tasks(&app.db).unwrap()[0].nodes, [a, b], "a new node joins an auto-joining task");

    for _ in 1..MAX_PER_NODE {
        save_task(&app.db, &task(vec![a])).unwrap();
    }
    let e = save_task(&app.db, &task(vec![a])).unwrap_err();
    assert!(e.to_string().contains("超过 16 个"), "{e}");
    assert_eq!(tasks(&app.db).unwrap().len() as i64, MAX_PER_NODE, "the refused save is rolled back");

    assert!(set_node_tasks(&app.db, b, &[], &[id]).unwrap());
    assert!(tasks_for(&app.db, b).unwrap().is_empty());
    assert!(!set_node_tasks(&app.db, 999, &[], &[]).unwrap());
    delete_task(&app.db, id).unwrap();
    assert_eq!(tasks_for(&app.db, a).unwrap().len() as i64, MAX_PER_NODE - 1);
}

#[test]
fn traces_are_checked_filed_read_and_pruned() {
    let app = app();
    let n = node(&app, "CN");
    let id = save_task(&app.db, &task(vec![n])).unwrap();

    let bad = trace(id, json!([{"ttl": 2, "ips": [], "sent": 3, "recv": 0}]), false);
    assert!(record(&app, n, bad, 100).is_err(), "ttls start at 1");
    let bad = trace(id, json!([{"ttl": 1, "ips": [], "sent": 1, "recv": 2}]), false);
    assert!(record(&app, n, bad, 100).is_err(), "more answers than probes");

    record(&app, n, trace(id, hops(&["10.0.0.1", "202.97.1.1", ""]), false), 1_000).unwrap();
    record(&app, n, trace(id, hops(&["10.0.0.1", "202.97.1.1", ""]), false), 2_000).unwrap();
    let routes = node_routes(&app, n).unwrap().unwrap();
    let latest = &routes["tasks"][0]["latest"];
    assert_eq!(latest["ts"], 2_000);
    assert_eq!(latest["hops"][0]["kind"], "internal");
    assert_eq!(latest["hops"][1]["kind"], "origin");
    assert_eq!(latest["hops"][1]["best"], 20.0);
    assert!(latest.get("line").is_none());
    let paths: i64 = app.db.conn().query_row("SELECT COUNT(*) FROM route_path", [], |r| r.get(0)).unwrap();
    assert_eq!(paths, 1, "the same path is stored once");

    // A trace for a task the node no longer has is dropped.
    set_node_tasks(&app.db, n, &[], &[id]).unwrap();
    record(&app, n, trace(id, hops(&["10.0.0.1"]), false), 3_000).unwrap();
    set_node_tasks(&app.db, n, &[id], &[]).unwrap();
    let one = |ts| {
        let conn = app.db.conn();
        read_record(&conn, n, id, ts, "SG").unwrap().map(|r| r.ts)
    };
    assert_eq!(one(None), Some(2_000));
    assert_eq!(one(Some(1_000)), Some(1_000));

    prune(&app.db, 1_500 + KEEP).unwrap();
    assert_eq!(one(Some(1_000)), None);
    assert_eq!(one(None), Some(2_000));
    prune(&app.db, 10_000 + KEEP).unwrap();
    let paths: i64 = app.db.conn().query_row("SELECT COUNT(*) FROM route_path", [], |r| r.get(0)).unwrap();
    assert_eq!(paths, 0, "unused paths go with their traces");
}

/// Change judgement end to end: needs the ASN table, so it is the one test
/// that installs one.
#[test]
fn a_change_holds_before_it_counts() {
    asn::install(Some(asn::from_text(
        "103.99.12.0\t103.99.12.255\t134677\tSG\tIDC - Dromatics\n\
         63.218.0.0\t63.223.255.255\t31713\tBE\tGWCOMMS Gateway Communications\n\
         129.250.0.0\t129.250.255.255\t2914\tUS\tNTT-LTD-2914 - NTT America, Inc.\n\
         202.96.209.0\t202.96.209.255\t4134\tCN\tCHINANET-BACKBONE\n\
         202.97.0.0\t202.97.127.255\t4134\tCN\tCHINANET-BACKBONE\n",
    )));
    let app = app();
    let n = node(&app, "SG");
    let id = save_task(&app.db, &task(vec![n])).unwrap();
    let gt = hops(&["103.99.12.1", "129.250.6.142", "202.97.81.73", "59.43.46.81", ""]);
    let plain = hops(&["103.99.12.1", "63.218.230.110", "202.97.111.53", ""]);
    let changes = |app: &App| {
        app.db.conn().query_row("SELECT COUNT(*) FROM route_change", [], |r| r.get::<_, i64>(0)).unwrap()
    };

    record(&app, n, trace(id, gt.clone(), true), 0).unwrap();
    record(&app, n, trace(id, plain.clone(), true), 1_800).unwrap();
    assert_eq!(changes(&app), 0, "one trace is not a change");
    record(&app, n, trace(id, gt.clone(), true), 3_600).unwrap();
    record(&app, n, trace(id, plain.clone(), true), 5_400).unwrap();
    assert_eq!(changes(&app), 0, "nor two apart");
    record(&app, n, trace(id, hops(&["103.99.12.1", "63.218.230.110"]), false), 6_000).unwrap();
    record(&app, n, trace(id, plain.clone(), true), 7_200).unwrap();
    assert_eq!(changes(&app), 1, "two in a row, a short trace between them not counting");
    let (ts, kind, after): (i64, String, String) = app
        .db
        .conn()
        .query_row("SELECT ts, kind, after FROM route_change", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap();
    assert_eq!((ts, kind.as_str()), (7_200, "down"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&after).unwrap()["via"], "PCCW");

    // Within the hour after a change, it takes three.
    record(&app, n, trace(id, gt.clone(), false), 7_300).unwrap();
    record(&app, n, trace(id, gt.clone(), false), 7_400).unwrap();
    assert_eq!(changes(&app), 1);
    record(&app, n, trace(id, gt.clone(), false), 7_500).unwrap();
    assert_eq!(changes(&app), 2);

    let routes = node_routes(&app, n).unwrap().unwrap();
    let list = &routes["tasks"][0]["changes"];
    assert_eq!(list[0]["kind"], "up");
    assert_eq!(list[1]["until"], 7_500);
    assert!(list[0].get("until").is_none());

    let c = watch::Change {
        kind: "down",
        before: serde_json::from_value(json!({"carrier": "电信", "level": "opt", "line": "CN2 GT"})).unwrap(),
        after: serde_json::from_value(
            json!({"carrier": "电信", "level": "plain", "line": "163", "via": "PCCW"}),
        )
        .unwrap(),
    };
    let note = watch::note("SG", "电信", &c);
    assert_eq!(note.title, "🟠 SG 路由降级");
    assert_eq!(note.message, "电信：电信线路 CN2 GT（优化） → 163（普通） · 经 PCCW");
    asn::install(None);
}

#[test]
fn changing_a_target_clears_its_history_and_rejects_in_flight_results() {
    let app = app();
    let node = node(&app, "SG");
    let id = save_task(&app.db, &task(vec![node])).unwrap();
    let count = |table: &str| -> i64 {
        app.db.conn().query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap()
    };
    let old = || trace(id, hops(&["202.97.1.1"]), false);
    record(&app, node, old(), 100).unwrap();
    app.db
        .conn()
        .execute_batch(&format!(
            "INSERT INTO route_change (node_id,task_id,ts,kind,before,after) VALUES ({node},{id},100,'change','{{}}','{{}}');
             INSERT OR IGNORE INTO route_state (node_id,task_id,observations) VALUES ({node},{id},'{{}}');"
        ))
        .unwrap();

    let mut edited = RouteTask { id, name: "renamed".into(), ..task(vec![node]) };
    save_task(&app.db, &edited).unwrap();
    assert_eq!((count("route_record"), count("route_change")), (1, 1), "a rename keeps the history");

    edited.target = "202.96.209.133:80".into();
    save_task(&app.db, &edited).unwrap();
    assert_eq!(tasks_for(&app.db, node).unwrap()[0]["revision"], 1);
    for table in ["route_record", "route_change", "route_state"] {
        assert_eq!(count(table), 0, "{table}");
    }
    record(&app, node, old(), 200).unwrap();
    assert_eq!(count("route_record"), 0, "a trace of the old target is turned away");
    record(&app, node, Incoming { revision: 1, ..old() }, 300).unwrap();
    assert_eq!(count("route_record"), 1);
}

#[test]
fn a_manual_run_waits_a_minute() {
    assert!(admit_run(-1, 1));
    assert!(!admit_run(-1, 1));
    assert!(admit_run(-1, 2));
}

#[test]
fn the_first_release_schema_is_brought_up_to_date() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE node (id INTEGER PRIMARY KEY);
         CREATE TABLE route_task (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
           target TEXT NOT NULL, interval INTEGER NOT NULL DEFAULT 1800,
           auto_join INTEGER NOT NULL DEFAULT 0, notify INTEGER NOT NULL DEFAULT 1,
           sort INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE route_state (node_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
           current TEXT NOT NULL, summary TEXT NOT NULL, pending TEXT NOT NULL DEFAULT '',
           PRIMARY KEY (node_id, task_id));
         INSERT INTO route_task (name, target) VALUES ('t', '1.1.1.1:443');
         INSERT INTO route_state VALUES (1, 1, '1#', '{}', '');
         CREATE TABLE route_change (node_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
           ts INTEGER NOT NULL, kind TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL,
           PRIMARY KEY (node_id, task_id, ts));
         INSERT INTO route_change VALUES (1, 1, 10, 'change', '{}', '{}'), (1, 1, 20, 'down', '{}', '{}');",
    )
    .unwrap();
    ensure(&conn).unwrap();
    ensure(&conn).unwrap();
    let columns = |table: &str| -> Vec<String> {
        let mut stmt = conn.prepare(&format!("SELECT name FROM pragma_table_info('{table}')")).unwrap();
        stmt.query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(columns("route_state"), ["node_id", "task_id", "observations"]);
    assert!(columns("route_task").contains(&"revision".to_owned()));
    let kept: i64 = conn.query_row("SELECT COUNT(*) FROM route_task", [], |r| r.get(0)).unwrap();
    assert_eq!(kept, 1, "tasks survive; only the derived state is rebuilt");
    let kinds: Vec<String> = conn
        .prepare("SELECT kind FROM route_change")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(kinds, ["down"], "path changes are no longer recorded");
}
