//! Address to network (ASN) lookups, from iptoasn.com's free table of announced
//! prefixes. Kept on disk beside the database, refreshed weekly, and held in
//! memory only while some route task exists: about 720,000 ranges, which pack
//! into some ten megabytes here.
//!
//! The table records who announces a prefix, which for a router's interface is
//! often nobody (CN2's 59.43/16) or a sister network (PCCW's routers under AS31713
//! Gateway Communications). `lines` corrects the cases that matter.

use std::io::{BufRead, BufReader};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime};

use anyhow::{bail, Context, Result};
use futures_core::Stream;
use tokio::io::AsyncWriteExt;
use tracing::{info, warn};

use crate::Shared;

const URL: &str = "https://iptoasn.com/data/ip2asn-combined.tsv.gz";
const FILE: &str = "ip2asn-combined.tsv.gz";
/// The table changes daily; a week old still names nearly every network right.
const REFRESH: Duration = Duration::from_secs(7 * 86_400);
/// After a failed download.
const RETRY: Duration = Duration::from_secs(3_600);
/// The compressed file is about 11 MB.
const MAX_DOWNLOAD: u64 = 64 << 20;
/// A file with fewer is truncated or something else, and is not installed.
const MIN_RANGES: usize = 100_000;

pub struct Table {
    v4: Vec<(u32, u32, u32, [u8; 2])>,
    v6: Vec<(u128, u128, u32, [u8; 2])>,
    /// `(asn, start, end)` into `text`, sorted by ASN: `CC\tdescription`.
    names: Vec<(u32, u32, u32)>,
    text: String,
}

impl Table {
    /// Reads the TSV: `start end asn country description`. Unannounced ranges
    /// (ASN 0) are left out, and touching ranges of one ASN are merged.
    pub fn parse(input: impl BufRead) -> Result<Table> {
        let mut table = Table { v4: Vec::new(), v6: Vec::new(), names: Vec::new(), text: String::new() };
        let mut named = std::collections::HashSet::new();
        for line in input.lines() {
            let line = line?;
            let mut f = line.split('\t');
            let (Some(start), Some(end), Some(asn), Some(country), Some(description)) =
                (f.next(), f.next(), f.next(), f.next(), f.next())
            else {
                continue;
            };
            let Ok(asn) = asn.parse::<u32>() else { continue };
            if asn == 0 {
                continue;
            }
            let code = country.as_bytes().try_into().unwrap_or_default();
            match (start.parse::<IpAddr>(), end.parse::<IpAddr>()) {
                (Ok(IpAddr::V4(s)), Ok(IpAddr::V4(e))) => {
                    push(&mut table.v4, u32::from(s), u32::from(e), asn, code)
                }
                (Ok(IpAddr::V6(s)), Ok(IpAddr::V6(e))) => {
                    push(&mut table.v6, u128::from(s), u128::from(e), asn, code)
                }
                _ => continue,
            }
            if named.insert(asn) {
                let start = table.text.len() as u32;
                table.text.push_str(country);
                table.text.push('\t');
                table.text.push_str(description);
                table.names.push((asn, start, table.text.len() as u32));
            }
        }
        table.v4.sort_unstable();
        table.v6.sort_unstable();
        table.names.sort_unstable();
        table.v4.shrink_to_fit();
        table.v6.shrink_to_fit();
        table.names.shrink_to_fit();
        table.text.shrink_to_fit();
        Ok(table)
    }

    pub fn ranges(&self) -> usize {
        self.v4.len() + self.v6.len()
    }

    /// Network and registered country of this address range.
    pub fn lookup(&self, ip: IpAddr) -> Option<(u32, [u8; 2])> {
        fn find<T: Ord + Copy>(ranges: &[(T, T, u32, [u8; 2])], key: T) -> Option<(u32, [u8; 2])> {
            let i = ranges.partition_point(|r| r.0 <= key).checked_sub(1)?;
            (ranges[i].1 >= key).then_some((ranges[i].2, ranges[i].3))
        }
        match ip {
            IpAddr::V4(v4) => find(&self.v4, u32::from(v4)),
            IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
                Some(v4) => find(&self.v4, u32::from(v4)),
                None => find(&self.v6, u128::from(v6)),
            },
        }
    }

    /// The registered country and the description, as `HANDLE - Name`.
    pub fn describe(&self, asn: u32) -> Option<(&str, &str)> {
        let i = self.names.binary_search_by_key(&asn, |n| n.0).ok()?;
        let (_, start, end) = self.names[i];
        self.text[start as usize..end as usize].split_once('\t')
    }
}

/// Appends a range, extending the last one when it is the same ASN and adjacent,
/// as the file lists ranges in order.
fn push<T: Copy + PartialOrd + std::ops::Add<Output = T> + From<u8>>(
    v: &mut Vec<(T, T, u32, [u8; 2])>,
    s: T,
    e: T,
    asn: u32,
    country: [u8; 2],
) {
    if let Some(last) = v.last_mut() {
        if last.2 == asn && last.3 == country && last.1 < s && last.1 + T::from(1) == s {
            last.1 = e;
            return;
        }
    }
    v.push((s, e, asn, country));
}

static TABLE: RwLock<Option<Arc<Table>>> = RwLock::new(None);
static DIR: RwLock<Option<PathBuf>> = RwLock::new(None);
/// Wakes [`keep_fresh`] when the first task is saved, so the table arrives
/// without waiting for the next hourly look.
static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();

pub fn current() -> Option<Arc<Table>> {
    TABLE.read().unwrap_or_else(|e| e.into_inner()).clone()
}

#[cfg(test)]
pub fn install(table: Option<Table>) {
    *TABLE.write().unwrap_or_else(|e| e.into_inner()) = table.map(Arc::new);
}

/// Where the file lives: the database's directory.
pub fn init(database: &str) {
    let dir = Path::new(database).parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    *DIR.write().unwrap_or_else(|e| e.into_inner()) = Some(dir.to_path_buf());
}

pub fn wake() {
    WAKE.notify_one();
}

pub(super) fn directory() -> Option<PathBuf> {
    DIR.read().unwrap_or_else(|e| e.into_inner()).clone()
}

fn load(path: &Path) -> Result<Table> {
    let file = std::fs::File::open(path)?;
    let table = Table::parse(BufReader::new(flate2::read::GzDecoder::new(file)))?;
    if table.ranges() < MIN_RANGES {
        bail!("only {} ranges", table.ranges());
    }
    Ok(table)
}

pub(super) fn age(path: &Path) -> Option<Duration> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(SystemTime::now().duration_since(modified).unwrap_or_default())
}

/// Holds the table while route tasks exist: downloads it when missing or a
/// week old, loads it, and lets it go when the last task is deleted.
pub async fn keep_fresh(app: Shared) {
    let Some(dir) = directory() else { return };
    let path = dir.join(FILE);
    let mut failed_at: Option<tokio::time::Instant> = None;
    loop {
        let wanted = tokio::task::block_in_place(|| super::any_tasks(&app.db)).unwrap_or(false);
        if !wanted {
            *TABLE.write().unwrap_or_else(|e| e.into_inner()) = None;
        } else {
            let stale = age(&path).is_none_or(|a| a > REFRESH);
            let may_try = failed_at.is_none_or(|t| t.elapsed() >= RETRY);
            if stale && may_try {
                match download(&path).await {
                    Ok(()) => {
                        failed_at = None;
                        *TABLE.write().unwrap_or_else(|e| e.into_inner()) = None;
                    }
                    Err(e) => {
                        failed_at = Some(tokio::time::Instant::now());
                        warn!("downloading the ASN table failed; routes show addresses without networks until it succeeds: {e:#}");
                    }
                }
            }
            if current().is_none() && path.exists() {
                let file = path.clone();
                match tokio::task::spawn_blocking(move || load(&file)).await {
                    Ok(Ok(table)) => {
                        info!("ASN table loaded: {} ranges", table.ranges());
                        *TABLE.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(table));
                    }
                    Ok(Err(e)) => {
                        warn!("reading the ASN table failed; downloading it again on the next look: {e:#}");
                        let _ = tokio::fs::remove_file(&path).await;
                    }
                    Err(e) => warn!("reading the ASN table failed: {e}"),
                }
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(3_600)) => {}
            _ = WAKE.notified() => {}
        }
    }
}

/// Fetches the file to a temporary name, checks that it reads as a table, and
/// moves it into place.
async fn download(path: &Path) -> Result<()> {
    let partial = path.with_extension("part");
    let total = download_to(URL, &partial, MAX_DOWNLOAD).await?;
    let check = partial.clone();
    let checked = tokio::task::spawn_blocking(move || load(&check).map(|t| t.ranges())).await?;
    match checked {
        Ok(ranges) => {
            tokio::fs::rename(&partial, path).await?;
            info!("ASN table downloaded: {ranges} ranges, {total} bytes");
            Ok(())
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&partial).await;
            Err(e.context("the download does not read as a table"))
        }
    }
}

pub(super) async fn download_to(url: &str, path: &Path, max_size: u64) -> Result<u64> {
    // Its own client: the shared one gives up after 15 s, which a slow link
    // spends on the first megabyte.
    let client = reqwest::Client::builder().timeout(Duration::from_secs(600)).build()?;
    let response = client.get(url).send().await?.error_for_status()?;
    if let Some(size) = response.content_length().filter(|&n| n > max_size) {
        bail!("{size} bytes is past the {max_size}-byte ceiling");
    }
    let mut file = tokio::fs::File::create(path).await.with_context(|| path.display().to_string())?;
    let mut stream = response.bytes_stream();
    let mut total = 0u64;
    while let Some(chunk) = next(&mut stream).await {
        let chunk = chunk?;
        total += chunk.len() as u64;
        if total > max_size {
            drop(file);
            let _ = tokio::fs::remove_file(path).await;
            bail!("past the {max_size}-byte ceiling");
        }
        file.write_all(&chunk).await?;
    }
    file.sync_all().await?;
    Ok(total)
}

async fn next<S: Stream + Unpin>(stream: &mut S) -> Option<S::Item> {
    std::future::poll_fn(|cx| std::pin::Pin::new(&mut *stream).poll_next(cx)).await
}

/// For tests: a table from TSV text.
#[cfg(test)]
pub fn from_text(text: &str) -> Table {
    Table::parse(BufReader::new(text.as_bytes())).unwrap()
}
