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

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use anyhow::Result;
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tracing::warn;

use crate::{
    api::{answer, fail, Admin},
    db::{Db, Node},
    latency::{self, Verdict},
    notify::Note,
    App, Shared,
};

/// Seconds between two handshakes of one hop.
const INTERVAL: i64 = 30;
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
    /// Hides already saved hops whose endpoints or measuring node were removed.
    /// Submitted hops must instead pass validation before a layout is saved.
    fn prune(&mut self, nodes: &HashSet<i64>, tasks: &HashSet<i64>) {
        let externals: HashSet<&str> = self.externals.iter().map(|x| x.id.as_str()).collect();
        let exists = |key: &str| card_exists(key, nodes, &externals);
        self.edges.retain(|e| exists(&e.from) && exists(&e.to) && nodes.contains(&e.measurer));
        self.starts.retain(|id| tasks.contains(id));
        self.start_hops
            .retain(|h| tasks.contains(&h.task) && nodes.contains(&h.node) && nodes.contains(&h.measurer));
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

// ---- what the management snapshots say ----

/// A Snell or singbox instance: where a chain lands.
struct Service {
    module: &'static str,
    port: u16,
    public_port: u16,
    name: String,
    host: String,
    running: Option<bool>,
}

impl Service {
    fn client_port(&self) -> u16 {
        if self.public_port == 0 {
            self.port
        } else {
            self.public_port
        }
    }

    fn answer(&self) -> (&'static str, Option<bool>) {
        (if self.module == "snell" { "Snell" } else { "singbox" }, self.running)
    }
}

/// A realm rule: a hop onward.
struct Forward {
    port: u16,
    name: String,
    host: String,
    target_port: u16,
    running: Option<bool>,
}

#[derive(Default)]
struct Managed {
    fresh: bool,
    services: Vec<Service>,
    forwards: Vec<Forward>,
}

impl Managed {
    fn parse(state: &Value, fresh: bool) -> Self {
        let port = |v: &Value, key: &str| v[key].as_u64().and_then(|n| u16::try_from(n).ok()).unwrap_or(0);
        let string = |v: &Value, key: &str| v[key].as_str().unwrap_or("").to_owned();
        let running = |runtime: &Value, port: u16| match (fresh, runtime[port.to_string()].as_str()) {
            (true, Some("active")) => Some(true),
            (true, Some("inactive" | "failed")) => Some(false),
            _ => None,
        };
        let mut out = Self { fresh, ..Self::default() };
        for (module, state) in [("snell", state), ("sb", &state["modules"]["sb"])] {
            for r in state["resources"].as_array().into_iter().flatten() {
                let listen = port(r, "port");
                out.services.push(Service {
                    module,
                    port: listen,
                    public_port: port(r, "public_port"),
                    name: string(r, "name"),
                    host: string(r, "host"),
                    running: running(&state["runtime"], listen),
                });
            }
        }
        let fw = &state["modules"]["fw"];
        for r in fw["resources"].as_array().into_iter().flatten() {
            let listen = port(r, "port");
            out.forwards.push(Forward {
                port: listen,
                name: string(r, "name"),
                host: string(r, "target_host"),
                target_port: port(r, "target_port"),
                running: running(&fw["runtime"], listen),
            });
        }
        out
    }

    /// A configured public mapping applies only at its advertised endpoint.
    fn answers(&self, host: &str, port: u16, local: bool) -> Option<(&'static str, Option<bool>)> {
        if let Some(service) = self
            .services
            .iter()
            .find(|s| !local && s.host.eq_ignore_ascii_case(host) && s.client_port() == port)
        {
            return Some(service.answer());
        }
        if let Some(rule) = self.forwards.iter().find(|f| f.port == port) {
            return Some(("realm 转发", rule.running));
        }
        self.services.iter().find(|s| s.port == port).map(Service::answer)
    }
}

fn managed(c: &Connection) -> Result<(HashMap<i64, Managed>, HashSet<i64>)> {
    let mut stmt = c.prepare(
        "SELECT node, snapshot, last_seen > ?1 AND protocol = ?2 FROM managed_node WHERE credential!=''",
    )?;
    let mut pending = HashSet::new();
    let mut out = HashMap::new();
    let mut key = None;
    let rows = stmt.query_map(params![super::now() - 30, super::PROTOCOL], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, bool>(2)?))
    })?;
    for row in rows {
        let (node, cipher, fresh) = row?;
        if cipher.is_empty() {
            pending.insert(node);
            continue;
        }
        let bytes = match key.as_ref() {
            Some(bytes) => bytes,
            None => key.insert(super::key_on(c)?),
        };
        match super::open(bytes, node, &cipher) {
            Ok(state) => {
                out.insert(node, Managed::parse(&state, fresh));
            }
            Err(e) => {
                pending.insert(node);
                warn!("node {node}: reading its management snapshot for links failed: {e:#}");
            }
        }
    }
    Ok((out, pending))
}

// ---- the graph ----

#[derive(Serialize)]
struct ServiceView {
    module: &'static str,
    port: u16,
    name: String,
    running: Option<bool>,
}

#[derive(Serialize, Default)]
struct GraphNode {
    key: String,
    /// `node` (monitored), `external` (added by hand) or `target` (an address a
    /// rule forwards to that is neither).
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<i64>,
    name: String,
    address: String,
    label: String,
    country: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    online: Option<bool>,
    managed: bool,
    services: Vec<ServiceView>,
}

#[derive(Serialize, Default, Clone)]
struct Status {
    /// Newest sample, -1 for a handshake that failed.
    last: Option<i64>,
    /// Median of the answered samples in the last [`WINDOW`].
    latency: Option<i64>,
    loss: Option<usize>,
    baseline: Option<i64>,
    /// `ok`, `high`, `down` or `unknown`.
    state: &'static str,
}

#[derive(Serialize, Default)]
struct GraphEdge {
    key: String,
    auto: bool,
    from: String,
    to: String,
    /// The realm listening port at `from`, for derived hops.
    #[serde(skip_serializing_if = "Option::is_none")]
    listen: Option<u16>,
    port: u16,
    name: String,
    target: String,
    measurer: i64,
    /// The measuring agent can be a third node outside the drawn topology.
    measurer_online: bool,
    /// What answers at the target port, where the target is managed.
    service: Option<&'static str>,
    issue: Option<&'static str>,
    /// Which endpoint's management state needs a fresh report.
    #[serde(skip_serializing_if = "Option::is_none")]
    management_stale: Option<&'static str>,
    probe: Option<i64>,
    /// A configured hop can keep its history while waiting for a task slot.
    probe_paused: bool,
    /// A first hop drawn from one of the panel's latency probes.
    #[serde(skip_serializing_if = "Option::is_none")]
    ping: Option<PingView>,
    #[serde(flatten)]
    status: Status,
}

#[derive(Serialize, Clone, Copy)]
struct PingView {
    task: i64,
    interval: i64,
    /// Drawn only because the layout links the start to this entry.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    linked: bool,
}

/// A latency monitor some entry runs, so it can be chosen as a start.
#[derive(Serialize)]
struct StartOption {
    id: i64,
    name: String,
    /// The nodes running the monitor, any of which can measure a start hop.
    nodes: Vec<i64>,
}

struct Graph {
    nodes: Vec<GraphNode>,
    edges: Vec<GraphEdge>,
    /// Latency monitors that can start a chain, chosen or not.
    candidates: Vec<StartOption>,
    /// Hops the layout leaves out, kept to be listed and restored.
    ignored: Vec<GraphEdge>,
}

/// The address a hop to a monitored node dials: the first the panel shows.
fn node_address(n: &Node) -> Option<String> {
    let first = crate::api::addresses(
        [n.ip.as_str(), n.ip_other.as_str()],
        (n.ipv4.as_str(), n.ipv6.as_str()),
        (n.ipv4_pin.as_str(), n.ipv6_pin.as_str()),
    )
    .into_iter()
    .next()?
    .0;
    Some(first.to_owned())
}

fn target(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// One of the panel's latency monitors, as the nodes running it.
struct LatencyProbe {
    task: i64,
    name: String,
    target: String,
    interval: i64,
    nodes: Vec<i64>,
}

fn latency_probes(c: &Connection) -> Result<Vec<LatencyProbe>> {
    let mut stmt = c.prepare(
        "SELECT t.id, t.name, t.target, t.interval, n.node_id FROM ping_task t
         LEFT JOIN ping_node n ON n.task_id=t.id ORDER BY t.sort, t.id, n.node_id",
    )?;
    let mut out: Vec<LatencyProbe> = Vec::new();
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
    for row in rows {
        let (task, name, target, interval, node): (i64, String, String, i64, Option<i64>) = row?;
        match out.last_mut() {
            Some(last) if last.task == task => last.nodes.extend(node),
            _ => out.push(LatencyProbe { task, name, target, interval, nodes: node.into_iter().collect() }),
        }
    }
    Ok(out)
}

/// Draws the chosen latency monitors as start cards, each with a hop into
/// every entry running it: the entry's readings of the region's test address
/// stand for that region's users reaching the entry. The layout can link a
/// start to another drawn node, or read a hop from another node running the
/// monitor. Every monitor some node runs, or already chosen, is listed.
fn add_starts(graph: &mut Graph, online: &HashSet<i64>, layout: &Layout, probes: &[LatencyProbe]) {
    let into: HashSet<&str> = graph.edges.iter().map(|e| e.to.as_str()).collect();
    let entries: HashSet<i64> = graph
        .edges
        .iter()
        .filter(|e| !into.contains(e.from.as_str()))
        .filter_map(|e| e.from.strip_prefix("n:")?.parse().ok())
        .collect();
    let drawn: HashSet<String> = graph.nodes.iter().map(|n| n.key.clone()).collect();
    for p in probes {
        let chosen = layout.starts.contains(&p.task);
        // A chosen start no node runs any more stays listed, so it can be unticked.
        if !p.nodes.is_empty() || chosen {
            graph.candidates.push(StartOption { id: p.task, name: p.name.clone(), nodes: p.nodes.clone() });
        }
        if !chosen {
            continue;
        }
        // Each entry measures itself, unless the layout names another node; linked entries follow.
        let mut hops: Vec<(i64, i64, bool)> =
            p.nodes.iter().filter(|n| entries.contains(n)).map(|&n| (n, n, false)).collect();
        for h in layout.start_hops.iter().filter(|h| h.task == p.task) {
            match hops.iter_mut().find(|(node, ..)| *node == h.node) {
                Some(hop) => hop.1 = h.measurer,
                None if drawn.contains(&format!("n:{}", h.node)) => hops.push((h.node, h.measurer, true)),
                None => {}
            }
        }
        let from = format!("l:{}", p.task);
        // Drawn even without a hop, so the editor can link it.
        graph.nodes.push(GraphNode {
            key: from.clone(),
            kind: "origin",
            name: p.name.clone(),
            address: p.target.clone(),
            ..Default::default()
        });
        for (node, measurer, linked) in hops {
            graph.edges.push(GraphEdge {
                key: format!("p:{}:{node}", p.task),
                from: from.clone(),
                to: format!("n:{node}"),
                name: p.name.clone(),
                target: p.target.clone(),
                measurer,
                measurer_online: online.contains(&measurer),
                ping: Some(PingView { task: p.task, interval: p.interval, linked }),
                ..Default::default()
            });
        }
    }
}

fn derive(
    nodes: &[Node],
    managed: &HashMap<i64, Managed>,
    pending: &HashSet<i64>,
    online: &HashSet<i64>,
    layout: &Layout,
) -> Graph {
    let by_id: HashMap<i64, &Node> = nodes.iter().map(|n| (n.id, n)).collect();
    // Service aliases identify only their configured client port, unlike a node's own address.
    // Each entry also says how sure it is: an address on the node's own
    // interface, set by hand or configured for a service is the node's, while
    // one only seen on its connection may be an exit it shares, such as a NAT
    // box reaching the hub through another node.
    let mut index: HashMap<String, Vec<(i64, Option<u16>, bool)>> = HashMap::new();
    for n in nodes {
        let addresses = [(&n.ipv4, true), (&n.ipv6, true), (&n.ipv4_pin, true), (&n.ipv6_pin, true)]
            .into_iter()
            .chain([(&n.ip, false), (&n.ip_other, false)]);
        for (a, own) in addresses {
            if !a.is_empty() {
                index.entry(a.to_ascii_lowercase()).or_default().push((n.id, None, own));
            }
        }
        if let Some(m) = managed.get(&n.id) {
            for s in m.services.iter().filter(|s| !s.host.is_empty()) {
                index.entry(s.host.to_ascii_lowercase()).or_default().push((
                    n.id,
                    Some(s.client_port()),
                    true,
                ));
            }
        }
    }
    let owners = |host: &str, port: u16| {
        let found: Vec<(i64, bool)> = index
            .get(host)
            .into_iter()
            .flatten()
            .filter(|&&(_, mapped, _)| mapped.is_none_or(|mapped| mapped == port))
            .map(|&(id, _, own)| (id, own))
            .collect();
        let sure = found.iter().any(|&(_, own)| own);
        found.into_iter().filter(|&(_, own)| own || !sure).map(|(id, _)| id).collect::<BTreeSet<_>>()
    };
    let stale = |source: bool, to: Option<i64>| {
        let target = to.is_some_and(|id| pending.contains(&id) || managed.get(&id).is_some_and(|m| !m.fresh));
        match (source, target) {
            (true, true) => Some("both"),
            (true, false) => Some("source"),
            (false, true) => Some("target"),
            (false, false) => None,
        }
    };
    let externals: HashMap<String, &External> =
        layout.externals.iter().map(|x| (x.host.to_ascii_lowercase(), x)).collect();

    let mut edges = Vec::new();
    for n in nodes {
        let Some(m) = managed.get(&n.id) else { continue };
        for f in &m.forwards {
            if f.host.is_empty() || f.target_port == 0 {
                continue;
            }
            let host = f.host.to_ascii_lowercase();
            // Loopback and the source's interface address resolve on that host,
            // even if another node reports the same private interface address.
            let local = host == "localhost"
                || host == n.ipv4
                || host.eq_ignore_ascii_case(&n.ipv6)
                || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
            let candidates = owners(&host, f.target_port);
            let ambiguous = !local && candidates.len() > 1;
            let next = if local {
                Some(n.id)
            } else if !ambiguous {
                candidates.first().copied()
            } else {
                None
            };
            let to = match (next, externals.get(&host)) {
                (Some(next), _) => format!("n:{next}"),
                (None, Some(x)) => format!("x:{}", x.id),
                (None, None) => format!("h:{host}"),
            };
            let destination = next.and_then(|id| managed.get(&id));
            let answer = destination.and_then(|m| m.answers(&host, f.target_port, local));
            let issue = match (f.running, answer) {
                (Some(false), _) => Some("forward_down"),
                _ if ambiguous => Some("ambiguous_target"),
                (_, None) if destination.is_some_and(|m| m.fresh) => Some("no_service"),
                (_, Some((_, Some(false)))) => Some("service_down"),
                _ => None,
            };
            edges.push(GraphEdge {
                key: format!("a:{}:{}", n.id, f.port),
                auto: true,
                from: format!("n:{}", n.id),
                to,
                listen: Some(f.port),
                port: f.target_port,
                name: f.name.clone(),
                target: target(&f.host, f.target_port),
                measurer: n.id,
                measurer_online: online.contains(&n.id),
                service: answer.map(|(service, _)| service),
                issue,
                management_stale: stale(!m.fresh, next),
                ..Default::default()
            });
        }
    }
    for e in &layout.edges {
        let (destination, address) = match e.to.split_once(':') {
            Some(("n", id)) => {
                let id = id.parse().ok();
                (id, id.and_then(|id| by_id.get(&id)).and_then(|n| node_address(n)))
            }
            Some(("x", id)) => (None, layout.externals.iter().find(|x| x.id == id).map(|x| x.host.clone())),
            _ => (None, None),
        };
        // The address dialled must be this node's alone: a NAT box can show the
        // exit it shares with the node actually owning that address.
        let ambiguous = destination.is_some_and(|id| {
            address
                .as_ref()
                .is_some_and(|host| owners(&host.to_ascii_lowercase(), e.port) != BTreeSet::from([id]))
        });
        let service = address
            .as_deref()
            .filter(|_| !ambiguous)
            .zip(destination.and_then(|id| managed.get(&id)))
            .and_then(|(host, m)| m.answers(host, e.port, false))
            .map(|(service, _)| service);
        let issue = if address.is_none() {
            Some("no_address")
        } else if ambiguous {
            Some("ambiguous_target")
        } else {
            None
        };
        edges.push(GraphEdge {
            key: format!("m:{}", e.id),
            from: e.from.clone(),
            to: e.to.clone(),
            port: e.port,
            target: address.as_deref().map(|a| target(a, e.port)).unwrap_or_default(),
            measurer: e.measurer,
            measurer_online: online.contains(&e.measurer),
            service,
            issue,
            management_stale: service.and_then(|_| stale(false, destination)),
            ..Default::default()
        });
    }
    mark_loops(&mut edges);

    let mut keys: BTreeSet<&str> = edges.iter().flat_map(|e| [e.from.as_str(), e.to.as_str()]).collect();
    let all_externals: Vec<String> = layout.externals.iter().map(|x| format!("x:{}", x.id)).collect();
    keys.extend(all_externals.iter().map(String::as_str));
    let graph_nodes = keys
        .into_iter()
        .filter_map(|key| {
            let (kind, rest) = key.split_once(':')?;
            Some(match kind {
                "n" => {
                    let n = by_id.get(&rest.parse().ok()?)?;
                    let m = managed.get(&n.id);
                    GraphNode {
                        key: key.to_owned(),
                        kind: "node",
                        id: Some(n.id),
                        name: n.name.clone(),
                        address: node_address(n).unwrap_or_default(),
                        label: n.group.clone(),
                        country: if n.country_pin.is_empty() {
                            n.country.clone()
                        } else {
                            n.country_pin.clone()
                        },
                        online: Some(online.contains(&n.id)),
                        managed: m.is_some(),
                        services: m
                            .map(|m| {
                                m.services
                                    .iter()
                                    .map(|s| ServiceView {
                                        module: s.module,
                                        port: s.port,
                                        name: s.name.clone(),
                                        running: s.running,
                                    })
                                    .collect()
                            })
                            .unwrap_or_default(),
                    }
                }
                "x" => {
                    let x = layout.externals.iter().find(|x| x.id == rest)?;
                    GraphNode {
                        key: key.to_owned(),
                        kind: "external",
                        name: x.name.clone(),
                        address: x.host.clone(),
                        label: x.label.clone(),
                        country: x.country.clone(),
                        ..Default::default()
                    }
                }
                _ => GraphNode {
                    key: key.to_owned(),
                    kind: "target",
                    name: rest.to_owned(),
                    address: rest.to_owned(),
                    ..Default::default()
                },
            })
        })
        .collect();
    Graph { nodes: graph_nodes, edges, candidates: Vec::new(), ignored: Vec::new() }
}

/// Marks derived hops that lie on a cycle: traffic would circle between relays.
/// Followed port by port, as traffic is: a hop arriving at port P continues
/// only through the rule listening on P there.
fn mark_loops(edges: &mut [GraphEdge]) {
    let can_continue =
        |e: &GraphEdge| e.auto && e.service == Some("realm 转发") && e.management_stale.is_none();
    let mut out: HashMap<(&str, u16), Vec<(&str, u16)>> = HashMap::new();
    for e in edges.iter().filter(|e| can_continue(e)) {
        out.entry((e.from.as_str(), e.listen.unwrap_or(0))).or_default().push((e.to.as_str(), e.port));
    }
    let reaches = |from: (&str, u16), goal: (&str, u16)| {
        let mut seen = HashSet::new();
        let mut stack = vec![from];
        while let Some(at) = stack.pop() {
            if at == goal {
                return true;
            }
            if seen.insert(at) {
                stack.extend(out.get(&at).into_iter().flatten().copied());
            }
        }
        false
    };
    let looped: Vec<bool> = edges
        .iter()
        .map(|e| {
            can_continue(e) && reaches((e.to.as_str(), e.port), (e.from.as_str(), e.listen.unwrap_or(0)))
        })
        .collect();
    for (e, looped) in edges.iter_mut().zip(looped) {
        if looped && e.issue.is_none() {
            e.issue = Some("loop");
        }
    }
}

// ---- probes ----

/// Brings `link_probe` in line with the graph, one probe per measuring node and
/// target, and fills in each hop's probe. A node's own probes come first in the
/// agent's 64. A configured probe outside the available slots keeps its history.
fn sync(c: &Connection, graph: &mut Graph, pending: &HashSet<i64>) -> Result<BTreeSet<i64>> {
    let used: HashMap<i64, i64> = {
        let mut stmt = c.prepare("SELECT node_id, COUNT(*) FROM ping_node GROUP BY node_id")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
        rows
    };
    let mut wanted: BTreeMap<i64, BTreeSet<String>> = BTreeMap::new();
    for e in graph.edges.iter().filter(|e| !e.target.is_empty() && e.ping.is_none()) {
        wanted.entry(e.measurer).or_default().insert(e.target.clone());
    }
    let active: BTreeSet<_> = wanted
        .iter()
        .flat_map(|(&node, targets)| {
            let room = (Db::MAX_PROBES_PER_NODE - used.get(&node).copied().unwrap_or(0)).max(0) as usize;
            targets.iter().take(room).map(move |target| (node, target.as_str()))
        })
        .collect();
    let now = chrono::Utc::now().timestamp();
    let mut changed = BTreeSet::new();
    let existing: Vec<(i64, i64, String, bool)> = {
        let mut stmt = c.prepare("SELECT id, node, target, suspended FROM link_probe")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<_, _>>()?;
        rows
    };
    let mut ids = HashMap::new();
    for (id, node, target, suspended) in existing {
        let enabled = active.contains(&(node, target.as_str()));
        let configured = wanted.get(&node).is_some_and(|targets| targets.contains(&target));
        if configured {
            ids.insert((node, target), id);
        } else if !pending.contains(&node) {
            c.execute("DELETE FROM link_probe WHERE id=?1", [id])?;
            changed.insert(node);
            continue;
        }
        if enabled == suspended {
            c.execute(
                "UPDATE link_probe SET suspended=?1, resumed_at=CASE WHEN ?1 THEN resumed_at ELSE ?2 END
                 WHERE id=?3",
                params![!enabled, now, id],
            )?;
            changed.insert(node);
        }
    }
    for &(node, target) in &active {
        if let std::collections::hash_map::Entry::Vacant(slot) = ids.entry((node, target.to_owned())) {
            c.execute("INSERT INTO link_probe (node, target) VALUES (?1, ?2)", params![node, target])?;
            slot.insert(c.last_insert_rowid());
            changed.insert(node);
        }
    }
    for e in &mut graph.edges {
        if e.target.is_empty() || e.ping.is_some() {
            continue;
        }
        e.probe = ids.get(&(e.measurer, e.target.clone())).copied();
        e.probe_paused = !active.contains(&(e.measurer, e.target.as_str()));
        if e.probe_paused && e.issue.is_none() {
            e.issue = Some("over_limit");
        }
    }
    Ok(changed)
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
        let task_ids = probes.iter().map(|p| p.task).collect();
        let runs: HashMap<i64, HashSet<i64>> =
            probes.iter().map(|p| (p.task, p.nodes.iter().copied().collect())).collect();
        saved.prune(&node_ids, &task_ids);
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
        crate::agent_ws::push_ping_tasks(app, Some(node));
    }
    Ok((graph, layout))
}

/// One node's hop probes, as entries of its `ping.tasks` list.
pub fn tasks_for(db: &Db, node: i64) -> Result<Vec<Value>> {
    let c = db.conn();
    let mut stmt =
        c.prepare("SELECT id, target FROM link_probe WHERE node=?1 AND suspended=0 ORDER BY id")?;
    let rows = stmt.query_map([node], |r| {
        Ok(json!({"id": -r.get::<_, i64>(0)?, "target": r.get::<_, String>(1)?, "interval": INTERVAL}))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Files a node's hop results, given as `(negative id, ts, latency)`. Only
/// probes that node runs are written: the id is the reporter's choice.
/// Joins the reports' batch, as the panel's probe results do.
pub fn record(db: &Db, node: i64, restore_generation: u64, results: &[(i64, i64, i64)]) -> Result<()> {
    db.in_batch(|tx| {
        // The writer also protects the generation change. An older session can
        // still be draining when a restored probe with the same id comes online.
        if db.restore_generation() != restore_generation {
            return Ok(());
        }
        let mut insert = tx.prepare_cached(
            "INSERT OR REPLACE INTO link_record (probe, ts, latency) SELECT ?2, ?3, ?4
             WHERE EXISTS (SELECT 1 FROM link_probe WHERE id=?2 AND node=?1 AND suspended=0 AND ?3>resumed_at)",
        )?;
        for (task, ts, latency) in results {
            insert.execute(params![node, -task, ts, latency])?;
        }
        Ok(())
    })
}

fn prune(db: &Db, now: i64) -> Result<()> {
    let probes: Vec<i64> = {
        let c = db.conn();
        let mut stmt = c.prepare("SELECT id FROM link_probe")?;
        let rows = stmt.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
        rows
    };
    // Per probe, as the keys begin with it: `ts<?` alone would scan the whole table.
    for probe in probes {
        db.conn().execute("DELETE FROM link_record WHERE probe=?1 AND ts<?2", params![probe, now - KEEP])?;
    }
    Ok(())
}

/// A bucket of samples: start, average answer, share lost in percent, lowest
/// answer and highest sample.
type Bucket = (i64, Option<i64>, i64, Option<i64>, i64);

/// Where a hop's samples are: its link probe, or one node's run of a latency probe.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Series {
    Link(i64),
    Ping { node: i64, task: i64, interval: i64 },
}

impl From<i64> for Series {
    fn from(probe: i64) -> Self {
        Self::Link(probe)
    }
}

impl Series {
    fn of(e: &GraphEdge) -> Option<Self> {
        match (e.probe, e.ping) {
            (Some(probe), _) if !e.probe_paused => Some(Self::Link(probe)),
            (_, Some(p)) => Some(Self::Ping { node: e.measurer, task: p.task, interval: p.interval }),
            _ => None,
        }
    }

    fn interval(self) -> i64 {
        match self {
            Self::Link(_) => INTERVAL,
            Self::Ping { interval, .. } => interval.max(1),
        }
    }

    /// `(ts, latency)` after `since` up to `until`, oldest first. A link probe
    /// counts only its current run.
    fn samples(self, c: &Connection, since: i64, until: i64) -> Result<Vec<(i64, i64)>> {
        let rows = match self {
            Self::Link(probe) => c
                .prepare_cached(
                    "SELECT r.ts, r.latency FROM link_record r JOIN link_probe p ON p.id=r.probe
                     WHERE p.id=?1 AND p.suspended=0 AND r.ts>MAX(?2, p.resumed_at) AND r.ts<=?3
                     ORDER BY r.ts",
                )?
                .query_map(params![probe, since, until], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?,
            Self::Ping { node, task, .. } => c
                .prepare_cached(
                    "SELECT ts, latency FROM ping_record WHERE node_id=?1 AND ts>?3 AND ts<=?4 AND task_id=?2
                     ORDER BY ts",
                )?
                .query_map(params![node, task, since, until], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?,
        };
        Ok(rows)
    }

    /// The samples since `since` in buckets of `step` seconds.
    fn buckets(self, c: &Connection, since: i64, step: i64) -> Result<Vec<Bucket>> {
        let (sql, keys) = match self {
            Self::Link(probe) => ("link_record WHERE probe=?3", vec![probe]),
            Self::Ping { node, task, .. } => {
                ("ping_record WHERE node_id=?3 AND task_id=?4", vec![node, task])
            }
        };
        let mut stmt = c.prepare_cached(&format!(
            "SELECT ts/?2*?2, CAST(AVG(CASE WHEN latency>=0 THEN latency END) AS INTEGER),
                    SUM(latency<0)*100/COUNT(*), MIN(CASE WHEN latency>=0 THEN latency END), MAX(latency)
             FROM {sql} AND ts>=?1 GROUP BY ts/?2 ORDER BY 1"
        ))?;
        let rows = stmt
            .query_map(params_from_iter([since, step].into_iter().chain(keys)), |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })?
            .collect::<Result<_, _>>()?;
        Ok(rows)
    }
}

/// A full measurement window ends at the last sample in the current run.
/// Previous runs are kept for charts and baselines but do not set live status.
fn recent_samples(db: &Db, series: impl Into<Series>, now: i64, window: i64, after: i64) -> Result<Vec<i64>> {
    let series = series.into();
    let fresh_since = now - FILING_LAG - series.interval();
    let since = (fresh_since - window).max(after);
    let rows = series.samples(&db.conn(), since, now)?;
    let Some(&(newest, _)) = rows.last() else {
        return Ok(Vec::new());
    };
    if newest < fresh_since {
        return Ok(Vec::new());
    }
    Ok(rows.into_iter().filter(|&(ts, _)| ts > newest - window).map(|(_, latency)| latency).collect())
}

/// The hop's own normal, from its hourly averages over the kept week.
fn baseline(db: &Db, series: Series, now: i64) -> Result<Option<latency::Baseline>> {
    let hours = series.buckets(&db.conn(), now - KEEP, 3_600)?;
    let answered: Vec<(i64, i64)> = hours.iter().filter_map(|&(ts, l, ..)| Some((ts, l?))).collect();
    let lossy = latency::median(hours.iter().map(|&(_, _, loss, ..)| loss).collect())
        .is_some_and(|l| l > latency::LOSSY);
    Ok(latency::Baseline::from(&answered).map(|mut b| {
        b.lossy = lossy;
        b
    }))
}

fn status(db: &Db, series: impl Into<Series>, baseline: Option<i64>, now: i64) -> Result<Status> {
    let series = series.into();
    // A monitor read every few minutes still needs a few readings before it is judged.
    let window = WINDOW.max(series.interval() * 5);
    let recent = recent_samples(db, series, now, window, i64::MIN)?;
    let Some(&last) = recent.last() else {
        return Ok(Status { state: "unknown", ..Default::default() });
    };
    let answered: Vec<i64> = recent.iter().copied().filter(|&l| l >= 0).collect();
    let loss = (recent.len() - answered.len()) * 100 / recent.len();
    let median = latency::median(answered);
    let state = if loss >= 50 {
        "down"
    } else if baseline.zip(median).is_some_and(|(b, m)| m > latency::threshold(b)) {
        "high"
    } else {
        "ok"
    };
    Ok(Status { last: Some(last), latency: median, loss: Some(loss), baseline, state })
}

// ---- alerts ----

#[derive(Serialize, Deserialize, Default, PartialEq)]
struct Alerted {
    /// Per probe, the baseline frozen when announced.
    alerted: BTreeMap<i64, i64>,
    /// Per probe, when it last recovered.
    recovered: BTreeMap<i64, i64>,
}

/// Baselines per probe, recomputed once an hour, like `latency::Watch`. Held
/// in `App`, so that the page and the alerts share one computation: each reads
/// a week of samples.
#[derive(Default)]
pub struct Watch {
    minute: i64,
    hour: i64,
    pruned: i64,
    baselines: HashMap<Series, Option<latency::Baseline>>,
}

impl Watch {
    fn learned(
        &mut self,
        db: &Db,
        series: impl Into<Series>,
        now: i64,
    ) -> Result<Option<&latency::Baseline>> {
        let series = series.into();
        if now / 3_600 != self.hour {
            self.hour = now / 3_600;
            self.baselines.clear();
        }
        // A hop still short of history is read again on the next pass rather
        // than waiting out the hour; its samples are few, so the read is cheap.
        if !self.baselines.get(&series).is_some_and(Option::is_some) {
            self.baselines.insert(series, baseline(db, series, now)?);
        }
        Ok(self.baselines[&series].as_ref())
    }
}

fn hop_name(graph: &Graph, e: &GraphEdge, measured_by: &HashMap<i64, String>) -> String {
    let name =
        |key: &str| graph.nodes.iter().find(|n| n.key == key).map_or(key, |n| n.name.as_str()).to_owned();
    let from = name(&e.from);
    let to = name(&e.to);
    if e.from == format!("n:{}", e.measurer) {
        format!("{from} → {to}:{}", e.port)
    } else {
        let source = measured_by.get(&e.measurer).cloned().unwrap_or_else(|| format!("节点 #{}", e.measurer));
        format!("{source} → {to}:{}（代测 {from} → {to}）", e.port)
    }
}

fn note(event: &'static str, mark: &str, what: &str, lines: Vec<(String, String)>) -> Option<Note> {
    let (title, message) = match lines.as_slice() {
        [] => return None,
        [(hop, detail)] => (format!("{mark} 链路{what} {hop}"), detail.clone()),
        _ => (
            format!("{mark} {} 段链路{what}", lines.len()),
            lines.iter().map(|(hop, detail)| format!("{hop} · {detail}")).collect::<Vec<_>>().join("\n"),
        ),
    };
    let node = lines.iter().map(|(hop, _)| hop.as_str()).collect::<Vec<_>>().join(", ");
    Some(Note { event, node, title, message, ..Default::default() })
}

/// Once a minute from the notification sweep: keeps the probes in line with the
/// rules, prunes, and judges every hop whose measuring node is online. `armed`
/// is whether any channel is configured; without one nothing is recorded as
/// announced.
pub fn tick(app: &App, online: &HashSet<i64>, armed: bool, now: i64) -> Result<Vec<Note>> {
    let mut watch = app.links.lock().unwrap_or_else(|e| e.into_inner());
    if now / 60 == watch.minute {
        return Ok(Vec::new());
    }
    watch.minute = now / 60;
    let (graph, _) = build(app, None)?;
    if now / 3_600 != watch.pruned {
        watch.pruned = now / 3_600;
        prune(&app.db, now)?;
    }
    let stored = app.db.lookup(ALERTED)?;
    let mut state: Alerted = stored.as_deref().and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default();
    let before = serde_json::to_string(&state)?;
    let silenced = app.db.get(NOTIFY).as_deref() == Some("off");
    if !state.alerted.is_empty() || !state.recovered.is_empty() {
        let existing: HashSet<i64> = {
            let c = app.db.conn();
            let mut stmt = c.prepare("SELECT id FROM link_probe")?;
            let rows = stmt.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
            rows
        };
        state.alerted.retain(|p, _| !silenced && existing.contains(p));
        state.recovered.retain(|p, &mut at| existing.contains(p) && now - at < FLAP_WINDOW);
    }
    let mut hops: BTreeMap<i64, BTreeSet<String>> = BTreeMap::new();
    if !silenced && armed {
        let judged = graph
            .edges
            .iter()
            .filter(|e| !e.probe_paused && online.contains(&e.measurer))
            .filter_map(|e| e.probe.map(|probe| (probe, e)));
        let measured_by = if judged.clone().any(|(_, e)| e.from != format!("n:{}", e.measurer)) {
            app.db.nodes()?.into_iter().map(|n| (n.id, n.name)).collect()
        } else {
            HashMap::new()
        };
        for (probe, e) in judged {
            hops.entry(probe).or_default().insert(hop_name(&graph, e, &measured_by));
        }
    }
    let (mut bad, mut good) = (Vec::new(), Vec::new());
    for (probe, names) in hops {
        let frozen = state.alerted.get(&probe).copied();
        let learned = watch.learned(&app.db, probe, now)?;
        if frozen.is_none() && learned.is_some_and(|b| b.lossy) {
            continue;
        }
        let base = frozen.or_else(|| learned.map(|b| b.at(now))).unwrap_or(NO_BASELINE);
        let window = if frozen.is_some() {
            latency::RECOVERY_WINDOW.max(WINDOW)
        } else if state.recovered.contains_key(&probe) {
            WINDOW * 3
        } else {
            WINDOW
        };
        let from = if frozen.is_none() {
            state.recovered.get(&probe).copied().unwrap_or(i64::MIN)
        } else {
            i64::MIN
        };
        let recent = recent_samples(&app.db, probe, now, window, from)?;
        if recent.len() < latency::MIN_SAMPLES.max((window / INTERVAL) as usize * 3 / 4) {
            continue;
        }
        let (verdict, w) = latency::judge(&recent, base, frozen.is_some());
        let shown = w.median.map_or_else(|| "不通".to_owned(), |m| format!("{m} ms"));
        let usual = if base == NO_BASELINE { String::new() } else { format!("（平时 {base} ms）") };
        let hop = names.into_iter().collect::<Vec<_>>().join("、");
        match verdict {
            Verdict::Bad => {
                state.alerted.insert(probe, base);
                bad.push((hop, format!("{shown}{usual}，丢包 {}%", w.loss())));
            }
            Verdict::Good => {
                state.alerted.remove(&probe);
                state.recovered.insert(probe, now);
                good.push((hop, format!("{shown}，丢包 {}%", w.loss())));
            }
            Verdict::Unchanged => {}
        }
    }
    let after = serde_json::to_string(&state)?;
    if after != before {
        if let Err(e) = app.db.set(ALERTED, &after) {
            warn!("saving the link alerts announced failed: {e:#}");
            return Ok(Vec::new());
        }
    }
    Ok([note("link", "🔴", "异常", bad), note("link_recovered", "🟢", "恢复", good)]
        .into_iter()
        .flatten()
        .collect())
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

pub async fn save_layout(_: Admin, State(app): State<Shared>, Json(input): Json<Layout>) -> Response {
    let result = tokio::task::block_in_place(|| build(&app, Some(input)).and_then(|built| view(&app, built)));
    match result {
        Ok(v) => Json(v).into_response(),
        Err(e) if e.is::<LayoutChanged>() => answer(StatusCode::CONFLICT, e.to_string()),
        Err(e) => fail(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        Managed::parse(
            &json!({
                "resources": services.iter().map(|(p, h)| json!({"port": p, "public_port": p, "name": p.to_string(), "host": h})).collect::<Vec<_>>(),
                "runtime": services.iter().map(|(p, _)| (p.to_string(), json!("active"))).collect::<serde_json::Map<_, _>>(),
                "modules": {"fw": {"resources": forwards.iter().map(|(p, h, t)| json!({"port": p, "name": format!("fw{p}"), "target_host": h, "target_port": t})).collect::<Vec<_>>()}}
            }),
            true,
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
        let hops: Vec<_> =
            g.edges.iter().map(|e| (e.from.as_str(), e.to.as_str(), e.service, e.issue)).collect();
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
                &[
                    (100, "localhost", 200),
                    (200, "::1", 300),
                    (300, "2001:DB8::2", 400),
                    (400, "8.8.8.8", 443),
                ],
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
            .filter_map(|e| {
                e.ping.map(|p| (e.key.as_str(), e.from.as_str(), e.to.as_str(), e.measurer, p.task))
            })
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
        for (ts, latency) in [(now - 1_200, 40), (now - 900, 41), (now - 600, -1), (now - 300, 42), (now, 43)]
        {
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
        assert_eq!(
            &answers[..3],
            &[("n:2", Some("Snell")), ("h:8.8.8.8", None), ("n:2", Some("realm 转发"))]
        );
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
        assert!(
            hop(1, 1).validate(&HashSet::from([1, 2]), &runs).is_err(),
            "the measurer must run the monitor"
        );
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
                c.execute("INSERT INTO ping_node (task_id, node_id) VALUES (?1, ?2)", params![task, id])
                    .unwrap();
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
        let live = status(&app.db, probe, Some(10), 1000).unwrap();
        assert_eq!((live.state, live.last, live.latency, live.loss), ("ok", Some(23), Some(42), Some(33)));
        assert_eq!(status(&app.db, probe, None, 1001).unwrap().state, "unknown");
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
        let lost: Vec<_> = (0..9).map(|i| (-probe, now - i * INTERVAL, -1)).collect();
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

        let enough: Vec<_> = (1..=7).map(|i| (-probe, last + i * INTERVAL, 12)).collect();
        record(&app.db, measurer, generation, &enough).unwrap();
        let notes = tick(&app, &online, true, enough.last().unwrap().1).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].event, "link_recovered");
        assert!(notes[0].title.contains("实际测量点 → 落地:443（代测 逻辑入口 → 落地）"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn restored_realm_history_waits_for_the_component_to_confirm_its_rules() {
        struct Scratch(std::path::PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let dir = Scratch(std::env::temp_dir().join(crate::auth::random_token()));
        std::fs::create_dir(&dir.0).unwrap();
        let db = Db::open(dir.0.join("hub.db").to_str().unwrap()).unwrap();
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
            headers
                .insert(axum::http::header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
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
}
