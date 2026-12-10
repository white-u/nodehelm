//! Route monitoring: route tasks traced by the agents on a schedule, every
//! trace kept for a week, and a change of line reported once it holds.
//!
//! Tasks are managed like latency probes: a target, an interval and the nodes
//! that trace it. The agent's TCP traceroute arrives as `route.result`; what
//! the hops mean is worked out at read time in [`lines`], from the ASN table
//! in [`asn`], so a newer table improves old records too. Only the signature a
//! change is judged on is fixed when a trace is filed; see [`watch`].

pub mod asn;
pub mod geo;
mod lines;
#[cfg(test)]
mod tests;
mod watch;

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{bail, Result};
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::api::{answer, fail, Admin};
use crate::db::Db;
use crate::{agent_ws, App, Shared};

use self::lines::{classify, Probe, View};

/// Route tasks one node may be given; the agent runs no more.
pub const MAX_PER_NODE: i64 = 16;
/// Interval bounds in seconds, as the agent clamps them.
const MIN_INTERVAL: i64 = 600;
const MAX_INTERVAL: i64 = 86_400;
/// How long traces and changes are kept.
const KEEP: i64 = 7 * 86_400;
/// One manual run per node and task in this time.
const RUN_SPACING: Duration = Duration::from_secs(60);
/// The agent's bounds on a trace.
const MAX_HOPS: usize = 30;
const MAX_IPS: usize = 8;
const MAX_SENT: u8 = 10;

pub fn ensure(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS route_task (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           name TEXT NOT NULL, target TEXT NOT NULL,
           interval INTEGER NOT NULL DEFAULT 1800,
           auto_join INTEGER NOT NULL DEFAULT 0,
           notify INTEGER NOT NULL DEFAULT 1,
           sort INTEGER NOT NULL DEFAULT 0,
           revision INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE IF NOT EXISTS route_node (
           task_id INTEGER NOT NULL REFERENCES route_task(id) ON DELETE CASCADE,
           node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           PRIMARY KEY (task_id, node_id));
         CREATE INDEX IF NOT EXISTS route_node_by_node ON route_node(node_id);
         -- The addresses of each hop, `[[ip, ...], ...]`, shared by the many
         -- traces that took the same path.
         CREATE TABLE IF NOT EXISTS route_path (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           hops TEXT NOT NULL UNIQUE);
         -- `stats` is per hop `[sent, recv, best, avg]`, times in tenths of a
         -- millisecond and -1 when nothing answered.
         CREATE TABLE IF NOT EXISTS route_record (
           node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           task_id INTEGER NOT NULL REFERENCES route_task(id) ON DELETE CASCADE,
           ts INTEGER NOT NULL,
           path INTEGER NOT NULL,
           address TEXT NOT NULL DEFAULT '',
           reached INTEGER NOT NULL DEFAULT 0,
           stats TEXT NOT NULL DEFAULT '[]',
           signature TEXT NOT NULL DEFAULT '',
           error TEXT NOT NULL DEFAULT '',
           manual INTEGER NOT NULL DEFAULT 0,
           revision INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (node_id, task_id, ts)) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS route_record_by_task ON route_record(task_id);
         CREATE INDEX IF NOT EXISTS route_record_by_path ON route_record(path);
         -- The path a node and task are taken to be on, and the one that may
         -- replace it; see `watch`.
         CREATE TABLE IF NOT EXISTS route_state (
           node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           task_id INTEGER NOT NULL REFERENCES route_task(id) ON DELETE CASCADE,
           current TEXT NOT NULL, summary TEXT NOT NULL,
           pending TEXT NOT NULL DEFAULT '', pending_summary TEXT NOT NULL DEFAULT '',
           pending_count INTEGER NOT NULL DEFAULT 0, pending_ts INTEGER NOT NULL DEFAULT 0,
           changed INTEGER NOT NULL DEFAULT 0,
           observations TEXT NOT NULL DEFAULT '',
           PRIMARY KEY (node_id, task_id));
         CREATE TABLE IF NOT EXISTS route_change (
           node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           task_id INTEGER NOT NULL REFERENCES route_task(id) ON DELETE CASCADE,
           ts INTEGER NOT NULL,
           kind TEXT NOT NULL,
           before TEXT NOT NULL, after TEXT NOT NULL,
           revision INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (node_id, task_id, ts));",
    )?;
    for (table, name, definition) in [
        ("route_task", "revision", "INTEGER NOT NULL DEFAULT 0"),
        ("route_record", "revision", "INTEGER NOT NULL DEFAULT 0"),
        ("route_change", "revision", "INTEGER NOT NULL DEFAULT 0"),
        ("route_state", "observations", "TEXT NOT NULL DEFAULT ''"),
    ] {
        let exists: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
            params![table, name],
            |r| r.get(0),
        )?;
        if !exists {
            c.execute(&format!("ALTER TABLE {table} ADD COLUMN {name} {definition}"), [])?;
        }
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct RouteTask {
    #[serde(default)]
    pub id: i64,
    pub name: String,
    pub target: String,
    /// Seconds.
    #[serde(default)]
    pub interval: i64,
    #[serde(default)]
    pub nodes: Vec<i64>,
    #[serde(default)]
    pub auto_join: bool,
    #[serde(default)]
    pub notify: bool,
    /// As `PingTask::base`.
    #[serde(default, skip_serializing)]
    pub base: Option<Vec<i64>>,
}

// ---- tasks ----

pub fn tasks(db: &Db) -> Result<Vec<RouteTask>> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare("SELECT id, name, target, interval, auto_join, notify FROM route_task ORDER BY sort, id")?;
    let mut tasks: Vec<RouteTask> = stmt
        .query_map([], |r| {
            Ok(RouteTask {
                id: r.get(0)?,
                name: r.get(1)?,
                target: r.get(2)?,
                interval: r.get(3)?,
                auto_join: r.get(4)?,
                notify: r.get(5)?,
                ..Default::default()
            })
        })?
        .collect::<Result<_, _>>()?;
    let mut stmt = conn.prepare("SELECT node_id FROM route_node WHERE task_id=?1")?;
    for t in &mut tasks {
        t.nodes = stmt.query_map([t.id], |r| r.get(0))?.collect::<Result<_, _>>()?;
    }
    Ok(tasks)
}

pub fn any_tasks(db: &Db) -> Result<bool> {
    Ok(db.conn().query_row("SELECT EXISTS(SELECT 1 FROM route_task)", [], |r| r.get(0))?)
}

fn on_constraint(e: rusqlite::Error, text: impl FnOnce() -> String) -> anyhow::Error {
    match e.sqlite_error_code() {
        Some(rusqlite::ErrorCode::ConstraintViolation) => {
            anyhow::Error::from(e).context(crate::Shown(text()))
        }
        _ => e.into(),
    }
}

/// As `Db::save_ping_task`: assignments replaced, or only the change from
/// `base` applied, in one transaction.
pub fn save_task(db: &Db, t: &RouteTask) -> Result<i64> {
    let mut conn = db.conn();
    let tx = conn.transaction()?;
    let id = if t.id > 0 {
        tx.execute(
            "DELETE FROM route_state WHERE task_id=?1 AND (SELECT target FROM route_task WHERE id=?1) != ?2",
            params![t.id, t.target],
        )?;
        let updated = tx.execute(
            "UPDATE route_task SET name=?2, target=?3, interval=?4, auto_join=?5, notify=?6,
                    revision=revision+(target != ?3) WHERE id=?1",
            params![t.id, t.name, t.target, t.interval, t.auto_join, t.notify],
        )?;
        if updated == 0 {
            refuse!("路由任务不存在，可能已被删除");
        }
        t.id
    } else {
        tx.execute(
            "INSERT INTO route_task (name, target, interval, auto_join, notify, sort)
             VALUES (?1,?2,?3,?4,?5,(SELECT COALESCE(MAX(sort),-1)+1 FROM route_task))",
            params![t.name, t.target, t.interval, t.auto_join, t.notify],
        )?;
        tx.last_insert_rowid()
    };
    let added: Vec<i64> = match &t.base {
        Some(base) if t.id > 0 => {
            for node in base.iter().filter(|n| !t.nodes.contains(n)) {
                tx.execute("DELETE FROM route_node WHERE task_id=?1 AND node_id=?2", params![id, node])?;
            }
            t.nodes.iter().filter(|n| !base.contains(n)).copied().collect()
        }
        _ => {
            tx.execute("DELETE FROM route_node WHERE task_id=?1", [id])?;
            t.nodes.clone()
        }
    };
    for node in &added {
        tx.execute("INSERT OR IGNORE INTO route_node (task_id, node_id) VALUES (?1,?2)", params![id, node])
            .map_err(|e| on_constraint(e, || format!("节点 {node} 不存在，可能已被删除")))?;
    }
    refuse_crowded(&tx, None)?;
    let joining: i64 = tx.query_row("SELECT COUNT(*) FROM route_task WHERE auto_join", [], |r| r.get(0))?;
    if joining > MAX_PER_NODE {
        refuse!("新节点会自动加入 {joining} 个路由任务，每个节点最多 {MAX_PER_NODE} 个");
    }
    tx.commit()?;
    Ok(id)
}

fn refuse_crowded(tx: &rusqlite::Transaction, node: Option<i64>) -> Result<()> {
    let crowded: Option<String> = tx
        .query_row(
            "SELECT n.name FROM route_node r JOIN node n ON n.id = r.node_id
             WHERE ?2 IS NULL OR r.node_id = ?2
             GROUP BY r.node_id HAVING COUNT(*) > ?1 LIMIT 1",
            params![MAX_PER_NODE, node],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(node) = crowded {
        refuse!("节点「{node}」会被分配超过 {MAX_PER_NODE} 个路由任务");
    }
    Ok(())
}

/// One node's route tasks, from the node's side; `false` when the node does
/// not exist.
pub fn set_node_tasks(db: &Db, node: i64, tasks: &[i64], base: &[i64]) -> Result<bool> {
    let mut conn = db.conn();
    let tx = conn.transaction()?;
    if tx.query_row("SELECT 1 FROM node WHERE id=?1", [node], |_| Ok(())).optional()?.is_none() {
        return Ok(false);
    }
    for task in base.iter().filter(|t| !tasks.contains(t)) {
        tx.execute("DELETE FROM route_node WHERE task_id=?1 AND node_id=?2", params![task, node])?;
    }
    for task in tasks.iter().filter(|t| !base.contains(t)) {
        tx.execute("INSERT OR IGNORE INTO route_node (task_id, node_id) VALUES (?1,?2)", params![task, node])
            .map_err(|e| on_constraint(e, || "有路由任务已被删除，刷新后重试".into()))?;
    }
    refuse_crowded(&tx, Some(node))?;
    tx.commit()?;
    Ok(true)
}

/// Deletes a task; its traces, state and changes cascade.
pub fn delete_task(db: &Db, id: i64) -> Result<()> {
    db.conn().execute("DELETE FROM route_task WHERE id=?1", [id])?;
    Ok(())
}

pub fn reorder(db: &Db, ids: &[i64]) -> Result<()> {
    let unique: std::collections::HashSet<_> = ids.iter().collect();
    if unique.len() != ids.len() {
        refuse!("排序里有重复的条目");
    }
    let mut conn = db.conn();
    let tx = conn.transaction()?;
    let count: i64 = tx.query_row("SELECT COUNT(*) FROM route_task", [], |r| r.get(0))?;
    if count as usize != ids.len() {
        refuse!("列表已在别处改动，刷新后再排序");
    }
    for (sort, id) in ids.iter().enumerate() {
        if tx.execute("UPDATE route_task SET sort=?2 WHERE id=?1", params![id, sort as i64])? != 1 {
            refuse!("列表已在别处改动，刷新后再排序");
        }
    }
    tx.commit()?;
    Ok(())
}

/// Gives a node created now every auto-joining task, inside its creation.
pub fn join_new_node(tx: &rusqlite::Transaction, node: i64) -> Result<()> {
    tx.execute(
        "INSERT INTO route_node (task_id, node_id) SELECT id, ?1 FROM route_task WHERE auto_join",
        [node],
    )?;
    Ok(())
}

/// The task list sent to one agent, by id as with the latency probes.
pub fn tasks_for(db: &Db, node: i64) -> Result<Vec<serde_json::Value>> {
    let conn = db.conn();
    let mut stmt = conn.prepare(
        "SELECT t.id, t.target, t.interval, t.revision FROM route_task t
         JOIN route_node n ON n.task_id = t.id WHERE n.node_id = ?1 ORDER BY t.id",
    )?;
    let rows = stmt.query_map([node], |r| {
        Ok(json!({"id": r.get::<_, i64>(0)?, "target": r.get::<_, String>(1)?,
                  "interval": r.get::<_, i64>(2)?, "revision": r.get::<_, i64>(3)?}))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

// ---- results ----

#[derive(Deserialize, Debug)]
pub struct Incoming {
    pub task_id: i64,
    #[serde(default)]
    pub revision: i64,
    #[serde(default)]
    pub address: Option<IpAddr>,
    #[serde(default)]
    pub reached: bool,
    #[serde(default)]
    pub hops: Vec<IncomingHop>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub manual: bool,
}

#[derive(Deserialize, Debug)]
pub struct IncomingHop {
    pub ttl: u8,
    #[serde(default)]
    pub ips: Vec<IpAddr>,
    pub sent: u8,
    pub recv: u8,
    #[serde(default)]
    pub best: Option<f64>,
    #[serde(default)]
    pub avg: Option<f64>,
}

fn tenths(v: Option<f64>) -> i64 {
    v.map_or(-1, |v| (v * 10.0).round() as i64)
}

fn from_tenths(v: i64) -> Option<f64> {
    (v >= 0).then(|| v as f64 / 10.0)
}

/// Refuses a trace the agent could not have sent.
fn check(t: &Incoming) -> Result<()> {
    if t.hops.len() > MAX_HOPS {
        bail!("{} hops", t.hops.len());
    }
    for (i, h) in t.hops.iter().enumerate() {
        if usize::from(h.ttl) != i + 1 {
            bail!("hop {} carries ttl {}", i + 1, h.ttl);
        }
        if h.ips.len() > MAX_IPS || h.sent > MAX_SENT || h.recv > h.sent {
            bail!("hop {} is out of bounds", h.ttl);
        }
        for v in [h.best, h.avg].into_iter().flatten() {
            if !(0.0..=60_000.0).contains(&v) {
                bail!("hop {} has a round trip of {v}", h.ttl);
            }
        }
    }
    if let Some(e) = &t.error {
        if !matches!(e.as_str(), "resolve" | "socket" | "unsupported") {
            bail!("unknown error {e:?}");
        }
    }
    Ok(())
}

fn node_facts(conn: &Connection, node: i64) -> Result<(String, String)> {
    Ok(conn.query_row(
        "SELECT name, CASE WHEN country_pin != '' THEN country_pin ELSE country END FROM node WHERE id=?1",
        [node],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

/// Files one trace and judges it against the path held so far.
pub fn record(app: &App, node: i64, trace: Incoming, ts: i64) -> Result<()> {
    check(&trace)?;
    let table = asn::current();
    let note = {
        let mut conn = app.db.conn();
        let task: Option<(String, bool, i64)> = conn
            .query_row(
                "SELECT t.name, t.notify, t.interval FROM route_task t JOIN route_node n ON n.task_id = t.id
                 WHERE t.id=?1 AND n.node_id=?2 AND t.revision=?3",
                params![trace.task_id, node, trace.revision],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        // The assignment or its target changed while this trace was in flight.
        let Some((task_name, notify, interval)) = task else { return Ok(()) };
        let (node_name, country) = node_facts(&conn, node)?;
        let probes: Vec<Probe> = trace
            .hops
            .iter()
            .map(|h| Probe { ips: h.ips.clone(), sent: h.sent, recv: h.recv, best: h.best, avg: h.avg })
            .collect();
        let view = classify(table.as_deref(), &probes, trace.reached, trace.address, &country);
        let signature =
            if trace.error.is_some() || probes.is_empty() { String::new() } else { view.signature() };
        let hops = serde_json::to_string(&trace.hops.iter().map(|h| &h.ips).collect::<Vec<_>>())?;
        let stats = serde_json::to_string(
            &trace
                .hops
                .iter()
                .map(|h| [h.sent.into(), h.recv.into(), tenths(h.best), tenths(h.avg)])
                .collect::<Vec<[i64; 4]>>(),
        )?;
        let tx = conn.transaction()?;
        tx.execute("INSERT OR IGNORE INTO route_path (hops) VALUES (?1)", [&hops])?;
        let path: i64 = tx.query_row("SELECT id FROM route_path WHERE hops=?1", [&hops], |r| r.get(0))?;
        tx.execute(
            "INSERT OR REPLACE INTO route_record
               (node_id, task_id, ts, path, address, reached, stats, signature, error, manual, revision)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![
                node,
                trace.task_id,
                ts,
                path,
                trace.address.map(|a| a.to_string()).unwrap_or_default(),
                trace.reached,
                stats,
                signature,
                trace.error.as_deref().unwrap_or(""),
                trace.manual,
                trace.revision,
            ],
        )?;
        let change = if signature.is_empty() {
            None
        } else {
            watch::observe(
                &tx,
                (node, trace.task_id, trace.revision),
                ts,
                interval,
                &signature,
                trace.reached,
                &view,
            )?
        };
        tx.commit()?;
        change.filter(|_| notify).and_then(|c| watch::note(&node_name, &task_name, &c))
    };
    if let Some(note) = note {
        crate::notify::send(app, note);
    }
    Ok(())
}

/// Drops traces and changes older than a week, and paths no trace uses.
pub fn prune(db: &Db, now: i64) -> Result<()> {
    let conn = db.conn();
    conn.execute("DELETE FROM route_record WHERE ts < ?1", [now - KEEP])?;
    conn.execute("DELETE FROM route_change WHERE ts < ?1", [now - KEEP])?;
    conn.execute("DELETE FROM route_path WHERE id NOT IN (SELECT path FROM route_record)", [])?;
    Ok(())
}

// ---- reading ----

#[derive(Serialize, Debug)]
pub struct RecordView {
    pub ts: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub address: String,
    pub reached: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
    pub manual: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ip2region: bool,
    #[serde(flatten)]
    pub view: View,
}

fn read_record(
    conn: &Connection,
    node: i64,
    task: i64,
    ts: Option<i64>,
    country: &str,
) -> Result<Option<RecordView>> {
    let row: Option<(i64, String, bool, String, String, bool, String)> = conn
        .query_row(
            "SELECT r.ts, r.address, r.reached, r.stats, r.error, r.manual, p.hops
             FROM route_record r JOIN route_path p ON p.id = r.path
             JOIN route_task t ON t.id=r.task_id AND t.revision=r.revision
             WHERE r.node_id=?1 AND r.task_id=?2 AND (?3 IS NULL OR r.ts=?3)
             ORDER BY r.ts DESC LIMIT 1",
            params![node, task, ts],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()?;
    let Some((ts, address, reached, stats, error, manual, hops)) = row else { return Ok(None) };
    let ips: Vec<Vec<IpAddr>> = serde_json::from_str(&hops)?;
    let stats: Vec<[i64; 4]> = serde_json::from_str(&stats)?;
    let probes: Vec<Probe> = ips
        .into_iter()
        .zip(stats)
        .map(|(ips, [sent, recv, best, avg])| Probe {
            ips,
            sent: sent.clamp(0, 255) as u8,
            recv: recv.clamp(0, 255) as u8,
            best: from_tenths(best),
            avg: from_tenths(avg),
        })
        .collect();
    let table = asn::current();
    let target = address.parse().ok();
    let mut view = classify(table.as_deref(), &probes, reached, target, country);
    let database = geo::current();
    let mut ip2region = false;
    for hop in &mut view.hops {
        let target_ip = target.filter(|_| hop.kind == "target");
        let ips = target_ip.as_slice();
        let ips = if ips.is_empty() { &hop.ips[..] } else { ips };
        let mut locations = Vec::new();
        for &ip in ips {
            if let Some((location, from_ip2region)) = geo::place(&database, table.as_deref(), ip) {
                ip2region |= from_ip2region;
                locations.push(location);
            }
        }
        locations.sort_unstable();
        locations.dedup();
        hop.location = locations.join(" / ");
    }
    Ok(Some(RecordView { ts, address, reached, error, manual, ip2region, view }))
}

#[derive(Serialize, Debug)]
struct ChangeView {
    ts: i64,
    kind: String,
    before: serde_json::Value,
    after: serde_json::Value,
    /// When the next change replaced this path, absent while it holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    until: Option<i64>,
}

fn changes(conn: &Connection, node: i64, task: i64) -> Result<Vec<ChangeView>> {
    let mut stmt = conn.prepare(
        "SELECT c.ts, c.kind, c.before, c.after FROM route_change c
         JOIN route_task t ON t.id=c.task_id AND t.revision=c.revision
         WHERE c.node_id=?1 AND c.task_id=?2 ORDER BY c.ts DESC LIMIT 50",
    )?;
    let mut list: Vec<ChangeView> = stmt
        .query_map(params![node, task], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?))
        })?
        .map(|row| {
            let (ts, kind, before, after) = row?;
            Ok(ChangeView {
                ts,
                kind,
                before: serde_json::from_str(&before).unwrap_or_default(),
                after: serde_json::from_str(&after).unwrap_or_default(),
                until: None,
            })
        })
        .collect::<Result<_>>()?;
    for i in 1..list.len() {
        list[i].until = Some(list[i - 1].ts);
    }
    Ok(list)
}

// ---- manual runs ----

static RUNS: Mutex<Option<HashMap<(i64, i64), Instant>>> = Mutex::new(None);

/// Whether a manual run of `task` on `node` may start now, recording it if so.
fn admit_run(node: i64, task: i64) -> bool {
    let mut runs = RUNS.lock().unwrap_or_else(|e| e.into_inner());
    let runs = runs.get_or_insert_with(HashMap::new);
    let now = Instant::now();
    runs.retain(|_, at| now.duration_since(*at) < RUN_SPACING);
    if runs.contains_key(&(node, task)) {
        return false;
    }
    runs.insert((node, task), now);
    true
}

// ---- HTTP ----

fn bad(text: &str) -> Response {
    answer(StatusCode::BAD_REQUEST, text)
}

fn ok() -> Response {
    Json(json!({"ok": true})).into_response()
}

async fn list_tasks(_: Admin, State(app): State<Shared>) -> Response {
    match tasks(&app.db) {
        Ok(tasks) => Json(json!({"tasks": tasks})).into_response(),
        Err(e) => fail(e),
    }
}

async fn save(_: Admin, State(app): State<Shared>, Json(mut task): Json<RouteTask>) -> Response {
    task.name = task.name.trim().to_owned();
    task.target = task.target.trim().to_owned();
    if task.name.is_empty() || task.target.is_empty() {
        return bad("请填写名称和目标");
    }
    if task.name.chars().count() > crate::api::MAX_NAME {
        return bad("名称最多 64 个字");
    }
    if !crate::api::valid_target(&task.target) {
        return bad("目标要写成「主机:端口」，例如 1.1.1.1:443 或 [2606:4700:4700::1111]:443");
    }
    if !(MIN_INTERVAL..=MAX_INTERVAL).contains(&task.interval) || task.interval % 60 != 0 {
        return bad("间隔要在 10 到 1440 分钟之间");
    }
    match save_task(&app.db, &task) {
        Ok(id) => {
            asn::wake();
            geo::wake();
            agent_ws::push_ping_tasks(&app, None);
            Json(json!({"id": id})).into_response()
        }
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
struct Order {
    ids: Vec<i64>,
}

async fn order(_: Admin, State(app): State<Shared>, Json(order): Json<Order>) -> Response {
    match reorder(&app.db, &order.ids) {
        Ok(()) => ok(),
        Err(e) => fail(e),
    }
}

async fn remove(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match delete_task(&app.db, id) {
        Ok(()) => {
            asn::wake();
            geo::wake();
            agent_ws::push_ping_tasks(&app, None);
            ok()
        }
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
struct NodeTasks {
    tasks: Vec<i64>,
    base: Vec<i64>,
}

async fn set_node(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: Result<Json<NodeTasks>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else { return bad("路由任务列表格式不对") };
    match set_node_tasks(&app.db, id, &body.tasks, &body.base) {
        Ok(true) => {
            agent_ws::push_ping_tasks(&app, Some(id));
            ok()
        }
        Ok(false) => answer(StatusCode::NOT_FOUND, "节点不存在，可能已被删除"),
        Err(e) => fail(e),
    }
}

/// Everything the node page's route tab shows: each task assigned to the
/// node, its latest trace read, and its changes.
fn node_routes(app: &App, node: i64) -> Result<Option<serde_json::Value>> {
    let conn = app.db.conn();
    let Ok((_, country)) = node_facts(&conn, node) else { return Ok(None) };
    let mut stmt = conn.prepare(
        "SELECT t.id, t.name, t.target, t.interval FROM route_task t
         JOIN route_node n ON n.task_id = t.id WHERE n.node_id=?1 ORDER BY t.sort, t.id",
    )?;
    let rows: Vec<(i64, String, String, i64)> = stmt
        .query_map([node], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<Result<_, _>>()?;
    let mut out = Vec::with_capacity(rows.len());
    for (id, name, target, interval) in rows {
        out.push(json!({
            "id": id, "name": name, "target": target, "interval": interval,
            "latest": read_record(&conn, node, id, None, &country)?,
            "changes": changes(&conn, node, id)?,
        }));
    }
    Ok(Some(json!({"tasks": out, "asn": asn::current().is_some()})))
}

async fn routes(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match tokio::task::block_in_place(|| node_routes(&app, id)) {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => answer(StatusCode::NOT_FOUND, "节点不存在，可能已被删除"),
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
struct At {
    ts: Option<i64>,
}

async fn one(
    _: Admin,
    State(app): State<Shared>,
    Path((node, task)): Path<(i64, i64)>,
    Query(at): Query<At>,
) -> Response {
    let read = tokio::task::block_in_place(|| -> Result<Option<RecordView>> {
        let conn = app.db.conn();
        let Ok((_, country)) = node_facts(&conn, node) else { return Ok(None) };
        read_record(&conn, node, task, at.ts, &country)
    });
    match read {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => answer(StatusCode::NOT_FOUND, "这次检测的记录已不在"),
        Err(e) => fail(e),
    }
}

async fn run(_: Admin, State(app): State<Shared>, Path((node, task)): Path<(i64, i64)>) -> Response {
    let assigned = app
        .db
        .conn()
        .query_row(
            "SELECT 1 FROM route_node WHERE node_id=?1 AND task_id=?2",
            params![node, task],
            |_| Ok(()),
        )
        .optional();
    match assigned {
        Ok(Some(())) => {}
        Ok(None) => return answer(StatusCode::NOT_FOUND, "节点没有这个路由任务"),
        Err(e) => return fail(e),
    }
    {
        let mut agents = app.agents.write().unwrap_or_else(|e| e.into_inner());
        let Some(agent) = agents.get_mut(&node) else { return bad("节点离线") };
        if !admit_run(node, task) {
            return bad("刚检测过，请稍后再试");
        }
        if !agent.route_runs.contains(&task) {
            agent.route_runs.push(task);
        }
        let _ = agent.tx.try_send(());
    }
    ok()
}

pub fn admin_routes() -> Router<Shared> {
    Router::new()
        .route("/api/route-tasks", get(list_tasks).post(save))
        .route("/api/route-tasks/order", put(order))
        .route("/api/route-tasks/{id}", delete(remove))
        .route("/api/nodes/{id}/route-tasks", put(set_node))
        .route("/api/nodes/{id}/routes", get(routes))
        .route("/api/nodes/{id}/routes/{task}", get(one))
        .route("/api/nodes/{id}/routes/{task}/run", post(run))
}
