//! Route monitoring: route tasks traced by the agents on a schedule, every
//! trace kept for a week, and a change of line tier reported once it holds.
//!
//! - [`tasks`]: the tasks, their nodes, and the list each agent is sent.
//! - [`records`]: `route.result` checked and filed, pruned, and read back.
//! - [`lines`]: what a trace means, worked out at read time from [`asn`], so
//!   a newer table improves old records too; [`geo`] adds hop locations.
//! - [`watch`]: whether the line tier changed, and the alert for it.
//!
//! This file holds the schema, the manual runs and the HTTP surface.

pub mod asn;
pub mod geo;
mod lines;
pub(crate) use lines::country_name;
mod records;
mod tasks;
#[cfg(test)]
mod tests;
mod watch;

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::Result;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::json;

use self::records::{changes, node_facts, read_record, RecordView};
pub use self::records::{prune, record, Incoming};
pub use self::tasks::{any_tasks, join_new_node, tasks_for};
use self::tasks::{delete_task, reorder, save_task, set_node_tasks, tasks, RouteTask};
use crate::api::{answer, fail, Admin};
use crate::{agent_ws, App, Shared};

/// Route tasks one node may be given; the agent runs no more.
pub const MAX_PER_NODE: i64 = 16;
/// Interval bounds in seconds, as the agent clamps them.
const MIN_INTERVAL: i64 = 600;
const MAX_INTERVAL: i64 = 86_400;
/// How long traces and changes are kept.
const KEEP: i64 = 7 * 86_400;
/// One manual run per node and task in this time.
const RUN_SPACING: Duration = Duration::from_secs(60);
/// The agent's bounds on a trace, which `records` holds it to.
const MAX_HOPS: usize = 30;
const MAX_IPS: usize = 8;
const MAX_SENT: u8 = 10;

pub fn ensure(c: &Connection) -> Result<()> {
    let has = |table: &str, column: &str| -> Result<bool> {
        Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
            params![table, column],
            |r| r.get(0),
        )?)
    };
    // The first release kept one pending path in columns and also filed path
    // changes. The state is only what the next traces rebuild, so the old shape
    // is dropped, not migrated, along with the changes no longer recorded.
    let first_release = has("route_state", "pending")?;
    if first_release {
        c.execute("DROP TABLE route_state", [])?;
    }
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
           error TEXT NOT NULL DEFAULT '',
           PRIMARY KEY (node_id, task_id, ts)) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS route_record_by_task ON route_record(task_id);
         CREATE INDEX IF NOT EXISTS route_record_by_path ON route_record(path);
         -- What `watch` holds per node and task: the paths and ratings seen
         -- and the candidates awaiting confirmation, as JSON.
         CREATE TABLE IF NOT EXISTS route_state (
           node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           task_id INTEGER NOT NULL REFERENCES route_task(id) ON DELETE CASCADE,
           observations TEXT NOT NULL DEFAULT '',
           PRIMARY KEY (node_id, task_id));
         CREATE TABLE IF NOT EXISTS route_change (
           node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           task_id INTEGER NOT NULL REFERENCES route_task(id) ON DELETE CASCADE,
           ts INTEGER NOT NULL,
           kind TEXT NOT NULL,
           before TEXT NOT NULL, after TEXT NOT NULL,
           PRIMARY KEY (node_id, task_id, ts));",
    )?;
    // Added after the first release.
    if !has("route_task", "revision")? {
        c.execute("ALTER TABLE route_task ADD COLUMN revision INTEGER NOT NULL DEFAULT 0", [])?;
    }
    if first_release {
        c.execute("DELETE FROM route_change WHERE kind NOT IN ('down','up')", [])?;
    }
    Ok(())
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

fn no_node() -> Response {
    answer(StatusCode::NOT_FOUND, "节点不存在，可能已被删除")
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
            agent_ws::push_tasks(&app, None);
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
            agent_ws::push_tasks(&app, None);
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
            agent_ws::push_tasks(&app, Some(id));
            ok()
        }
        Ok(false) => no_node(),
        Err(e) => fail(e),
    }
}

/// Everything the node page's route tab shows: each task assigned to the
/// node, its latest trace read, and its changes.
fn node_routes(app: &App, node: i64) -> Result<Option<serde_json::Value>> {
    let conn = app.db.conn();
    let Some((_, country)) = node_facts(&conn, node)? else { return Ok(None) };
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
    Ok(Some(json!({"tasks": out})))
}

async fn routes(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match tokio::task::block_in_place(|| node_routes(&app, id)) {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => no_node(),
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
        let Some((_, country)) = node_facts(&conn, node)? else { return Ok(None) };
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
