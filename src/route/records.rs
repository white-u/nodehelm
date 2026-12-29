//! Traces as the agents report them: checked, filed with the path they took,
//! judged by [`watch`](super::watch), and read back for the node page with
//! every hop named at read time.

use std::net::IpAddr;

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::lines::{classify, Probe, View};
use super::{asn, geo, watch, KEEP, MAX_HOPS, MAX_IPS, MAX_SENT};
use crate::db::Db;
use crate::App;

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

impl From<&IncomingHop> for Probe {
    fn from(h: &IncomingHop) -> Probe {
        Probe { ips: h.ips.clone(), sent: h.sent, recv: h.recv, best: h.best, avg: h.avg }
    }
}

fn tenths(v: Option<f64>) -> i64 {
    v.map_or(-1, |v| (v * 10.0).round() as i64)
}

fn from_tenths(v: i64) -> Option<f64> {
    (v >= 0).then_some(v as f64 / 10.0)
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

/// The node's name and the country its chain opens with, `None` when the node
/// is gone.
pub(super) fn node_facts(conn: &Connection, node: i64) -> Result<Option<(String, String)>> {
    Ok(conn
        .query_row(
            "SELECT name, CASE WHEN country_pin != '' THEN country_pin ELSE country END FROM node WHERE id=?1",
            [node],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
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
        let Some((node_name, country)) = node_facts(&conn, node)? else { return Ok(()) };
        let probes: Vec<Probe> = trace.hops.iter().map(Probe::from).collect();
        let view = classify(table.as_deref(), &probes, trace.reached, trace.address, &country);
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
               (node_id, task_id, ts, path, address, reached, stats, error)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                node,
                trace.task_id,
                ts,
                path,
                trace.address.map(|a| a.to_string()).unwrap_or_default(),
                trace.reached,
                stats,
                trace.error.as_deref().unwrap_or(""),
            ],
        )?;
        // Only a rated trace says anything about the rating.
        let change = match view.line {
            Some(_) if trace.error.is_none() => {
                watch::observe(&tx, (node, trace.task_id), ts, interval, trace.reached, &view)?
            }
            _ => None,
        };
        tx.commit()?;
        change.filter(|_| notify).map(|c| watch::note(&node_name, &task_name, &c))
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

#[derive(Serialize, Debug)]
pub struct RecordView {
    pub ts: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub address: String,
    pub reached: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ip2region: bool,
    #[serde(flatten)]
    pub view: View,
}

pub(super) fn read_record(
    conn: &Connection,
    node: i64,
    task: i64,
    ts: Option<i64>,
    country: &str,
) -> Result<Option<RecordView>> {
    let row: Option<(i64, String, bool, String, String, String)> = conn
        .query_row(
            "SELECT r.ts, r.address, r.reached, r.stats, r.error, p.hops
             FROM route_record r JOIN route_path p ON p.id = r.path
             WHERE r.node_id=?1 AND r.task_id=?2 AND (?3 IS NULL OR r.ts=?3)
             ORDER BY r.ts DESC LIMIT 1",
            params![node, task, ts],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    let Some((ts, address, reached, stats, error, hops)) = row else { return Ok(None) };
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
    let ip2region = geo::locate(&mut view, target, country, table.as_deref());
    Ok(Some(RecordView { ts, address, reached, error, ip2region, view }))
}

#[derive(Serialize, Debug)]
pub(super) struct ChangeView {
    ts: i64,
    kind: String,
    before: serde_json::Value,
    after: serde_json::Value,
    /// When the next change replaced this path, absent while it holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    until: Option<i64>,
}

pub(super) fn changes(conn: &Connection, node: i64, task: i64) -> Result<Vec<ChangeView>> {
    let mut stmt = conn.prepare(
        "SELECT c.ts, c.kind, c.before, c.after FROM route_change c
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
