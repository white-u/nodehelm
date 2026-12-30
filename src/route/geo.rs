//! Hop locations from ip2region's offline IPv4 XDB table, held while route
//! tasks exist and refreshed monthly; IPv6 hops fall back to the address
//! range's registered country from the ASN table. Registrations place an
//! address, not its router, so a location contradicting the node's own
//! country is left out for hops that answer from the node's site, and a
//! carrier's backbone shows only the cities its lines land in. The table's
//! carrier names routers no network announces, for display only. Looking up a
//! trace never sends its addresses anywhere.

use std::fs::File;
use std::io::Read;
use std::net::IpAddr;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use anyhow::{ensure, Result};
use tokio::sync::Notify;
use tracing::warn;

use super::asn;
use super::lines::{
    asian, carrier_router, country_name, finish_chain, Hop, View, STAGE_DOMESTIC, STAGE_ORIGIN, STAGE_TRANSIT,
};
use crate::{agent_ws::public, Shared};

const DATA: &str = "https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data";
const REFRESH: Duration = Duration::from_secs(30 * 86_400);
const RETRY: Duration = Duration::from_secs(3_600);
const MAX_DATABASE: u64 = 64 << 20;
const HEADER: usize = 256;
const INDEX_END: usize = HEADER + 65_536 * 8;

const FILE: &str = "ip2region_v4.xdb";
/// One IPv4 segment: first and last address, then the location's length and
/// offset.
const SEGMENT: usize = 4 + 4 + 2 + 4;

static DATABASE: RwLock<Option<Arc<Xdb>>> = RwLock::new(None);
static WAKE: Notify = Notify::const_new();

pub(super) fn wake() {
    WAKE.notify_one();
}

fn current() -> Option<Arc<Xdb>> {
    DATABASE.read().unwrap_or_else(|e| e.into_inner()).clone()
}

fn install(database: Option<Xdb>) {
    *DATABASE.write().unwrap_or_else(|e| e.into_inner()) = database.map(Arc::new);
}

pub async fn keep_fresh(app: Shared) {
    let Some(dir) = asn::directory() else { return };
    let path = dir.join(FILE);
    let mut failed_at: Option<tokio::time::Instant> = None;
    loop {
        if tokio::task::block_in_place(|| super::any_tasks(&app.db)).unwrap_or(false) {
            refresh(&path, &mut failed_at).await;
        } else {
            install(None);
        }
        tokio::select! {
            _ = tokio::time::sleep(RETRY) => {}
            _ = WAKE.notified() => {}
        }
    }
}

/// Loads the file if it is not held, and downloads it when missing or a month
/// old, at most once per [`RETRY`] after a failure.
async fn refresh(path: &Path, failed_at: &mut Option<tokio::time::Instant>) {
    if current().is_none() && path.exists() {
        let file = path.to_path_buf();
        match tokio::task::spawn_blocking(move || Xdb::open(&file)).await {
            Ok(Ok(database)) => install(Some(database)),
            Ok(Err(e)) => warn!("reading route location database {FILE} failed: {e:#}"),
            Err(e) => warn!("reading route location database {FILE} failed: {e}"),
        }
    }
    let fresh = current().is_some() && asn::age(path).is_some_and(|age| age < REFRESH);
    if fresh || failed_at.is_some_and(|at| at.elapsed() < RETRY) {
        return;
    }
    let partial = path.with_extension("xdb.part");
    let result = async {
        asn::download_to(&format!("{DATA}/{FILE}"), &partial, MAX_DATABASE).await?;
        let copy = partial.clone();
        let database = tokio::task::spawn_blocking(move || Xdb::open(&copy)).await??;
        tokio::fs::rename(&partial, path).await?;
        Ok::<_, anyhow::Error>(database)
    }
    .await;
    match result {
        Ok(database) => {
            install(Some(database));
            *failed_at = None;
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(partial).await;
            *failed_at = Some(tokio::time::Instant::now());
            warn!("refreshing route location database {FILE} failed: {e:#}");
        }
    }
}

struct Xdb {
    bytes: Vec<u8>,
    first: usize,
    last: usize,
}

impl Xdb {
    fn open(path: &Path) -> Result<Self> {
        let mut bytes = Vec::new();
        File::open(path)?.take(MAX_DATABASE + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 <= MAX_DATABASE, "XDB exceeds the size limit");
        Self::parse(bytes)
    }

    fn parse(bytes: Vec<u8>) -> Result<Self> {
        // XDB v3 header: version, IP family, and four-byte index pointers.
        ensure!(bytes.len() > INDEX_END && bytes[..2] == 3u16.to_le_bytes(), "not an XDB v3 database");
        ensure!(
            bytes[16..18] == 4u16.to_le_bytes() && bytes[18..20] == [4, 0],
            "unexpected XDB index format"
        );
        let first = Self::pointer(&bytes, 8).unwrap_or_default();
        let last = Self::pointer(&bytes, 12).unwrap_or_default();
        let size = SEGMENT;
        ensure!(
            first >= INDEX_END
                && last >= first
                && last.checked_add(size) == Some(bytes.len())
                && (last - first).is_multiple_of(size),
            "invalid XDB index bounds"
        );
        let (vectors, _) = bytes[HEADER..INDEX_END].as_chunks::<8>();
        for (index, vector) in vectors.iter().enumerate() {
            let start = Self::pointer(vector, 0).unwrap_or_default();
            let end = Self::pointer(vector, 4).unwrap_or_default();
            // The last vector in the official tables ends one segment past EOF.
            let valid_end = end <= last || (index == usize::from(u16::MAX) && end == bytes.len());
            ensure!(
                (start == 0 && end == 0)
                    || (start >= first
                        && start <= last
                        && end >= start
                        && valid_end
                        && (start - first).is_multiple_of(size)
                        && (end - start).is_multiple_of(size)),
                "invalid XDB vector at index {index}"
            );
        }
        ensure!(
            bytes[first..]
                .chunks_exact(size)
                .all(|segment| Self::location_text(&bytes, first, segment).is_some()),
            "invalid XDB location data"
        );
        Ok(Self { bytes, first, last })
    }

    fn pointer(bytes: &[u8], offset: usize) -> Option<usize> {
        Some(u32::from_le_bytes(bytes.get(offset..offset.checked_add(4)?)?.try_into().ok()?) as usize)
    }

    fn location_text<'a>(bytes: &'a [u8], first: usize, segment: &[u8]) -> Option<&'a str> {
        let len_offset = 8;
        let length = usize::from(u16::from_le_bytes(segment[len_offset..len_offset + 2].try_into().ok()?));
        let data = Self::pointer(segment, len_offset + 2)?;
        let end = data.checked_add(length)?;
        if data < INDEX_END || end > first {
            return None;
        }
        std::str::from_utf8(bytes.get(data..end)?).ok()
    }

    fn search(&self, bytes: [u8; 4]) -> Option<&str> {
        let prefix = u16::from_be_bytes(bytes[..2].try_into().ok()?);
        let entry = HEADER + usize::from(prefix) * 8;
        let start = Self::pointer(&self.bytes, entry)?;
        let end = Self::pointer(&self.bytes, entry + 4)?;
        let size = SEGMENT;
        // Vector entries point at the first and last segment, inclusive.
        if start < self.first
            || end > self.last
            || end < start
            || !(start - self.first).is_multiple_of(size)
            || !(end - start).is_multiple_of(size)
        {
            return None;
        }
        let (mut low, mut high) = (0, (end - start) / size + 1);
        while low < high {
            let mid = (low + high) / 2;
            let offset = start + mid * size;
            let segment = self.bytes.get(offset..offset + size)?;
            // Segment boundaries are stored little endian.
            let mut first: [u8; 4] = segment[..4].try_into().ok()?;
            let mut last: [u8; 4] = segment[4..8].try_into().ok()?;
            first.reverse();
            last.reverse();
            if bytes < first {
                high = mid;
            } else if bytes > last {
                low = mid + 1;
            } else {
                return Self::location_text(&self.bytes, self.first, segment);
            }
        }
        None
    }
}

/// What ip2region, or the ASN table's registered country, says of one address.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Place {
    /// `中国 · 湖北 · 武汉`, `美国 · Los Angeles`.
    pub text: String,
    /// ISO country code, with Hong Kong, Macao and Taiwan apart; empty when
    /// unknown.
    pub region: String,
    /// 电信, 联通 or 移动 when ip2region names one.
    pub carrier: Option<&'static str>,
    pub cited: bool,
}

/// Reads `Country|Province|City|ISP|ISO`.
fn parse_place(text: &str) -> Option<Place> {
    let fields: Vec<&str> = text.split('|').map(str::trim).collect();
    let field = |i: usize| {
        let name = fields.get(i).copied().unwrap_or("");
        let name = name.trim_end_matches("特别行政区").trim_end_matches(['省', '市']);
        (!matches!(name, "" | "0" | "内网IP" | "局域网") && !name.eq_ignore_ascii_case("reserved"))
            .then_some(name)
    };
    let iso = field(4).unwrap_or("").to_ascii_uppercase();
    let region = match field(1) {
        Some("香港") => "HK".to_owned(),
        Some("澳门") => "MO".to_owned(),
        Some(p) if p.starts_with("台湾") => "TW".to_owned(),
        _ if iso.len() == 2 && iso.bytes().all(|b| b.is_ascii_uppercase()) => iso.clone(),
        _ => String::new(),
    };
    // Outside China the names are English: the country is put in Chinese
    // and the state left out.
    let parts: Vec<&str> = match (iso.as_str(), country_name(&iso)) {
        ("CN", _) | (_, None) => [field(0), field(1), field(2)].into_iter().flatten().collect(),
        (_, Some(country)) => [Some(country), field(2).or(field(1))].into_iter().flatten().collect(),
    };
    let mut text: Vec<&str> = Vec::new();
    for part in parts {
        if !text.contains(&part) {
            text.push(part);
        }
    }
    if text.is_empty() {
        return None;
    }
    let isp = fields.get(3).copied().unwrap_or("");
    let carrier = if isp.contains("联通") || isp.contains("网通") || isp.contains("CNC") {
        Some("联通")
    } else if isp.contains("电信") {
        Some("电信")
    } else if isp.contains("移动") || isp.contains("铁通") {
        Some("移动")
    } else {
        None
    };
    Some(Place { text: text.join(" · "), region, carrier, cited: true })
}

fn place(database: Option<&Xdb>, networks: Option<&asn::Table>, ip: IpAddr) -> Option<Place> {
    let ip = ip.to_canonical();
    if !public(ip) {
        return None;
    }
    let text = match ip {
        IpAddr::V4(ip) => database.and_then(|table| table.search(ip.octets())),
        IpAddr::V6(_) => None,
    };
    if let Some(found) = text.and_then(parse_place) {
        return Some(found);
    }
    let (_, code) = networks?.lookup(ip)?;
    let code = std::str::from_utf8(&code).ok()?;
    let label =
        country_name(code).or_else(|| code.bytes().all(|b| b.is_ascii_uppercase()).then_some(code))?;
    Some(Place { text: label.to_owned(), region: code.to_owned(), carrier: None, cited: false })
}

/// Fills in hop locations and names the hops no table could. Whether any
/// location came from ip2region, which then needs citing.
pub(super) fn locate(
    view: &mut View,
    target: Option<IpAddr>,
    node_country: &str,
    networks: Option<&asn::Table>,
) -> bool {
    let database = current();
    annotate(view, target, node_country, |ip| place(database.as_deref(), networks, ip))
}

/// Which hops answer from the node's own site: those before the first clear
/// rise in round trip. Registered locations name where an address belongs,
/// not where its router stands, and a carrier's overseas routers commonly
/// carry addresses registered at home.
fn at_site(hops: &[Hop]) -> Vec<bool> {
    let mut nearest: Option<f64> = None;
    let mut left = false;
    hops.iter()
        .map(|hop| {
            if let Some(best) = hop.best.filter(|_| !left && hop.kind != "internal" && hop.kind != "target") {
                match nearest {
                    // Half again as far and a couple of milliseconds more:
                    // a link out of the site, not jitter or a slow router.
                    Some(near) if best >= near * 1.5 && best - near >= 2.0 => left = true,
                    _ => nearest = Some(nearest.map_or(best, |near| near.min(best))),
                }
            }
            !left && hop.kind != "target"
        })
        .collect()
}

/// The cities a carrier's own router is believed to stand in: where its lines
/// land. Beijing, the third, is also where whole ranges are registered, and
/// other cities contradict the measured times.
const LANDINGS: &[&str] = &["中国 · 上海", "中国 · 广东 · 广州"];

/// A router this much further than the first one inland, in ms, may be a city
/// further on.
const SAME_CITY: f64 = 10.0;

/// From Hong Kong or Macao only the Guangzhou landing answers within this, in
/// ms; Shanghai takes over 25.
const NEXT_DOOR: f64 = 15.0;

/// The least an ocean crossing adds to the round trip, in ms.
const CROSSING: f64 = 30.0;

fn annotate(
    view: &mut View,
    target: Option<IpAddr>,
    node_country: &str,
    lookup: impl Fn(IpAddr) -> Option<Place>,
) -> bool {
    let home = node_country.to_ascii_uppercase();
    let site = at_site(&view.hops);
    let mut cited = false;
    let mut left_origin = false;
    // Round trip of the hop just before, when it stands outside Asia.
    let mut far: Option<f64> = None;
    // Round trip of the first hop inland, and the city it or a router close
    // behind it stands in.
    let mut landed: Option<f64> = None;
    let mut entry: Option<&str> = None;
    for (hop, at_site) in view.hops.iter_mut().zip(site) {
        let target = target.filter(|_| hop.kind == "target");
        let ips = if target.is_some() { target.as_slice() } else { &hop.ips[..] };
        // Each place, and whether it is of a carrier's own router; all are when
        // the first address, which names the hop, is.
        let is_router = |ip: IpAddr| hop.kind != "target" && carrier_router(ip);
        let lead = ips.first().is_some_and(|&ip| is_router(ip));
        let (places, routers): (Vec<Place>, Vec<bool>) =
            ips.iter().filter_map(|&ip| Some((lookup(ip)?, lead || is_router(ip)))).unzip();
        // At the node's site, a location in another country is the address's
        // registration, not the router's.
        let plausible = |p: &&Place| !at_site || home.is_empty() || p.region.is_empty() || p.region == home;
        cited |= places.iter().filter(plausible).any(|p| p.cited);
        // A carrier's router abroad, though its address is registered at home.
        let abroad = hop.stage == STAGE_DOMESTIC
            && far.zip(hop.best).is_some_and(|(before, best)| best - before < CROSSING);
        let mut found: Vec<&str> = places
            .iter()
            .zip(&routers)
            .filter(|(p, _)| !abroad && plausible(p))
            .map(|(p, router)| (p.text.as_str(), *router))
            .filter(|(text, router)| !router || LANDINGS.contains(text))
            // Between here and the target these say no more than "in China".
            .filter(|(text, _)| hop.stage != STAGE_DOMESTIC || !matches!(*text, "中国" | "中国 · 北京"))
            .map(|(text, _)| text)
            .collect();
        found.sort_unstable();
        found.dedup();
        hop.location = found.join(" / ");
        if hop.best.is_some() {
            let outside =
                |p: &Place| p.cited && !p.region.is_empty() && p.region != "CN" && !asian(&p.region);
            far = hop.best.filter(|_| {
                places.iter().zip(&routers).any(|(p, router)| !router && plausible(&p) && outside(p))
            });
        }

        if hop.kind == "unknown" {
            let named = places.iter().find_map(|p| p.carrier.map(|c| (c, p)));
            hop.carrier = named.map(|(c, _)| c);
            match named {
                // A Chinese carrier's router outside the mainland, or at an
                // overseas node's site, is its international network.
                Some((carrier, p)) if p.region != "CN" || (at_site && home != "CN") => {
                    hop.kind = "transit";
                    hop.title = match carrier {
                        "电信" => "电信 CTG",
                        "联通" => "联通 10099",
                        _ => "移动 CMI",
                    }
                    .into();
                    left_origin = true;
                }
                Some((carrier, _)) => hop.title = format!("中国{carrier}"),
                None if at_site && hop.stage == STAGE_ORIGIN && !left_origin => {
                    hop.kind = if hop.ttl == 1 { "gateway" } else { "origin" };
                    hop.title = if hop.ttl == 1 { "机房网关".into() } else { "机房网络".into() };
                }
                None => {}
            }
        }
        if left_origin && hop.stage == STAGE_ORIGIN {
            hop.stage = STAGE_TRANSIT;
        }
        if let Some(best) = hop.best.filter(|_| hop.stage == STAGE_DOMESTIC && !abroad) {
            let first = *landed.get_or_insert(best);
            if entry.is_none() && best - first < SAME_CITY {
                entry = LANDINGS.iter().find(|city| hop.location == **city).copied();
            }
        }
    }
    let next_door = || {
        let near = matches!(home.as_str(), "HK" | "MO") && landed.is_some_and(|best| best < NEXT_DOOR);
        near.then_some("广州")
    };
    let city = entry.and_then(|place| place.rsplit(" · ").next());
    view.entry = city.or_else(next_door).unwrap_or_default().to_owned();
    finish_chain(view);
    cited
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one_address(mut address: [u8; 4]) -> (Vec<u8>, usize) {
        let entry = HEADER + usize::from(u16::from_be_bytes(address[..2].try_into().unwrap())) * 8;
        let mut data = vec![0; INDEX_END];
        let text = "中国|湖北省|武汉市|联通|CN".as_bytes();
        data.extend(text);
        let segment = data.len();
        let pointer = (segment as u32).to_le_bytes();
        data[..2].copy_from_slice(&3u16.to_le_bytes());
        data[8..12].copy_from_slice(&pointer);
        data[12..16].copy_from_slice(&pointer);
        data[16] = 4;
        data[18] = 4;
        data[entry..entry + 4].copy_from_slice(&pointer);
        data[entry + 4..entry + 8].copy_from_slice(&pointer);
        address.reverse();
        data.extend(address);
        data.extend(address);
        data.extend((text.len() as u16).to_le_bytes());
        data.extend((INDEX_END as u32).to_le_bytes());
        (data, entry)
    }

    #[test]
    fn reads_addresses_and_rejects_out_of_bounds_segments() {
        let ip = [220, 202, 13, 197];
        let (data, entry) = one_address(ip);
        let database = Xdb::parse(data.clone()).unwrap();
        assert_eq!(
            database.search(ip).and_then(parse_place).map(|p| p.text).as_deref(),
            Some("中国 · 湖北 · 武汉")
        );
        assert!(database.search([220, 202, 13, 198]).is_none());
        let mut corrupt = data.clone();
        corrupt[entry + 4..entry + 8].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(Xdb::parse(corrupt).is_err());
        let mut corrupt = data;
        let last_pointer = corrupt.len() - 4;
        corrupt[last_pointer..].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(Xdb::parse(corrupt).is_err());
    }

    #[test]
    fn reads_location_region_and_carrier() {
        let text = |t: &str| parse_place(t).map(|p| p.text);
        assert_eq!(text("中国|湖北省|武汉市|联通|CN").as_deref(), Some("中国 · 湖北 · 武汉"));
        assert_eq!(text("中国|北京市|北京市|联通|CN").as_deref(), Some("中国 · 北京"));
        assert_eq!(text("United States|California|Los Angeles|0|US").as_deref(), Some("美国 · Los Angeles"));
        assert_eq!(text("0|0|0|0|00"), None);
        assert_eq!(text("Reserved|Reserved|Reserved|0|0"), None);
        assert_eq!(text("内网IP|局域网|0|0|0"), None);
        let hk = parse_place("中国|香港特别行政区|0|联通|CN").unwrap();
        assert_eq!((hk.text.as_str(), hk.region.as_str(), hk.carrier), ("中国 · 香港", "HK", Some("联通")));
        assert_eq!(parse_place("中国|北京市|北京市|CNC集团|CN").unwrap().carrier, Some("联通"));
        assert_eq!(parse_place("United States|California|Los Angeles|0|US").unwrap().carrier, None);
    }

    /// A Los Angeles node to Hubei Unicom, as traced: the carrier's routers
    /// are announced by nobody, and the first two are registered in Beijing
    /// though they answer in under a millisecond.
    #[test]
    fn unannounced_carrier_routers_are_named_and_misplaced_ones_left_unplaced() {
        use super::super::lines::{classify, Probe, UNNAMED};
        let table = asn::from_text(
            "219.158.27.0\t219.158.47.255\t4837\tCN\tCHINA169-Backbone - CHINA UNICOM China169 Backbone\n\
             220.202.0.0\t220.202.63.255\t4837\tCN\tCHINA169-Backbone - CHINA UNICOM China169 Backbone\n\
             184.104.0.0\t184.105.255.255\t6939\tUS\tHURRICANE - Hurricane Electric LLC\n",
        );
        let hop = |ip: &str, best: Option<f64>| Probe {
            ips: if ip.is_empty() { vec![] } else { vec![ip.parse().unwrap()] },
            sent: 3,
            recv: if best.is_some() { 3 } else { 0 },
            best,
            avg: best,
        };
        let probes = [
            hop("203.0.113.1", Some(0.1)),
            hop("203.0.113.2", Some(0.5)),
            hop("", None),
            hop("118.26.151.30", Some(0.6)),
            hop("162.219.85.173", Some(137.0)),
            hop("210.14.165.33", Some(131.5)),
            hop("210.78.7.42", Some(164.7)),
            hop("219.158.45.65", Some(140.1)),
            hop("220.202.21.230", Some(145.8)),
            hop("220.202.13.197", Some(146.0)),
        ];
        let target = Some("220.202.13.197".parse().unwrap());
        let mut view = classify(Some(&table), &probes, true, target, "US");
        assert_eq!(view.hops[0].title, UNNAMED);
        let lookup = |ip: IpAddr| {
            let text = match ip.to_string().as_str() {
                "203.0.113.1" | "203.0.113.2" => "United States|California|Los Angeles|0|US",
                "118.26.151.30" => "中国|北京市|北京市|联通|CN",
                "162.219.85.173" => "中国|香港特别行政区|0|联通|CN",
                "210.14.165.33" => "中国|北京市|北京市|CNC集团|CN",
                "210.78.7.42" => "中国|上海市|上海市|CNC集团|CN",
                "219.158.45.65" => "中国|北京市|北京市|联通|CN",
                _ => "中国|湖北省|武汉市|联通|CN",
            };
            parse_place(text)
        };
        assert!(annotate(&mut view, target, "US", lookup));
        let shown: Vec<(&str, &str, u8)> =
            view.hops.iter().map(|h| (h.title.as_str(), h.location.as_str(), h.stage)).collect();
        assert_eq!(
            shown[..8],
            [
                ("机房网关", "美国 · Los Angeles", STAGE_ORIGIN),
                ("机房网络", "美国 · Los Angeles", STAGE_ORIGIN),
                ("", "", STAGE_ORIGIN),
                ("联通 10099", "", STAGE_TRANSIT),
                ("联通 10099", "中国 · 香港", STAGE_TRANSIT),
                ("联通 9929", "", 3),
                ("联通 9929", "中国 · 上海", 3),
                ("联通 4837", "", 3),
            ]
        );
        assert_eq!(view.via, "联通 10099");
        assert_eq!(view.chain[1].label, "联通 10099");
        assert_eq!(view.chain[2].label, "联通 9929");

        let mut through_he = probes.clone();
        through_he[4] = hop("184.104.0.1", Some(137.0));
        let mut view = classify(Some(&table), &through_he, true, target, "US");
        annotate(&mut view, target, "US", lookup);
        assert_eq!(view.chain[1].label, "联通 10099 → HE");
        assert_eq!(view.line.as_ref().map(|l| l.tier.name), Some("9929"), "naming does not rate");
    }

    /// Telecom's router in San Jose is registered in Shanghai; the backbone
    /// after it is where the path lands.
    #[test]
    fn a_landing_city_needs_the_ocean_crossed() {
        use super::super::lines::{classify, Probe};
        let table = asn::from_text(
            "63.216.0.0\t63.223.255.255\t3491\tUS\tPCCW\n\
             218.30.0.0\t218.30.255.255\t4134\tCN\tCHINANET-BACKBONE\n\
             202.97.0.0\t202.97.127.255\t4134\tCN\tCHINANET-BACKBONE\n",
        );
        let probes = [
            ("63.222.0.1", 1.5),
            // Two routers answer, one a backbone's.
            ("63.223.0.1 202.97.0.3", 174.0),
            ("218.30.0.1", 176.6),
            ("202.97.0.1", 196.0),
            ("202.97.0.2", 199.0),
            // Announced by nobody, and registered at head office.
            ("203.0.113.9", 221.0),
        ]
        .map(|(ip, ms)| Probe {
            ips: ip.split(' ').map(|ip| ip.parse().unwrap()).collect(),
            sent: 3,
            recv: 3,
            best: Some(ms),
            avg: Some(ms),
        });
        let target = "218.30.0.9".parse().ok();
        let mut view = classify(Some(&table), &probes, false, target, "SG");
        annotate(&mut view, target, "SG", |ip| {
            parse_place(match ip.to_string().as_str() {
                "63.222.0.1" | "63.223.0.1" => "United States|California|San Jose|PCCW|US",
                "202.97.0.2" => "中国|甘肃省|兰州市|电信|CN",
                "202.97.0.3" | "203.0.113.9" => "中国|北京市|北京市|中国电信|CN",
                _ => "中国|上海市|上海市|电信|CN",
            })
        });
        let shown: Vec<&str> = view.hops.iter().map(|h| h.location.as_str()).collect();
        assert_eq!(shown[1..], ["美国 · San Jose", "", "中国 · 上海", "", ""]);
        assert_eq!(view.entry, "上海");
    }

    #[test]
    fn a_hong_kong_path_lands_next_door_only_when_it_is_that_near() {
        use super::super::lines::{classify, Probe};
        let table = asn::from_text("219.158.0.0\t219.158.127.255\t4837\tCN\tCHINA169-Backbone\n");
        let target = "219.158.0.9".parse().ok();
        let entry = |hops: &[(&str, f64)], home: &str| {
            let probes: Vec<Probe> = hops
                .iter()
                .map(|(ip, ms)| Probe {
                    ips: vec![ip.parse().unwrap()],
                    sent: 3,
                    recv: 3,
                    best: Some(*ms),
                    avg: Some(*ms),
                })
                .collect();
            let mut view = classify(Some(&table), &probes, false, target, home);
            annotate(&mut view, target, home, |ip| {
                parse_place(match ip.to_string().as_str() {
                    "219.158.0.1" => "中国|北京市|北京市|联通|CN",
                    "219.158.0.2" => "中国|上海市|上海市|联通|CN",
                    _ => "0|0|0|0|0",
                })
            });
            view.entry
        };
        let (gateway, unplaced, shanghai) = (("203.0.113.1", 0.3), "219.158.0.1", "219.158.0.2");
        assert_eq!(entry(&[gateway, (unplaced, 5.0)], "HK"), "广州");
        assert_eq!(entry(&[gateway, (unplaced, 5.0), (shanghai, 30.0)], "HK"), "广州", "a city further on");
        assert_eq!(
            entry(&[gateway, (unplaced, 38.0)], "HK"),
            "",
            "registered in Hong Kong, standing elsewhere"
        );
        assert_eq!(entry(&[gateway, (unplaced, 5.0)], "SG"), "");
        assert_eq!(entry(&[gateway, (unplaced, 32.0), (shanghai, 33.0)], "JP"), "上海");
    }

    #[test]
    fn fallback_country_belongs_to_the_address_range() {
        let table = asn::from_text(
            "1.0.0.0\t1.0.0.255\t13335\tAU\tCloudflare\n\
             1.0.1.0\t1.0.1.255\t13335\tSG\tCloudflare\n",
        );
        let found = place(None, Some(&table), "1.0.1.1".parse().unwrap()).unwrap();
        assert_eq!((found.text.as_str(), found.region.as_str(), found.cited), ("新加坡", "SG", false));
        assert_eq!(place(None, Some(&table), "10.1.0.1".parse().unwrap()), None);
    }
}
