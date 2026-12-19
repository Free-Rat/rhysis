//! `GET /catalog/{name}`: one catalog package in full, for review. Everything
//! is gathered on demand and each part degrades to empty or `null` on its own.

use rhysis_core::Package;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command, sync::Semaphore, time::Instant};

/// Executables and definitions up to this size are returned for review.
const SOURCE_LIMIT: u64 = 256 * 1024;
/// All Nix queries of one request (run side by side) finish within this time.
const NIX_TIMEOUT: Duration = Duration::from_secs(8);
/// A Nix query printing more than this is stopped and treated as failed.
const NIX_OUTPUT_LIMIT: u64 = 4 * 1024 * 1024;
/// Nix subprocesses running at once, across all requests.
const NIX_PROCESSES: usize = 8;

const NIX_COMMAND: [&str; 2] = ["--extra-experimental-features", "nix-command"];
const SHARED_BUILDER: &str = "nodes/package.nix";
const CHECKOUT_NOTE: &str = "Read from the server's current checkout. \
    The build may have used a different revision.";

pub struct Inspector {
    /// Where node definitions are looked up: `RHYSIS_ROOT`, else the working directory.
    checkout: Option<PathBuf>,
    processes: Semaphore,
}

impl Inspector {
    pub fn new(checkout: Option<PathBuf>) -> Self {
        Self {
            checkout,
            processes: Semaphore::new(NIX_PROCESSES),
        }
    }

    /// The review of `package`, which the caller has resolved by its catalog `name`.
    pub async fn package(&self, name: &str, package: &Package) -> Value {
        let (source, text) = executable_source(Path::new(&package.executable)).await;
        let interpreter = text
            .as_deref()
            .and_then(|t| t.lines().next())
            .and_then(|line| line.strip_prefix("#!"))
            .map(|line| line.trim().to_string());
        let store_path = store_root(&package.executable);
        let deadline = Instant::now() + NIX_TIMEOUT;
        let nix = async {
            match &store_path {
                Some(root) => tokio::join!(
                    self.references(root, text.as_deref(), deadline),
                    self.derivation(root, deadline),
                    self.path_info(root, deadline),
                ),
                None => (
                    (
                        Vec::new(),
                        Some("the executable is not in the Nix store".into()),
                    ),
                    None,
                    None,
                ),
            }
        };
        let (((references, references_note), derivation, path_info), definition) =
            tokio::join!(nix, self.definition(name));
        json!({
            "name": name,
            "hash": package.hash,
            "executable": package.executable,
            "interface_file": package.interface,
            "store_path": store_path,
            "interpreter": interpreter,
            "source": source,
            "references": references,
            "references_note": references_note,
            "definition": definition,
            "derivation": derivation,
            "path_info": path_info,
        })
    }

    /// A Nix query under the shared process cap and the request deadline.
    async fn nix(
        &self,
        program: &str,
        args: &[&str],
        deadline: Instant,
    ) -> Result<Vec<u8>, String> {
        let _permit = tokio::time::timeout_at(deadline, self.processes.acquire())
            .await
            .map_err(|_| format!("{program} timed out waiting for a free slot"))?
            .map_err(|e| e.to_string())?;
        bounded_output(program, args, deadline, NIX_OUTPUT_LIMIT).await
    }

    /// Direct run-time references by `nix-store --query --references`; when
    /// that fails, the store paths named in the executable's own text.
    async fn references(
        &self,
        root: &str,
        text: Option<&str>,
        deadline: Instant,
    ) -> (Vec<String>, Option<String>) {
        let args = ["--query", "--references", root];
        let (mut refs, note): (Vec<String>, _) = match self.nix("nix-store", &args, deadline).await
        {
            Ok(stdout) => (
                String::from_utf8_lossy(&stdout)
                    .lines()
                    .filter(|line| *line != root)
                    .map(str::to_string)
                    .collect(),
                None,
            ),
            Err(reason) if text.is_none() => (Vec::new(), Some(reason)),
            Err(reason) => (
                text.unwrap_or_default()
                    .split(|c: char| !(c.is_ascii_alphanumeric() || "/-_.+=?".contains(c)))
                    .filter_map(store_root)
                    .filter(|entry| entry != root)
                    .collect(),
                Some(format!(
                    "{reason}. Only paths found in the executable text are shown."
                )),
            ),
        };
        refs.sort();
        refs.dedup();
        (refs, note)
    }

    /// `nix derivation show` of the package's deriver, trimmed for review.
    async fn derivation(&self, root: &str, deadline: Instant) -> Option<Value> {
        let deriver = self
            .nix("nix-store", &["--query", "--deriver", root], deadline)
            .await
            .ok()?;
        let drv = String::from_utf8(deriver).ok()?.trim().to_string();
        // Nix prints `unknown-deriver` when it has none.
        if store_root(&drv).as_deref() != Some(drv.as_str()) || !drv.ends_with(".drv") {
            return None;
        }
        let args = [&NIX_COMMAND[..], &["derivation", "show", drv.as_str()]].concat();
        let raw = self.nix("nix", &args, deadline).await.ok()?;
        summarize_derivation(&drv, &serde_json::from_slice(&raw).ok()?)
    }

    /// Size, content address and signatures, from `nix path-info --json`.
    async fn path_info(&self, root: &str, deadline: Instant) -> Option<Value> {
        let args = [&NIX_COMMAND[..], &["path-info", "--json", root]].concat();
        let stdout = self.nix("nix", &args, deadline).await.ok()?;
        let parsed: Value = serde_json::from_slice(&stdout).ok()?;
        // Older Nix prints a list, newer an object keyed by store path.
        let entry = match &parsed {
            Value::Array(list) => list.first()?,
            Value::Object(map) => map.values().next()?,
            _ => return None,
        };
        Some(json!({
            "nar_size": entry.get("narSize"),
            "signatures": entry.get("signatures").cloned().unwrap_or(json!([])),
            "ca": entry.get("ca"),
            "ultimate": entry.get("ultimate"),
        }))
    }

    /// `nodes/<name>/default.nix` (with the shared builder it imports) from the
    /// checkout, never through a symlink leaving it. Marked as checkout content:
    /// the package may have been built from another revision.
    async fn definition(&self, name: &str) -> Option<Value> {
        if !plain_name(name) {
            return None;
        }
        let root = tokio::fs::canonicalize(self.checkout.as_ref()?)
            .await
            .ok()?;
        let path = format!("nodes/{name}/default.nix");
        let text = read_under(&root, &path).await?;
        let mut related = Vec::new();
        if text.contains("../package.nix") {
            if let Some(body) = read_under(&root, SHARED_BUILDER).await {
                related.push(json!({"path": SHARED_BUILDER, "text": body}));
            }
        }
        Some(json!({
            "kind": "nix",
            "origin": "checkout",
            "note": CHECKOUT_NOTE,
            "path": path,
            "text": text,
            "related": related,
        }))
    }
}

/// The executable as review JSON, and its text when it is UTF-8.
async fn executable_source(path: &Path) -> (Value, Option<String>) {
    match read_bounded(path).await {
        Bounded::Unreadable(message) => (json!({"kind": "missing", "message": message}), None),
        Bounded::TooLarge(bytes) => (json!({"kind": "too-large", "bytes": bytes}), None),
        Bounded::Bytes(bytes) => match String::from_utf8(bytes) {
            Ok(text) => (
                json!({"kind": "text", "bytes": text.len(), "lines": text.lines().count(), "text": text}),
                Some(text),
            ),
            Err(e) => (json!({"kind": "binary", "bytes": e.as_bytes().len()}), None),
        },
    }
}

#[derive(Debug, PartialEq)]
enum Bounded {
    Bytes(Vec<u8>),
    TooLarge(u64),
    Unreadable(String),
}

/// A regular file, never holding more than `SOURCE_LIMIT + 1` bytes of it.
async fn read_bounded(path: &Path) -> Bounded {
    let meta = match tokio::fs::metadata(path).await {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Bounded::Unreadable("not a regular file".into()),
        Err(e) => return Bounded::Unreadable(e.to_string()),
    };
    if meta.len() > SOURCE_LIMIT {
        return Bounded::TooLarge(meta.len());
    }
    let file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(e) => return Bounded::Unreadable(e.to_string()),
    };
    let mut bytes = Vec::new();
    if let Err(e) = file.take(SOURCE_LIMIT + 1).read_to_end(&mut bytes).await {
        return Bounded::Unreadable(e.to_string());
    }
    // The file may have grown since `metadata`.
    if bytes.len() as u64 > SOURCE_LIMIT {
        return Bounded::TooLarge(bytes.len() as u64);
    }
    Bounded::Bytes(bytes)
}

/// UTF-8 text of `root/relative`, refused when it resolves outside `root`
/// (which must already be canonical).
async fn read_under(root: &Path, relative: &str) -> Option<String> {
    let path = tokio::fs::canonicalize(root.join(relative)).await.ok()?;
    if !path.starts_with(root) {
        return None;
    }
    match read_bounded(&path).await {
        Bounded::Bytes(bytes) => String::from_utf8(bytes).ok(),
        _ => None,
    }
}

/// A name usable as one path component.
fn plain_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains(['/', '\\', '\0'])
}

/// `/nix/store/<hash>-<name>` for any path inside that store entry.
fn store_root(path: &str) -> Option<String> {
    let entry = path.strip_prefix("/nix/store/")?.split('/').next()?;
    (!entry.is_empty() && !entry.starts_with('.')).then(|| format!("/nix/store/{entry}"))
}

/// Newer Nix prints store paths in derivations as base names.
fn full_store_path(path: &str) -> String {
    if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/nix/store/{path}")
    }
}

/// The reviewer's view of `nix derivation show`, in its old and new formats.
fn summarize_derivation(drv: &str, parsed: &Value) -> Option<Value> {
    // Newer Nix nests the derivations under "derivations".
    let table = parsed.get("derivations").unwrap_or(parsed);
    let entry = table.as_object()?.values().next()?;
    // Nix 2.33 and later: `inputs: {drvs: {name: ..}, srcs: [name]}`;
    // before: `inputDrvs: {path: ..}` and `inputSrcs: [path]`.
    let (drvs, srcs) = match entry
        .get("inputs")
        .filter(|i| i.get("drvs").is_some() || i.get("srcs").is_some())
    {
        Some(inputs) => (inputs.get("drvs"), inputs.get("srcs")),
        None => (entry.get("inputDrvs"), entry.get("inputSrcs")),
    };
    let keys = |v: Option<&Value>| -> Vec<String> {
        v.and_then(Value::as_object)
            .map(|m| m.keys().map(|k| full_store_path(k)).collect())
            .unwrap_or_default()
    };
    let items = |v: Option<&Value>| -> Vec<String> {
        v.and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(full_store_path)
                    .collect()
            })
            .unwrap_or_default()
    };
    let env: Vec<&String> = entry
        .get("env")
        .and_then(Value::as_object)
        .map(|m| m.keys().collect())
        .unwrap_or_default();
    Some(json!({
        "drv": drv,
        "system": entry.get("system"),
        "builder": entry.get("builder"),
        "args": entry.get("args").cloned().unwrap_or(json!([])),
        "inputs": keys(drvs),
        "sources": items(srcs),
        "env": env,
    }))
}

/// Stdout of `program` on success, else the reason. At most `limit` bytes are
/// kept (stderr is discarded); the child is killed and reaped when it fails,
/// overruns the limit or the deadline, and killed on drop if the request goes away.
async fn bounded_output(
    program: &str,
    args: &[&str],
    deadline: Instant,
    limit: u64,
) -> Result<Vec<u8>, String> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("{program} unavailable: {e}"))?;
    let pipe = child
        .stdout
        .take()
        .ok_or_else(|| format!("{program}: no stdout"))?;
    let run = async {
        let mut stdout = Vec::new();
        pipe.take(limit + 1)
            .read_to_end(&mut stdout)
            .await
            .map_err(|e| format!("{program}: {e}"))?;
        if stdout.len() as u64 > limit {
            return Err(format!("{program} printed more than {limit} bytes"));
        }
        let status = child.wait().await.map_err(|e| format!("{program}: {e}"))?;
        if status.success() {
            Ok(stdout)
        } else {
            Err(format!("{program} exited with {status}"))
        }
    };
    let result = tokio::time::timeout_at(deadline, run)
        .await
        .unwrap_or_else(|_| Err(format!("{program} timed out")));
    if result.is_err() {
        let _ = child.kill().await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn soon(seconds: u64) -> Instant {
        Instant::now() + Duration::from_secs(seconds)
    }

    #[tokio::test]
    async fn bounded_output_stops_floods_and_slow_children() {
        let flood = bounded_output(
            "sh",
            &["-c", "while :; do echo yyyyyyyy; done"],
            soon(10),
            1024,
        );
        assert_eq!(flood.await, Err("sh printed more than 1024 bytes".into()));
        let started = std::time::Instant::now();
        let slow = bounded_output("sh", &["-c", "exec sleep 30"], soon(1), 1024).await;
        assert_eq!(slow, Err("sh timed out".into()));
        assert!(started.elapsed() < Duration::from_secs(5));
        let ok = bounded_output("sh", &["-c", "printf ok"], soon(10), 1024).await;
        assert_eq!(ok, Ok(b"ok".to_vec()));
        let failed = bounded_output("sh", &["-c", "exit 3"], soon(10), 1024).await;
        assert!(failed.unwrap_err().starts_with("sh exited with"));
        let missing = bounded_output("/nonexistent/nix", &[], soon(10), 1024).await;
        assert!(missing
            .unwrap_err()
            .starts_with("/nonexistent/nix unavailable"));
    }

    #[tokio::test]
    async fn reads_are_bounded_and_contained() {
        let dir = std::env::temp_dir().join(format!("rhysis-inspection-{}", uuid::Uuid::new_v4()));
        let root = dir.join("checkout");
        std::fs::create_dir_all(root.join("nodes")).unwrap();
        std::fs::write(dir.join("secret"), "outside").unwrap();
        std::os::unix::fs::symlink(dir.join("secret"), root.join("nodes/escape")).unwrap();
        std::fs::write(root.join("nodes/limit"), vec![b'#'; SOURCE_LIMIT as usize]).unwrap();
        std::fs::write(
            root.join("nodes/over"),
            vec![b'#'; SOURCE_LIMIT as usize + 1],
        )
        .unwrap();
        let root = root.canonicalize().unwrap();

        assert_eq!(read_under(&root, "nodes/escape").await, None);
        assert_eq!(read_under(&root, "../secret").await, None);
        assert_eq!(read_under(&root, "nodes/over").await, None);
        assert_eq!(
            read_under(&root, "nodes/limit").await.map(|t| t.len()),
            Some(SOURCE_LIMIT as usize)
        );
        assert_eq!(
            read_bounded(&root.join("nodes/over")).await,
            Bounded::TooLarge(SOURCE_LIMIT + 1)
        );
        assert!(matches!(read_bounded(&root).await, Bounded::Unreadable(_)));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn names_and_store_paths() {
        assert!(plain_name("square"));
        for name in ["", ".", "..", "../x", "a/b", "a\\b", "a\0"] {
            assert!(!plain_name(name), "{name:?}");
        }
        assert_eq!(
            store_root("/nix/store/abc-x/bin/x").as_deref(),
            Some("/nix/store/abc-x")
        );
        assert_eq!(
            store_root("/nix/store/abc-x").as_deref(),
            Some("/nix/store/abc-x")
        );
        for path in [
            "/nix/store/",
            "/nix/store/../etc",
            "/usr/bin/x",
            "unknown-deriver",
        ] {
            assert_eq!(store_root(path), None, "{path}");
        }
    }

    #[test]
    fn derivation_inputs_in_both_formats() {
        let old = json!({"/nix/store/aaa-x.drv": {
            "system": "x86_64-linux", "builder": "/nix/store/bbb-bash/bin/bash", "args": ["-e"],
            "inputDrvs": {"/nix/store/ccc-dep.drv": {}}, "inputSrcs": ["/nix/store/ddd-src"],
            "env": {"out": "", "name": ""}
        }});
        let new = json!({"version": 4, "derivations": {"aaa-x.drv": {
            "system": "x86_64-linux", "builder": "/nix/store/bbb-bash/bin/bash", "args": ["-e"],
            "inputs": {"drvs": {"ccc-dep.drv": {}}, "srcs": ["ddd-src"]},
            "env": {"out": "", "name": ""}
        }}});
        for parsed in [old, new] {
            let summary = summarize_derivation("/nix/store/aaa-x.drv", &parsed).unwrap();
            assert_eq!(summary["inputs"], json!(["/nix/store/ccc-dep.drv"]));
            assert_eq!(summary["sources"], json!(["/nix/store/ddd-src"]));
            assert_eq!(summary["builder"], json!("/nix/store/bbb-bash/bin/bash"));
            assert_eq!(summary["env"], json!(["name", "out"]));
        }
        let bare = summarize_derivation("/nix/store/aaa-x.drv", &json!({"aaa-x.drv": {}})).unwrap();
        assert_eq!(
            (bare["args"].clone(), bare["inputs"].clone()),
            (json!([]), json!([]))
        );
    }
}
