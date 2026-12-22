//! Hop probes and their judgement: `link_probe` kept in line with the graph,
//! results filed, live status against each hop's baseline, and link alerts.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use anyhow::Result;
use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tracing::warn;

use super::{
    build,
    graph::{Graph, GraphEdge, Status},
    ALERTED, FILING_LAG, FLAP_WINDOW, INTERVAL, KEEP, NOTIFY, NO_BASELINE, WINDOW,
};
use crate::{
    db::Db,
    latency::{self, Verdict},
    notify::Note,
    App,
};

// ---- probes ----

/// Brings `link_probe` in line with the graph, one probe per measuring node and
/// target, and fills in each hop's probe. A node's own probes come first in the
/// agent's 64. A configured probe outside the available slots keeps its history.
pub(super) fn sync(c: &Connection, graph: &mut Graph, pending: &HashSet<i64>) -> Result<BTreeSet<i64>> {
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
pub(super) enum Series {
    Link(i64),
    Ping { node: i64, task: i64, interval: i64 },
}

impl From<i64> for Series {
    fn from(probe: i64) -> Self {
        Self::Link(probe)
    }
}

impl Series {
    pub(super) fn of(e: &GraphEdge) -> Option<Self> {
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
    pub(super) fn buckets(self, c: &Connection, since: i64, step: i64) -> Result<Vec<Bucket>> {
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

pub(super) fn status(db: &Db, series: impl Into<Series>, baseline: Option<i64>, now: i64) -> Result<Status> {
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
    /// Per probe, when its destination node was last seen offline.
    covered: HashMap<i64, i64>,
}

impl Watch {
    pub(super) fn learned(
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
/// rules, prunes, and judges every hop whose measuring node is online. A hop into
/// a node with an offline alert of its own is left to that alert while the node is
/// offline, and is judged afterwards on samples since its return. `armed`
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
        let nodes = app.db.nodes()?;
        let offline: HashSet<String> = nodes
            .iter()
            .filter(|n| n.notify && n.last_seen > 0 && !online.contains(&n.id))
            .map(|n| format!("n:{}", n.id))
            .collect();
        let measured_by: HashMap<i64, String> = nodes.into_iter().map(|n| (n.id, n.name)).collect();
        let judged = graph
            .edges
            .iter()
            .filter(|e| !e.probe_paused && online.contains(&e.measurer))
            .filter_map(|e| e.probe.map(|probe| (probe, e)));
        watch.covered.retain(|_, &mut at| now - at < FLAP_WINDOW);
        for (probe, e) in judged {
            if offline.contains(&e.to) {
                watch.covered.insert(probe, now);
                continue;
            }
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
            let since = |at: Option<&i64>| at.copied().unwrap_or(i64::MIN);
            since(state.recovered.get(&probe)).max(since(watch.covered.get(&probe)))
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
