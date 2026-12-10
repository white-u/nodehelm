//! Whether a route changed. One trace is not enough: load balancers send
//! probes down different paths, and a trace that stops short looks like a
//! shorter path. A new path is accepted once it holds for two traces in a row,
//! three within an hour of the last change, and a trace that stopped short
//! along the current or the new path is taken as incomplete, neither confirming
//! nor interrupting.

use anyhow::Result;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

use super::lines::{View, STAGE_NETWORK};
use crate::notify::Note;

/// What a path is shown as in a change: its line, the networks it crosses,
/// and outside China the network it ends in.
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq)]
pub struct Summary {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub carrier: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub level: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub line: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub via: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub network: String,
}

impl Summary {
    pub fn of(view: &View) -> Summary {
        Summary {
            carrier: view.line.as_ref().map_or_else(String::new, |l| l.carrier.to_owned()),
            level: view.line.as_ref().map_or_else(String::new, |l| l.tier.level.to_owned()),
            line: view.line.as_ref().map_or_else(String::new, |l| l.tier.name.to_owned()),
            via: view.via.clone(),
            network: view
                .chain
                .iter()
                .find(|s| s.stage == STAGE_NETWORK)
                .map_or_else(String::new, |s| s.label.clone()),
        }
    }

    fn rank(&self) -> Option<u8> {
        match self.level.as_str() {
            "premium" => Some(3),
            "opt" => Some(2),
            "plain" => Some(1),
            _ => None,
        }
    }

    /// `CN2 GT（优化）`.
    fn rated(&self) -> String {
        let word = match self.level.as_str() {
            "premium" => "精品",
            "opt" => "优化",
            _ => "普通",
        };
        format!("{}（{word}）", self.line)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    /// `down`, `up` or `change`.
    pub kind: &'static str,
    pub before: Summary,
    pub after: Summary,
}

fn kind(before: &Summary, after: &Summary) -> &'static str {
    match (before.rank(), after.rank()) {
        (Some(b), Some(a)) if a < b => "down",
        (Some(b), Some(a)) if a > b => "up",
        _ => "change",
    }
}

fn networks(signature: &str) -> Vec<&str> {
    signature.split('#').next().unwrap_or("").split('>').filter(|s| !s.is_empty()).collect()
}

/// A trace that stopped somewhere along `current`.
fn incomplete(signature: &str, reached: bool, current: &str) -> bool {
    let (new, held) = (networks(signature), networks(current));
    !reached && new.len() <= held.len() && held.starts_with(&new)
}

/// Judges one filed trace; returns the change it completes, if any.
pub fn observe(
    tx: &Transaction,
    node: i64,
    task: i64,
    ts: i64,
    signature: &str,
    reached: bool,
    summary: &Summary,
) -> Result<Option<Change>> {
    let state: Option<(String, String, String, String, i64, i64, i64)> = tx
        .query_row(
            "SELECT current, summary, pending, pending_summary, pending_count, pending_ts, changed
             FROM route_state WHERE node_id=?1 AND task_id=?2",
            params![node, task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()?;
    let summary_text = serde_json::to_string(summary)?;
    let Some((current, held, pending, _, count, pending_ts, changed)) = state else {
        tx.execute(
            "INSERT INTO route_state (node_id, task_id, current, summary) VALUES (?1,?2,?3,?4)",
            params![node, task, signature, summary_text],
        )?;
        return Ok(None);
    };
    if signature == current {
        tx.execute(
            "UPDATE route_state SET summary=?3, pending='', pending_summary='', pending_count=0
             WHERE node_id=?1 AND task_id=?2",
            params![node, task, summary_text],
        )?;
        return Ok(None);
    }
    // Along either path, a short trace says nothing new.
    if incomplete(signature, reached, &current)
        || (signature != pending && !pending.is_empty() && incomplete(signature, reached, &pending))
    {
        return Ok(None);
    }
    let (count, pending_ts) = if signature == pending { (count + 1, pending_ts) } else { (1, ts) };
    let needed = if changed > 0 && ts - changed < 3_600 { 3 } else { 2 };
    if count < needed {
        tx.execute(
            "UPDATE route_state SET pending=?3, pending_summary=?4, pending_count=?5, pending_ts=?6
             WHERE node_id=?1 AND task_id=?2",
            params![node, task, signature, summary_text, count, pending_ts],
        )?;
        return Ok(None);
    }
    let before: Summary = serde_json::from_str(&held).unwrap_or_default();
    let change = Change { kind: kind(&before, summary), before, after: summary.clone() };
    tx.execute(
        "INSERT OR REPLACE INTO route_change (node_id, task_id, ts, kind, before, after) VALUES (?1,?2,?3,?4,?5,?6)",
        params![node, task, pending_ts, change.kind, held, summary_text],
    )?;
    tx.execute(
        "UPDATE route_state SET current=?3, summary=?4, pending='', pending_summary='', pending_count=0,
           pending_ts=0, changed=?5
         WHERE node_id=?1 AND task_id=?2",
        params![node, task, signature, summary_text, ts],
    )?;
    Ok(Some(change))
}

/// The alert for a change of rating; none for other changes.
pub fn note(node: &str, task: &str, change: &Change) -> Option<Note> {
    let (event, mark, what) = match change.kind {
        "down" => ("route", "🟠", "路由降级"),
        "up" => ("route_recovered", "🟢", "路由恢复"),
        _ => return None,
    };
    let mut message =
        format!("{task}：{}线路 {} → {}", change.after.carrier, change.before.rated(), change.after.rated());
    if !change.after.via.is_empty() {
        message.push_str(&format!(" · 经 {}", change.after.via));
    }
    Some(Note {
        event,
        node: node.to_owned(),
        title: format!("{mark} {node} {what}"),
        message,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_trace_stopping_along_the_path_is_incomplete() {
        assert!(incomplete("1>2#", false, "1>2>3#163"));
        assert!(incomplete("1>2>3#163", false, "1>2>3#163"));
        assert!(!incomplete("1>2#", true, "1>2>3#163"), "a reached target ends the path there");
        assert!(!incomplete("1>4#", false, "1>2>3#163"));
        assert!(!incomplete("1>2>3>5#", false, "1>2>3#163"));
    }

    #[test]
    fn kinds_follow_the_rating() {
        let s = |level: &str| Summary { level: level.into(), ..Default::default() };
        assert_eq!(kind(&s("opt"), &s("plain")), "down");
        assert_eq!(kind(&s("plain"), &s("premium")), "up");
        assert_eq!(kind(&s("opt"), &s("opt")), "change");
        assert_eq!(kind(&s(""), &s("plain")), "change");
    }
}
