//! Puts the agent binaries where `main.rs` embeds them. The panel and the
//! default theme are built by npm in `web-admin/` and `web-theme/`, and embedded
//! from their `dist/` by `frontend.rs`. Release builds also precompress their assets.

use std::fmt::Write as _;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::{env, fs};

/// Where the release job puts the agents it built from `agent/`. Inside the
/// project, because `cross` mounts the project and nothing else.
const AGENTS: &str = "target/agents";

fn main() {
    agents();
    pack_assets();
}

/// Writes `agents.rs`: both agents and the version they were built at, or
/// empty slices for a development build, whose `/agent/{arch}` then says so.
fn agents() {
    println!("cargo:rerun-if-changed={AGENTS}");
    println!("cargo:rerun-if-changed=agent/Cargo.toml");
    println!("cargo:rerun-if-env-changed=NODEHELM_REQUIRE_AGENTS");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let mut code = String::new();
    let mut found = 0;
    // ELF e_machine: what keeps one architecture's binary out of the other's slot.
    for (arch, machine) in [("x86_64", 62u16), ("aarch64", 183)] {
        let source = Path::new(AGENTS).join(format!("monitor-agent-{arch}-unknown-linux-musl"));
        println!("cargo:rerun-if-changed={}", source.display());
        let name = arch.to_uppercase();
        match std::fs::read(&source) {
            Ok(binary) => {
                let built_for =
                    binary.starts_with(b"\x7fELF") && binary.get(18..20) == Some(&machine.to_le_bytes()[..]);
                assert!(built_for, "{} is not an {arch} executable", source.display());
                let copy = out.join(format!("agent-{arch}"));
                std::fs::write(&copy, &binary).unwrap();
                code += &format!("pub static {name}: &[u8] = include_bytes!({:?});\n", copy.display());
                found += 1;
            }
            Err(_) => code += &format!("pub static {name}: &[u8] = &[];\n"),
        }
    }
    let required = std::env::var("NODEHELM_REQUIRE_AGENTS").is_ok_and(|v| v == "1");
    assert!(!required || found == 2, "NODEHELM_REQUIRE_AGENTS is set but {AGENTS} lacks an agent");
    assert!(found != 1, "{AGENTS} holds one agent; a hub serves both architectures or neither");
    println!("cargo:rerun-if-env-changed=NODEHELM_REUSED_AGENT_VERSION");
    let version = if found == 2 {
        env::var("NODEHELM_REUSED_AGENT_VERSION").unwrap_or_else(|_| agent_version())
    } else {
        String::new()
    };
    code += &format!("pub const VERSION: &str = {version:?};\n");
    std::fs::write(out.join("agents.rs"), code).unwrap();
}

/// The version in `agent/Cargo.toml`, which the release job builds from.
fn agent_version() -> String {
    let manifest = std::fs::read_to_string("agent/Cargo.toml").unwrap();
    manifest
        .lines()
        .find_map(|line| line.strip_prefix("version = \"")?.strip_suffix('"'))
        .expect("agent/Cargo.toml has a version")
        .to_owned()
}

fn pack_assets() {
    // A debug build leaves both tables empty: rust-embed then reads every file
    // from disk, so a rebuilt panel is served without recompiling the hub. The
    // `packed_assets` cfg carries the same decision to `frontend.rs`, which
    // then leaves `assets/` out of rust-embed.
    let release = env::var_os("CARGO_CFG_DEBUG_ASSERTIONS").is_none();
    println!("cargo:rustc-check-cfg=cfg(packed_assets)");
    if release {
        println!("cargo:rustc-cfg=packed_assets");
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"));
    let mut code = String::new();
    for (table, dist) in [("ADMIN", "web-admin/dist"), ("THEME", "web-theme/dist")] {
        let mut files = Vec::new();
        if release {
            println!("cargo:rerun-if-changed={dist}");
            list(Path::new(dist), "assets", &mut files);
        }
        // Sorted as strings, the order `frontend::packed` searches in; paths
        // compare by component, which puts `x/a.js` before `x-1.js`.
        files.sort();
        // The previous build's files carry other hashes and would accumulate.
        let _ = fs::remove_dir_all(out.join(table));
        writeln!(code, "pub static {table}: &[(&str, Body)] = &[").expect("String");
        for name in files {
            let source = Path::new(dist).join(&name).canonicalize().expect("listed file");
            let body = pack(&source, &out.join(table).join(&name));
            writeln!(code, "    ({name:?}, {body}),").expect("String");
        }
        writeln!(code, "];").expect("String");
    }
    fs::write(out.join("packed.rs"), code).expect("write packed.rs");
}

/// Every file below `dir`/`relative`, named as a request names it: the path
/// from `dir` with `/` between components. A frontend that has not been built
/// has no directory and contributes nothing.
fn list(dir: &Path, relative: &str, files: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir.join(relative)) else { return };
    for entry in entries {
        let entry = entry.expect("read_dir entry");
        let name = entry.file_name().into_string().expect("asset names are UTF-8");
        let path = format!("{relative}/{name}");
        if entry.file_type().expect("file type").is_dir() {
            list(dir, &path, files);
        } else {
            files.push(path);
        }
    }
}

/// The table entry for one asset: its brotli and gzip forms written beside
/// `dest`, or the file as it is when gzip does not shrink it (small icons,
/// images already compressed). Each form is decompressed again and compared,
/// so an encoder fault fails the build rather than a visitor's page.
fn pack(source: &Path, dest: &Path) -> String {
    let data = fs::read(source).expect("read asset");
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    gz.write_all(&data).expect("gzip into memory");
    let gz = gz.finish().expect("gzip into memory");
    if gz.len() >= data.len() {
        return format!("Body::Plain(include_bytes!({source:?}))");
    }
    // Quality 11 with a 4 MiB window, the encoder's maximum without the
    // large-window extension browsers do not accept.
    let mut br = brotli::CompressorWriter::new(Vec::new(), 4096, 11, 22);
    br.write_all(&data).expect("brotli into memory");
    let br = br.into_inner();

    let mut back = Vec::new();
    flate2::read::GzDecoder::new(&gz[..]).read_to_end(&mut back).expect("gunzip");
    assert!(back == data, "gzip of {} does not decompress to the original", source.display());
    back.clear();
    brotli::Decompressor::new(&br[..], 4096).read_to_end(&mut back).expect("unbrotli");
    assert!(back == data, "brotli of {} does not decompress to the original", source.display());

    let (br_path, gz_path) =
        (PathBuf::from(format!("{}.br", dest.display())), PathBuf::from(format!("{}.gz", dest.display())));
    fs::create_dir_all(dest.parent().expect("dest has a parent")).expect("create out dir");
    fs::write(&br_path, br).expect("write .br");
    fs::write(&gz_path, gz).expect("write .gz");
    format!("Body::Packed {{ br: include_bytes!({br_path:?}), gzip: include_bytes!({gz_path:?}) }}")
}
