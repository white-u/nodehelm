//! Path history follows the observed AS sequence. Alerts follow the confirmed
//! tier, so changes of transit alone cannot keep a lower tier from counting.

use anyhow::Result;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

use super::lines::{rates_line, View, STAGE_NETWORK};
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

#[derive(Serialize, Deserialize, Clone)]
struct Sample {
    signature: String,
    summary: Summary,
    asns: Vec<Option<u32>>,
    ts: i64,
}

#[derive(Serialize, Deserialize)]
struct Candidate {
    key: String,
    first: i64,
    last: i64,
    count: u8,
}

impl Candidate {
    fn advance(
        pending: &mut Option<Self>,
        key: &str,
        ts: i64,
        max_gap: i64,
        changed: Option<i64>,
    ) -> Option<i64> {
        match pending {
            Some(p) if p.key == key && ts - p.last <= max_gap => {
                p.last = ts;
                p.count += 1;
            }
            _ => *pending = Some(Self { key: key.into(), first: ts, last: ts, count: 1 }),
        }
        let needed = if changed.is_some_and(|at| ts - at < 3_600) { 3 } else { 2 };
        if pending.as_ref().is_some_and(|p| p.count >= needed) {
            return pending.take().map(|p| p.first);
        }
        None
    }
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    last: Option<i64>,
    path: Option<Sample>,
    path_pending: Option<Candidate>,
    path_changed: Option<i64>,
    rating: Option<Sample>,
    rating_pending: Option<Candidate>,
    rating_changed: Option<i64>,
}

/// Losing sight of a backbone can appear to improve or degrade the tier, even
/// when the endpoint answered.
fn missing_evidence(before: &Sample, after: &Sample, reached: bool) -> bool {
    let old = &before.asns;
    let new = &after.asns;
    if kind(&before.summary, &after.summary) == "change" {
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
    fn rate(&mut self, sample: &Sample, max_gap: i64) -> Option<Change> {
        let rank = sample.summary.rank()?;
        let Some(before) = self.rating.as_ref().filter(|held| sample.ts - held.ts <= super::KEEP) else {
            self.rating = Some(sample.clone());
            self.rating_pending = None;
            return None;
        };
        let result = kind(&before.summary, &sample.summary);
        if result == "change" {
            self.rating = Some(sample.clone());
            self.rating_pending = None;
            return None;
        }
        let key = format!("{}:{rank}", sample.summary.carrier);
        Candidate::advance(&mut self.rating_pending, &key, sample.ts, max_gap, self.rating_changed)?;
        let change = Change { kind: result, before: before.summary.clone(), after: sample.summary.clone() };
        self.rating = Some(sample.clone());
        self.rating_changed = Some(sample.ts);
        Some(change)
    }

    fn path(&mut self, sample: &Sample, max_gap: i64) -> Option<(i64, Change)> {
        let Some(before) = self.path.as_ref() else {
            self.path = Some(sample.clone());
            return None;
        };
        if before.signature == sample.signature {
            self.path = Some(sample.clone());
            self.path_pending = None;
            return None;
        }
        let first = Candidate::advance(
            &mut self.path_pending,
            &sample.signature,
            sample.ts,
            max_gap,
            self.path_changed,
        )?;
        let change = Change { kind: "change", before: before.summary.clone(), after: sample.summary.clone() };
        self.path = Some(sample.clone());
        self.path_changed = Some(sample.ts);
        Some((first, change))
    }

    fn observe(&mut self, sample: &Sample, max_gap: i64, reached: bool) -> Option<(i64, Change)> {
        if self.last.is_some_and(|last| sample.ts <= last) {
            return None;
        }
        self.last = Some(sample.ts);
        if self.path.as_ref().is_some_and(|p| {
            sample.signature != p.signature && incomplete(&sample.signature, reached, &p.signature)
        }) || self
            .path_pending
            .as_ref()
            .is_some_and(|p| sample.signature != p.key && incomplete(&sample.signature, reached, &p.key))
            || self
                .rating
                .as_ref()
                .is_some_and(|p| sample.ts - p.ts <= super::KEEP && missing_evidence(p, sample, reached))
        {
            return None;
        }
        if let Some(change) = self.rate(sample, max_gap) {
            self.path = Some(sample.clone());
            self.path_pending = None;
            self.path_changed = Some(sample.ts);
            // The trace that confirms the new tier may have a different transit
            // from the first one. Link to the trace described in the alert.
            return Some((sample.ts, change));
        }
        self.path(sample, max_gap)
    }
}

/// Judges one filed trace; returns the change it completes, if any.
pub fn observe(
    tx: &Transaction,
    (node, task, revision): (i64, i64, i64),
    ts: i64,
    interval: i64,
    signature: &str,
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
    // Baselines created by the previous classifier are not comparable to this
    // classifier. Their historical traces and changes are still available.
    let mut state: State =
        saved.filter(|s| !s.is_empty()).map_or_else(|| Ok(State::default()), |s| serde_json::from_str(&s))?;
    let sample = Sample {
        signature: signature.into(),
        summary: Summary::of(view),
        asns: view.evidence_asns.clone(),
        ts,
    };
    // Tolerate one missed scheduled reading plus dispatch jitter, but do not
    // carry pending confirmation through a long outage.
    let change = state.observe(&sample, interval * 2 + 60, reached);
    let (current, summary) = match &state.path {
        Some(path) => (path.signature.as_str(), serde_json::to_string(&path.summary)?),
        None => ("", "{}".into()),
    };
    tx.execute(
        "INSERT INTO route_state (node_id,task_id,current,summary,observations)
         VALUES (?1,?2,?3,?4,?5) ON CONFLICT(node_id,task_id) DO UPDATE SET
         current=excluded.current, summary=excluded.summary, observations=excluded.observations,
         pending='', pending_summary='', pending_count=0, pending_ts=0, changed=?6",
        params![
            node,
            task,
            current,
            summary,
            serde_json::to_string(&state)?,
            state.path_changed.unwrap_or(0)
        ],
    )?;
    if let Some((at, change)) = change {
        tx.execute(
            "INSERT OR REPLACE INTO route_change (node_id,task_id,ts,kind,before,after,revision)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                node,
                task,
                at,
                change.kind,
                serde_json::to_string(&change.before)?,
                serde_json::to_string(&change.after)?,
                revision
            ],
        )?;
        return Ok(Some(change));
    }
    Ok(None)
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

    fn sample(ts: i64, signature: &str, carrier: &str, level: &str, asns: &[Option<u32>]) -> Sample {
        Sample {
            signature: signature.into(),
            summary: Summary { level: level.into(), carrier: carrier.into(), ..Summary::default() },
            asns: asns.into(),
            ts,
        }
    }

    #[test]
    fn silent_backbones_cannot_confirm_either_direction_of_rating_change() {
        let mut state = State::default();
        let held = sample(100, "1>4134>4809#CN2 GT", "电信", "opt", &[Some(1), Some(4134), Some(4809)]);
        assert!(state.observe(&held, 3_660, true).is_none());
        for ts in [1_900, 3_700] {
            let missing = sample(ts, "1>4134#163", "电信", "plain", &[Some(1), Some(4134), None]);
            assert!(state.observe(&missing, 3_660, true).is_none());
            let apparent_recovery =
                sample(ts + 100, "1>4809#CN2 GIA", "电信", "premium", &[Some(1), None, Some(4809)]);
            assert!(state.observe(&apparent_recovery, 3_660, true).is_none());
        }
    }

    #[test]
    fn an_unrelated_gap_and_alternating_transit_do_not_hide_a_real_downgrade() {
        let mut state = State::default();
        let held = sample(
            100,
            "10099>9929>4837#9929",
            "联通",
            "premium",
            &[None, Some(10099), Some(9929), Some(4837)],
        );
        assert!(state.observe(&held, 3_660, true).is_none());
        let missing =
            sample(1_900, "10099>4837#4837", "联通", "plain", &[None, Some(10099), None, Some(4837)]);
        assert!(state.observe(&missing, 3_660, true).is_none());
        let first =
            sample(3_700, "2>10099>4837#4837", "联通", "plain", &[None, Some(2), Some(10099), Some(4837)]);
        let second =
            sample(5_500, "3>10099>4837#4837", "联通", "plain", &[None, Some(3), Some(10099), Some(4837)]);
        assert!(state.observe(&first, 3_660, true).is_none());
        let (at, change) = state.observe(&second, 3_660, true).unwrap();
        assert_eq!((at, change.kind), (5_500, "down"));
    }

    #[test]
    fn a_hidden_backbone_can_make_the_entry_carrier_appear_to_change() {
        let held =
            sample(100, "10099>9929>4134#9929", "联通", "premium", &[Some(10099), Some(9929), Some(4134)]);
        let lost = sample(1_900, "10099>4134#163", "电信", "plain", &[Some(10099), None, Some(4134)]);
        assert!(missing_evidence(&held, &lost, true));
        let held =
            sample(100, "10099>9929>4837#9929", "联通", "premium", &[Some(10099), Some(9929), Some(4837)]);
        let later_handoff = sample(
            1_900,
            "10099>4837>4134#4837",
            "联通",
            "plain",
            &[Some(10099), None, Some(4837), Some(4134)],
        );
        assert!(missing_evidence(&held, &later_handoff, true));
    }

    #[test]
    fn an_unknown_path_preserves_the_rating_and_expired_candidates_start_again() {
        let mut state = State::default();
        let held = sample(100, "1>4134>4809#CN2 GT", "电信", "opt", &[Some(1), Some(4134), Some(4809)]);
        state.observe(&held, 3_660, true);
        for ts in [1_900, 3_700] {
            let unrated = sample(ts, "1>2#", "", "", &[Some(1), Some(2)]);
            state.observe(&unrated, 3_660, true);
        }
        for ts in [5_500, 12_700] {
            let lower = sample(ts, "1>4134#163", "电信", "plain", &[Some(1), Some(4134)]);
            assert!(state.observe(&lower, 3_660, true).is_none());
        }
        let lower = sample(14_500, "1>4134#163", "电信", "plain", &[Some(1), Some(4134)]);
        assert_eq!(state.observe(&lower, 3_660, true).unwrap().1.kind, "down");
    }
}
