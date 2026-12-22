//! Link topology: forwarding chains derived from realm rules, plus the external
//! nodes and hops the panel adds by hand. Each hop is a TCP handshake that the
//! monitor agent at its measuring node runs, so a hop's figure is that hop alone:
//! realm completes the handshake locally before dialling onward.
//!
//! The probes ride the agent's `ping.tasks` list under negative ids, apart from
//! the panel's own probes: they appear in no probe list, node chart or latency
//! alert, and their samples live in `link_record`.
//!
//! A chain can start at one of the panel's latency monitors. A monitor aims at
//! a region's test address, so an entry running it measures that region's users
//! reaching the entry: chosen ones are drawn as start cards, their hops read
//! from `ping_record`, without a probe of their own or a link alert.
//!
//! Here: the saved layout, the build that reconciles it with probes, and the
//! routes. `graph` derives what is drawn; `watch` runs probes, status and alerts.

use std::collections::{BTreeMap, HashMap, HashSet};

use anyhow::Result;
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    api::{answer, fail, Admin},
    db::Db,
    latency, App, Shared,
};

mod graph;
mod watch;

#[cfg(test)]
mod tests;

use graph::{add_starts, derive, latency_probes, managed, realm_sources, Graph, Status};
pub use watch::{record, tasks_for, tick, Watch};
use watch::{status, sync, Series};

/// Seconds between two handshakes of one hop.
const INTERVAL: i64 = 20;
/// How long samples are kept: the baseline's span.
const KEEP: i64 = latency::BASELINE_SPAN;
/// The window a hop's current state and its alerts are judged on.
const WINDOW: i64 = 300;
/// The Hub files probe results in batches. A reading can be one batch late.
const FILING_LAG: i64 = 60;
/// A hop back within this long of recovering waits three windows, not one.
const FLAP_WINDOW: i64 = 3_600;
/// Stands in for a baseline while a hop's history is too short: no answer can
/// exceed the agent's 900 ms deadline, so only loss is judged.
const NO_BASELINE: i64 = 10_000;
/// The manual part of the topology, as JSON.
const LAYOUT: &str = "link_layout";
/// What was announced, as JSON; outside `notify_`, which the panel writes.
const ALERTED: &str = "link_alerted";
/// `off` silences link alerts; anything else, absent included, sends them.
pub const NOTIFY: &str = "notify_links";
const MAX_EXTERNALS: usize = 100;
const MAX_EDGES: usize = 200;

pub(super) fn ensure(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS link_probe (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           node INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           target TEXT NOT NULL,
           suspended INTEGER NOT NULL DEFAULT 0,
           resumed_at INTEGER NOT NULL DEFAULT 0,
           UNIQUE (node, target));
         CREATE TABLE IF NOT EXISTS link_record (
           probe INTEGER NOT NULL REFERENCES link_probe(id) ON DELETE CASCADE,
           ts INTEGER NOT NULL, latency INTEGER NOT NULL,
           PRIMARY KEY (probe, ts)) WITHOUT ROWID;",
    )?;
    for column in ["suspended", "resumed_at"] {
        let exists: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('link_probe') WHERE name=?1)",
            [column],
            |r| r.get(0),
        )?;
        if !exists {
            c.execute(&format!("ALTER TABLE link_probe ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0"), [])?;
        }
    }
    Ok(())
}

/// The restored probes keep their histories while components report fresh rules.
/// The first graph build can already confirm the probes from the saved layout.
pub(super) fn suspend_after_restore(c: &Connection) -> Result<()> {
    c.execute("UPDATE link_probe SET suspended=1 WHERE suspended=0", [])?;
    Ok(())
}

// ---- manual layout ----

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(deny_unknown_fields)]
pub struct Layout {
    #[serde(default)]
    rev: i64,
    #[serde(default)]
    externals: Vec<External>,
    #[serde(default)]
    edges: Vec<ManualEdge>,
    /// Card positions by node key, set by dragging; absent ones are laid out.
    #[serde(default)]
    positions: BTreeMap<String, [f64; 2]>,
    /// Latency monitors drawn as chain starts, by task id. None until chosen.
    #[serde(default)]
    starts: Vec<i64>,
    /// Forwarding and start hops left out, by hop key: neither drawn, measured
    /// nor alerted on.
    #[serde(default)]
    ignored: Vec<String>,
    /// Start hops set by hand: into an entry that does not run the monitor, or
    /// read from another node's measurement of it.
    #[serde(default)]
    start_hops: Vec<StartHop>,
}

/// A start's hop into an entry, read from `measurer`'s measurement of the
/// monitor. An entry that only lets listed addresses in, so cannot be reached
/// from the region's test address, can borrow a node in the same data centre.
#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
struct StartHop {
    task: i64,
    node: i64,
    measurer: i64,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
struct External {
    id: String,
    name: String,
    host: String,
    #[serde(default)]
    label: String,
    /// ISO 3166-1 alpha-2, for the flag; empty is none.
    #[serde(default)]
    country: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
struct ManualEdge {
    id: String,
    from: String,
    to: String,
    port: u16,
    /// The node whose agent runs the handshake.
    measurer: i64,
}

#[derive(Debug)]
struct LayoutChanged;

impl std::fmt::Display for LayoutChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("拓扑已在别处修改，请核对最新版本")
    }
}

impl std::error::Error for LayoutChanged {}

/// A layout saved in an earlier format is dropped, and the topology starts afresh.
fn layout(c: &Connection) -> Result<Layout> {
    Ok(crate::db::setting(c, LAYOUT)?.and_then(|saved| serde_json::from_str(&saved).ok()).unwrap_or_default())
}

/// An ignored forward stays ignored when its listen port, part of its key, moves.
pub(super) fn follow_port(c: &Connection, node: i64, from: i64, to: i64) -> Result<()> {
    let mut layout = layout(c)?;
    let (old, new) = (format!("a:{node}:{from}"), format!("a:{node}:{to}"));
    if !layout.ignored.contains(&old) {
        return Ok(());
    }
    layout.ignored.retain(|key| *key != old && *key != new);
    layout.ignored.push(new);
    // An open draft still names the old port, so it has to be reconciled.
    layout.rev += 1;
    crate::db::put_setting(c, LAYOUT, &serde_json::to_string(&layout)?)
}

/// A hop end the layout may name: a monitored node or one of its external nodes.
fn card_exists(key: &str, nodes: &HashSet<i64>, externals: &HashSet<&str>) -> bool {
    match key.split_once(':') {
        Some(("n", id)) => id.parse().is_ok_and(|id| nodes.contains(&id)),
        Some(("x", id)) => externals.contains(id),
        _ => false,
    }
}

fn short_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

fn text(value: &str, max: usize) -> bool {
    value.chars().count() <= max && !value.chars().any(char::is_control)
}

impl Layout {
    /// Hides saved hops whose endpoints or measurement assignments were removed.
    /// Submitted hops must instead pass validation before a layout is saved.
    fn prune(&mut self, nodes: &HashSet<i64>, runs: &HashMap<i64, HashSet<i64>>) {
        let externals: HashSet<&str> = self.externals.iter().map(|x| x.id.as_str()).collect();
        let exists = |key: &str| card_exists(key, nodes, &externals);
        self.edges.retain(|e| exists(&e.from) && exists(&e.to) && nodes.contains(&e.measurer));
        self.starts.retain(|id| runs.contains_key(id));
        self.start_hops.retain(|h| {
            nodes.contains(&h.node)
                && runs.get(&h.task).is_some_and(|assigned| assigned.contains(&h.measurer))
        });
    }

    fn same_content(&self, other: &Self) -> bool {
        self.externals == other.externals
            && self.edges == other.edges
            && self.positions == other.positions
            && self.starts == other.starts
            && self.ignored == other.ignored
            && self.start_hops == other.start_hops
    }

    /// `tasks` maps each latency monitor to the nodes running it.
    fn validate(&self, nodes: &HashSet<i64>, tasks: &HashMap<i64, HashSet<i64>>) -> Result<()> {
        if self.externals.len() > MAX_EXTERNALS
            || self.edges.len() > MAX_EDGES
            || self.positions.len() > 1_000
            || self.starts.len() > 50
            || self.ignored.len() > MAX_EDGES
            || self.start_hops.len() > MAX_EDGES
        {
            refuse!("拓扑内容过多");
        }
        let mut externals = HashSet::new();
        let mut hosts = HashSet::new();
        for x in &self.externals {
            if !short_id(&x.id) || !externals.insert(x.id.as_str()) {
                refuse!("外部节点编号无效");
            }
            if x.name.trim().is_empty() || !text(&x.name, 48) || !text(&x.label, 24) {
                refuse!("外部节点名称或标签无效");
            }
            if !x.country.is_empty()
                && !(x.country.len() == 2 && x.country.bytes().all(|c| c.is_ascii_uppercase()))
            {
                refuse!("外部节点的国家或地区代码须为两位大写字母，如 HK");
            }
            if !super::models::host(&x.host) || !hosts.insert(x.host.to_ascii_lowercase()) {
                refuse!("外部节点「{}」的地址无效或与其他外部节点重复", x.name);
            }
        }
        let exists = |key: &str| card_exists(key, nodes, &externals);
        let mut ids = HashSet::new();
        for e in &self.edges {
            if !short_id(&e.id) || !ids.insert(e.id.as_str()) {
                refuse!("连线编号无效");
            }
            if !exists(&e.from) || !exists(&e.to) {
                refuse!("连线的起点或终点已不存在，请核对最新拓扑");
            }
            if e.from == e.to {
                refuse!("连线的两端须为不同的现有节点");
            }
            if e.port == 0 {
                refuse!("连线的目标端口须为 1–65535");
            }
            if !nodes.contains(&e.measurer) {
                refuse!("连线的测量节点已不存在，请核对最新拓扑");
            }
        }
        let mut starts = HashSet::new();
        for id in &self.starts {
            if !tasks.contains_key(id) || !starts.insert(id) {
                refuse!("链路起点已不存在或重复，请核对最新拓扑");
            }
        }
        let mut hops = HashSet::new();
        for h in &self.start_hops {
            if !starts.contains(&h.task) || !nodes.contains(&h.node) || !hops.insert((h.task, h.node)) {
                refuse!("起点连线无效或重复，请核对最新拓扑");
            }
            if !tasks.get(&h.task).is_some_and(|runs| runs.contains(&h.measurer)) {
                refuse!("起点连线的测量节点没有运行这个延迟监控");
            }
        }
        let mut ignored = HashSet::new();
        for key in &self.ignored {
            let derived = key.len() <= 64 && (key.starts_with("a:") || key.starts_with("p:"));
            if !derived || !ignored.insert(key) {
                refuse!("忽略的连线无效或重复，请核对最新拓扑");
            }
        }
        for (key, [x, y]) in &self.positions {
            if key.len() > 300 || !x.is_finite() || !y.is_finite() || x.abs() > 1e5 || y.abs() > 1e5 {
                refuse!("节点位置无效");
            }
        }
        Ok(())
    }
}

/// Reads the inputs and reconciles probes in the same transaction. An older
/// graph cannot erase the probes of a newer layout, report, or restored file.
fn build(app: &App, input: Option<Layout>) -> Result<(Graph, Layout)> {
    let online: HashSet<i64> = app.agents.read().unwrap_or_else(|e| e.into_inner()).keys().copied().collect();
    let (graph, layout, changed) = {
        let mut c = app.db.conn();
        let tx = c.transaction()?;
        let nodes = Db::nodes_on(&tx)?;
        let mut saved = layout(&tx)?;
        let node_ids = nodes.iter().map(|n| n.id).collect();
        let probes = latency_probes(&tx)?;
        let runs: HashMap<i64, HashSet<i64>> =
            probes.iter().map(|p| (p.task, p.nodes.iter().copied().collect())).collect();
        saved.prune(&node_ids, &runs);
        let (mut layout, previous) = match input {
            Some(layout) => {
                // A submitted hop must survive the save. Only previously persisted
                // orphaned hops may disappear when building the current view.
                layout.validate(&node_ids, &runs)?;
                if layout.rev == saved.rev {
                    (layout, Some(saved))
                } else if layout.same_content(&saved) {
                    // A retry can arrive after the first write committed but its reply was lost.
                    (saved, None)
                } else {
                    return Err(LayoutChanged.into());
                }
            }
            None => (saved, None),
        };
        let (managed, pending) = managed(&tx)?;
        let mut graph = derive(&nodes, &managed, &pending, &online, &layout);
        add_starts(&mut graph, &online, &layout, &probes);
        // Taken out before probes are reconciled, so an ignored hop's probe goes too.
        (graph.ignored, graph.edges) =
            std::mem::take(&mut graph.edges).into_iter().partition(|e| layout.ignored.contains(&e.key));
        if let Some(previous) = previous {
            // A hop whose rule or start is gone is no longer ignored, unless unknown rules may bring it back.
            layout.ignored.retain(|key| !pending.is_empty() || graph.ignored.iter().any(|e| &e.key == key));
            let drawn: HashSet<&str> = graph.nodes.iter().map(|n| n.key.as_str()).collect();
            layout.positions.retain(|key, _| {
                if drawn.contains(key.as_str()) {
                    return true;
                }
                // Unknown rules may bring back a monitored node or an address card.
                !pending.is_empty()
                    && previous.positions.contains_key(key)
                    && match key.split_once(':') {
                        Some(("n", id)) => id.parse().is_ok_and(|id| node_ids.contains(&id)),
                        Some(("h", _)) => true,
                        _ => false,
                    }
            });
            layout.rev += 1;
            crate::db::put_setting(&tx, LAYOUT, &serde_json::to_string(&layout)?)?;
        }
        let changed = sync(&tx, &mut graph, &pending)?;
        tx.commit()?;
        (graph, layout, changed)
    };
    for node in changed {
        crate::agent_ws::push_tasks(app, Some(node));
    }
    Ok((graph, layout))
}

// ---- routes ----

fn view(app: &App, (graph, layout): (Graph, Layout)) -> Result<Value> {
    let now = chrono::Utc::now().timestamp();
    let Graph { nodes, mut edges, candidates, ignored } = graph;
    let mut done: HashMap<Series, Status> = HashMap::new();
    for e in &mut edges {
        e.status = match Series::of(e) {
            Some(series) => match done.get(&series) {
                Some(known) => known.clone(),
                None => {
                    let learned = app
                        .links
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .learned(&app.db, series, now)?
                        .map(|b| b.at(now));
                    let found = status(&app.db, series, learned, now)?;
                    done.insert(series, found.clone());
                    found
                }
            },
            None => Status { state: "unknown", ..Default::default() },
        };
    }
    Ok(json!({"rev": layout.rev, "layout": layout, "nodes": nodes, "edges": edges, "candidates": candidates,
               "ignored": ignored, "interval": INTERVAL, "window": WINDOW}))
}

pub async fn links(_: Admin, State(app): State<Shared>) -> Response {
    let result = tokio::task::block_in_place(|| build(&app, None).and_then(|built| view(&app, built)));
    super::response(result)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RealmImpactQuery {
    module: Option<String>,
    port: Option<u16>,
}

#[derive(Serialize)]
struct RealmImpactSource {
    node: i64,
    name: String,
    listen: u16,
    target: String,
    ambiguous: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    stale: Option<&'static str>,
}

/// The Realm rules that currently target one of this node's managed listeners.
/// This is a read-only projection of the same management snapshots and address
/// ownership rules as the topology view.
pub(super) async fn realm_impact(
    _: Admin,
    State(app): State<Shared>,
    Path(target_node): Path<i64>,
    Query(query): Query<RealmImpactQuery>,
) -> Response {
    let result = (|| -> Result<Value> {
        if query.port.is_some() && query.module.is_none() {
            refuse!("端口影响查询须指定模块");
        }
        if query.module.as_deref().is_some_and(|m| !matches!(m, "snell" | "sb" | "fw")) {
            refuse!("影响查询模块无效");
        }
        if query.port == Some(0) {
            refuse!("影响查询端口无效");
        }

        let c = app.db.conn();
        let nodes = Db::nodes_on(&c)?;
        if !nodes.iter().any(|node| node.id == target_node) {
            return Ok(json!({"sources": []}));
        }
        let (managed, pending) = managed(&c)?;
        let Some(target) = managed.get(&target_node) else {
            return Ok(json!({"sources": []}));
        };
        let names: HashMap<i64, &str> = nodes.iter().map(|node| (node.id, node.name.as_str())).collect();
        let mut sources = Vec::new();
        for source in realm_sources(&nodes, &managed, &pending) {
            if !source.candidates.contains(&target_node) {
                continue;
            }
            let listeners =
                target.matching_listeners(&source.target_host, source.target_port, source.target_local);
            let matched = listeners.iter().any(|(module, port)| {
                query.module.as_deref().is_none_or(|selected| selected == *module)
                    && query.port.is_none_or(|selected| selected == *port)
            });
            if !matched {
                continue;
            }
            let Some(name) = names.get(&source.node) else { continue };
            sources.push(RealmImpactSource {
                node: source.node,
                name: (*name).to_owned(),
                listen: source.listen,
                target: source.target,
                ambiguous: source.ambiguous,
                stale: source.stale,
            });
        }
        sources.sort_by(|a, b| (a.node, a.listen, &a.target).cmp(&(b.node, b.listen, &b.target)));
        Ok(json!({"sources": sources}))
    })();
    super::response(result)
}

pub async fn save_layout(_: Admin, State(app): State<Shared>, Json(input): Json<Layout>) -> Response {
    let result = tokio::task::block_in_place(|| build(&app, Some(input)).and_then(|built| view(&app, built)));
    match result {
        Ok(v) => Json(v).into_response(),
        Err(e) if e.is::<LayoutChanged>() => answer(StatusCode::CONFLICT, e.to_string()),
        Err(e) => fail(e),
    }
}
