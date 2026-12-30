//! What a trace means: each hop's network and role, the stages the path
//! passes through, and for a path into China, which line it takes and how
//! that line is rated. Everything a page shows is worded here, once.
//!
//! The ratings are the community's, not the carriers': CN2 GIA, 9929 and CMIN2
//! are premium; CN2 GT is optimised; 163, 4837, CMI and CMNET are ordinary.
//! CN2 counts as optimised where GIA and GT cannot be told apart: on the way to
//! another carrier's target, or before a silent hop. A detour is tagged and
//! does not change the rating. A line is only inferred from an overseas node to
//! a target registered in mainland China. It is the carrier of the first hop
//! registered there, rated by the backbone or international network that
//! carrier's portion of the path shows; without one the path has no rating. Networks come from the ASN table first and, for router addresses
//! it leaves out (CN2's 59.43/16 is announced by nobody), from [`PREFIXES`].

use std::net::IpAddr;

use serde::Serialize;

use super::asn::Table;
use crate::agent_ws::public;

/// One hop as stored: what answered and how.
#[derive(Debug, Clone, PartialEq)]
pub struct Probe {
    pub ips: Vec<IpAddr>,
    pub sent: u8,
    pub recv: u8,
    pub best: Option<f64>,
    pub avg: Option<f64>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Tier {
    /// `premium`, `opt` or `plain`.
    pub level: &'static str,
    pub name: &'static str,
}

/// A tier level as the pages word it.
pub(super) fn tier_word(level: &str) -> &'static str {
    match level {
        "premium" => "精品",
        "opt" => "优化",
        _ => "普通",
    }
}

/// The line of a path into China.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Line {
    /// 电信, 联通 or 移动.
    pub carrier: &'static str,
    #[serde(flatten)]
    pub tier: Tier,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Step {
    pub stage: u8,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warn: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub dim: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Hop {
    pub ttl: u8,
    pub ips: Vec<IpAddr>,
    pub sent: u8,
    pub recv: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avg: Option<f64>,
    pub stage: u8,
    /// gateway, origin, internal, silent, transit, domestic, network, unknown or
    /// target.
    pub kind: &'static str,
    pub title: String,
    pub sub: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub location: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warn: Option<String>,
    /// 电信, 联通 or 移动 when the hop is theirs.
    #[serde(skip)]
    pub carrier: Option<&'static str>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct View {
    pub chain: Vec<Step>,
    pub hops: Vec<Hop>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<Line>,
    /// The transit networks, as the chain names them.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub via: String,
    /// Where the path lands in the mainland, 上海, filled in by
    /// [`geo`](super::geo) when the routers tell.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub entry: String,
    /// Each hop's network, `Some(0)` for an internal hop or the target and
    /// `None` for a silent or unknown one: what `watch` checks for a backbone
    /// that went quiet rather than away.
    #[serde(skip)]
    pub evidence_asns: Vec<Option<u32>>,
}

/// The title of a public hop no table names.
pub const UNNAMED: &str = "—";

pub const STAGE_ORIGIN: u8 = 1;
pub const STAGE_TRANSIT: u8 = 2;
pub const STAGE_DOMESTIC: u8 = 3;
pub const STAGE_TARGET: u8 = 5;
pub const STAGE_NETWORK: u8 = 6;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Carrier {
    Telecom,
    Unicom,
    Mobile,
}

impl Carrier {
    fn word(self) -> &'static str {
        match self {
            Carrier::Telecom => "电信",
            Carrier::Unicom => "联通",
            Carrier::Mobile => "移动",
        }
    }
}

/// Router addresses the table gets wrong or leaves out, by prefix.
const PREFIXES: &[(&str, u8, u32)] = &[
    ("59.43.0.0", 16, 4809),      // CN2 backbone, unannounced
    ("202.97.0.0", 17, 4134),     // 163 backbone; the upper half includes China Unicom
    ("219.158.0.0", 16, 4837),    // China169 backbone
    ("218.105.0.0", 16, 9929),    // CUII (9929)
    ("210.14.160.0", 19, 9929),   // CUII routers, unannounced
    ("210.78.0.0", 17, 9929),     // CUII routers, unannounced
    ("223.118.0.0", 15, 58453),   // CMI
    ("223.120.0.0", 17, 58453),   // CMI
    ("223.120.128.0", 17, 58807), // CMIN2
    ("221.183.0.0", 16, 9808),    // CMNET backbone
    ("43.255.168.0", 22, 10099),  // CUG, unannounced
    ("162.255.48.0", 24, 10099),  // CUG, unannounced
    ("203.34.194.0", 24, 23764),  // CTG
    ("69.194.165.0", 24, 23764),  // from here on registered to CTG, unannounced
    ("69.194.166.0", 24, 23764),
    ("69.194.169.0", 24, 23764),
    ("183.91.32.0", 21, 23764),
    ("203.22.176.0", 21, 23764),
    ("203.144.98.0", 24, 23764),
    ("203.144.106.0", 24, 23764),
];

/// Whether this is a carrier's own router, which its registration often places
/// at head office rather than where it stands.
pub(super) fn carrier_router(ip: IpAddr) -> bool {
    by_prefix(ip).is_some()
}

fn by_prefix(ip: IpAddr) -> Option<u32> {
    let IpAddr::V4(v4) = ip else { return None };
    let n = u32::from(v4);
    PREFIXES.iter().find_map(|&(net, len, asn)| {
        let net = u32::from(net.parse::<std::net::Ipv4Addr>().ok()?);
        let mask = u32::MAX << (32 - len);
        (n & mask == net & mask).then_some(asn)
    })
}

/// Short names for networks whose registered descriptions say little to a
/// reader, and Chinese names for the Chinese carriers.
const NAMES: &[(u32, &str)] = &[
    (4134, "中国电信"),
    (4809, "电信 CN2"),
    (23764, "电信 CTG"),
    (4811, "上海电信"),
    (4812, "上海电信"),
    (4837, "中国联通"),
    (9929, "联通 9929"),
    (10099, "联通 10099"),
    (17621, "上海联通"),
    (17622, "广州联通"),
    (17623, "深圳联通"),
    (4808, "北京联通"),
    (9808, "中国移动"),
    (58453, "移动 CMI"),
    (58807, "移动 CMIN2"),
    (24400, "上海移动"),
    (56040, "广东移动"),
    (56041, "浙江移动"),
    (56046, "江苏移动"),
    (4766, "韩国 KT"),
    (3491, "PCCW"),
    (31713, "PCCW"),
    (2914, "NTT"),
    (6939, "HE"),
    (174, "Cogent"),
    (1299, "Arelion"),
    (3257, "GTT"),
    (3356, "Lumen"),
    (6453, "Tata"),
    (6461, "Zayo"),
    (6762, "Sparkle"),
    (9002, "RETN"),
    (4775, "Globe"),
    (4637, "Telstra"),
    (7473, "Singtel"),
    (9304, "HGC"),
    (9269, "HKBN"),
    (4760, "HKT"),
    (2516, "KDDI"),
    (2497, "IIJ"),
    (17676, "SoftBank"),
    (13335, "Cloudflare"),
    (15169, "Google"),
    (16509, "Amazon"),
    (8075, "Microsoft"),
    (37963, "阿里云"),
    (45102, "阿里云"),
    (24429, "阿里云"),
    (45090, "腾讯云"),
    (132203, "腾讯云"),
    (20473, "Vultr"),
    (14061, "DigitalOcean"),
    (24940, "Hetzner"),
    (16276, "OVH"),
    (44356, "Epsilon"),
];

/// Carriers' carriers: transit even as the first network seen.
const TIER1: &[u32] = &[174, 1299, 2914, 3257, 3356, 3491, 6453, 6461, 6762, 6939];

/// Networks whose routes into China are known to be congested.
const CONGESTED: &[u32] = &[174, 6939];

/// A carrier's backbone networks, its international ones, and the rest
/// (provincial) recognised by description.
fn carrier(asn: u32, description: &str) -> Option<Carrier> {
    match asn {
        4134 | 4809 | 23764 | 4811 | 4812 => return Some(Carrier::Telecom),
        4837 | 9929 | 10099 | 4808 | 17621 | 17622 | 17623 => return Some(Carrier::Unicom),
        9808 | 58453 | 58807 | 24400 | 56040 | 56041 | 56046 => return Some(Carrier::Mobile),
        _ => {}
    }
    let d = description.to_ascii_uppercase();
    if d.contains("CHINANET") || d.contains("CHINA TELECOM") || d.contains("CHINATELECOM") {
        Some(Carrier::Telecom)
    } else if d.contains("UNICOM") || d.contains("CNCGROUP") || d.contains("CHINA169") {
        Some(Carrier::Unicom)
    } else if d.contains("CMNET") || d.contains("CHINA MOBILE") || d.contains("CHINAMOBILE") {
        Some(Carrier::Mobile)
    } else {
        None
    }
}

/// Networks a carrier reaches the world through. They sit outside the
/// mainland, so they are transit on the way in, but still rate the line.
fn international(asn: u32) -> bool {
    matches!(asn, 23764 | 10099 | 58453 | 58807)
}

fn backbone(asn: u32) -> Option<&'static str> {
    match asn {
        4134 => Some("电信 163"),
        4809 => Some("电信 CN2"),
        4837 => Some("联通 4837"),
        9929 => Some("联通 9929"),
        9808 => Some("移动 CMNET"),
        _ => None,
    }
}

/// Networks whose presence decides a rating; see [`line_of`].
pub(super) fn rates_line(asn: u32) -> bool {
    backbone(asn).is_some() || matches!(asn, 58453 | 58807)
}

/// Assigns a tier only when a backbone or international network identifies it.
/// `to_telecom` is whether the target is China Telecom's own.
fn line_of(carrier: Carrier, asns: &[Option<u32>], probes: &[Probe], to_telecom: bool) -> Option<Line> {
    let has = |asn| asns.contains(&Some(asn));
    let tier = match carrier {
        Carrier::Telecom => match asns.iter().rposition(|asn| *asn == Some(4809)) {
            // AS4134 also announces provincial networks and targets, which GIA
            // reaches too: only its backbone, or crossing it before CN2, is GT.
            Some(cn2)
                if asns[..cn2].contains(&Some(4134))
                    || probes.iter().flat_map(|p| &p.ips).any(|ip| by_prefix(*ip) == Some(4134)) =>
            {
                Tier { level: "opt", name: "CN2 GT" }
            }
            // GIA only when what follows CN2 was seen: a silent hop there is
            // where the 163 backbone would be. A final hop without addresses
            // is the target.
            Some(cn2)
                if to_telecom
                    && probes.get(cn2 + 1).is_some_and(|p| !p.ips.is_empty() || cn2 + 2 == probes.len()) =>
            {
                Tier { level: "premium", name: "CN2 GIA" }
            }
            Some(_) => Tier { level: "opt", name: "CN2" },
            None if has(4134) => Tier { level: "plain", name: "163" },
            None => return None,
        },
        // The backbone met first carried the path in; the other may only be
        // the target's side.
        Carrier::Unicom => match asns.iter().flatten().find(|asn| matches!(**asn, 9929 | 4837))? {
            9929 => Tier { level: "premium", name: "9929" },
            _ => Tier { level: "plain", name: "4837" },
        },
        Carrier::Mobile if has(58807) => Tier { level: "premium", name: "CMIN2" },
        Carrier::Mobile if has(58453) => Tier { level: "plain", name: "CMI" },
        Carrier::Mobile if has(9808) => Tier { level: "plain", name: "CMNET" },
        _ => return None,
    };
    Some(Line { carrier: carrier.word(), tier })
}

/// A short display name: the table's description less its handle and legal
/// suffixes, unless [`NAMES`] has one.
fn name(table: Option<&Table>, asn: u32) -> String {
    if let Some((_, n)) = NAMES.iter().find(|(a, _)| *a == asn) {
        return (*n).to_owned();
    }
    let Some((country, description)) = table.and_then(|t| t.describe(asn)) else { return format!("AS{asn}") };
    // Provincial networks go by long English descriptions; their hops' locations
    // say which province.
    if let Some(carrier) = carrier(asn, description).filter(|_| country == "CN") {
        return format!("中国{}", carrier.word());
    }
    let org = match description.split_once(" - ") {
        Some((_, org)) => org,
        // `HANDLE Name`: the handle is one upper-case word.
        None => match description.split_once(' ') {
            Some((handle, org)) if handle.chars().all(|c| !c.is_lowercase()) => org,
            _ => description,
        },
    };
    let mut org = org.trim().trim_end_matches(['.', ',']).to_owned();
    for suffix in [
        " Co., Ltd",
        " Co.,Ltd",
        " Pte Ltd",
        " Pte. Ltd",
        " Pty Ltd",
        " Limited",
        " Ltd",
        " Inc",
        " LLC",
        " GmbH",
        " B.V",
        " S.A",
        " Corporation",
        " Corp",
        ",",
    ] {
        if let Some(stripped) = org.strip_suffix(suffix) {
            org = stripped.trim_end_matches(['.', ',', ' ']).to_owned();
        }
    }
    if org.is_empty() {
        return format!("AS{asn}");
    }
    org.chars().take(28).collect()
}

/// Country codes to the names a chain opens with.
pub(crate) fn country_name(code: &str) -> Option<&'static str> {
    Some(match code.to_ascii_uppercase().as_str() {
        "SG" => "新加坡",
        "HK" => "香港",
        "TW" => "台湾",
        "JP" => "日本",
        "KR" => "韩国",
        "CN" => "中国",
        "MO" => "澳门",
        "MY" => "马来西亚",
        "TH" => "泰国",
        "VN" => "越南",
        "PH" => "菲律宾",
        "ID" => "印尼",
        "IN" => "印度",
        "US" => "美国",
        "CA" => "加拿大",
        "GB" => "英国",
        "DE" => "德国",
        "FR" => "法国",
        "NL" => "荷兰",
        "RU" => "俄罗斯",
        "AU" => "澳大利亚",
        _ => return None,
    })
}

/// Asia, where a jump of [`DETOUR`] before China means leaving the region.
pub(super) fn asian(code: &str) -> bool {
    matches!(
        code.to_ascii_uppercase().as_str(),
        "SG" | "HK"
            | "TW"
            | "JP"
            | "KR"
            | "CN"
            | "MO"
            | "MY"
            | "TH"
            | "VN"
            | "PH"
            | "ID"
            | "KH"
            | "MM"
            | "LA"
    )
}

const DETOUR: f64 = 100.0;

fn ms(v: f64) -> String {
    if v < 10.0 {
        format!("{v:.1} ms")
    } else {
        format!("{} ms", v.round() as i64)
    }
}

/// A public address's network: the table's, else a known router prefix's.
fn network(table: Option<&Table>, ip: IpAddr) -> Option<u32> {
    if !public(ip) {
        return None;
    }
    table.and_then(|t| t.lookup(ip)).map(|(asn, _)| asn).or_else(|| by_prefix(ip))
}

fn description(table: Option<&Table>, asn: u32) -> &str {
    table.and_then(|t| t.describe(asn)).map_or("", |(_, d)| d)
}

/// Each hop's network by its first address; an unannounced hop between two of
/// one network is taken as that network's.
fn hop_networks(table: Option<&Table>, probes: &[Probe]) -> Vec<Option<u32>> {
    let mut asns: Vec<Option<u32>> =
        probes.iter().map(|p| p.ips.first().and_then(|ip| network(table, *ip))).collect();
    for i in 0..asns.len() {
        if asns[i].is_none() && probes[i].ips.first().is_some_and(|ip| public(*ip)) {
            let before = asns[..i].iter().rev().flatten().next().copied();
            let after = asns[i + 1..].iter().flatten().next().copied();
            if before.is_some() && before == after {
                asns[i] = before;
            }
        }
    }
    asns
}

/// Where the path enters the mainland and the line it rates as; both `None`
/// unless an overseas node traces a target registered there.
fn entry_line(
    table: Option<&Table>,
    probes: &[Probe],
    asns: &[Option<u32>],
    target: Option<IpAddr>,
    node_country: &str,
) -> (Option<usize>, Option<Line>) {
    // CN2's and 9929's routers are announced by nobody; the prefixes place them.
    let mainland = |ip: IpAddr| match table.and_then(|t| t.lookup(ip)) {
        Some((_, code)) => code == *b"CN",
        None => by_prefix(ip).is_some_and(|asn| !international(asn)),
    };
    let into_china = !node_country.is_empty() && node_country != "CN" && target.is_some_and(mainland);
    if !into_china {
        return (None, None);
    }
    let domestic = |asn| (!international(asn)).then(|| carrier(asn, description(table, asn))).flatten();
    let Some((i, network)) = asns.iter().zip(probes).enumerate().find_map(|(i, (asn, probe))| {
        mainland(*probe.ips.first()?).then(|| Some((i, domestic((*asn)?)?))).flatten()
    }) else {
        return (None, None);
    };
    // The entry carrier can hand off to another mainland backbone nearer the
    // destination. Only its own contiguous portion rates the entry.
    let end = asns[i + 1..]
        .iter()
        .position(|asn| asn.and_then(domestic).is_some_and(|other| other != network))
        .map_or(asns.len(), |j| i + 1 + j);
    let to_telecom =
        target.and_then(|ip| self::network(table, ip)).and_then(domestic) == Some(Carrier::Telecom);
    (Some(i), line_of(network, &asns[..end], &probes[..end], to_telecom))
}

/// Reads one trace. `node_country` is the node's ISO code, empty when unknown;
/// `target` the address traced.
pub fn classify(
    table: Option<&Table>,
    probes: &[Probe],
    reached: bool,
    target: Option<IpAddr>,
    node_country: &str,
) -> View {
    let asns = hop_networks(table, probes);
    // The site's network is the first public hop's; a network named only
    // after hops no table knows may already be past the site.
    let origin =
        probes.iter().position(|p| p.ips.first().is_some_and(|ip| public(*ip))).and_then(|i| asns[i]);
    let target_asn = target.and_then(|ip| network(table, ip));
    let (entry, line) = entry_line(table, probes, &asns, target, node_country);
    let last = probes.len().checked_sub(1);
    let detours = asian(node_country) && entry.is_some();

    let mut hops = Vec::with_capacity(probes.len());
    let mut stage = STAGE_ORIGIN;
    let mut previous_best: Option<f64> = None;
    let mut seen_public = false;
    let mut detoured = false;
    for (i, probe) in probes.iter().enumerate() {
        let asn = asns[i];
        let first_ip = probe.ips.first().copied();
        let sub_of = |asn: u32| format!("{} · AS{asn}", name(table, asn));
        let mut hop = Hop {
            ttl: (i + 1) as u8,
            ips: probe.ips.clone(),
            sent: probe.sent,
            recv: probe.recv,
            best: probe.best,
            avg: probe.avg,
            stage,
            kind: "unknown",
            title: String::new(),
            sub: String::new(),
            location: String::new(),
            warn: None,
            carrier: asn.and_then(|asn| carrier(asn, description(table, asn))).map(Carrier::word),
        };
        if reached && Some(i) == last {
            stage = STAGE_TARGET;
            hop.kind = "target";
            hop.title = "已到达".into();
            hop.sub = target_asn.or(asn).map(sub_of).unwrap_or_default();
        } else if first_ip.is_none() {
            hop.kind = "silent";
        } else if first_ip.is_some_and(|ip| !public(ip)) {
            hop.kind = "internal";
        } else if let Some(asn) = asn {
            let in_china = entry.is_some_and(|e| i >= e);
            // These are never the site's own.
            let transits = international(asn) || TIER1.contains(&asn);
            let at_origin = !transits && (!seen_public || Some(asn) == origin);
            if !in_china && at_origin && stage == STAGE_ORIGIN {
                hop.kind = if i == 0 { "gateway" } else { "origin" };
                hop.title = if i == 0 { "机房网关".into() } else { "机房网络".into() };
                hop.sub = sub_of(asn);
            } else if !in_china {
                stage =
                    if entry.is_none() && Some(asn) == target_asn { STAGE_NETWORK } else { STAGE_TRANSIT };
                hop.kind = if stage == STAGE_NETWORK { "network" } else { "transit" };
                hop.title = name(table, asn);
                // CTG's routers are known by registration alone, not by ASN.
                if asn != 23764 || first_ip.and_then(|ip| table?.lookup(ip)).is_some() {
                    hop.sub = format!("AS{asn}");
                }
                if entry.is_some() && CONGESTED.contains(&asn) {
                    hop.warn = Some("易拥堵".into());
                }
            } else {
                stage = STAGE_DOMESTIC;
                hop.kind = "domestic";
                // The backbone's name only for its routers: its ASN also
                // announces provincial networks.
                hop.title = match backbone(asn).filter(|_| first_ip.and_then(by_prefix) == Some(asn)) {
                    Some(title) => title.into(),
                    None => name(table, asn),
                };
                hop.sub = format!("AS{asn}");
            }
            seen_public = true;
        } else {
            hop.title = UNNAMED.into();
            seen_public = true;
        }
        hop.stage = stage;
        if let Some(best) = probe.best.filter(|_| hop.kind != "internal") {
            if detours && !detoured && matches!(stage, STAGE_ORIGIN | STAGE_TRANSIT) {
                if let Some(before) = previous_best.filter(|b| best - b >= DETOUR) {
                    // A congested network's own tag stays: it is the cause.
                    hop.warn.get_or_insert_with(|| format!("绕路 +{}", ms(best - before)));
                    detoured = true;
                }
            }
            previous_best = Some(best);
        }
        hops.push(hop);
    }

    // The chain: one step per stage present.
    let mut chain = vec![Step {
        stage: STAGE_ORIGIN,
        label: country_name(node_country).map_or_else(|| "机房".to_owned(), |c| format!("{c}机房")),
        warn: None,
        dim: false,
    }];
    let via = transit(&hops, &mut chain);
    if let Some(entry) = entry {
        chain.push(Step {
            stage: STAGE_DOMESTIC,
            label: domestic_path(&hops[entry..], &asns[entry..], line.as_ref()),
            warn: None,
            dim: false,
        });
    } else if let Some(asn) = target_asn.filter(|_| hops.iter().any(|h| h.kind == "network")) {
        chain.push(Step { stage: STAGE_NETWORK, label: name(table, asn), warn: None, dim: false });
    }
    let reach = hops.last().filter(|_| reached).and_then(|h| h.best);
    chain.push(Step {
        stage: STAGE_TARGET,
        label: reach.map_or_else(|| "未回应".to_owned(), ms),
        warn: None,
        dim: reach.is_none(),
    });

    let evidence_asns = asns
        .iter()
        .zip(&hops)
        .map(|(asn, hop)| match hop.kind {
            "target" | "internal" => Some(0),
            _ => *asn,
        })
        .collect();
    View { chain, hops, line, via, entry: String::new(), evidence_asns }
}

/// The domestic networks in order, one per carrier: the line itself, then any
/// other carrier it hands off to.
fn domestic_path(hops: &[Hop], asns: &[Option<u32>], line: Option<&Line>) -> String {
    let mut names: Vec<String> = Vec::new();
    let mut last = None;
    for (hop, asn) in hops.iter().zip(asns).filter(|(h, _)| h.kind == "domestic") {
        let Some(carrier) = hop.carrier.filter(|c| last != Some(*c)) else { continue };
        // Mobile's line is named for its international network.
        let named = line.filter(|l| last.is_none() && l.carrier == carrier && carrier != "移动");
        names.push(match (named, asn.and_then(backbone)) {
            (Some(line), _) => format!("{carrier} {}", line.tier.name),
            (None, Some(title)) => title.to_owned(),
            (None, None) => carrier.to_owned(),
        });
        last = Some(carrier);
    }
    // The target itself can be the first domestic hop seen.
    if names.is_empty() {
        names.extend(match line.filter(|l| l.carrier != "移动") {
            Some(line) => Some(format!("{} {}", line.carrier, line.tier.name)),
            None => hops[0].carrier.map(str::to_owned),
        });
    }
    names.join(" → ")
}

/// Names the transit networks and adds their step after the origin's, or
/// puts their warning on the origin when none is named.
fn transit(hops: &[Hop], chain: &mut Vec<Step>) -> String {
    let mut names: Vec<&str> = Vec::new();
    let mut warn: Option<String> = None;
    for hop in hops.iter().filter(|h| h.kind == "transit") {
        if !names.contains(&hop.title.as_str()) {
            names.push(&hop.title);
        }
    }
    for hop in hops.iter().filter(|h| matches!(h.stage, STAGE_ORIGIN | STAGE_TRANSIT)) {
        match hop.warn.as_deref() {
            Some("易拥堵") => warn = Some("易拥堵".into()),
            Some(_) if warn.is_none() => warn = Some("绕路".into()),
            _ => {}
        }
    }
    let via = match names.len() {
        0 => String::new(),
        1..=3 => names.join(" → "),
        n => format!("{} → … → {}", names[0], names[n - 1]),
    };
    if !via.is_empty() {
        chain.insert(1, Step { stage: STAGE_TRANSIT, label: via.clone(), warn, dim: false });
    } else if let Some(warn) = warn {
        chain[0].warn = Some(warn);
    }
    via
}

/// Finishes the chain for a page once [`geo`](super::geo) has named the hops
/// the tables could not: the transit again. Shown only, never rated.
pub(super) fn finish_chain(view: &mut View) {
    view.chain.retain(|s| s.stage != STAGE_TRANSIT);
    view.chain[0].warn = None;
    view.via = transit(&view.hops, &mut view.chain);
    if view.via.is_empty() && view.chain.iter().any(|s| s.stage == STAGE_DOMESTIC) {
        view.chain.insert(1, Step { stage: STAGE_TRANSIT, label: "未识别".into(), warn: None, dim: true });
    }
}

#[cfg(test)]
mod tests {
    use super::super::asn::from_text;
    use super::*;

    fn p(ips: &[&str], best: Option<f64>) -> Probe {
        Probe {
            ips: ips.iter().map(|s| s.parse().unwrap()).collect(),
            sent: 3,
            recv: if best.is_some() { 3 } else { 0 },
            best,
            avg: best,
        }
    }

    fn table() -> Table {
        from_text(
            "103.99.12.0\t103.99.12.255\t134677\tSG\tIDC-AS-AP - Dromatics Systems Pte Ltd\n\
             63.218.0.0\t63.223.255.255\t31713\tBE\tGWCOMMS-MPLS Gateway Communications\n\
             81.173.0.0\t81.173.63.255\t4134\tCN\tCHINANET-BACKBONE - No.31,Jin-rong Street\n\
             101.95.0.0\t101.95.255.255\t4812\tCN\tCHINANET-SH-AP - China Telecom (Group)\n\
             112.64.0.0\t112.65.255.255\t17621\tCN\tCNCGROUP-SH - China Unicom Shanghai network\n\
             112.160.0.0\t112.191.255.255\t4766\tKR\tKIXS-AS-KR-KR - Korea Telecom\n\
             172.64.0.0\t172.71.255.255\t13335\tUS\tCLOUDFLARENET - Cloudflare, Inc.\n\
             180.178.64.0\t180.178.95.255\t44356\tGB\tEPSILON Epsilon Telecommunications Ltd\n\
             184.104.0.0\t184.105.255.255\t6939\tUS\tHURRICANE - Hurricane Electric LLC\n\
             59.43.0.0\t59.43.255.255\t0\tNone\tNot routed\n\
             113.94.0.0\t113.96.189.255\t4134\tCN\tCHINANET-BACKBONE\n\
             119.96.0.0\t119.96.255.255\t58563\tCN\tCHINATELECOM-Hubei-IDC\n\
             218.105.0.0\t218.105.33.255\t9929\tCN\tCUII\n\
             202.96.209.0\t202.96.209.255\t4134\tCN\tCHINANET-BACKBONE\n\
             202.97.0.0\t202.97.127.255\t4134\tCN\tCHINANET-BACKBONE\n\
             202.97.192.0\t202.97.255.255\t4837\tCN\tCHINA169-Backbone\n\
             211.136.0.0\t211.136.127.255\t24400\tCN\tCMNET-V4shanghai-AS-AP - Shanghai Mobile Communications Co.,Ltd.\n\
             221.183.0.0\t221.183.255.255\t9808\tCN\tChina Mobile\n\
             223.119.8.0\t223.119.11.255\t58807\tHK\tCMI Network II\n\
             43.252.84.0\t43.252.87.255\t10099\tHK\tChina Unicom Global\n\
             222.68.0.0\t222.68.255.255\t4811\tCN\tCHINANET-SHANGHAI-MAN - China Telecom (Group)\n\
             1.1.1.0\t1.1.1.255\t13335\tUS\tCLOUDFLARENET - Cloudflare, Inc.\n",
        )
    }

    #[test]
    fn the_measured_telecom_path_is_163_with_a_detour_through_pccw() {
        let t = table();
        let probes = vec![
            p(&["103.99.12.1"], Some(0.2)),
            p(&["180.178.72.73"], Some(0.3)),
            p(&["180.178.75.217"], Some(1.8)),
            p(&["63.222.114.188"], Some(1.5)),
            p(&["63.218.230.110", "63.218.14.54"], Some(154.6)),
            p(&["81.173.21.41"], Some(164.4)),
            p(&["202.97.111.53"], Some(194.2)),
            p(&[], None),
        ];
        let v = classify(Some(&t), &probes, false, "202.96.209.133".parse().ok(), "SG");
        assert_eq!(v.line, Some(Line { carrier: "电信", tier: Tier { level: "plain", name: "163" } }));
        assert_eq!(v.hops[0].kind, "gateway");
        assert_eq!((v.hops[1].kind, v.hops[1].stage, v.hops[1].title.as_str()), ("transit", 2, "Epsilon"));
        assert_eq!(v.hops[3].title, "PCCW", "AS31713 is named for its owner");
        assert_eq!(v.hops[4].warn.as_deref(), Some("绕路 +153 ms"));
        assert_eq!((v.hops[5].kind, v.hops[5].stage), ("domestic", 3));
        assert_eq!((v.hops[6].kind, v.hops[6].title.as_str()), ("domestic", "电信 163"));
        assert_eq!(v.hops[7].kind, "silent");
        let labels: Vec<_> = v.chain.iter().map(|s| s.label.as_str()).collect();
        assert_eq!(labels, ["新加坡机房", "Epsilon → PCCW", "电信 163", "未回应"]);
        assert_eq!(v.chain[1].warn.as_deref(), Some("绕路"));
        assert!(v.chain[3].dim);
    }

    #[test]
    fn cn2_is_told_apart_by_its_addresses() {
        let t = table();
        let gia = vec![
            p(&["103.99.12.1"], Some(0.2)),
            p(&["59.43.248.13"], Some(2.0)),
            p(&["101.95.207.226"], Some(30.0)),
        ];
        let v = classify(Some(&t), &gia, false, "202.96.209.133".parse().ok(), "SG");
        assert_eq!(v.line.as_ref().map(|l| (l.tier.name, l.tier.level)), Some(("CN2 GIA", "premium")));
        assert_eq!(
            (v.hops[2].kind, v.hops[2].title.as_str(), v.hops[2].sub.as_str()),
            ("domestic", "上海电信", "AS4812")
        );
        let gt = vec![
            p(&["103.99.12.1"], Some(0.2)),
            p(&["202.97.81.73"], Some(50.0)),
            p(&["59.43.46.81"], Some(55.0)),
        ];
        let v = classify(Some(&t), &gt, false, "202.96.209.133".parse().ok(), "SG");
        assert_eq!(v.line.map(|l| l.tier.name), Some("CN2 GT"));
    }

    #[test]
    fn unannounced_backbones_rate_the_line_they_carry() {
        let t = table();
        let (telecom, unicom, mobile) = ("119.96.0.1", "112.64.1.1", "211.136.12.1");
        for (path, target, line) in [
            (&["59.43.0.1", "113.95.0.1", "", telecom][..], telecom, "CN2 GIA"),
            // The 163 backbone could be the hop that stayed silent.
            (&["59.43.0.1", "", "113.95.0.1", telecom], telecom, "CN2"),
            (&["59.43.0.1", "202.97.64.1", "", telecom], telecom, "CN2 GT"),
            // AS4134's own provincial network and target are not its backbone.
            (&["59.43.0.1", "113.95.0.1", "113.96.0.1"], "113.96.0.1", "CN2 GIA"),
            (&["59.43.0.1", "202.97.192.1", "", unicom], unicom, "CN2"),
            (&["59.43.0.1", "", "221.183.0.1", "", mobile], mobile, "CN2"),
            (&["59.43.0.1", "202.97.64.1", "", mobile], mobile, "CN2 GT"),
            (&["218.105.0.1", "", "210.78.0.1", "202.97.192.1", unicom], unicom, "9929"),
            (&["", "210.78.0.1", "202.97.192.1", unicom], unicom, "9929"),
            (&["218.105.0.1", "210.14.160.1", "", "202.97.64.1", telecom], telecom, "9929"),
            (&["43.252.84.1", "202.97.192.1", unicom], unicom, "4837"),
            (&["112.174.0.1", "202.97.192.1", "218.105.0.1"], "218.105.0.1", "4837"),
        ] {
            let probes: Vec<Probe> = std::iter::once("103.99.12.1")
                .chain(path.iter().copied())
                .map(|ip| if ip.is_empty() { p(&[], None) } else { p(&[ip], Some(1.0)) })
                .collect();
            let v = classify(Some(&t), &probes, true, target.parse().ok(), "SG");
            assert_eq!(v.line.map(|l| l.tier.name), Some(line), "{path:?}");
        }
    }

    #[test]
    fn the_path_reads_as_international_then_domestic_networks() {
        let t = table();
        let (telecom, unicom, mobile) = ("119.96.0.1", "112.64.1.1", "211.136.12.1");
        for (path, target, steps) in [
            // CUG's and CTG's routers are transit though no table names them,
            // even as the first hop seen.
            (
                &["162.255.48.1", "210.78.0.1", "202.97.192.1", unicom][..],
                unicom,
                &["联通 10099", "联通 9929"][..],
            ),
            (&["203.144.98.1", "59.43.0.1", telecom], telecom, &["电信 CTG", "电信 CN2 GIA"]),
            // A hand-off to another carrier shows.
            (&["218.105.0.1", "202.97.64.1", telecom], telecom, &["联通 9929 → 电信 163"]),
            (&["59.43.0.1", "202.97.64.1", "221.183.0.1", mobile], mobile, &["电信 CN2 GT → 移动 CMNET"]),
        ] {
            let probes: Vec<Probe> = std::iter::once("")
                .chain(path.iter().copied())
                .map(|ip| if ip.is_empty() { p(&[], None) } else { p(&[ip], Some(1.0)) })
                .collect();
            let v = classify(Some(&t), &probes, true, target.parse().ok(), "SG");
            let labels: Vec<_> = v.chain[1..v.chain.len() - 1].iter().map(|s| s.label.as_str()).collect();
            assert_eq!(labels, steps, "{path:?}");
        }
        // The target can be the first domestic hop, and transit can go unseen.
        let mobile_target = [p(&["223.119.8.1"], Some(1.0)), p(&[mobile], Some(9.0))];
        let v = classify(Some(&t), &mobile_target, true, mobile.parse().ok(), "SG");
        assert_eq!((v.chain[1].label.as_str(), v.chain[2].label.as_str()), ("移动 CMIN2", "移动"));
        let unseen = [p(&[], None), p(&["221.183.0.1"], Some(9.0))];
        let mut v = classify(Some(&t), &unseen, false, mobile.parse().ok(), "SG");
        finish_chain(&mut v);
        assert_eq!((v.chain[1].stage, v.chain[1].label.as_str(), v.chain[1].dim), (2, "未识别", true));
        // A tier-1 carrier is transit though it is the first network seen.
        let first = [p(&["184.104.0.1"], Some(1.0)), p(&["221.183.0.1"], Some(9.0))];
        assert_eq!(classify(Some(&t), &first, false, mobile.parse().ok(), "JP").via, "HE");
        let v = classify(Some(&t), &[p(&["203.144.98.1"], Some(1.0))], false, None, "HK");
        assert_eq!(v.hops[0].sub, "", "an ASN is not claimed from a registration");
    }

    #[test]
    fn cmi_is_international_transit_before_the_domestic_backbone() {
        let t = table();
        let probes = vec![
            p(&["103.99.12.1"], Some(0.2)),
            p(&["100.64.0.0"], Some(0.5)),
            p(&["112.174.87.137"], Some(60.1)),
            p(&["223.120.2.189"], Some(78.0)),
            p(&[], None),
            p(&["223.120.12.218"], Some(80.0)),
            p(&["221.183.89.170"], Some(89.1)),
        ];
        let v = classify(Some(&t), &probes, false, "211.136.12.1".parse().ok(), "SG");
        assert_eq!((v.hops[1].kind, v.hops[1].stage), ("internal", 1));
        assert_eq!(v.hops[2].warn, None, "60 ms is under the detour threshold");
        assert_eq!(v.hops.iter().map(|h| h.stage).collect::<Vec<_>>(), [1, 1, 2, 2, 2, 2, 3]);
        assert_eq!(v.line.as_ref().map(|l| (l.tier.name, l.tier.level)), Some(("CMI", "plain")));
        assert_eq!(name(Some(&t), 58563), "中国电信", "a provincial network by its carrier");
        assert_eq!(v.hops[6].kind, "domestic");
        assert_eq!(v.via, "韩国 KT → 移动 CMI");
        assert_eq!(v.chain[2].label, "移动 CMNET", "the tier is on the line, not a step");
    }

    #[test]
    fn published_asn_wins_and_international_transit_does_not_prove_a_premium_tier() {
        let t = table();
        let unicom = [p(&["43.252.86.49"], Some(1.5)), p(&["202.97.192.1"], Some(20.0))];
        let target = "112.64.1.1".parse().ok();
        let v = classify(Some(&t), &unicom, false, target, "HK");
        assert_eq!((v.line.unwrap().tier.name, v.via.as_str()), ("4837", "联通 10099"));
        assert!(classify(Some(&t), &unicom[..1], false, target, "HK").line.is_none());

        let mobile = [p(&["223.119.8.1"], Some(1.0)), p(&["221.183.92.121"], Some(20.0))];
        let target = "211.136.12.1".parse().ok();
        let v = classify(Some(&t), &mobile, false, target, "HK");
        assert_eq!(v.line.unwrap().tier.name, "CMIN2");
        let overseas = classify(Some(&t), &mobile, false, "1.1.1.1".parse().ok(), "SG");
        let outbound = classify(Some(&t), &mobile, false, target, "CN");
        for view in [overseas, outbound] {
            assert!(view.line.is_none());
            assert!(view.hops.iter().all(|h| h.stage != STAGE_DOMESTIC));
        }
    }

    #[test]
    fn a_path_outside_china_ends_in_the_target_network_and_is_unrated() {
        let t = table();
        let probes = vec![
            p(&["103.99.12.1"], Some(0.2)),
            p(&["180.178.72.73"], Some(0.3)),
            p(&["103.16.102.93"], Some(1.0)),
            p(&["172.69.117.39"], Some(0.9)),
            p(&["1.1.1.1"], Some(1.4)),
        ];
        let v = classify(Some(&t), &probes, true, "1.1.1.1".parse().ok(), "SG");
        assert_eq!(v.line, None);
        assert_eq!(v.hops[2].title, UNNAMED, "an IX address announced by nobody");
        assert_eq!((v.hops[3].kind, v.hops[3].stage), ("network", 6));
        assert_eq!((v.hops[4].kind, v.hops[4].title.as_str()), ("target", "已到达"));
        let labels: Vec<_> = v.chain.iter().map(|s| s.label.as_str()).collect();
        assert_eq!(labels, ["新加坡机房", "Epsilon", "Cloudflare", "1.4 ms"]);
    }

    #[test]
    fn detours_are_judged_only_from_asia_and_congestion_only_toward_china() {
        let t = table();
        let probes = vec![
            p(&["103.99.12.1"], Some(0.2)),
            p(&["184.105.65.21"], Some(150.0)),
            p(&["221.183.25.201"], Some(300.0)),
        ];
        let target = "211.136.12.1".parse().ok();
        let us = classify(Some(&t), &probes, false, target, "US");
        assert_eq!(us.hops[1].warn.as_deref(), Some("易拥堵"));
        let sg = classify(Some(&t), &probes, false, target, "SG");
        assert_eq!(sg.hops[1].warn.as_deref(), Some("易拥堵"), "congestion outranks the detour on one hop");
        let abroad = classify(Some(&t), &probes[..2], false, None, "SG");
        assert_eq!(abroad.hops[1].warn, None);
    }

    #[test]
    fn without_a_table_only_the_prefixes_are_known_and_nothing_is_judged() {
        let probes = vec![p(&["103.99.12.1"], Some(0.2)), p(&["219.158.40.85"], Some(92.9))];
        let v = classify(None, &probes, false, None, "");
        assert_eq!(v.chain[0].label, "机房");
        assert!(v.line.is_none());
        assert_eq!((v.hops[1].title.as_str(), v.hops[1].sub.as_str()), ("中国联通", "AS4837"));
    }

    #[test]
    fn names_drop_handles_and_legal_suffixes() {
        let t = from_text(
            "1.0.0.0\t1.0.0.255\t64500\tSG\tIDC-AS-AP - Dromatics Systems Pte Ltd\n\
             1.0.1.0\t1.0.1.255\t64501\tUS\tEXAMPLE Example Networks, Inc.\n",
        );
        assert_eq!(name(Some(&t), 64500), "Dromatics Systems");
        assert_eq!(name(Some(&t), 64501), "Example Networks");
        assert_eq!(name(Some(&t), 64502), "AS64502");
    }
}
