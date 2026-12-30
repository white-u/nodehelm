//! Whether the line into China changed rating. A new carrier and tier count
//! once they hold for two traces in a row (three within an hour of the last
//! change, and no gap past two intervals between them), whatever the transit
//! does meanwhile; the change is recorded and alerted as 降级 or 恢复. A trace
//! that lost sight of a rating backbone behind a silent hop neither confirms
//! nor interrupts, and an unrated trace changes nothing. The judgement state is
//! kept per node and task in `route_state`.

use anyhow::Result;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

use super::lines::{rates_line, tier_word, View};
use crate::notify::Note;

/// What a rated path is shown as in a change.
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
}

impl Summary {
    pub fn of(view: &View) -> Summary {
        Summary {
            carrier: view.line.as_ref().map_or_else(String::new, |l| l.carrier.to_owned()),
            level: view.line.as_ref().map_or_else(String::new, |l| l.tier.level.to_owned()),
            line: view.line.as_ref().map_or_else(String::new, |l| l.tier.name.to_owned()),
            via: view.via.clone(),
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
        format!("{}（{}）", self.line, tier_word(&self.level))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    /// `down` or `up`.
    pub kind: &'static str,
    pub before: Summary,
    pub after: Summary,
}

/// `down` or `up` when both are rated and the tier moved.
fn direction(before: &Summary, after: &Summary) -> Option<&'static str> {
    match (before.rank()?, after.rank()?) {
        (b, a) if a < b => Some("down"),
        (b, a) if a > b => Some("up"),
        _ => None,
    }
}

/// A rated trace, as far as judging needs it.
#[derive(Serialize, Deserialize, Clone)]
struct Sample {
    summary: Summary,
    asns: Vec<Option<u32>>,
    ts: i64,
}

/// A new carrier and tier awaiting confirmation.
#[derive(Serialize, Deserialize)]
struct Candidate {
    key: String,
    last: i64,
    count: u8,
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    last: Option<i64>,
    /// Renamed whenever the ratings are corrected, so a rating held under the old
    /// rules is dropped rather than reported as a change.
    settled: Option<Sample>,
    pending: Option<Candidate>,
    changed: Option<i64>,
}

/// Losing sight of a backbone can appear to improve or degrade the tier, even
/// when the endpoint answered.
fn missing_evidence(before: &Sample, after: &Sample, reached: bool) -> bool {
    let old = &before.asns;
    let new = &after.asns;
    if direction(&before.summary, &after.summary).is_none() {
        return false;
    }
    let retained = |asn: &Option<u32>| asn.is_some_and(|a| a != 0) && new.contains(asn);
    old.iter().enumerate().any(|(index, asn)| {
        if !asn.is_some_and(rates_line) || new.contains(asn) {
            return false;
        }
        let start = old[..index]
            .iter()
            .rev()
            .find(|asn| retained(asn))
            .and_then(|asn| new.iter().position(|hop| hop == asn))
            .map_or(0, |position| position + 1);
        let end = old[index + 1..]
            .iter()
            .find(|asn| retained(asn))
            .and_then(|asn| new[start..].iter().position(|hop| hop == asn))
            .map(|position| start + position);
        // A silent hop before the preceding shared network (for example a
        // gateway) cannot hide the lost backbone between the shared networks.
        new[start..end.unwrap_or(new.len())].contains(&None) || (end.is_none() && !reached)
    })
}

impl State {
    /// `max_gap` is the longest pause a candidate survives.
    fn observe(&mut self, sample: &Sample, max_gap: i64, reached: bool) -> Option<Change> {
        if self.last.is_some_and(|last| sample.ts <= last) {
            return None;
        }
        self.last = Some(sample.ts);
        let rank = sample.summary.rank()?;
        // A rating a week old says nothing about now: start again from this one.
        let Some(before) = self.settled.as_ref().filter(|held| sample.ts - held.ts <= super::KEEP) else {
            self.settled = Some(sample.clone());
            self.pending = None;
            return None;
        };
        if missing_evidence(before, sample, reached) {
            return None;
        }
        // A backbone the held trace had only a silent hop for was there all
        // along: the fuller trace replaces it, and nothing changed.
        let keeps_backbones =
            before.asns.iter().filter(|asn| asn.is_some_and(rates_line)).all(|asn| sample.asns.contains(asn));
        if keeps_backbones && missing_evidence(sample, before, true) {
            self.settled = Some(sample.clone());
            self.pending = None;
            return None;
        }
        let Some(kind) = direction(&before.summary, &sample.summary) else {
            self.settled = Some(sample.clone());
            self.pending = None;
            return None;
        };
        let key = format!("{}:{rank}", sample.summary.carrier);
        match &mut self.pending {
            Some(p) if p.key == key && sample.ts - p.last <= max_gap => {
                p.last = sample.ts;
                p.count += 1;
            }
            pending => *pending = Some(Candidate { key, last: sample.ts, count: 1 }),
        }
        let needed = if self.changed.is_some_and(|at| sample.ts - at < 3_600) { 3 } else { 2 };
        if self.pending.as_ref().is_none_or(|p| p.count < needed) {
            return None;
        }
        let change = Change { kind, before: before.summary.clone(), after: sample.summary.clone() };
        self.settled = Some(sample.clone());
        self.pending = None;
        self.changed = Some(sample.ts);
        Some(change)
    }
}

/// Judges one rated trace; returns the change it confirms, if any. Filed at
/// the confirming trace, which is the one the alert describes.
pub fn observe(
    tx: &Transaction,
    (node, task): (i64, i64),
    ts: i64,
    interval: i64,
    reached: bool,
    view: &View,
) -> Result<Option<Change>> {
    let saved: Option<String> = tx
        .query_row(
            "SELECT observations FROM route_state WHERE node_id=?1 AND task_id=?2",
            params![node, task],
            |r| r.get(0),
        )
        .optional()?;
    // State of another shape, from an earlier build, is started afresh.
    let mut state: State = saved.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let sample = Sample { summary: Summary::of(view), asns: view.evidence_asns.clone(), ts };
    // One missed trace plus dispatch jitter, but not a long outage.
    let change = state.observe(&sample, interval * 2 + 60, reached);
    tx.execute(
        "INSERT INTO route_state (node_id, task_id, observations) VALUES (?1,?2,?3)
         ON CONFLICT(node_id, task_id) DO UPDATE SET observations=excluded.observations",
        params![node, task, serde_json::to_string(&state)?],
    )?;
    if let Some(change) = &change {
        tx.execute(
            "INSERT OR REPLACE INTO route_change (node_id,task_id,ts,kind,before,after)
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                node,
                task,
                ts,
                change.kind,
                serde_json::to_string(&change.before)?,
                serde_json::to_string(&change.after)?,
            ],
        )?;
    }
    Ok(change)
}

/// The alert for a change of rating.
pub fn note(node: &str, task: &str, change: &Change) -> Note {
    let (event, mark, what) = match change.kind {
        "down" => ("route", "🟠", "路由降级"),
        _ => ("route_recovered", "🟢", "路由恢复"),
    };
    let mut message =
        format!("{task}：{}线路 {} → {}", change.after.carrier, change.before.rated(), change.after.rated());
    if !change.after.via.is_empty() {
        message.push_str(&format!(" · 经 {}", change.after.via));
    }
    Note {
        event,
        node: node.to_owned(),
        title: format!("{mark} {node} {what}"),
        message,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_follow_the_rating() {
        let s = |level: &str| Summary { level: level.into(), ..Default::default() };
        assert_eq!(direction(&s("opt"), &s("plain")), Some("down"));
        assert_eq!(direction(&s("plain"), &s("premium")), Some("up"));
        assert_eq!(direction(&s("opt"), &s("opt")), None);
        assert_eq!(direction(&s(""), &s("plain")), None);
    }

    fn sample(ts: i64, carrier: &str, level: &str, asns: &[Option<u32>]) -> Sample {
        Sample {
            summary: Summary { level: level.into(), carrier: carrier.into(), ..Summary::default() },
            asns: asns.into(),
            ts,
        }
    }

    #[test]
    fn silent_backbones_cannot_confirm_either_direction_of_rating_change() {
        let mut state = State::default();
        let held = sample(100, "电信", "opt", &[Some(1), Some(4134), Some(4809)]);
        assert!(state.observe(&held, 3_660, true).is_none());
        for ts in [1_900, 3_700] {
            let missing = sample(ts, "电信", "plain", &[Some(1), Some(4134), None]);
            assert!(state.observe(&missing, 3_660, true).is_none());
            let apparent_recovery = sample(ts + 100, "电信", "premium", &[Some(1), None, Some(4809)]);
            assert!(state.observe(&apparent_recovery, 3_660, true).is_none());
        }
    }

    #[test]
    fn a_baseline_that_missed_a_backbone_is_filled_in_without_a_change() {
        let mut state = State::default();
        let gap = sample(100, "移动", "plain", &[Some(0), None, Some(9808)]);
        assert!(state.observe(&gap, 3_660, true).is_none());
        for ts in [1_900, 3_700, 5_500] {
            let full = sample(ts, "移动", "premium", &[Some(0), Some(58807), Some(9808)]);
            assert!(state.observe(&full, 3_660, true).is_none());
        }
        // Held at the fuller rating, so losing it for real still counts.
        for (ts, changed) in [(7_300, false), (9_100, true)] {
            let lower = sample(ts, "移动", "plain", &[Some(0), Some(3356), Some(9808)]);
            assert_eq!(state.observe(&lower, 3_660, true).is_some(), changed);
        }
    }

    #[test]
    fn an_unrelated_gap_and_alternating_transit_do_not_hide_a_real_downgrade() {
        let mut state = State::default();
        let held = sample(100, "联通", "premium", &[None, Some(10099), Some(9929), Some(4837)]);
        assert!(state.observe(&held, 3_660, true).is_none());
        let missing = sample(1_900, "联通", "plain", &[None, Some(10099), None, Some(4837)]);
        assert!(state.observe(&missing, 3_660, true).is_none());
        let first = sample(3_700, "联通", "plain", &[None, Some(2), Some(10099), Some(4837)]);
        let second = sample(5_500, "联通", "plain", &[None, Some(3), Some(10099), Some(4837)]);
        assert!(state.observe(&first, 3_660, true).is_none());
        assert_eq!(state.observe(&second, 3_660, true).unwrap().kind, "down");
    }

    #[test]
    fn a_hidden_backbone_can_make_the_entry_carrier_appear_to_change() {
        let held = sample(100, "联通", "premium", &[Some(10099), Some(9929), Some(4134)]);
        let lost = sample(1_900, "电信", "plain", &[Some(10099), None, Some(4134)]);
        assert!(missing_evidence(&held, &lost, true));
        let held = sample(100, "联通", "premium", &[Some(10099), Some(9929), Some(4837)]);
        let later_handoff = sample(1_900, "联通", "plain", &[Some(10099), None, Some(4837), Some(4134)]);
        assert!(missing_evidence(&held, &later_handoff, true));
    }

    #[test]
    fn an_unknown_path_preserves_the_rating_and_expired_candidates_start_again() {
        let mut state = State::default();
        let held = sample(100, "电信", "opt", &[Some(1), Some(4134), Some(4809)]);
        state.observe(&held, 3_660, true);
        for ts in [1_900, 3_700] {
            let unrated = sample(ts, "", "", &[Some(1), Some(2)]);
            state.observe(&unrated, 3_660, true);
        }
        for ts in [5_500, 12_700] {
            let lower = sample(ts, "电信", "plain", &[Some(1), Some(4134)]);
            assert!(state.observe(&lower, 3_660, true).is_none());
        }
        let lower = sample(14_500, "电信", "plain", &[Some(1), Some(4134)]);
        assert_eq!(state.observe(&lower, 3_660, true).unwrap().kind, "down");
    }
}
