//! Approximate hop locations from ip2region's offline IPv4 XDB table, held
//! while route tasks exist and refreshed monthly. IPv6 hops, which would need
//! its 37 MB table, fall back to the address range's registered country from
//! the ASN table. Looking up a trace never sends its addresses anywhere.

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
use super::lines::{country_name, Hop};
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

fn location(text: &str) -> Option<String> {
    // Country | Province | City | ISP | ISO code
    let mut parts = Vec::new();
    for raw in text.split('|').take(3) {
        let name = raw.trim().trim_end_matches("特别行政区").trim_end_matches(['省', '市']);
        if !matches!(name, "" | "0" | "内网IP" | "局域网")
            && !name.eq_ignore_ascii_case("reserved")
            && !parts.contains(&name)
        {
            parts.push(name);
        }
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// Fills each hop's `location` from its addresses, the target hop's from the
/// address traced. Whether any came from ip2region, which then needs citing.
pub(super) fn locate(hops: &mut [Hop], target: Option<IpAddr>, networks: Option<&asn::Table>) -> bool {
    let database = current();
    let mut cited = false;
    for hop in hops {
        let target = target.filter(|_| hop.kind == "target");
        let ips = if target.is_some() { target.as_slice() } else { &hop.ips[..] };
        let mut found: Vec<String> = Vec::new();
        for &ip in ips {
            if let Some((location, from_ip2region)) = place(database.as_deref(), networks, ip) {
                cited |= from_ip2region;
                found.push(location);
            }
        }
        found.sort_unstable();
        found.dedup();
        hop.location = found.join(" / ");
    }
    cited
}

fn place(database: Option<&Xdb>, networks: Option<&asn::Table>, ip: IpAddr) -> Option<(String, bool)> {
    let ip = ip.to_canonical();
    if !public(ip) {
        return None;
    }
    let text = match ip {
        IpAddr::V4(ip) => database.and_then(|table| table.search(ip.octets())),
        IpAddr::V6(_) => None,
    };
    if let Some(found) = text.and_then(location) {
        return Some((found, true));
    }
    let (_, code) = networks?.lookup(ip)?;
    let code = std::str::from_utf8(&code).ok()?;
    let label =
        country_name(code).or_else(|| code.bytes().all(|b| b.is_ascii_uppercase()).then_some(code))?;
    Some((label.to_owned(), false))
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
        assert_eq!(database.search(ip).and_then(location).as_deref(), Some("中国 · 湖北 · 武汉"));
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
    fn summarizes_city_or_region_without_placeholders() {
        assert_eq!(location("中国|湖北省|武汉市|联通|CN").as_deref(), Some("中国 · 湖北 · 武汉"));
        assert_eq!(location("中国|北京市|北京市|联通|CN").as_deref(), Some("中国 · 北京"));
        assert_eq!(location("中国|香港特别行政区|0|联通|CN").as_deref(), Some("中国 · 香港"));
        assert_eq!(location("0|0|0|0|00"), None);
        assert_eq!(location("Reserved|Reserved|Reserved|0|0"), None);
        assert_eq!(location("内网IP|局域网|0|0|0"), None);
    }

    #[test]
    fn fallback_country_belongs_to_the_address_range() {
        let table = asn::from_text(
            "1.0.0.0\t1.0.0.255\t13335\tAU\tCloudflare\n\
             1.0.1.0\t1.0.1.255\t13335\tSG\tCloudflare\n",
        );
        assert_eq!(place(None, Some(&table), "1.0.1.1".parse().unwrap()), Some(("新加坡".into(), false)));
        assert_eq!(place(None, Some(&table), "10.1.0.1".parse().unwrap()), None);
    }
}
