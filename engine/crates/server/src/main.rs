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
use rhysis_core::{policy, Catalog, Document, Policy, ValidationError};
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
    /// Read once at start (ADR 0011); the empty policy without `--policy`.
    policy: Policy,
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
    let policy = policy::register(&app.policy, &document);
    Ok(Json(
        json!({"id":id,"link":format!("/graphs/{id}/view"),"policy":policy}),
    ))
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
    value["policy"] = json!(policy::register(&app.policy, &document));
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
    let document: Document =
        serde_json::from_value(read_value(graph_path.clone()).await?).map_err(internal)?;
    // A VM run needs a trigger and sender (ADR 0011); this API carries neither.
    if document.vm_specs().next().is_some() {
        let message =
            "the graph asks for a VM, and the local API carries no trigger or sender for policy";
        eprintln!("policy-denied: graph {graph}: {message}");
        return Err(failure(StatusCode::FORBIDDEN, "policy-denied", message));
    }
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
/// Reads and validates a policy file; on failure, one line per error.
fn load_policy(path: &str) -> Result<Policy, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    Policy::from_json(&bytes).map_err(|errors| {
        let lines: Vec<String> = errors.iter().map(|e| format!("{path}: {e}")).collect();
        lines.join("\n")
    })
}
/// `rhysis-server policy check FILE`: the start-up validation, without a server.
fn policy_command(args: &[String]) -> ! {
    let [check, path] = args else {
        eprintln!("usage: rhysis-server policy check FILE");
        std::process::exit(2);
    };
    if check != "check" {
        eprintln!("unknown policy command {check:?}; usage: rhysis-server policy check FILE");
        std::process::exit(2);
    }
    match load_policy(path) {
        Ok(policy) => {
            println!(
                "{path}: policy OK ({} roles, {} triggers)",
                policy.roles.len(),
                policy.triggers.len()
            );
            std::process::exit(0);
        }
        Err(errors) => {
            eprintln!("{errors}");
            std::process::exit(1);
        }
    }
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.first().is_some_and(|a| a == "policy") {
        policy_command(&argv[1..]);
    }
    let mut args = argv.into_iter();
    let mut root = None;
    let mut catalog_path = None;
    let mut policy_path = None;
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
            "--policy" => policy_path = Some(value),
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
    // Refuse to start on any policy error, naming the path to each bad field.
    let policy = match policy_path {
        Some(path) => load_policy(&path).unwrap_or_else(|errors| {
            eprintln!("{errors}");
            std::process::exit(1);
        }),
        None => Policy::default(),
    };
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
        policy,
        engine,
        graph_lock: tokio::sync::Mutex::new(()),
    });
    let index = PathBuf::from(&ui).join("index.html");
    let router = Router::new()
        .route("/catalog", get(get_catalog))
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
