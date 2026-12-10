//! Route tasks and their nodes, managed like the latency probes: the same
//! base-diff saves, the same per-node ceiling, and the list each agent is sent.

use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::MAX_PER_NODE;
use crate::db::Db;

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
        // A new target is a new route: what was traced and judged on the old
        // one goes, and the revision turns away its traces still in flight.
        let retargeted: bool = tx
            .query_row("SELECT target != ?2 FROM route_task WHERE id=?1", params![t.id, t.target], |r| {
                r.get(0)
            })
            .optional()?
            .unwrap_or(false);
        if retargeted {
            for table in ["route_record", "route_change", "route_state"] {
                tx.execute(&format!("DELETE FROM {table} WHERE task_id=?1"), [t.id])?;
            }
        }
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
