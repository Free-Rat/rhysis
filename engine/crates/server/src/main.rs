use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event as SseEvent, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use rhysis::validation;
use rhysis_core::{Catalog, Document, ValidationError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, convert::Infallible, path::PathBuf, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};
use tower_http::services::{ServeDir, ServeFile};

struct App {
    root: PathBuf,
    catalog_path: String,
    catalog: Catalog,
    engine: String,
    graph_lock: tokio::sync::Mutex<()>,
}
type ApiResult<T> = Result<T, ApiError>;
struct ApiError(StatusCode, Value);
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(self.1)).into_response()
    }
}
fn failure(status: StatusCode, kind: &str, message: impl Into<String>) -> ApiError {
    ApiError(
        status,
        json!({"errors":[ValidationError::new(kind, message)]}),
    )
}
fn internal(e: impl std::fmt::Display) -> ApiError {
    failure(StatusCode::INTERNAL_SERVER_ERROR, "io", e.to_string())
}
fn valid_id(id: &str) -> bool {
    (id.len() == 64
        && id
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()))
        || uuid::Uuid::parse_str(id).is_ok()
}
fn resource(app: &App, kind: &str, id: &str) -> ApiResult<PathBuf> {
    if !valid_id(id) {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "not-found",
            "unknown resource",
        ));
    }
    Ok(app.root.join(kind).join(id))
}
async fn read_value(path: PathBuf) -> ApiResult<Value> {
    let bytes = tokio::fs::read(path).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            failure(StatusCode::NOT_FOUND, "not-found", "unknown resource")
        } else {
            internal(e)
        }
    })?;
    serde_json::from_slice(&bytes).map_err(internal)
}
async fn write_value(path: &std::path::Path, value: &Value) -> ApiResult<()> {
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    tokio::fs::write(&temp, serde_json::to_vec(value).map_err(internal)?)
        .await
        .map_err(internal)?;
    tokio::fs::rename(temp, path).await.map_err(internal)
}
async fn check_process(
    app: &App,
    path: &std::path::Path,
    inputs: Option<&BTreeMap<String, Value>>,
) -> ApiResult<()> {
    let mut cmd = Command::new(&app.engine);
    cmd.arg("check")
        .arg(path)
        .arg("--catalog")
        .arg(&app.catalog_path)
        .kill_on_drop(true);
    let input_path = if let Some(inputs) = inputs {
        let path = app
            .root
            .join(format!("inputs-{}.json", uuid::Uuid::new_v4()));
        write_value(&path, &json!(inputs)).await?;
        cmd.arg("--require-inputs").arg("--inputs").arg(&path);
        Some(path)
    } else {
        None
    };
    let output = cmd.output().await;
    if let Some(path) = input_path {
        let _ = tokio::fs::remove_file(path).await;
    }
    let output = output.map_err(internal)?;
    if !output.status.success() {
        let errors = serde_json::from_slice(&output.stdout).unwrap_or_else(|_| json!({"errors":[{"error":"engine","message":String::from_utf8_lossy(&output.stderr)}]}));
        return Err(ApiError(StatusCode::UNPROCESSABLE_ENTITY, errors));
    }
    Ok(())
}
async fn get_catalog(State(app): State<Arc<App>>) -> ApiResult<Json<Value>> {
    let mut entries = BTreeMap::new();
    for (name, package) in &app.catalog {
        let interface: rhysis_core::Interface =
            validation::read_json(&package.interface).map_err(|e| internal(e.message))?;
        let mut schemas = BTreeMap::new();
        for port in interface.inputs.values().chain(interface.outputs.values()) {
            let schema: Value =
                validation::read_json(&port.schema).map_err(|e| internal(e.message))?;
            schemas.insert(port.schema.clone(), schema);
        }
        entries.insert(
            name.clone(),
            json!({"hash":package.hash,"interface":interface,"schemas":schemas}),
        );
    }
    Ok(Json(json!(entries)))
}

/// Source files up to this size are returned for review.
const SOURCE_LIMIT: u64 = 256 * 1024;
/// The Nix queries of one package review (run side by side) finish within
/// this time, together.
const NIX_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
/// A Nix query printing more than this is stopped and treated as failed.
const NIX_OUTPUT_LIMIT: u64 = 4 * 1024 * 1024;

/// A file read for review: at most `SOURCE_LIMIT` bytes of a regular file.
enum Bounded {
    Bytes(Vec<u8>),
    TooLarge(u64),
    Unreadable(String),
}

/// Reads a regular file without ever holding more than `SOURCE_LIMIT + 1`
/// bytes, so a large or special file cannot tie up the server.
async fn read_bounded(path: &std::path::Path) -> Bounded {
    use tokio::io::AsyncReadExt;
    let meta = match tokio::fs::metadata(path).await {
        Ok(meta) => meta,
        Err(e) => return Bounded::Unreadable(e.to_string()),
    };
    if !meta.is_file() {
        return Bounded::Unreadable("not a regular file".to_string());
    }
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
    if bytes.len() as u64 > SOURCE_LIMIT {
        return Bounded::TooLarge(bytes.len() as u64);
    }
    Bounded::Bytes(bytes)
}

/// Runs a Nix command until `deadline`, keeping at most `NIX_OUTPUT_LIMIT`
/// bytes of its stdout (stderr is discarded). The child is killed when the
/// deadline passes, its output is too large, or the request goes away.
/// Stdout on success, else the reason.
async fn nix_query(
    program: &str,
    args: &[&str],
    deadline: tokio::time::Instant,
) -> Result<Vec<u8>, String> {
    bounded_output(program, args, deadline, NIX_OUTPUT_LIMIT).await
}

async fn bounded_output(
    program: &str,
    args: &[&str],
    deadline: tokio::time::Instant,
    limit: u64,
) -> Result<Vec<u8>, String> {
    use tokio::io::AsyncReadExt;
    let mut child = Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("{program} unavailable: {e}"))?;
    let Some(pipe) = child.stdout.take() else {
        return Err(format!("{program}: no stdout"));
    };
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
    let result = match tokio::time::timeout_at(deadline, run).await {
        Ok(result) => result,
        Err(_) => Err(format!("{program} timed out")),
    };
    if result.is_err() {
        // Stop it now and reap it, rather than leave it to kill_on_drop.
        let _ = child.kill().await;
    }
    result
}

/// `/nix/store/<hash>-<name>` for any path inside that store entry.
fn store_root(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/nix/store/")?;
    let entry = rest.split('/').next().filter(|e| !e.is_empty())?;
    Some(format!("/nix/store/{entry}"))
}

/// Newer Nix prints store paths in derivations as base names.
fn full_store_path(path: &str) -> String {
    if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/nix/store/{path}")
    }
}

/// The direct references of a store entry (what it needs at run time), by
/// `nix-store --query --references`. Without nix on the PATH the scan falls
/// back to the store paths that appear in the executable's own text.
async fn store_references(
    root: &str,
    fallback_text: Option<&str>,
    deadline: tokio::time::Instant,
) -> (Vec<String>, Option<String>) {
    match nix_query("nix-store", &["--query", "--references", root], deadline).await {
        Ok(stdout) => {
            let mut refs: Vec<String> = String::from_utf8_lossy(&stdout)
                .lines()
                .filter(|line| *line != root)
                .map(str::to_string)
                .collect();
            refs.sort();
            (refs, None)
        }
        Err(reason) => {
            let mut refs: Vec<String> = Vec::new();
            for word in fallback_text.unwrap_or("").split(|c: char| {
                !(c.is_ascii_alphanumeric() || "/-_.+=?".contains(c))
            }) {
                if let Some(entry) = store_root(word) {
                    if entry != root && !refs.contains(&entry) {
                        refs.push(entry);
                    }
                }
            }
            refs.sort();
            (refs, Some(format!("{reason}; listed from the executable's text")))
        }
    }
}

/// A file under `root` read for review, refused when it (or a symlink on the
/// way) resolves outside `root`.
async fn read_under(root: &std::path::Path, relative: &str) -> Option<String> {
    let path = tokio::fs::canonicalize(root.join(relative)).await.ok()?;
    if !path.starts_with(root) {
        return None;
    }
    match read_bounded(&path).await {
        Bounded::Bytes(bytes) => String::from_utf8(bytes).ok(),
        _ => None,
    }
}

/// The node's definition for review, when it can be found: the Nix file that
/// builds it (`nodes/<name>/default.nix` under the repository root), or for a
/// local directory node its `interface.json`. The root is `RHYSIS_ROOT`, else
/// the working directory. It is read from that checkout, not from the build.
async fn definition_source(name: &str) -> Option<Value> {
    // Package names are catalog keys; refuse anything that could leave the directory.
    if name.contains('/') || name.contains('\\') || name.contains("..") || name.is_empty() {
        return None;
    }
    let root = std::env::var_os("RHYSIS_ROOT")
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok())?;
    let root = tokio::fs::canonicalize(root).await.ok()?;
    let candidates = [
        ("nix", format!("nodes/{name}/default.nix")),
        ("interface-json", format!("local-nodes/{name}/interface.json")),
    ];
    for (kind, relative) in candidates {
        let Some(text) = read_under(&root, &relative).await else {
            continue;
        };
        // A Nix node usually imports a shared builder; show it too, it is the recipe.
        let mut related = Vec::new();
        if kind == "nix" && text.contains("../package.nix") {
            let shared = "nodes/package.nix";
            if let Some(body) = read_under(&root, shared).await {
                related.push(json!({"path":shared,"text":body}));
            }
        }
        return Some(json!({"kind":kind,"path":relative,"text":text,"related":related}));
    }
    None
}

/// `nix derivation show` of the package's deriver, trimmed to what a reviewer
/// reads: the builder, its arguments, the input derivations and sources (as
/// full store paths) and the environment names.
async fn derivation_summary(store_root: &str, deadline: tokio::time::Instant) -> Option<Value> {
    let deriver = nix_query("nix-store", &["--query", "--deriver", store_root], deadline)
        .await
        .ok()?;
    let drv = String::from_utf8_lossy(&deriver).trim().to_string();
    if !drv.starts_with("/nix/store/") || !drv.ends_with(".drv") {
        return None;
    }
    let raw = nix_query("nix", &["derivation", "show", &drv], deadline).await.ok()?;
    let parsed: Value = serde_json::from_slice(&raw).ok()?;
    summarize_derivation(&drv, &parsed)
}

/// The reviewer's view of `nix derivation show` output, old and new formats.
fn summarize_derivation(drv: &str, parsed: &Value) -> Option<Value> {
    // Newer nix nests the derivations under "derivations"; older puts them at the top.
    let table = parsed.get("derivations").unwrap_or(parsed);
    let entry = table.as_object()?.values().next()?;
    let env_names: Vec<&String> = entry.get("env").and_then(Value::as_object)?.keys().collect();
    // Nix 2.33 and later: `inputs: {drvs: {name: ...}, srcs: [name]}`;
    // before: `inputDrvs: {path: ...}` and `inputSrcs: [path]`.
    let (drvs, srcs) = match entry.get("inputs").filter(|i| i.get("drvs").is_some() || i.get("srcs").is_some()) {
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
            .map(|a| a.iter().filter_map(Value::as_str).map(full_store_path).collect())
            .unwrap_or_default()
    };
    Some(json!({
        "drv": drv,
        "system": entry.get("system"),
        "builder": entry.get("builder"),
        "args": entry.get("args"),
        "inputs": keys(drvs),
        "sources": items(srcs),
        "env": env_names,
    }))
}

/// Size and signatures of a store path, from `nix path-info --json`: whether
/// anyone but this machine vouches for it.
async fn path_info(store_root: &str, deadline: tokio::time::Instant) -> Option<Value> {
    let stdout = nix_query("nix", &["path-info", "--json", store_root], deadline)
        .await
        .ok()?;
    let parsed: Value = serde_json::from_slice(&stdout).ok()?;
    // Older nix prints a list, newer an object keyed by store path.
    let entry = match &parsed {
        Value::Array(list) => list.first()?.clone(),
        Value::Object(map) => map.values().next()?.clone(),
        _ => return None,
    };
    Some(json!({
        "nar_size": entry.get("narSize"),
        "signatures": entry.get("signatures").cloned().unwrap_or(json!([])),
        "ca": entry.get("ca"),
        "ultimate": entry.get("ultimate"),
    }))
}

/// One catalog package in full, for review: where it runs from, its source
/// when it is a readable text file, and what it depends on.
async fn get_package(
    State(app): State<Arc<App>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let package = app
        .catalog
        .get(&name)
        .ok_or_else(|| failure(StatusCode::NOT_FOUND, "not-found", "unknown package"))?;
    let (source, text) = match read_bounded(std::path::Path::new(&package.executable)).await {
        Bounded::Unreadable(message) => (json!({"kind":"missing","message":message}), None),
        Bounded::TooLarge(bytes) => (json!({"kind":"too-large","bytes":bytes}), None),
        Bounded::Bytes(bytes) => match String::from_utf8(bytes) {
            Ok(text) => (
                json!({"kind":"text","bytes":text.len(),"lines":text.lines().count(),"text":text}),
                Some(text),
            ),
            Err(e) => (json!({"kind":"binary","bytes":e.as_bytes().len()}), None),
        },
    };
    let interpreter = text
        .as_deref()
        .and_then(|t| t.lines().next())
        .and_then(|line| line.strip_prefix("#!"))
        .map(|line| line.trim().to_string());
    let root = store_root(&package.executable);
    // The Nix queries run side by side under one deadline for the request.
    let deadline = tokio::time::Instant::now() + NIX_TIMEOUT;
    let ((references, references_note), derivation, path_info) = match &root {
        Some(root) => {
            tokio::join!(
                store_references(root, text.as_deref(), deadline),
                derivation_summary(root, deadline),
                path_info(root, deadline),
            )
        }
        None => ((Vec::new(), None), None, None),
    };
    Ok(Json(json!({
        "name": name,
        "hash": package.hash,
        "executable": package.executable,
        "interface_file": package.interface,
        "store_path": root,
        "interpreter": interpreter,
        "source": source,
        "references": references,
        "references_note": references_note,
        "definition": definition_source(&name).await,
        "derivation": derivation,
        "path_info": path_info,
    })))
}
async fn push_graph(
    State(app): State<Arc<App>>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let (graph, parent) = if let Some(graph) = body.get("graph") {
        (graph.clone(), body.get("parent").cloned())
    } else {
        (body, None)
    };
    let document: Document = serde_json::from_value(graph).map_err(|e| {
        failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid-document",
            e.to_string(),
        )
    })?;
    if let Some(parent) = &parent {
        let Some(id) = parent.as_str() else {
            return Err(failure(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid-parent",
                "parent must be a graph hash",
            ));
        };
        if !valid_id(id) || !app.root.join("graphs").join(format!("{id}.json")).exists() {
            return Err(failure(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid-parent",
                "parent graph does not exist",
            ));
        }
    }
    let temp = app
        .root
        .join(format!("check-{}.json", uuid::Uuid::new_v4()));
    write_value(&temp, &rhysis_core::normalized_document(&document)).await?;
    let checked = check_process(&app, &temp, None).await;
    let _ = tokio::fs::remove_file(&temp).await;
    checked?;
    let id = rhysis_core::graph_hash(&document);
    let path = app.root.join("graphs").join(format!("{id}.json"));
    // Serialize first insertion and publish complete files with atomic rename.
    let _lock = app.graph_lock.lock().await;
    if !path.exists() {
        if let Some(parent) = parent {
            write_value(&path.with_extension("meta.json"), &json!({"parent":parent})).await?;
        }
        write_value(&path, &rhysis_core::normalized_document(&document)).await?;
    }
    Ok(Json(json!({"id":id,"link":format!("/graphs/{id}/view")})))
}
async fn graph_bundle(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let path = resource(&app, "graphs", &id)?.with_extension("json");
    let document: Document =
        serde_json::from_value(read_value(path.clone()).await?).map_err(internal)?;
    let checked = validation::check(&document, &app.catalog)
        .map_err(|errors| ApiError(StatusCode::UNPROCESSABLE_ENTITY, json!({"errors":errors})))?;
    let bundle =
        validation::bundle(&document, &app.catalog, &checked).map_err(|e| internal(e.message))?;
    let mut value = serde_json::to_value(bundle).map_err(internal)?;
    if let Ok(meta) = read_value(path.with_extension("meta.json")).await {
        value["parent"] = meta["parent"].clone();
    }
    Ok(Json(value))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RunRequest {
    #[serde(default)]
    inputs: BTreeMap<String, Value>,
}
#[derive(Serialize, Deserialize)]
struct RunRecord {
    id: String,
    graph: String,
    inputs: BTreeMap<String, Value>,
    status: String,
    outputs: Vec<rhysis_core::Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    link: String,
}
async fn start_run(
    State(app): State<Arc<App>>,
    Path(graph): Path<String>,
    Json(request): Json<RunRequest>,
) -> ApiResult<Json<Value>> {
    let graph_path = resource(&app, "graphs", &graph)?.with_extension("json");
    read_value(graph_path.clone()).await?;
    check_process(&app, &graph_path, Some(&request.inputs)).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let dir = app.root.join("runs").join(&id);
    tokio::fs::create_dir(&dir).await.map_err(internal)?;
    let link = format!("/runs/{id}/view");
    let record = RunRecord {
        id: id.clone(),
        graph,
        inputs: request.inputs,
        status: "running".into(),
        outputs: vec![],
        error: None,
        link: link.clone(),
    };
    write_value(
        &dir.join("run.json"),
        &serde_json::to_value(&record).map_err(internal)?,
    )
    .await?;
    tokio::fs::write(dir.join("events.jsonl"), b"")
        .await
        .map_err(internal)?;
    let mut cmd = Command::new(&app.engine);
    cmd.arg("run")
        .arg(graph_path)
        .arg("--catalog")
        .arg(&app.catalog_path)
        .arg("--events")
        .arg(dir.join("events.jsonl"))
        .arg("--run-id")
        .arg(&id)
        .arg("--json")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    write_value(&dir.join("inputs.json"), &json!(record.inputs)).await?;
    cmd.arg("--inputs").arg(dir.join("inputs.json"));
    // Keep engine outputs on disk; node stderr is already in its event log.
    let stdout = std::fs::File::create(dir.join("outputs.jsonl")).map_err(internal)?;
    let stderr = std::fs::File::create(dir.join("engine.log")).map_err(internal)?;
    cmd.stdout(stdout).stderr(stderr);
    match cmd.spawn() {
        Ok(mut child) => {
            tokio::spawn(async move {
                let status = child.wait().await;
                let mut record = record;
                record.status = "failed".into();
                match status {
                    Ok(status) if status.success() => {
                        match tokio::fs::read_to_string(dir.join("outputs.jsonl")).await {
                            Ok(output) => {
                                let messages: Result<Vec<_>, _> =
                                    output.lines().map(serde_json::from_str).collect();
                                match messages {
                                    Ok(messages) => {
                                        record.outputs = messages;
                                        record.status = "ok".into();
                                    }
                                    Err(e) => record.error = Some(e.to_string()),
                                }
                            }
                            Err(e) => record.error = Some(e.to_string()),
                        }
                    }
                    Ok(status) => {
                        record.error = Some(format!(
                            "engine exited with {status}: {}",
                            tokio::fs::read_to_string(dir.join("engine.log"))
                                .await
                                .unwrap_or_default()
                        ))
                    }
                    Err(e) => record.error = Some(e.to_string()),
                }
                if let Err(e) = write_value(
                    &dir.join("run.json"),
                    &serde_json::to_value(record).unwrap(),
                )
                .await
                {
                    eprintln!("could not finish run metadata: {}", e.1);
                }
            });
        }
        Err(e) => {
            let mut record = record;
            record.status = "failed".into();
            record.error = Some(e.to_string());
            write_value(
                &dir.join("run.json"),
                &serde_json::to_value(record).map_err(internal)?,
            )
            .await?;
            return Err(internal(e));
        }
    }
    Ok(Json(json!({"id":id,"link":link})))
}
async fn run_record(State(app): State<Arc<App>>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    Ok(Json(
        read_value(resource(&app, "runs", &id)?.join("run.json")).await?,
    ))
}
async fn run_events(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    let dir = resource(&app, "runs", &id)?;
    read_value(dir.join("run.json")).await?;
    let after = headers
        .get("last-event-id")
        .map(|h| {
            h.to_str()
                .ok()
                .and_then(|s| s.parse::<usize>().ok())
                .ok_or_else(|| {
                    failure(
                        StatusCode::BAD_REQUEST,
                        "invalid-event-id",
                        "Last-Event-ID must be a line offset",
                    )
                })
        })
        .transpose()?;
    let file = tokio::fs::File::open(dir.join("events.jsonl"))
        .await
        .map_err(internal)?;
    let stream = async_stream::stream! {
        let mut reader = BufReader::new(file);
        let mut offset = 0usize;
        let mut pending = String::new();
        let mut completed = false;
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line).await {
                Ok(0) => {
                    let finished = read_value(dir.join("run.json")).await.ok().is_some_and(|r| r["status"] != "running");
                    if completed { break; }
                    if finished { completed = true; continue; }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                Ok(_) => {
                    pending.push_str(&line);
                    if !pending.ends_with('\n') { continue; }
                    if after.is_none_or(|id|offset > id) {
                        yield Ok::<_,Infallible>(SseEvent::default().id(offset.to_string()).data(pending.trim_end()));
                    }
                    offset += 1;
                    pending.clear();
                }
                Err(_) => break,
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut root = None;
    let mut catalog_path = None;
    let mut listen = "127.0.0.1:3000".to_string();
    let mut engine = std::env::current_exe()?
        .with_file_name("rhysis")
        .to_string_lossy()
        .into_owned();
    let mut ui = "ui/dist".to_string();
    while let Some(arg) = args.next() {
        let value = args.next().ok_or("option requires a value")?;
        match arg.as_str() {
            "--state-dir" => root = Some(PathBuf::from(value)),
            "--catalog" => catalog_path = Some(value),
            "--listen" => listen = value,
            "--engine" => engine = value,
            "--ui" => ui = value,
            _ => return Err(format!("unknown option {arg}").into()),
        }
    }
    let root = root.unwrap_or_else(|| {
        std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/state")
            })
            .join("rhysis")
    });
    let catalog_path = catalog_path.ok_or("--catalog is required")?;
    let catalog: Catalog = validation::read_json(&catalog_path).map_err(|e| e.message)?;
    for kind in ["graphs", "runs"] {
        tokio::fs::create_dir_all(root.join(kind)).await?;
    }
    // No scheduler survives a server restart; interrupted records must terminate SSE replay.
    let mut runs = tokio::fs::read_dir(root.join("runs")).await?;
    while let Some(entry) = runs.next_entry().await? {
        let path = entry.path().join("run.json");
        if let Ok(mut record) = read_value(path.clone()).await {
            if record["status"] == "running" {
                record["status"] = json!("failed");
                record["error"] = json!("server restarted during run");
                let _ = write_value(&path, &record).await;
            }
        }
    }
    let app = Arc::new(App {
        root,
        catalog_path,
        catalog,
        engine,
        graph_lock: tokio::sync::Mutex::new(()),
    });
    let index = PathBuf::from(&ui).join("index.html");
    let router = Router::new()
        .route("/catalog", get(get_catalog))
        .route("/catalog/{name}", get(get_package))
        .route("/graphs", post(push_graph))
        .route("/graphs/{id}", get(graph_bundle))
        .route("/graphs/{id}/runs", post(start_run))
        .route("/runs/{id}", get(run_record))
        .route("/runs/{id}/events", get(run_events))
        .route_service("/graphs/{id}/view", ServeFile::new(index.clone()))
        .route_service("/runs/{id}/view", ServeFile::new(index.clone()))
        .fallback_service(ServeDir::new(ui).not_found_service(ServeFile::new(index)))
        .layer(DefaultBodyLimit::max(validation::MAX_BYTES))
        .with_state(app);
    let listener = tokio::net::TcpListener::bind(&listen).await?;
    eprintln!(
        "rhysis-server listening at http://{}",
        listener.local_addr()?
    );
    axum::serve(listener, router).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn soon(seconds: u64) -> tokio::time::Instant {
        tokio::time::Instant::now() + std::time::Duration::from_secs(seconds)
    }

    #[tokio::test]
    async fn bounded_output_stops_a_flood_and_a_slow_child() {
        let flood = bounded_output("sh", &["-c", "while :; do echo yyyyyyyy; done"], soon(10), 1024).await;
        assert_eq!(flood, Err("sh printed more than 1024 bytes".to_string()));
        let started = std::time::Instant::now();
        let slow = bounded_output("sh", &["-c", "sleep 30"], soon(1), 1024).await;
        assert_eq!(slow, Err("sh timed out".to_string()));
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        let ok = bounded_output("sh", &["-c", "printf ok"], soon(10), 1024).await;
        assert_eq!(ok, Ok(b"ok".to_vec()));
        let failed = bounded_output("sh", &["-c", "exit 3"], soon(10), 1024).await;
        assert!(failed.unwrap_err().starts_with("sh exited with"));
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
        }
    }
}
