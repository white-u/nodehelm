use super::*;
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use tower::ServiceExt;
struct Fixture {
    app: Shared,
    directory: std::path::PathBuf,
    node: i64,
}
impl Fixture {
    fn new() -> Self {
        let directory = std::env::temp_dir().join(format!("node-manager-test-{}", random_token()));
        fs::create_dir(&directory).unwrap();
        let db = Db::open(directory.join("hub.db").to_str().unwrap()).unwrap();
        let node = db
            .create_node(&crate::db::Node { name: "test".into(), ..Default::default() }, "monitor-only-token")
            .unwrap();
        let mut app = crate::App::for_test(db);
        app.site = "https://panel.example.com".into();
        Self { app: std::sync::Arc::new(app), directory, node }
    }
    fn state(&self) -> State<Shared> {
        State(self.app.clone())
    }
    fn headers(&self, credential: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
        h
    }
    async fn bind(&self) -> String {
        assert_eq!(
            configure(Admin, self.state(), Json(Setting { enabled: true })).await.status(),
            StatusCode::OK
        );
        let v = body(enrollment(Admin, self.state(), Path(self.node)).await).await;
        let credential = "d".repeat(64);
        let input = || {
            Json(Enrollment {
                enrollment: v["enrollment"].as_str().unwrap().into(),
                credential: credential.clone(),
                boot_id: String::new(),
            })
        };
        assert_eq!(enroll(self.state(), input()).await.status(), StatusCode::OK);
        assert_eq!(
            enroll(self.state(), input()).await.status(),
            StatusCode::OK,
            "registration retries must preserve identity"
        );
        let stolen = Json(Enrollment {
            enrollment: v["enrollment"].as_str().unwrap().into(),
            credential: "e".repeat(64),
            boot_id: String::new(),
        });
        assert_eq!(enroll(self.state(), stolen).await.status(), StatusCode::BAD_REQUEST);
        credential
    }
}
#[tokio::test]
async fn enrollment_is_refused_on_a_machine_other_than_the_monitored_one() {
    let f = Fixture::new();
    body(configure(Admin, f.state(), Json(Setting { enabled: true })).await).await;
    let code = body(enrollment(Admin, f.state(), Path(f.node)).await).await["enrollment"]
        .as_str()
        .unwrap()
        .to_owned();
    let here = "11111111-2222-3333-4444-555555555555";
    let input = |boot: &str| {
        Json(Enrollment { enrollment: code.clone(), credential: "c".repeat(64), boot_id: boot.into() })
    };
    let (tx, _rx) = tokio::sync::mpsc::channel(1);
    let mut agent = crate::agent_ws::Agent::new(1, tx);
    agent.metrics =
        Some(serde_json::from_value(json!({"boot_id": format!("{here}/00000000000000ff")})).unwrap());
    f.app.agents.write().unwrap().insert(f.node, agent);
    // Same hostname or not, another machine has another boot id.
    let refused = enroll(f.state(), input("99999999-2222-3333-4444-555555555555")).await;
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    let text = String::from_utf8(to_bytes(refused.into_body(), 4096).await.unwrap().to_vec()).unwrap();
    assert!(text.contains("此命令属于节点「test」"), "{text}");
    let bound: String = f
        .app
        .db
        .conn()
        .query_row("SELECT credential FROM managed_node WHERE node=?1", [f.node], |r| r.get(0))
        .unwrap();
    assert!(bound.is_empty(), "nothing binds on a refusal");
    let accepted = body(enroll(f.state(), input(&format!("{here}\n"))).await).await;
    assert_eq!(accepted["name"], "test");
    // A disconnected agent's last report is not evidence: the check is skipped.
    f.app.agents.write().unwrap().remove(&f.node);
    assert_eq!(enroll(f.state(), input("another-machine")).await.status(), StatusCode::OK);
}
#[tokio::test]
async fn identity_proof_covers_this_hub_and_only_a_bound_node() {
    let f = Fixture::new();
    let nonce = "a".repeat(64);
    let ask = |node: i64, nonce: &str| identify(f.state(), Json(Identify { node, nonce: nonce.into() }));
    body(configure(Admin, f.state(), Json(Setting { enabled: true })).await).await;
    let unbound = ask(f.node, &nonce).await;
    assert_eq!(unbound.headers()["x-node-manager-binding"], "revoked");
    let credential = f.bind().await;
    let proof = body(ask(f.node, &nonce).await).await["proof"].as_str().unwrap().to_owned();
    assert_eq!(proof, identity_proof(&sha256(&credential), f.node, &nonce, "https://PANEL.example.com/"));
    assert_ne!(proof, identity_proof(&sha256(&credential), f.node, &nonce, "https://relay.example.com"));
    assert_ne!(proof, identity_proof(&sha256(&"e".repeat(64)), f.node, &nonce, "https://panel.example.com"));
    assert_eq!(ask(f.node, "short").await.status(), StatusCode::BAD_REQUEST);
}
#[tokio::test]
async fn a_credential_bound_to_one_node_never_binds_another() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let other = f
        .app
        .db
        .create_node(&crate::db::Node { name: "other".into(), ..Default::default() }, "other-token")
        .unwrap();
    let code = body(enrollment(Admin, f.state(), Path(other)).await).await["enrollment"]
        .as_str()
        .unwrap()
        .to_owned();
    let input = |credential: &str| {
        Json(Enrollment { enrollment: code.clone(), credential: credential.into(), boot_id: String::new() })
    };
    assert_eq!(enroll(f.state(), input(&credential)).await.status(), StatusCode::BAD_REQUEST);
    let accepted = body(enroll(f.state(), input(&"f".repeat(64))).await).await;
    assert_eq!(accepted["node"], other, "the code alone names the node");
}
#[tokio::test]
async fn enrollment_retries_after_expiry_only_for_the_accepted_identity() {
    let f = Fixture::new();
    body(configure(Admin, f.state(), Json(Setting { enabled: true })).await).await;
    let registration = body(enrollment(Admin, f.state(), Path(f.node)).await).await;
    let code = registration["enrollment"].as_str().unwrap();
    let credential = "c".repeat(64);
    let input = |code: &str, credential: &str| {
        Json(Enrollment { enrollment: code.into(), credential: credential.into(), boot_id: String::new() })
    };
    // A never-accepted registration still expires normally.
    f.app.db.conn().execute("UPDATE managed_node SET expires=0 WHERE node=?1", [f.node]).unwrap();
    assert_eq!(enroll(f.state(), input(code, &credential)).await.status(), StatusCode::BAD_REQUEST);
    f.app
        .db
        .conn()
        .execute("UPDATE managed_node SET expires=?1 WHERE node=?2", params![now() + 600, f.node])
        .unwrap();
    body(enroll(f.state(), input(code, &credential)).await).await;
    // Simulate a lost response / interrupted local binding write, then a long outage.
    f.app.db.conn().execute("UPDATE managed_node SET expires=0 WHERE node=?1", [f.node]).unwrap();
    body(enroll(f.state(), input(code, &credential)).await).await;
    assert_eq!(enroll(f.state(), input("wrong-code", &credential)).await.status(), StatusCode::BAD_REQUEST);
    assert_eq!(enroll(f.state(), input(code, &"d".repeat(64))).await.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        f.app
            .db
            .conn()
            .query_row("SELECT credential FROM managed_node WHERE node=?1", [f.node], |r| r
                .get::<_, String>(0))
            .unwrap(),
        sha256(&credential)
    );
    // Clearing authority (all-node cleanup/restore) and explicit revoke both prevent revival.
    f.app
        .db
        .conn()
        .execute("UPDATE managed_node SET credential='',enrollment='',expires=0 WHERE node=?1", [f.node])
        .unwrap();
    assert_eq!(enroll(f.state(), input(code, &credential)).await.status(), StatusCode::BAD_REQUEST);
    body(unbind(Admin, f.state(), Path(f.node)).await).await;
    assert_eq!(enroll(f.state(), input(code, &credential)).await.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn reenrollment_waits_for_a_report_from_the_new_binding() {
    let f = Fixture::new();
    let old_credential = f.bind().await;
    let component = component_digest(FILES);
    let report = |credential: &str, snapshot| {
        let mut headers = f.headers(credential);
        headers.insert("x-node-manager-component", component.parse().unwrap());
        poll(f.state(), headers, Json(Poll { snapshot, result: None, lifecycle_result: None }))
    };
    body(report(&old_credential, snapshot()).await).await;
    // Full uninstall revokes the old identity but leaves the report in the row.
    f.app
        .db
        .conn()
        .execute(
            "UPDATE managed_node SET credential='',enrollment='',expires=0,protocol=0 WHERE node=?1",
            [f.node],
        )
        .unwrap();

    let registration = body(enrollment(Admin, f.state(), Path(f.node)).await).await;
    let credential = "c".repeat(64);
    let input = || {
        Json(Enrollment {
            enrollment: registration["enrollment"].as_str().unwrap().into(),
            credential: credential.clone(),
            boot_id: String::new(),
        })
    };
    body(enroll(f.state(), input()).await).await;
    let read = || status(Admin, f.state(), Path(f.node));
    let bound = body(read().await).await;
    assert_eq!(bound["bound"], true);
    assert_eq!(bound["online"], false);
    assert_eq!(bound["last_seen"], 0);
    assert!(bound["snapshot"].is_null());
    assert_eq!(bound["compatible"], false);
    assert_eq!(bound["component_current"], false);
    assert_eq!(bound["abandonable"], false);
    assert_eq!(
        abandon(Admin, f.state(), Path(f.node), Json(Abandon { name: "test".into() })).await.status(),
        StatusCode::BAD_REQUEST
    );

    let mut fresh = snapshot();
    fresh.revision = "c".repeat(64);
    body(report(&credential, fresh).await).await;
    let reported = body(read().await).await;
    assert_eq!(reported["online"], true);
    assert_eq!(reported["compatible"], true);
    assert_eq!(reported["component_current"], true);
    assert_eq!(reported["snapshot"]["revision"], "c".repeat(64));

    assert_eq!(enrollment(Admin, f.state(), Path(f.node)).await.status(), StatusCode::BAD_REQUEST);
    body(enroll(f.state(), input()).await).await;
    assert_eq!(body(read().await).await, reported, "accepted registration retries keep the latest report");
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}
async fn body(response: Response) -> Value {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 262144).await.unwrap();
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&bytes));
    serde_json::from_slice(&bytes).unwrap()
}
fn snapshot() -> Snapshot {
    Snapshot {
        core: None,
        modules: Default::default(),
        _port_monitor: None,
        runtime: Default::default(),
        installed: false,
        resources: vec![],
        revision: "b".repeat(64),
        blocked: false,
    }
}
#[test]
fn instance_configuration_is_scoped_and_has_no_wrapper() {
    let mut value = serde_json::to_value(snapshot()).unwrap();
    value["resources"] = json!([
        {"name":"one","port":12345,"host":"example.com","public_port":12345,"psk":"a".repeat(32),"mode":"default"},
        {"name":"two","port":23456,"host":"example.org","public_port":23456,"psk":"b".repeat(32),"mode":"default"}
    ]);
    value["linked_delete"] = json!(true);
    let text = render_instance(value.clone(), "surge", 12345).unwrap();
    assert!(text.starts_with("one-12345 = snell,"));
    assert!(!text.contains("[Proxy]") && !text.contains("example.org"));
    assert!(render_instance(value.clone(), "surge", 9999).is_err());
    value["blocked"] = json!(true);
    assert!(render_instance(value, "surge", 12345).is_err());
}
#[test]
fn sb_share_export_is_scoped_to_the_selected_instance() {
    let mut value = serde_json::to_value(snapshot()).unwrap();
    value["modules"] = json!({"sb": {
        "installed":true,"blocked":false,"revision":"c".repeat(64),"resources":[
            {"name":"one","port":12345,"host":"one.example.com","public_port":12345,
             "protocol":"ss2022","sni":"","psk":"AQEBAQEBAQEBAQEBAQEBAQ=="},
            {"name":"two","port":23456,"host":"two.example.com","public_port":23456,
             "protocol":"ss2022","sni":"","psk":"AgICAgICAgICAgICAgICAg=="}
        ]
    }});
    let text = render_instance(value.clone(), "share", 12345).unwrap();
    assert!(text.starts_with("ss://2022-blake3-aes-128-gcm:"));
    assert!(text.contains("@one.example.com:12345#one"));
    assert!(!text.contains("two.example.com") && !text.contains("AgICAg"));
    assert_eq!(text.lines().count(), 1);
    assert!(render_instance(value.clone(), "share", 9999).is_err());
    value["blocked"] = json!(true);
    assert!(render_instance(value, "share", 12345).is_err());
}
#[tokio::test]
async fn maintenance_lease_is_owned_expiring_and_blocks_new_work() {
    let f = Fixture::new();
    let cred = f.bind().await;
    let request =
        |action: &str, token: &str| Json(Maintenance { action: action.into(), token: token.into() });
    let token = "b".repeat(64);
    let other = "c".repeat(64);
    let v = body(maintenance(f.state(), f.headers(&cred), request("begin", &token)).await).await;
    assert_eq!(v["owned"], true);
    assert_eq!(v["busy"], false);
    assert_ne!(unbind(Admin, f.state(), Path(f.node)).await.status(), StatusCode::OK);
    assert_eq!(
        maintenance(f.state(), f.headers(&cred), request("begin", &token)).await.status(),
        StatusCode::OK
    );
    assert_ne!(
        maintenance(f.state(), f.headers(&cred), request("begin", &other)).await.status(),
        StatusCode::OK
    );
    assert_ne!(
        maintenance(f.state(), f.headers(&cred), request("end", &other)).await.status(),
        StatusCode::OK
    );
    let v = body(
        poll(
            f.state(),
            f.headers(&cred),
            Json(Poll { snapshot: snapshot(), result: None, lifecycle_result: None }),
        )
        .await,
    )
    .await;
    assert!(v["task"].is_null());
    let op = Operation {
        module: "snell".into(),
        id: "f".repeat(32),
        action: "install".into(),
        intent: None,
        revision: snapshot().revision,
        payload: json!({}),
        then: None,
    };
    assert_ne!(submit(Admin, f.state(), Path(f.node), Json(op)).await.status(), StatusCode::OK);
    body(maintenance(f.state(), f.headers(&cred), request("end", &token)).await).await;
    body(maintenance(f.state(), f.headers(&cred), request("end", &token)).await).await;
    f.app.db.conn().execute("INSERT INTO managed_operation(id,node,request_hash,payload,status,created,expires) VALUES('pending',?1,'','','delivered',0,0)",[f.node]).unwrap();
    assert_ne!(
        maintenance(f.state(), f.headers(&cred), request("begin", &token)).await.status(),
        StatusCode::OK
    );
    f.app.db.conn().execute("DELETE FROM managed_operation", []).unwrap();
    body(maintenance(f.state(), f.headers(&cred), request("begin", &token)).await).await;
    f.app.db.conn().execute("UPDATE managed_maintenance SET expires=0", []).unwrap();
    assert_eq!(
        maintenance(f.state(), f.headers(&cred), request("begin", &other)).await.status(),
        StatusCode::OK
    );
}
#[tokio::test]
async fn dead_node_with_unconfirmed_work_can_be_abandoned() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let poll_once = || {
        poll(
            f.state(),
            f.headers(&credential),
            Json(Poll { snapshot: snapshot(), result: None, lifecycle_result: None }),
        )
    };
    body(poll_once().await).await;
    let op = Operation {
        module: "snell".into(),
        id: "a".repeat(32),
        action: "install".into(),
        intent: None,
        revision: "b".repeat(64),
        payload: json!({}),
        then: None,
    };
    body(submit(Admin, f.state(), Path(f.node), Json(op)).await).await;
    body(poll_once().await).await;
    // The VPS is gone with the task delivered: every other way out stays closed.
    assert_eq!(unbind(Admin, f.state(), Path(f.node)).await.status(), StatusCode::BAD_REQUEST);
    assert!(f.app.db.delete_node(f.node).is_err());
    let name = || Json(Abandon { name: "test".into() });
    // Still reporting recently: a brief outage cannot be mistaken for a dead node.
    assert_eq!(abandon(Admin, f.state(), Path(f.node), name()).await.status(), StatusCode::BAD_REQUEST);
    assert_eq!(body(status(Admin, f.state(), Path(f.node)).await).await["abandonable"], false);
    f.app.db.conn().execute("UPDATE managed_node SET last_seen=?1", [now() - ABANDON_AFTER - 1]).unwrap();
    assert_eq!(body(status(Admin, f.state(), Path(f.node)).await).await["abandonable"], true);
    let wrong = Json(Abandon { name: "other".into() });
    assert_eq!(abandon(Admin, f.state(), Path(f.node), wrong).await.status(), StatusCode::BAD_REQUEST);
    body(abandon(Admin, f.state(), Path(f.node), name()).await).await;
    // Revocation is explicit, so a VPS that does return can unlink itself.
    let revoked = poll_once().await;
    assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(revoked.headers()["x-node-manager-binding"], "revoked");
    assert_eq!(body(status(Admin, f.state(), Path(f.node)).await).await["bound"], false);
    assert_eq!(abandon(Admin, f.state(), Path(f.node), name()).await.status(), StatusCode::BAD_REQUEST);
    body(enrollment(Admin, f.state(), Path(f.node)).await).await;
    assert!(f.app.db.delete_node(f.node).unwrap());
}
#[test]
fn snapshot_events_report_transitions_once_and_no_secrets() {
    let steps = [50, 80, 100];
    let state = |blocked: bool, alert: &str| {
        json!({"blocked":blocked,"resources":[{"psk":"secret-value"}],
            "modules":{"pm":{"usage":{"12345":{"alert":alert}}}}})
    };
    let events = |old: &Value, new: &Value| snapshot_events(old, new, &steps).0;
    assert!(events(&state(false, "normal"), &state(false, "normal")).is_empty());
    assert!(events(&state(false, "normal"), &state(false, "expired"))[0].contains("到期"));
    let raised = events(&state(false, "normal"), &state(true, "expired"));
    assert_eq!(raised.len(), 2);
    assert!(raised[1].contains("12345") && !raised.concat().contains("secret-value"));
    assert!(events(&state(true, "expired"), &state(true, "expired")).is_empty());
}
#[test]
fn blocked_under_a_lease_is_told_only_if_it_outlasts_the_lease() {
    let run = |steps: &[(bool, bool)]| {
        let mut stored = json!({"blocked":false});
        steps
            .iter()
            .map(|&(blocked, maintaining)| {
                let new = json!({ "blocked": blocked });
                let (old, held) = held_back(Some(stored.clone()), &new, maintaining);
                let events = snapshot_events(&old.unwrap(), &new, &[]).0.len();
                stored = new;
                if held {
                    stored[HELD_BLOCKED] = json!(true);
                }
                events
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(run(&[(true, true), (true, true), (false, true), (false, false)]), [0, 0, 0, 0], "an upgrade");
    assert_eq!(run(&[(true, true), (true, false), (true, false)]), [0, 1, 0], "still blocked after it");
    assert_eq!(run(&[(true, false), (true, true), (true, false)]), [1, 0, 0], "already told before it");
    assert_eq!(
        run(&[(false, false), (true, false), (false, false), (true, false)]),
        [0, 1, 0, 1],
        "no lease"
    );
}
#[test]
fn quota_thresholds_sound_once_per_period_and_merge_with_the_quota() {
    let gb = 1_000_000_000u64;
    let state = |rx: u64, tx: u64, alert: &str, period: &str, mode: &str| {
        json!({"modules":{"pm":{
            "resources":[{"port":12345,"name":"PM","quota_gb":if mode == "in_out" { 20 } else { 10 },"quota_mode":mode,"psk":"secret-value"}],
            "usage":{"12345":{"rx":rx,"tx":tx,"alert":alert,"period_start":period}}}}})
    };
    let events = |old: &Value, new: &Value| snapshot_events(old, new, &[50, 80, 100]).0;
    let p = "2026-11-01";
    assert!(
        events(&state(0, 0, "normal", p, "in_out"), &state(2 * gb, 2 * gb, "normal", p, "in_out")).is_empty()
    );
    // Both directions count relayed traffic twice: 5 GB at the port is 10 GB billed.
    let half = events(&state(0, 0, "normal", p, "in_out"), &state(3 * gb, 2 * gb, "normal", p, "in_out"));
    assert_eq!(half, ["端口 12345：用量已达配额 50%"]);
    // Inbound traffic does not count against an outbound-only quota.
    assert!(
        events(&state(0, 0, "normal", p, "out_only"), &state(9 * gb, 0, "normal", p, "out_only")).is_empty()
    );
    // A jump past several steps reports the highest, once.
    let jump =
        events(&state(0, 0, "normal", p, "in_out"), &state(5 * gb, 4 * gb, "quota_warning", p, "in_out"));
    assert_eq!(jump, ["端口 12345：用量已达配额 80%"]);
    let same = state(5 * gb, 4 * gb, "quota_warning", p, "in_out");
    assert!(events(&same, &same).is_empty());
    // The quota itself is one message whether the counters or the node report it first.
    let full = events(&same, &state(5 * gb, 4 * gb, "quota_reached", p, "in_out"));
    assert_eq!(full, ["端口 12345：已达配额，匹配流量已被丢弃"]);
    let reached = state(5 * gb, 5 * gb, "quota_reached", p, "in_out");
    assert!(events(&reached, &reached).is_empty());
    // A new period starts counting again.
    let next = events(&reached, &state(3 * gb, 3 * gb, "normal", "2026-12-01", "in_out"));
    assert_eq!(next, ["端口 12345：用量已达配额 50%"]);
    assert!(!jump.concat().contains("secret-value"));
}
#[test]
fn ip_alerts_follow_the_component_sequence() {
    let state = |level: u64, seq: u64| {
        json!({"modules":{"pm":{
            "resources":[{"port":12345,"name":"PM","quota_gb":0,"quota_mode":"in_out",
                "ip_limit":{"max_ips":3,"cooldown_min":30,"whitelist":[]}}],
            "usage":{"12345":{"rx":0,"tx":0,"alert":"normal","period_start":"",
                "ip_count":4,"ip_level":level,"ip_alert":seq,"ip_list":["203.0.113.1"]}}}}})
    };
    let alerts = |old: &Value, new: &Value| snapshot_events(old, new, &[100]).1;
    assert!(alerts(&state(0, 0), &state(0, 0)).is_empty());
    let raised = alerts(&state(0, 0), &state(1, 1));
    assert_eq!((raised[0].port.as_str(), raised[0].max, raised[0].count), ("12345", 3, 4));
    assert!(alerts(&state(1, 1), &state(1, 1)).is_empty(), "the same alert is not repeated");
    let mut current = state(2, 2);
    let usage = &mut current["modules"]["pm"]["usage"]["12345"];
    usage["ip_list"] = json!(["203.0.113.1", "2001:db8::1", "203.0.113.2"]);
    usage["ip_info"] =
        json!({"2001:db8::1":["SG","","","Singtel"],"203.0.113.1":["CN","广东省","深圳市","电信"]});
    let alarm = &alerts(&state(1, 1), &current)[0];
    assert_eq!(alarm.level, 2);
    let message = crate::notify::ip_note("hk", alarm).message;
    assert!(message.contains("1. 203.0.113.1 - 广东 · 深圳 · 电信"));
    assert!(message.contains("2. 2001:db8::1 - 新加坡 · Singtel"));
    assert!(message.contains("3. 203.0.113.2 - 未知"));
    assert!(alerts(&state(2, 2), &current).is_empty(), "locations alone must not repeat an alarm");
    let legacy = &alerts(&current, &state(2, 3))[0];
    assert!(crate::notify::ip_note("hk", legacy).message.contains("203.0.113.1 - 未知"));
    assert!(alerts(&state(1, 1), &state(0, 1)).is_empty(), "and a reset is silent");
}
#[tokio::test]
async fn component_report_compares_with_the_embedded_release() {
    // The same fixture is asserted in management/tests/test_transport.py.
    assert_eq!(
        component_digest(&[("b.json", "y"), ("a.py", "x")]),
        "9729e99f400a67b08485e1f9a207d5df22e349dd671e85a8233b7ec9b1488101"
    );
    let f = Fixture::new();
    let credential = f.bind().await;
    let report = |digest: String| {
        let mut headers = f.headers(&credential);
        headers.insert("x-node-manager-component", digest.parse().unwrap());
        poll(f.state(), headers, Json(Poll { snapshot: snapshot(), result: None, lifecycle_result: None }))
    };
    for (digest, current) in
        [(component_digest(FILES), true), ("0".repeat(64), false), ("not-a-digest".into(), false)]
    {
        body(report(digest).await).await;
        assert_eq!(body(status(Admin, f.state(), Path(f.node)).await).await["component_current"], current);
        let listed = body(settings(Admin, f.state()).await).await;
        assert_eq!(listed["bound"], 1);
        assert_eq!(listed["outdated"], if current { json!([]) } else { json!([f.node]) });
        assert_eq!(listed["offline"], json!([]), "the component just polled");
    }
    f.app.db.conn().execute("UPDATE managed_node SET last_seen=?1", [now() - 31]).unwrap();
    assert_eq!(body(settings(Admin, f.state()).await).await["offline"], json!([f.node]));
}
#[tokio::test]
async fn only_unexplained_silence_and_old_finished_operations_are_acted_on() {
    let f = Fixture::new();
    f.bind().await;
    let c = || f.app.db.conn();
    c().execute("UPDATE managed_node SET last_seen=?1", [now()]).unwrap();
    assert!(silent_components(&f.app.db, now()).unwrap().is_empty());
    c().execute("UPDATE managed_node SET last_seen=?1", [now() - 60]).unwrap();
    assert_eq!(silent_components(&f.app.db, now()).unwrap(), vec![f.node]);
    c().execute("INSERT INTO managed_maintenance VALUES(?1,'lease',?2)", params![f.node, now() + 60])
        .unwrap();
    assert!(silent_components(&f.app.db, now()).unwrap().is_empty());
    let old = now() - (OPERATION_DAYS + 1) * 86_400;
    for (id, status, created) in
        [("done", "succeeded", old), ("recent", "succeeded", now()), ("pending", "delivered", old)]
    {
        c().execute(
            "INSERT INTO managed_operation(id,node,request_hash,payload,status,created,expires) VALUES(?1,?2,'','',?3,?4,0)",
            params![id, f.node, status, created],
        )
        .unwrap();
    }
    assert_eq!(prune_operations(&f.app.db, now()).unwrap(), 1);
    let left: i64 = c().query_row("SELECT count(*) FROM managed_operation", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 2);
}
#[tokio::test]
async fn anonymous_and_monitor_tokens_cannot_manage() {
    let f = Fixture::new();
    let response = admin_routes()
        .with_state(f.app.clone())
        .oneshot(Request::builder().uri("/api/management").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(identity(&f.app.db, &f.headers("monitor-only-token-xxxxxxxxxxxxxxxx")).is_err());
}
#[tokio::test]
async fn revoked_identity_has_an_explicit_signal_without_claiming_cleanup_success() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let input = || Json(Maintenance { action: "status".into(), token: "0".repeat(64) });
    let bound = maintenance(f.state(), f.headers(&credential), input()).await;
    assert_eq!(bound.status(), StatusCode::OK);
    assert!(!bound.headers().contains_key("x-node-manager-binding"));
    let invalid = maintenance(
        f.state(),
        f.headers(&credential),
        Json(Maintenance { action: "invalid".into(), token: "0".repeat(64) }),
    )
    .await;
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    assert!(!invalid.headers().contains_key("x-node-manager-binding"));
    body(unbind(Admin, f.state(), Path(f.node)).await).await;
    let revoked = maintenance(f.state(), f.headers(&credential), input()).await;
    assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(revoked.headers()["x-node-manager-binding"], "revoked");
    assert_eq!(revoked.headers()[header::CACHE_CONTROL], "no-store");
    let data = to_bytes(revoked.into_body(), 4096).await.unwrap();
    assert!(!String::from_utf8_lossy(&data).contains("成功"));
    // Storage errors cannot be mistaken for a verified revocation.
    f.app.db.conn().execute_batch("DROP TABLE managed_node;").unwrap();
    let failed = maintenance(f.state(), f.headers(&credential), input()).await;
    assert_eq!(failed.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!failed.headers().contains_key("x-node-manager-binding"));
}

#[tokio::test]
async fn binding_delivery_receipt_export_and_revocation() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let headers = || f.headers(&credential);
    assert!(f.app.db.delete_node(f.node).is_err(), "bound nodes cannot disappear through the old API");
    body(
        poll(f.state(), headers(), Json(Poll { snapshot: snapshot(), result: None, lifecycle_result: None }))
            .await,
    )
    .await;
    let op = || Operation {
        module: "snell".into(),
        id: "a".repeat(32),
        action: "install".into(),
        intent: None,
        revision: "b".repeat(64),
        payload: json!({}),
        then: None,
    };
    body(submit(Admin, f.state(), Path(f.node), Json(op())).await).await;
    body(submit(Admin, f.state(), Path(f.node), Json(op())).await).await;
    let task = body(
        poll(f.state(), headers(), Json(Poll { snapshot: snapshot(), result: None, lifecycle_result: None }))
            .await,
    )
    .await;
    assert_eq!(task["task"]["request"]["id"], "a".repeat(32));
    assert_eq!(unbind(Admin, f.state(), Path(f.node)).await.status(), StatusCode::BAD_REQUEST);
    let mut applied = snapshot();
    applied.installed = true;
    applied.revision = "c".repeat(64);
    applied.resources.push(Resource {
        name: "demo".into(),
        host: "example.com".into(),
        port: 12345,
        public_port: 12345,
        psk: "s".repeat(32),
        mode: "default".into(),
    });
    body(
        poll(
            f.state(),
            headers(),
            Json(Poll {
                snapshot: applied,
                lifecycle_result: None,
                result: Some(Receipt {
                    code: None,
                    id: "a".repeat(32),
                    status: "succeeded".into(),
                    message: "untrusted secret output".into(),
                    revision: "c".repeat(64),
                }),
            }),
        )
        .await,
    )
    .await;
    let state = body(status(Admin, f.state(), Path(f.node)).await).await;
    assert!(state["snapshot"]["resources"][0].get("psk").is_none());
    assert!(!state.to_string().contains("untrusted"));
    let cipher: String =
        f.app.db.conn().query_row("SELECT snapshot FROM managed_node", [], |r| r.get(0)).unwrap();
    assert!(!cipher.contains(&"s".repeat(32)));
    let instance = ExportFormat { format: "surge".into(), port: 12345 };
    let response = export_configuration(Admin, f.state(), Path(f.node), Query(instance)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let text = String::from_utf8(to_bytes(response.into_body(), 65536).await.unwrap().to_vec()).unwrap();
    assert!(text.contains("version=6"));
    assert!(text.contains(&"s".repeat(32)));
    body(unbind(Admin, f.state(), Path(f.node)).await).await;
    assert!(identity(&f.app.db, &headers()).is_err());
    assert!(f.app.db.delete_node(f.node).unwrap());
}

#[tokio::test]
async fn tcp_check_history_keeps_the_rule_port_through_completion_and_expiry() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let revision = "c".repeat(64);
    let report = |result| {
        let mut snapshot = snapshot();
        snapshot.modules.insert(
            "fw".into(),
            serde_json::from_value(json!({
                "installed":true,"revision":revision,"blocked":false,"resources":[
                    {"name":"first","port":23456,"target_host":"relay.example.com","target_port":80},
                    {"name":"second","port":23457,"target_host":"203.0.113.1","target_port":81}
                ]
            }))
            .unwrap(),
        );
        poll(f.state(), f.headers(&credential), Json(Poll { snapshot, result, lifecycle_result: None }))
    };
    let read = || status(Admin, f.state(), Path(f.node));
    body(report(None).await).await;
    for (id, port, expected_status, code, expected_message) in [
        ("1", 23456, "checked", None, "目标 TCP 可达，UDP 和公网入口需单独验证"),
        ("2", 23457, "cancelled", None, "发送前已过期"),
        (
            "3",
            23456,
            "rejected",
            Some("target_dns"),
            "请求被拒绝，请刷新配置并检查 VPS 状态：转发目标域名无法解析，请检查域名与 VPS DNS",
        ),
    ] {
        let id = id.repeat(32);
        let operation = Operation {
            module: "fw".into(),
            id: id.clone(),
            action: "check".into(),
            intent: None,
            revision: revision.clone(),
            payload: json!({"port":port}),
            then: None,
        };
        body(submit(Admin, f.state(), Path(f.node), Json(operation)).await).await;
        let queued = body(read().await).await;
        assert_eq!(queued["operations"][0]["message"], format!("端口 {port}"));
        if expected_status != "cancelled" {
            assert_eq!(body(report(None).await).await["task"]["request"]["id"], id);
            let delivered = body(read().await).await;
            assert_eq!(delivered["operations"][0]["status"], "delivered");
            assert_eq!(delivered["operations"][0]["message"], format!("端口 {port}"));
            body(
                report(Some(Receipt {
                    id,
                    status: expected_status.into(),
                    code: code.map(str::to_owned),
                    message: "untrusted agent text".into(),
                    revision: String::new(),
                }))
                .await,
            )
            .await;
        } else {
            f.app.db.conn().execute("UPDATE managed_operation SET expires=0 WHERE id=?1", [&id]).unwrap();
            assert!(body(report(None).await).await["task"].is_null());
        }
        let terminal = body(read().await).await;
        assert_eq!(terminal["operations"][0]["status"], expected_status);
        assert_eq!(terminal["operations"][0]["message"], format!("端口 {port} · {expected_message}"));
    }
}
#[tokio::test]
async fn pm_traffic_follows_reports_and_ends_with_the_rule() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let report = |rx: u64, tx: u64| -> Snapshot {
        // `port_monitor` as components up to 1.1.5 still send it.
        serde_json::from_value(json!({
            "core":null,"port_monitor":{"read_only":true,"status":"not_installed","rows":[]},
            "runtime":{},"installed":false,"resources":[],
            "revision":"b".repeat(64),"blocked":false,
            "modules":{"pm":{"installed":true,"blocked":false,"revision":"a".repeat(64),
                "resources":[{"port":12345,"name":"PM","quota_gb":0,"quota_mode":"in_out","reset_day":0,
                    "egress_mbps":0,"expiry_date":""}],
                "usage":{"12345":{"rx":rx,"tx":tx,"sampled_at":1,"period_start":"","alert":"normal"}}}}
        }))
        .unwrap()
    };
    let send = |snapshot: Snapshot, result: Option<Receipt>| {
        poll(f.state(), f.headers(&credential), Json(Poll { snapshot, result, lifecycle_result: None }))
    };
    let read = || async {
        body(port_traffic(Admin, f.state(), Path(f.node), Query(TrafficPort { port: 12345 })).await).await
    };
    body(send(report(100, 10), None).await).await;
    body(send(report(150, 30), None).await).await;
    assert_eq!(read().await["hours"][0].as_array().unwrap()[1..], [json!(50), json!(20)]);
    let op = Operation {
        module: "pm".into(),
        id: "a".repeat(32),
        action: "delete".into(),
        intent: None,
        revision: "a".repeat(64),
        payload: json!({"port":12345}),
        then: None,
    };
    body(submit(Admin, f.state(), Path(f.node), Json(op)).await).await;
    let task = body(send(report(150, 30), None).await).await;
    assert_eq!(task["task"]["request"]["id"], "a".repeat(32));
    let receipt = Receipt {
        code: None,
        id: "a".repeat(32),
        status: "succeeded".into(),
        message: String::new(),
        revision: "c".repeat(64),
    };
    body(send(report(150, 30), Some(receipt)).await).await;
    assert_eq!(read().await["hours"], json!([]));
}
#[tokio::test]
async fn missing_encryption_key_never_regenerates_over_secrets() {
    let f = Fixture::new();
    let credential = f.bind().await;
    body(
        poll(
            f.state(),
            f.headers(&credential),
            Json(Poll { snapshot: snapshot(), result: None, lifecycle_result: None }),
        )
        .await,
    )
    .await;
    fs::remove_file(format!("{}.management.key", f.app.db.file())).unwrap();
    assert!(key(&f.app.db).is_err());
}
#[tokio::test]
async fn another_protocol_reports_presence_but_exchanges_no_work() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let snap = || {
        let mut s = snapshot();
        s.installed = true;
        s
    };
    let exchange = |protocol: Option<i64>| {
        let mut headers = f.headers(&credential);
        if let Some(protocol) = protocol {
            headers.insert("x-node-manager-protocol", protocol.to_string().parse().unwrap());
        }
        let input = json!({"snapshot":serde_json::to_value(snap()).unwrap()}).to_string();
        poll_route(f.state(), headers, axum::body::Bytes::from(input))
    };
    body(exchange(Some(PROTOCOL)).await).await;
    let op = |id: &str| Operation {
        module: "snell".into(),
        id: id.repeat(32),
        action: "apply".into(),
        intent: None,
        revision: snap().revision,
        payload: json!({"name":"Demo","host":"example.com","port":12345,"public_port":12345,"mode":"default"}),
        then: None,
    };
    body(submit(Admin, f.state(), Path(f.node), Json(op("a"))).await).await;

    // Neither an older component nor one without the header can claim the queued job.
    for protocol in [None, Some(PROTOCOL + 1)] {
        let refused = exchange(protocol).await;
        assert_eq!(refused.status(), StatusCode::CONFLICT);
    }
    let state = body(status(Admin, f.state(), Path(f.node)).await).await;
    assert_eq!(state["compatible"], false);
    assert_eq!(state["operations"][0]["status"], "queued");
    let blocked = submit(Admin, f.state(), Path(f.node), Json(op("b"))).await;
    assert_eq!(blocked.status(), StatusCode::BAD_REQUEST);

    let upgraded = body(exchange(Some(PROTOCOL)).await).await;
    assert_eq!(upgraded["task"]["request"]["id"], "a".repeat(32));
    let state = body(status(Admin, f.state(), Path(f.node)).await).await;
    assert_eq!(state["compatible"], true);
}
#[tokio::test]
async fn disabling_does_not_hide_results_but_rejects_new_writes() {
    let f = Fixture::new();
    let credential = f.bind().await;
    body(configure(Admin, f.state(), Json(Setting { enabled: false })).await).await;
    let p = body(
        poll(
            f.state(),
            f.headers(&credential),
            Json(Poll { snapshot: snapshot(), result: None, lifecycle_result: None }),
        )
        .await,
    )
    .await;
    assert_eq!(p["enabled"], false);
    assert_eq!(
        submit(
            Admin,
            f.state(),
            Path(f.node),
            Json(Operation {
                module: "snell".into(),
                id: "a".repeat(32),
                action: "install".into(),
                intent: None,
                revision: "b".repeat(64),
                payload: json!({}),
                then: None,
            })
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );
}
#[tokio::test]
async fn two_module_changes_queue_their_second_step_on_the_hub() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let headers = || {
        let mut headers = f.headers(&credential);
        headers.insert("x-node-manager-linked-delete", "1".parse().unwrap());
        headers
    };
    let reported = |pm_revision: &str| -> Snapshot {
        let pm = json!({"installed":true,"resources":[],"revision":pm_revision,"blocked":false});
        let mut state = serde_json::to_value(snapshot()).unwrap();
        state["installed"] = json!(true);
        state["modules"] = json!({"pm": pm});
        serde_json::from_value(state).unwrap()
    };
    let poll_with = |state: Snapshot, result: Option<(&str, &str)>| {
        let result = result.map(|(id, status)| Receipt {
            code: None,
            id: id.repeat(32),
            status: status.into(),
            message: String::new(),
            revision: String::new(),
        });
        poll(f.state(), headers(), Json(Poll { snapshot: state, result, lifecycle_result: None }))
    };
    body(poll_with(reported(&"1".repeat(64)), None).await).await;
    let instance = json!({"name":"40001","host":"example.com","port":40001,"public_port":40001,"psk":"","mode":"default"});
    let rule = json!({"port":40001,"name":"40001","quota_gb":0,"quota_mode":"in_out","reset_day":0,"expiry_date":"","egress_mbps":0});
    let metered = |rev: &str, active: bool| {
        let mut state = serde_json::to_value(reported(&rev.repeat(64))).unwrap();
        state["modules"]["pm"]["resources"] = json!([rule.clone()]);
        if active {
            let mut row = instance.clone();
            row["psk"] = json!("k".repeat(32));
            state["resources"] = json!([row]);
        }
        serde_json::from_value(state).unwrap()
    };
    let create = |id: &str, then: FollowUp| Operation {
        module: "snell".into(),
        id: id.repeat(32),
        action: "apply".into(),
        intent: Some(ApplyIntent::Create),
        revision: "b".repeat(64),
        payload: instance.clone(),
        then: Some(then),
    };
    let pm_rule = |payload: Value| FollowUp {
        revision: None,
        module: "pm".into(),
        action: "apply".into(),
        intent: Some(ApplyIntent::Create),
        payload,
    };
    // Only the two known pairings, on the same port.
    let mut other_port = rule.clone();
    other_port["port"] = json!(40002);
    for then in [
        pm_rule(other_port),
        FollowUp {
            revision: None,
            module: "fw".into(),
            action: "delete".into(),
            intent: None,
            payload: json!({"port":40001}),
        },
    ] {
        assert_eq!(
            submit(Admin, f.state(), Path(f.node), Json(create("a", then))).await.status(),
            StatusCode::BAD_REQUEST
        );
    }
    body(submit(Admin, f.state(), Path(f.node), Json(create("a", pm_rule(rule.clone())))).await).await;
    // Repeating the submission is harmless; changing its follow-up is not.
    body(submit(Admin, f.state(), Path(f.node), Json(create("a", pm_rule(rule.clone())))).await).await;
    let mut named = rule.clone();
    named["name"] = json!("other");
    assert_eq!(
        submit(Admin, f.state(), Path(f.node), Json(create("a", pm_rule(named)))).await.status(),
        StatusCode::BAD_REQUEST
    );
    let first = body(poll_with(reported(&"1".repeat(64)), None).await).await;
    assert_eq!(first["task"]["request"]["id"], "a".repeat(32));
    assert!(first["task"]["request"].get("then").is_none(), "the node never sees the follow-up");
    // The first receipt queues the rule at the revision reported with it, and the same poll delivers it.
    let second = body(poll_with(reported(&"2".repeat(64)), Some(("a", "succeeded"))).await).await;
    let request = &second["task"]["request"];
    assert_eq!((request["module"].as_str(), request["action"].as_str()), (Some("pm"), Some("apply")));
    assert_eq!(
        (request["intent"].as_str(), request["revision"].as_str()),
        (Some("create"), Some(&*"2".repeat(64)))
    );
    assert_eq!(request["payload"], rule);
    let state = body(status(Admin, f.state(), Path(f.node)).await).await;
    let follow = state["operations"].as_array().unwrap().iter().find(|o| o["id"] == request["id"]).unwrap();
    assert_eq!(follow["after"], "a".repeat(32));
    assert_eq!(follow["status"], "delivered");
    let id = request["id"].as_str().unwrap().to_owned();
    let receipt = Receipt {
        code: None,
        id: id.clone(),
        status: "succeeded".into(),
        message: String::new(),
        revision: String::new(),
    };
    f.app
        .db
        .conn()
        .execute("INSERT INTO managed_port_traffic(node,port,hour,rx,tx) VALUES(?1,40001,0,10,10)", [f.node])
        .unwrap();
    body(
        poll(
            f.state(),
            headers(),
            Json(Poll { snapshot: metered("3", true), result: Some(receipt), lifecycle_result: None }),
        )
        .await,
    )
    .await;

    let remaining: i64 = f
        .app
        .db
        .conn()
        .query_row("SELECT count(*) FROM managed_port_traffic WHERE node=?1 AND port=40001", [f.node], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(remaining, 0);

    // Deleting: instance first, then the rule; a failed first step queues nothing.
    let delete = |id: &str| Operation {
        module: "snell".into(),
        id: id.repeat(32),
        action: "delete".into(),
        intent: None,
        revision: "b".repeat(64),
        payload: json!({"port":40001}),
        then: Some(FollowUp {
            revision: Some("3".repeat(64)),
            module: "pm".into(),
            action: "delete".into(),
            intent: None,
            payload: json!({"port":40001}),
        }),
    };
    body(
        poll(
            f.state(),
            f.headers(&credential),
            Json(Poll { snapshot: metered("3", true), result: None, lifecycle_result: None }),
        )
        .await,
    )
    .await;
    assert_eq!(
        submit(Admin, f.state(), Path(f.node), Json(delete("c"))).await.status(),
        StatusCode::BAD_REQUEST
    );
    body(poll_with(metered("3", true), None).await).await;
    // A port with a traffic rule stays where it is.
    let mut moved = instance.clone();
    moved["new_port"] = json!(40002);
    let moved = Operation {
        module: "snell".into(),
        id: "e".repeat(32),
        action: "apply".into(),
        intent: Some(ApplyIntent::Update),
        revision: "b".repeat(64),
        payload: moved,
        then: None,
    };
    let refused = submit(Admin, f.state(), Path(f.node), Json(moved)).await;
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    let refused = axum::body::to_bytes(refused.into_body(), 4096).await.unwrap();
    assert!(String::from_utf8_lossy(&refused).contains("请先删除该端口的流量统计规则"));
    body(submit(Admin, f.state(), Path(f.node), Json(delete("c"))).await).await;
    body(poll_with(metered("3", true), None).await).await;
    let failed = body(poll_with(metered("3", true), Some(("c", "rejected"))).await).await;
    assert!(failed["task"].is_null());
    let state = body(status(Admin, f.state(), Path(f.node)).await).await;
    assert!(state["operations"].as_array().unwrap().iter().all(|o| o["after"] != "c".repeat(32)));
    for (id, rev, active) in [("d", "4", false), ("e", "3", true), ("f", "3", false)] {
        body(poll_with(metered("3", true), None).await).await;
        let mut stale = delete(id);
        stale.then.as_mut().unwrap().revision = Some("5".repeat(64));
        assert_eq!(
            submit(Admin, f.state(), Path(f.node), Json(stale)).await.status(),
            StatusCode::BAD_REQUEST
        );
        body(submit(Admin, f.state(), Path(f.node), Json(delete(id))).await).await;
        let first = body(poll_with(metered("3", true), None).await).await;
        assert_eq!(first["task"]["request"]["payload"]["pm_revision"], "3".repeat(64));
        let next = body(poll_with(metered(rev, active), Some((id, "succeeded"))).await).await;
        if active || rev != "3" {
            assert!(next["task"].is_null());
        } else {
            assert_eq!(next["task"]["request"]["module"], "pm");
            assert_eq!(next["task"]["request"]["revision"], "3".repeat(64));
            assert_eq!(next["task"]["request"]["payload"], json!({"port":40001}));
        }
    }
}
#[tokio::test]
async fn all_statuses_match_each_node_and_isolate_failures() {
    let f = Fixture::new();
    let credential = f.bind().await;
    body(
        poll(
            f.state(),
            f.headers(&credential),
            Json(Poll { snapshot: snapshot(), result: None, lifecycle_result: None }),
        )
        .await,
    )
    .await;
    let other = f
        .app
        .db
        .create_node(&crate::db::Node { name: "other".into(), ..Default::default() }, "another-monitor-token")
        .unwrap();
    let all = body(statuses(Admin, f.state()).await).await;
    for node in [f.node, other] {
        assert_eq!(all[node.to_string()], body(status(Admin, f.state(), Path(node)).await).await);
    }
    assert_eq!(all[f.node.to_string()]["bound"], true);
    assert_eq!(all[other.to_string()]["bound"], false);
    // A node whose snapshot cannot be opened reports why; the others still load.
    fs::remove_file(format!("{}.management.key", f.app.db.file())).unwrap();
    let all = body(statuses(Admin, f.state()).await).await;
    assert!(all[f.node.to_string()]["error"].as_str().is_some_and(|e| !e.is_empty()));
    assert_eq!(all[other.to_string()]["bound"], false);
}
#[tokio::test]
async fn a_failed_pm_reading_stays_off_the_page_and_costs_no_traffic() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let module = |installed: bool, resources: Value, usage: Value| json!({"installed":installed,"resources":resources,"revision":"b".repeat(64),"blocked":false,"usage":usage});
    let report = |usage: Value| {
        let rule = json!([{"port":23456,"name":"PM","quota_gb":0,"quota_mode":"in_out","reset_day":0,
            "expiry_date":"","egress_mbps":0}]);
        let empty = module(false, json!([]), json!({}));
        json!({"snapshot":{"installed":false,"resources":[],"revision":"b".repeat(64),"blocked":false,
            "modules":{"sb":empty,"fw":empty,"pm":module(true, rule, usage)}},
            "result":null,"lifecycle_result":null})
    };
    let reading =
        |rx: u64| json!({"23456":{"rx":rx,"tx":0,"sampled_at":1,"period_start":"","alert":"normal"}});
    let send = |usage: Value| {
        poll(f.state(), f.headers(&credential), Json(serde_json::from_value(report(usage)).unwrap()))
    };
    let stored = || {
        let cipher: String = f
            .app
            .db
            .conn()
            .query_row("SELECT snapshot FROM managed_node WHERE node=?1", [f.node], |r| r.get(0))
            .unwrap();
        open(&key(&f.app.db).unwrap(), f.node, &cipher).unwrap()
    };

    body(send(reading(100)).await).await;
    body(send(json!({})).await).await;
    assert_eq!(stored()["modules"]["pm"][pm::LAST_USAGE]["23456"]["rx"], 100);
    let page = body(status(Admin, f.state(), Path(f.node)).await).await;
    assert!(page["snapshot"]["modules"]["pm"].get(pm::LAST_USAGE).is_none());

    body(send(reading(160)).await).await;
    assert!(stored()["modules"]["pm"].get(pm::LAST_USAGE).is_none());
    let rx: i64 = f
        .app
        .db
        .conn()
        .query_row("SELECT sum(rx) FROM managed_port_traffic WHERE node=?1", [f.node], |r| r.get(0))
        .unwrap();
    assert_eq!(rx, 60);
}
#[tokio::test]
async fn a_report_held_under_a_lease_stays_off_the_page() {
    let f = Fixture::new();
    let credential = f.bind().await;
    let mut report = json!({"installed":false,"resources":[],"revision":"b".repeat(64),"blocked":true});
    let module = json!({"installed":false,"resources":[],"revision":"b".repeat(64),"blocked":false});
    report["modules"] = json!({"sb":module,"fw":module,"pm":module});
    f.app
        .db
        .conn()
        .execute("INSERT INTO managed_maintenance VALUES(?1,'lease',?2)", params![f.node, now() + 60])
        .unwrap();
    let input =
        serde_json::from_value(json!({"snapshot":report,"result":null,"lifecycle_result":null})).unwrap();
    body(poll(f.state(), f.headers(&credential), Json(input)).await).await;
    let cipher: String = f
        .app
        .db
        .conn()
        .query_row("SELECT snapshot FROM managed_node WHERE node=?1", [f.node], |r| r.get(0))
        .unwrap();
    assert_eq!(open(&key(&f.app.db).unwrap(), f.node, &cipher).unwrap()[HELD_BLOCKED], true);
    let page = body(status(Admin, f.state(), Path(f.node)).await).await;
    assert!(page["snapshot"].get(HELD_BLOCKED).is_none());
    assert_eq!(page["snapshot"]["blocked"], true);
}
