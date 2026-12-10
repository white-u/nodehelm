//! Route tracing: the routers a TCP connection to a target crosses, found the
//! way `traceroute -M tcpconn` finds them, without raw sockets.
//!
//! Each probe is an ordinary non-blocking connect from a socket whose TTL (hop
//! limit) is set to the hop being asked about. The router where it runs out
//! answers with ICMP time exceeded, which the kernel files on the socket's
//! error queue once `IP_RECVERR` is on, naming the router as the offender. The
//! target itself completes the handshake or refuses it. Nothing here needs a
//! capability: the agent runs as its own user under `NoNewPrivileges`.
//!
//! Every probe has its own source port, so load balancers that hash on ports
//! send them down different paths: a hop can answer from several addresses and
//! the path can differ in length by a hop or two between probes. The hub judges
//! a route by its networks rather than its addresses for that reason.

use std::collections::hash_map::RandomState;
use std::collections::BTreeMap;
use std::hash::BuildHasher;
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, Semaphore};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

#[derive(Deserialize, Clone, PartialEq, Debug)]
pub struct RouteTask {
    pub id: i64,
    pub target: String,
    #[serde(default)]
    pub revision: i64,
    /// Seconds between traces.
    pub interval: u64,
}

/// Ceiling on route tasks, for the same reason as `MAX_PING_TASKS`: the list
/// comes from the hub and is bounded rather than trusted. A trace sends up to
/// ninety connects, so this is a quarter of that ceiling.
pub const MAX_ROUTE_TASKS: usize = 16;
/// The hub offers 10 minutes to a day; anything outside is clamped here too.
const MIN_INTERVAL: u64 = 600;
const MAX_INTERVAL: u64 = 86_400;
/// Manual traces waiting for the gate beyond this are dropped.
const MAX_PENDING_MANUAL: usize = 4;

const MAX_HOPS: u8 = 30;
/// TTLs probed at once in the first round. Every TTL past the target in the
/// batch that reaches it also completes a handshake, so a wider batch would
/// open more connections to the target for a faster trace.
const BATCH: u8 = 6;
const ROUNDS: u32 = 3;
/// Wait for one probe. Under the kernel's first SYN retransmit, so a probe
/// never sends twice.
const PROBE_TIMEOUT: Duration = Duration::from_millis(900);
/// Between rounds: routers rate-limit the ICMP they send, and back-to-back
/// probes of the same hop read as loss.
const ROUND_GAP: Duration = Duration::from_millis(500);
/// As the latency probe: the first address that completes a handshake within
/// this, out of the first three the resolver lists, is the one traced.
const CHOOSE_DEADLINE: Duration = Duration::from_millis(900);
const MAX_ADDRS: usize = 3;

/// What became of one probe.
#[derive(Debug, Clone, PartialEq)]
// Built only by the Linux probes and the tests.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub enum Outcome {
    /// ICMP time exceeded from a router, with the round trip in ms.
    Hop(IpAddr, f64),
    /// ICMP destination unreachable: the path ends at this router, short of
    /// the target, unless the router is the target itself.
    Unreachable(IpAddr, f64),
    /// The target completed or refused the handshake.
    Reached(f64),
    /// No answer within [`PROBE_TIMEOUT`].
    Silent,
    /// The probe could not be sent.
    Failed,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Hop {
    pub ttl: u8,
    pub ips: Vec<IpAddr>,
    pub sent: u8,
    pub recv: u8,
    /// Round trips in ms to a tenth, absent when nothing answered.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avg: Option<f64>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Trace {
    /// The address traced, absent when the name did not resolve.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<IpAddr>,
    pub reached: bool,
    pub hops: Vec<Hop>,
    /// `resolve` (no address), `socket` (no probe could be sent) or
    /// `unsupported` (not Linux).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
}

impl Trace {
    fn failed(error: &'static str, address: Option<IpAddr>) -> Self {
        Trace { address, reached: false, hops: Vec::new(), error: Some(error) }
    }
}

/// Resolves `target` (`host:port`) and traces the first address that
/// completes a handshake, or the first address at all when none does: a
/// target that refuses foreign connections still has a path worth showing.
/// Blocking; run it off the runtime.
pub fn trace(target: &str) -> Trace {
    let Ok(addrs) = target.to_socket_addrs() else { return Trace::failed("resolve", None) };
    let addrs: Vec<SocketAddr> = addrs.take(MAX_ADDRS).collect();
    let Some(&first) = addrs.first() else { return Trace::failed("resolve", None) };
    let chosen = addrs
        .iter()
        .copied()
        .find(|a| TcpStream::connect_timeout(a, CHOOSE_DEADLINE).is_ok())
        .unwrap_or(first);
    if !sys::SUPPORTED {
        return Trace::failed("unsupported", Some(chosen.ip()));
    }
    let mut trace = walk(|ttls| sys::batch(chosen, ttls, PROBE_TIMEOUT), std::thread::sleep);
    trace.address = Some(chosen.ip());
    trace
}

/// The rounds of a trace over `probe`, which sends one probe per TTL at once
/// and reports each outcome; `pause` waits between rounds. Separate from the
/// sockets so the rules can be tested anywhere.
///
/// The first round climbs in batches until the target answers, a router
/// reports the destination unreachable, or [`MAX_HOPS`] is passed; silent hops
/// cost only the batch's wait, so there is no stopping early on silence, which
/// rate-limited routers produce in runs. Later rounds probe every hop up to
/// where the first ended -- the target, or the last hop that answered.
fn walk(mut probe: impl FnMut(&[u8]) -> Vec<(u8, Outcome)>, mut pause: impl FnMut(Duration)) -> Trace {
    #[derive(Default)]
    struct Acc {
        sent: u8,
        ips: Vec<IpAddr>,
        rtts: Vec<f64>,
    }
    let mut acc: BTreeMap<u8, Acc> = BTreeMap::new();
    // The lowest TTL the target answered at, and the lowest a router declared
    // the destination unreachable at. Nothing past either is a hop.
    let mut reach: Option<u8> = None;
    let mut wall: Option<u8> = None;
    let mut answered = false;
    let mut furthest = 0u8;
    let record = |acc: &mut BTreeMap<u8, Acc>, ttl: u8, outcome: &Outcome| {
        let hop = acc.entry(ttl).or_default();
        hop.sent += 1;
        let (ip, rtt) = match outcome {
            Outcome::Hop(ip, rtt) | Outcome::Unreachable(ip, rtt) => (Some(*ip), *rtt),
            Outcome::Reached(rtt) => (None, *rtt),
            Outcome::Silent | Outcome::Failed => return,
        };
        if let Some(ip) = ip.filter(|ip| !hop.ips.contains(ip)) {
            hop.ips.push(ip);
        }
        hop.rtts.push(rtt);
    };
    let end_of = |reach: &mut Option<u8>, wall: &mut Option<u8>, results: &[(u8, Outcome)]| {
        for (ttl, outcome) in results {
            match outcome {
                Outcome::Reached(_) => *reach = Some(reach.map_or(*ttl, |r| r.min(*ttl))),
                Outcome::Unreachable(..) => *wall = Some(wall.map_or(*ttl, |w| w.min(*ttl))),
                _ => {}
            }
        }
    };

    let mut ttl = 1u8;
    while ttl <= MAX_HOPS && reach.is_none() && wall.is_none() {
        let last = (ttl + BATCH - 1).min(MAX_HOPS);
        let results = probe(&(ttl..=last).collect::<Vec<_>>());
        end_of(&mut reach, &mut wall, &results);
        let end = reach.into_iter().chain(wall).min().unwrap_or(last);
        for (t, outcome) in results.iter().filter(|(t, _)| *t <= end) {
            record(&mut acc, *t, outcome);
            if !matches!(outcome, Outcome::Silent | Outcome::Failed) {
                furthest = furthest.max(*t);
            }
            answered |= !matches!(outcome, Outcome::Failed);
        }
        ttl = last + 1;
    }
    if !answered {
        return Trace::failed("socket", None);
    }
    let mut end = reach.into_iter().chain(wall).min().unwrap_or(furthest);
    for _ in 1..ROUNDS {
        if end == 0 {
            break;
        }
        pause(ROUND_GAP);
        let results = probe(&(1..=end).collect::<Vec<_>>());
        end_of(&mut reach, &mut wall, &results);
        for (t, outcome) in &results {
            record(&mut acc, *t, outcome);
        }
        // A shorter path in a later round moves the end in.
        end = end.min(reach.into_iter().chain(wall).min().unwrap_or(end));
    }

    let tenth = |ms: f64| (ms * 10.0).round() / 10.0;
    let hops = acc
        .into_iter()
        .filter(|(t, _)| *t <= end)
        .map(|(ttl, a)| {
            let recv = a.rtts.len() as u8;
            let best = a.rtts.iter().copied().reduce(f64::min).map(tenth);
            let avg = (recv > 0).then(|| tenth(a.rtts.iter().sum::<f64>() / f64::from(recv)));
            Hop { ttl, ips: a.ips, sent: a.sent, recv, best, avg }
        })
        .collect();
    Trace { address: None, reached: reach.is_some_and(|r| r <= end), hops, error: None }
}

#[cfg(target_os = "linux")]
mod sys {
    //! The probes themselves: a non-blocking connect per TTL, and the error
    //! queue read back when the kernel flags the socket.

    use std::io;
    use std::mem::{size_of, zeroed};
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
    use std::time::{Duration, Instant};

    use super::Outcome;

    pub const SUPPORTED: bool = true;

    /// `ee_origin` of an ICMP or ICMPv6 report.
    const ORIGIN_ICMP: u8 = 2;
    const ORIGIN_ICMP6: u8 = 3;
    /// Time exceeded: ICMP type 11, ICMPv6 type 3.
    const TIME_EXCEEDED: u8 = 11;
    const TIME_EXCEEDED6: u8 = 3;
    /// Destination unreachable: ICMP type 3, ICMPv6 type 1.
    const UNREACHABLE: u8 = 3;
    const UNREACHABLE6: u8 = 1;

    fn setopt(fd: RawFd, level: i32, name: i32, value: i32) -> io::Result<()> {
        // SAFETY: `value` outlives the call and its size is passed alongside.
        let r = unsafe {
            libc::setsockopt(
                fd,
                level,
                name,
                (&value as *const i32).cast(),
                size_of::<i32>() as libc::socklen_t,
            )
        };
        if r < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn sockaddr(addr: SocketAddr) -> (libc::sockaddr_storage, libc::socklen_t) {
        // SAFETY: an all-zero sockaddr_storage is valid, and each arm writes the
        // family's own struct, which fits inside it, through a cast pointer.
        unsafe {
            let mut storage: libc::sockaddr_storage = zeroed();
            match addr {
                SocketAddr::V4(a) => {
                    let sin = &mut *(&mut storage as *mut libc::sockaddr_storage).cast::<libc::sockaddr_in>();
                    sin.sin_family = libc::AF_INET as libc::sa_family_t;
                    sin.sin_port = a.port().to_be();
                    sin.sin_addr = libc::in_addr { s_addr: u32::from_ne_bytes(a.ip().octets()) };
                    (storage, size_of::<libc::sockaddr_in>() as libc::socklen_t)
                }
                SocketAddr::V6(a) => {
                    let sin6 =
                        &mut *(&mut storage as *mut libc::sockaddr_storage).cast::<libc::sockaddr_in6>();
                    sin6.sin6_family = libc::AF_INET6 as libc::sa_family_t;
                    sin6.sin6_port = a.port().to_be();
                    sin6.sin6_addr = libc::in6_addr { s6_addr: a.ip().octets() };
                    sin6.sin6_scope_id = a.scope_id();
                    (storage, size_of::<libc::sockaddr_in6>() as libc::socklen_t)
                }
            }
        }
    }

    /// A socket with its hop limit set and its connect under way.
    fn open(addr: SocketAddr, ttl: u8) -> io::Result<OwnedFd> {
        let family = if addr.is_ipv6() { libc::AF_INET6 } else { libc::AF_INET };
        // SAFETY: plain syscall; the descriptor is owned at once below.
        let raw =
            unsafe { libc::socket(family, libc::SOCK_STREAM | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC, 0) };
        if raw < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `raw` is a fresh descriptor nothing else owns.
        let fd = unsafe { OwnedFd::from_raw_fd(raw) };
        if addr.is_ipv6() {
            setopt(raw, libc::IPPROTO_IPV6, libc::IPV6_UNICAST_HOPS, i32::from(ttl))?;
            setopt(raw, libc::IPPROTO_IPV6, libc::IPV6_RECVERR, 1)?;
        } else {
            setopt(raw, libc::IPPROTO_IP, libc::IP_TTL, i32::from(ttl))?;
            setopt(raw, libc::IPPROTO_IP, libc::IP_RECVERR, 1)?;
        }
        let (storage, len) = sockaddr(addr);
        // SAFETY: `storage` holds a sockaddr of `len` bytes.
        if unsafe { libc::connect(raw, (&storage as *const libc::sockaddr_storage).cast(), len) } < 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() != Some(libc::EINPROGRESS) {
                return Err(e);
            }
        }
        Ok(fd)
    }

    /// The address a `sockaddr` at `p` holds, v4-mapped addresses unwrapped.
    ///
    /// SAFETY: `p` must point at a sockaddr_in or sockaddr_in6, possibly
    /// unaligned, as the kernel lays out `SO_EE_OFFENDER`.
    unsafe fn offender(p: *const u8) -> Option<IpAddr> {
        // SAFETY: per the contract above; every read is unaligned.
        unsafe {
            match i32::from(std::ptr::read_unaligned(p.cast::<libc::sa_family_t>())) {
                libc::AF_INET => {
                    let sin: libc::sockaddr_in = std::ptr::read_unaligned(p.cast());
                    Some(IpAddr::V4(Ipv4Addr::from(sin.sin_addr.s_addr.to_ne_bytes())))
                }
                libc::AF_INET6 => {
                    let sin6: libc::sockaddr_in6 = std::ptr::read_unaligned(p.cast());
                    let ip = Ipv6Addr::from(sin6.sin6_addr.s6_addr);
                    Some(ip.to_ipv4_mapped().map_or(IpAddr::V6(ip), IpAddr::V4))
                }
                _ => None,
            }
        }
    }

    /// The ICMP report on the socket's error queue, if any: offender, origin,
    /// type.
    fn queued_error(fd: RawFd) -> Option<(IpAddr, u8, u8)> {
        let mut data = [0u8; 64];
        let mut control = [0u64; 64];
        // SAFETY: msghdr is plain data; every pointer set below refers to a
        // buffer that outlives the recvmsg call, with its true length.
        unsafe {
            let mut iov = libc::iovec { iov_base: data.as_mut_ptr().cast(), iov_len: data.len() };
            let mut name: libc::sockaddr_storage = zeroed();
            let mut msg: libc::msghdr = zeroed();
            msg.msg_name = (&mut name as *mut libc::sockaddr_storage).cast();
            msg.msg_namelen = size_of::<libc::sockaddr_storage>() as libc::socklen_t;
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = control.as_mut_ptr().cast();
            msg.msg_controllen = size_of_val(&control) as _;
            if libc::recvmsg(fd, &mut msg, libc::MSG_ERRQUEUE | libc::MSG_DONTWAIT) < 0 {
                return None;
            }
            let mut cmsg = libc::CMSG_FIRSTHDR(&msg);
            while !cmsg.is_null() {
                let header = &*cmsg;
                if (header.cmsg_level == libc::SOL_IP && header.cmsg_type == libc::IP_RECVERR)
                    || (header.cmsg_level == libc::SOL_IPV6 && header.cmsg_type == libc::IPV6_RECVERR)
                {
                    let data = libc::CMSG_DATA(cmsg) as *const u8;
                    let ee: libc::sock_extended_err = std::ptr::read_unaligned(data.cast());
                    // SO_EE_OFFENDER: the sockaddr right after the struct.
                    let ip = offender(data.add(size_of::<libc::sock_extended_err>()))?;
                    return Some((ip, ee.ee_origin, ee.ee_type));
                }
                cmsg = libc::CMSG_NXTHDR(&msg, cmsg);
            }
        }
        None
    }

    fn socket_error(fd: RawFd) -> i32 {
        let mut value: i32 = 0;
        let mut len = size_of::<i32>() as libc::socklen_t;
        // SAFETY: `value` and `len` outlive the call and describe each other.
        unsafe {
            libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_ERROR, (&mut value as *mut i32).cast(), &mut len)
        };
        value
    }

    /// Reads what happened to a probe the kernel has flagged.
    fn settle(fd: RawFd, target: IpAddr, rtt: f64) -> Outcome {
        match queued_error(fd) {
            Some((ip, ORIGIN_ICMP, TIME_EXCEEDED)) | Some((ip, ORIGIN_ICMP6, TIME_EXCEEDED6)) => {
                Outcome::Hop(ip, rtt)
            }
            // The target refusing at the IP layer has still been reached.
            Some((ip, ORIGIN_ICMP, UNREACHABLE)) | Some((ip, ORIGIN_ICMP6, UNREACHABLE6)) if ip == target => {
                Outcome::Reached(rtt)
            }
            Some((ip, ORIGIN_ICMP, UNREACHABLE)) | Some((ip, ORIGIN_ICMP6, UNREACHABLE6)) => {
                Outcome::Unreachable(ip, rtt)
            }
            Some(_) => Outcome::Failed,
            None => match socket_error(fd) {
                0 | libc::ECONNREFUSED => Outcome::Reached(rtt),
                _ => Outcome::Failed,
            },
        }
    }

    /// Probes every TTL in `ttls` at once, waiting up to `timeout` for each.
    pub fn batch(addr: SocketAddr, ttls: &[u8], timeout: Duration) -> Vec<(u8, Outcome)> {
        let mut out = Vec::with_capacity(ttls.len());
        let mut pending: Vec<(u8, OwnedFd, Instant)> = Vec::with_capacity(ttls.len());
        for &ttl in ttls {
            match open(addr, ttl) {
                Ok(fd) => pending.push((ttl, fd, Instant::now())),
                Err(_) => out.push((ttl, Outcome::Failed)),
            }
        }
        let deadline = Instant::now() + timeout;
        while !pending.is_empty() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let mut fds: Vec<libc::pollfd> = pending
                .iter()
                .map(|(_, fd, _)| libc::pollfd { fd: fd.as_raw_fd(), events: libc::POLLOUT, revents: 0 })
                .collect();
            let wait = (deadline - now).as_millis().clamp(1, i32::MAX as u128) as i32;
            // SAFETY: `fds` is a live array of `fds.len()` pollfds.
            if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, wait) } <= 0 {
                continue;
            }
            let mut still = Vec::with_capacity(pending.len());
            for ((ttl, fd, sent), polled) in pending.into_iter().zip(&fds) {
                if polled.revents == 0 {
                    still.push((ttl, fd, sent));
                } else {
                    let rtt = sent.elapsed().as_secs_f64() * 1000.0;
                    out.push((ttl, settle(fd.as_raw_fd(), addr.ip(), rtt)));
                }
            }
            pending = still;
        }
        out.extend(pending.into_iter().map(|(ttl, _, _)| (ttl, Outcome::Silent)));
        out.sort_by_key(|(ttl, _)| *ttl);
        out
    }
}

#[cfg(not(target_os = "linux"))]
mod sys {
    use std::net::SocketAddr;
    use std::time::Duration;

    use super::Outcome;

    pub const SUPPORTED: bool = false;

    pub fn batch(_: SocketAddr, ttls: &[u8], _: Duration) -> Vec<(u8, Outcome)> {
        ttls.iter().map(|&t| (t, Outcome::Failed)).collect()
    }
}

/// The node's route tasks for one session: a loop per task, with one trace at
/// a time across all of them, scheduled or manual.
pub struct Routes {
    running: Vec<(RouteTask, JoinHandle<()>)>,
    manual: Vec<JoinHandle<()>>,
    gate: Arc<Semaphore>,
    tx: mpsc::Sender<Message>,
    seed: RandomState,
}

impl Routes {
    pub fn new(tx: mpsc::Sender<Message>) -> Self {
        Routes {
            running: Vec::new(),
            manual: Vec::new(),
            gate: Arc::new(Semaphore::new(1)),
            tx,
            seed: RandomState::new(),
        }
    }

    /// Replaces the running loops with the hub's list, leaving unchanged tasks
    /// on their timers.
    pub fn replace(&mut self, mut wanted: Vec<RouteTask>) {
        if wanted.len() > MAX_ROUTE_TASKS {
            eprintln!("hub asked for {} route tasks, running {MAX_ROUTE_TASKS}", wanted.len());
            wanted.truncate(MAX_ROUTE_TASKS);
        }
        self.running.retain(|(task, handle)| {
            let keep = wanted.contains(task);
            if !keep {
                handle.abort();
            }
            keep
        });
        for task in wanted {
            if self.running.iter().any(|(t, _)| t.id == task.id) {
                continue;
            }
            // Spread the first trace over the opening minutes, so a hub restart
            // does not set every node tracing at once.
            let first = Duration::from_secs(30 + self.seed.hash_one(task.id) % 270);
            let every = Duration::from_secs(task.interval.clamp(MIN_INTERVAL, MAX_INTERVAL));
            let (gate, tx, spawned) = (self.gate.clone(), self.tx.clone(), task.clone());
            let handle = tokio::spawn(async move {
                let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + first, every);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    ticker.tick().await;
                    if !run(&gate, &tx, &spawned, false).await {
                        return;
                    }
                }
            });
            self.running.push((task, handle));
        }
    }

    /// Traces a task now, after any trace already under way. Only tasks the
    /// hub has assigned can be run, so the hub cannot name a new target here.
    pub fn run_now(&mut self, id: i64) {
        self.manual.retain(|h| !h.is_finished());
        if self.manual.len() >= MAX_PENDING_MANUAL {
            return;
        }
        let Some((task, _)) = self.running.iter().find(|(t, _)| t.id == id) else { return };
        let (gate, tx, task) = (self.gate.clone(), self.tx.clone(), task.clone());
        self.manual.push(tokio::spawn(async move {
            run(&gate, &tx, &task, true).await;
        }));
    }
}

impl Drop for Routes {
    fn drop(&mut self) {
        for handle in self.running.iter().map(|(_, h)| h).chain(&self.manual) {
            handle.abort();
        }
    }
}

/// One trace of `task`, sent to the hub. False once the session is gone.
async fn run(gate: &Semaphore, tx: &mpsc::Sender<Message>, task: &RouteTask, manual: bool) -> bool {
    let Ok(_turn) = gate.acquire().await else { return false };
    let target = task.target.clone();
    let started = Instant::now();
    let Ok(trace) = tokio::task::spawn_blocking(move || trace(&target)).await else { return true };
    let mut params = serde_json::to_value(&trace).unwrap_or_default();
    if let Some(fields) = params.as_object_mut() {
        fields.insert("task_id".into(), task.id.into());
        fields.insert("revision".into(), task.revision.into());
        fields.insert("manual".into(), manual.into());
        fields.insert("took_ms".into(), (started.elapsed().as_millis() as u64).into());
    }
    tx.send(crate::notify("route.result", params)).await.is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    /// A fake network: `path[i]` is what TTL i+1 meets, `None` a router that
    /// stays silent; TTLs past the path reach the target.
    fn network(path: Vec<Option<&'static str>>) -> impl FnMut(&[u8]) -> Vec<(u8, Outcome)> {
        move |ttls| {
            ttls.iter()
                .map(|&t| {
                    let outcome = match path.get(usize::from(t) - 1) {
                        Some(Some(router)) => Outcome::Hop(ip(router), f64::from(t)),
                        Some(None) => Outcome::Silent,
                        None => Outcome::Reached(f64::from(t) + 0.04),
                    };
                    (t, outcome)
                })
                .collect()
        }
    }

    #[test]
    fn a_reachable_target_ends_the_path_where_it_answers() {
        let mut asked = Vec::new();
        let mut net = network(vec![Some("10.0.0.1"), None, Some("203.0.113.9")]);
        let trace = walk(
            |ttls| {
                asked.push(ttls.to_vec());
                net(ttls)
            },
            |_| {},
        );
        assert!(trace.reached);
        assert_eq!(trace.hops.len(), 4, "three routers and the target");
        assert_eq!(trace.hops[0].ips, vec![ip("10.0.0.1")]);
        assert_eq!((trace.hops[1].sent, trace.hops[1].recv, trace.hops[1].best), (3, 0, None));
        assert_eq!((trace.hops[3].recv, trace.hops[3].best, trace.hops[3].avg), (3, Some(4.0), Some(4.0)));
        // One batch found the target; the two later rounds stop at it, so the
        // target sees five extra handshakes once and none after.
        assert_eq!(asked, vec![vec![1, 2, 3, 4, 5, 6], vec![1, 2, 3, 4], vec![1, 2, 3, 4]]);
    }

    #[test]
    fn silence_does_not_stop_the_first_round_early() {
        // Six silent hops, then routers again: a stop after five silent hops
        // would lose the rest of the path.
        let mut path = vec![Some("192.0.2.1")];
        path.extend([None; 6]);
        path.extend([Some("198.51.100.7"); 3]);
        path.extend([None; 20]);
        let trace = walk(network(path), |_| {});
        assert!(!trace.reached);
        assert_eq!(trace.hops.len(), 10, "ends at the last hop that answered");
        assert_eq!(trace.hops[9].ips, vec![ip("198.51.100.7")]);
    }

    #[test]
    fn a_router_declaring_the_destination_unreachable_ends_the_path_short_of_it() {
        let trace = walk(
            |ttls| {
                ttls.iter()
                    .map(|&t| match t {
                        1 => (t, Outcome::Hop(ip("192.0.2.1"), 1.0)),
                        _ => (t, Outcome::Unreachable(ip("192.0.2.2"), 2.0)),
                    })
                    .collect()
            },
            |_| {},
        );
        assert!(!trace.reached);
        assert_eq!(trace.hops.len(), 2);
        assert_eq!(trace.hops[1].ips, vec![ip("192.0.2.2")]);
    }

    #[test]
    fn a_shorter_path_in_a_later_round_moves_the_end_in() {
        let mut round = 0;
        let trace = walk(
            |ttls| {
                if ttls.first() == Some(&1) && ttls.len() < 6 {
                    round += 1;
                }
                ttls.iter()
                    .map(|&t| {
                        let target_at = if round == 0 { 4 } else { 3 };
                        if t >= target_at {
                            (t, Outcome::Reached(9.0))
                        } else {
                            (t, Outcome::Hop(ip("192.0.2.1"), 1.0))
                        }
                    })
                    .collect()
            },
            |_| {},
        );
        assert!(trace.reached);
        assert_eq!(trace.hops.len(), 3);
    }

    #[test]
    fn several_addresses_at_one_hop_are_all_kept() {
        let mut flip = false;
        let trace = walk(
            |ttls| {
                flip = !flip;
                ttls.iter()
                    .map(|&t| match t {
                        1 => (t, Outcome::Hop(ip(if flip { "192.0.2.1" } else { "192.0.2.2" }), 1.0)),
                        _ => (t, Outcome::Reached(2.0)),
                    })
                    .collect()
            },
            |_| {},
        );
        assert_eq!(trace.hops[0].ips, vec![ip("192.0.2.1"), ip("192.0.2.2")]);
    }

    #[test]
    fn nothing_sent_is_a_socket_failure_rather_than_a_silent_path() {
        let trace = walk(|ttls| ttls.iter().map(|&t| (t, Outcome::Failed)).collect(), |_| {});
        assert_eq!(trace.error, Some("socket"));
        assert!(trace.hops.is_empty());
    }

    #[test]
    fn an_unresolvable_target_reports_so() {
        // A port out of range fails before any lookup, so a resolver that
        // answers every name (a proxy's fake DNS) cannot turn this into a trace.
        assert_eq!(trace("127.0.0.1:99999").error, Some("resolve"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn loopback_is_one_hop_whether_it_accepts_or_refuses() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let open = trace(&listener.local_addr().unwrap().to_string());
        assert!(open.reached && open.hops.len() == 1, "{open:?}");
        assert_eq!(open.hops[0].recv, 3);
        let refused = trace("127.0.0.1:1");
        assert!(refused.reached && refused.hops.len() == 1, "{refused:?}");
    }
}
