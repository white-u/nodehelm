//! The topology as drawn: chains derived from the realm rules in management
//! snapshots, the layout's manual hops and the latency monitors chosen as starts.

use std::collections::{BTreeSet, HashMap, HashSet};

use anyhow::Result;
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::Value;
use tracing::warn;

use super::{External, Layout};
use crate::{db::Node, management};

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
pub(super) struct Managed {
    fresh: bool,
    services: Vec<Service>,
    forwards: Vec<Forward>,
}

impl Managed {
    pub(super) fn parse(state: &Value, fresh: bool) -> Self {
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

    pub(super) fn matching_listeners(&self, host: &str, port: u16, local: bool) -> Vec<(&'static str, u16)> {
        let mut found = Vec::new();
        for service in &self.services {
            if service.port == port
                || (!local && service.host.eq_ignore_ascii_case(host) && service.client_port() == port)
            {
                found.push((service.module, service.port));
            }
        }
        for rule in &self.forwards {
            if rule.port == port {
                found.push(("fw", rule.port));
            }
        }
        found.sort_unstable();
        found.dedup();
        found
    }
}

pub(super) struct RealmSource {
    pub(super) node: i64,
    pub(super) listen: u16,
    pub(super) target: String,
    pub(super) target_host: String,
    pub(super) target_port: u16,
    pub(super) target_local: bool,
    pub(super) candidates: BTreeSet<i64>,
    pub(super) ambiguous: bool,
    pub(super) stale: Option<&'static str>,
}

type OwnerIndex = HashMap<String, Vec<(i64, Option<u16>, bool)>>;

/// Shared host alias ownership used by both the drawn topology and impact warnings.
fn owner_index(nodes: &[Node], managed: &HashMap<i64, Managed>) -> OwnerIndex {
    let mut index: OwnerIndex = HashMap::new();
    for n in nodes {
        let addresses = [(&n.ipv4, true), (&n.ipv6, true), (&n.ipv4_pin, true), (&n.ipv6_pin, true)]
            .into_iter()
            .chain([(&n.ip, false), (&n.ip_other, false)]);
        for (address, own) in addresses {
            if !address.is_empty() {
                index.entry(address.to_ascii_lowercase()).or_default().push((n.id, None, own));
            }
        }
        if let Some(state) = managed.get(&n.id) {
            for service in state.services.iter().filter(|service| !service.host.is_empty()) {
                index.entry(service.host.to_ascii_lowercase()).or_default().push((
                    n.id,
                    Some(service.client_port()),
                    true,
                ));
            }
        }
    }
    index
}

fn owner_candidates(index: &OwnerIndex, host: &str, port: u16) -> BTreeSet<i64> {
    let found: Vec<(i64, bool)> = index
        .get(host)
        .into_iter()
        .flatten()
        .filter(|&&(_, mapped, _)| mapped.is_none_or(|mapped| mapped == port))
        .map(|&(id, _, own)| (id, own))
        .collect();
    let sure = found.iter().any(|&(_, own)| own);
    found.into_iter().filter(|&(_, own)| own || !sure).map(|(id, _)| id).collect()
}

fn local_target(host: &str, node: &Node) -> bool {
    host == "localhost"
        || host == node.ipv4
        || host.eq_ignore_ascii_case(&node.ipv6)
        || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn stale_state(
    source: bool,
    candidates: impl IntoIterator<Item = i64>,
    pending: &HashSet<i64>,
    managed: &HashMap<i64, Managed>,
) -> Option<&'static str> {
    let target =
        candidates.into_iter().any(|id| pending.contains(&id) || managed.get(&id).is_some_and(|m| !m.fresh));
    match (source, target) {
        (true, true) => Some("both"),
        (true, false) => Some("source"),
        (false, true) => Some("target"),
        (false, false) => None,
    }
}

/// Realm source rules with candidate ownership from the topology's host alias rules.
/// Unlike a rendered edge, this retains ambiguous candidate ids for safety warnings.
pub(super) fn realm_sources(
    nodes: &[Node],
    managed: &HashMap<i64, Managed>,
    pending: &HashSet<i64>,
) -> Vec<RealmSource> {
    let index = owner_index(nodes, managed);
    let mut result = Vec::new();
    for node in nodes {
        let Some(state) = managed.get(&node.id) else { continue };
        for rule in &state.forwards {
            if rule.host.is_empty() || rule.target_port == 0 {
                continue;
            }
            let host = rule.host.to_ascii_lowercase();
            let local = local_target(&host, node);
            let candidates = if local {
                BTreeSet::from([node.id])
            } else {
                owner_candidates(&index, &host, rule.target_port)
            };
            let ambiguous = !local && candidates.len() > 1;
            result.push(RealmSource {
                node: node.id,
                listen: rule.port,
                target: target(&rule.host, rule.target_port),
                target_host: rule.host.clone(),
                target_port: rule.target_port,
                target_local: local,
                stale: stale_state(!state.fresh, candidates.iter().copied(), pending, managed),
                candidates,
                ambiguous,
            });
        }
    }
    result
}

pub(super) fn managed(c: &Connection) -> Result<(HashMap<i64, Managed>, HashSet<i64>)> {
    let mut stmt = c.prepare(
        "SELECT node, snapshot, last_seen > ?1 AND protocol = ?2 FROM managed_node WHERE credential!=''",
    )?;
    let mut pending = HashSet::new();
    let mut out = HashMap::new();
    let mut key = None;
    let rows = stmt.query_map(params![management::now() - 30, management::PROTOCOL], |r| {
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
            None => key.insert(management::key_on(c)?),
        };
        match management::open(bytes, node, &cipher) {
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
pub(super) struct GraphNode {
    pub(super) key: String,
    /// `node` (monitored), `external` (added by hand) or `target` (an address a
    /// rule forwards to that is neither).
    pub(super) kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) id: Option<i64>,
    pub(super) name: String,
    pub(super) address: String,
    pub(super) label: String,
    pub(super) country: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) online: Option<bool>,
    pub(super) managed: bool,
    services: Vec<ServiceView>,
}

#[derive(Serialize, Default, Clone)]
pub(super) struct Status {
    /// Newest sample, -1 for a handshake that failed.
    pub(super) last: Option<i64>,
    /// Median of the answered samples in the last [`WINDOW`].
    pub(super) latency: Option<i64>,
    pub(super) loss: Option<usize>,
    pub(super) baseline: Option<i64>,
    /// `ok`, `high`, `down` or `unknown`.
    pub(super) state: &'static str,
}

#[derive(Serialize, Default)]
pub(super) struct GraphEdge {
    pub(super) key: String,
    pub(super) auto: bool,
    pub(super) from: String,
    pub(super) to: String,
    /// The realm listening port at `from`, for derived hops.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) listen: Option<u16>,
    pub(super) port: u16,
    pub(super) name: String,
    pub(super) target: String,
    pub(super) measurer: i64,
    /// The measuring agent can be a third node outside the drawn topology.
    pub(super) measurer_online: bool,
    /// What answers at the target port, where the target is managed.
    pub(super) service: Option<&'static str>,
    pub(super) issue: Option<&'static str>,
    /// Which endpoint's management state needs a fresh report.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) management_stale: Option<&'static str>,
    pub(super) probe: Option<i64>,
    /// A configured hop can keep its history while waiting for a task slot.
    pub(super) probe_paused: bool,
    /// A first hop drawn from one of the panel's latency probes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) ping: Option<PingView>,
    #[serde(flatten)]
    pub(super) status: Status,
}

#[derive(Serialize, Clone, Copy)]
pub(super) struct PingView {
    pub(super) task: i64,
    pub(super) interval: i64,
    /// Drawn only because the layout links the start to this entry.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) linked: bool,
}

/// A latency monitor some entry runs, so it can be chosen as a start.
#[derive(Serialize)]
pub(super) struct StartOption {
    pub(super) id: i64,
    pub(super) name: String,
    /// The nodes running the monitor, any of which can measure a start hop.
    pub(super) nodes: Vec<i64>,
}

pub(super) struct Graph {
    pub(super) nodes: Vec<GraphNode>,
    pub(super) edges: Vec<GraphEdge>,
    /// Latency monitors that can start a chain, chosen or not.
    pub(super) candidates: Vec<StartOption>,
    /// Hops the layout leaves out, kept to be listed and restored.
    pub(super) ignored: Vec<GraphEdge>,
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
pub(super) struct LatencyProbe {
    pub(super) task: i64,
    pub(super) name: String,
    pub(super) target: String,
    pub(super) interval: i64,
    pub(super) nodes: Vec<i64>,
}

pub(super) fn latency_probes(c: &Connection) -> Result<Vec<LatencyProbe>> {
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
pub(super) fn add_starts(graph: &mut Graph, online: &HashSet<i64>, layout: &Layout, probes: &[LatencyProbe]) {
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

pub(super) fn derive(
    nodes: &[Node],
    managed: &HashMap<i64, Managed>,
    pending: &HashSet<i64>,
    online: &HashSet<i64>,
    layout: &Layout,
) -> Graph {
    let by_id: HashMap<i64, &Node> = nodes.iter().map(|n| (n.id, n)).collect();
    // Service aliases identify only their configured client port, unlike a node's own address.
    let index = owner_index(nodes, managed);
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
            let local = local_target(&host, n);
            let candidates = owner_candidates(&index, &host, f.target_port);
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
                management_stale: stale_state(!m.fresh, next, pending, managed),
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
            address.as_ref().is_some_and(|host| {
                owner_candidates(&index, &host.to_ascii_lowercase(), e.port) != BTreeSet::from([id])
            })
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
            management_stale: service.and_then(|_| stale_state(false, destination, pending, managed)),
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
