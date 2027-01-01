use axum::{
    extract::{DefaultBodyLimit, FromRequest, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event as SseEvent, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Extension, Json, Router,
};
use rhysis::validation;
use rhysis_core::{Catalog, Document, ValidationError};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, value::RawValue, Value};
use std::{collections::BTreeMap, convert::Infallible, path::PathBuf, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};
use tower_http::services::{ServeDir, ServeFile};

mod grant;
mod inspection;
mod jobs;
mod login;
mod restricted;
mod supervision;

struct App {
    restricted: Option<restricted::Restricted>,
    /// Present when the restricted deployment approves children.
    managed: Option<jobs::Managed>,
    writer: std::fs::File,
    root: PathBuf,
    catalog_path: PathBuf,
    catalog: Catalog,
    engine: PathBuf,
    shell: String,
    graph_lock: tokio::sync::Mutex<()>,
    inspector: inspection::Inspector,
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
/// `Json` for a request body, except that a repeated key is refused.
struct UniqueJson<T>(T);
impl<T: DeserializeOwned, S: Send + Sync> FromRequest<S> for UniqueJson<T> {
    type Rejection = Response;
    async fn from_request(request: Request, state: &S) -> Result<Self, Response> {
        let Json(body) = Json::<Box<RawValue>>::from_request(request, state)
            .await
            .map_err(IntoResponse::into_response)?;
        rhysis_core::parse_json(body.get().as_bytes())
            .map(Self)
            .map_err(|e| {
                failure(StatusCode::UNPROCESSABLE_ENTITY, "invalid-document", e).into_response()
            })
    }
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
    // A UUID has several spellings; its folder has the canonical one.
    let id = uuid::Uuid::parse_str(id).map_or_else(|_| id.into(), |id| id.to_string());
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
/// Commit a terminal record without losing its predecessor on a partial write.
async fn finish_run(dir: &std::path::Path, value: &Value) -> ApiResult<()> {
    let temp = dir.join(format!("run.{}.tmp", uuid::Uuid::new_v4()));
    tokio::fs::write(&temp, serde_json::to_vec(value).map_err(internal)?)
        .await
        .map_err(internal)?;
    sync(&temp).await?;
    tokio::fs::rename(temp, dir.join("run.json"))
        .await
        .map_err(internal)?;
    sync(dir).await
}
/// Flush a file or folder to disk.
async fn sync(path: &std::path::Path) -> ApiResult<()> {
    let file = tokio::fs::File::open(path).await.map_err(internal)?;
    file.sync_all().await.map_err(internal)
}
/// Create a folder and its missing ancestors, flushing each new entry to disk.
fn create_dir_durable(path: &std::path::Path) -> std::io::Result<()> {
    if path.is_dir() {
        return Ok(());
    }
    let parent = match path.parent() {
        Some(parent) if parent.as_os_str().is_empty() => std::path::Path::new("."),
        Some(parent) => parent,
        None => return Err(std::io::Error::other("the folder has no parent")),
    };
    create_dir_durable(parent)?;
    let created = match std::fs::create_dir(path) {
        Ok(()) => true,
        // Another process created it just now.
        Err(_) if path.is_dir() => false,
        Err(e) => return Err(e),
    };
    supervision::sync_dir(parent).inspect_err(|_| {
        // Otherwise the next start would take the folder for a durable one.
        if created {
            let _ = std::fs::remove_dir(path);
        }
    })
}
const BOOT_FILE: &str = "boot.json";
/// The Linux boot a run was started in. No local process outlives its boot, so
/// a later boot of the same machine proves that the run's processes ended. It
/// says nothing about the effects they had outside the machine.
///
/// Kept out of run.json, which is served to clients: machine IDs are private.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BootEvidence {
    boot: String,
    /// Without it, another boot ID could be that of another machine sharing
    /// the state folder, so the evidence never proves anything.
    machine: Option<String>,
}
impl BootEvidence {
    fn current() -> std::io::Result<Self> {
        let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
        let boot = boot.trim_end().to_owned();
        if !valid_boot(&boot) {
            return Err(std::io::Error::other("the kernel boot ID is invalid"));
        }
        let machine = std::fs::read_to_string("/etc/machine-id")
            .ok()
            .map(|id| id.trim_end().to_owned())
            .filter(|id| valid_machine(id));
        Ok(Self { boot, machine })
    }
    /// Whether `self` is an earlier boot of the machine that `now` describes.
    fn ended_before(&self, now: &Self) -> bool {
        valid_boot(&self.boot)
            && valid_boot(&now.boot)
            && self.boot != now.boot
            && self.machine.as_deref().is_some_and(valid_machine)
            && self.machine == now.machine
    }
}
/// Only the kernel's own spelling: another one of the same ID must not look
/// like another boot.
fn valid_boot(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|uuid| !uuid.is_nil() && uuid.to_string() == id)
}
fn valid_machine(id: &str) -> bool {
    id.len() == 32
        && id.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
        && id.bytes().any(|c| c != b'0')
}
/// Missing, unreadable or malformed evidence proves nothing.
fn ended_with_prior_boot(run: &std::path::Path) -> bool {
    if !cfg!(target_os = "linux") {
        return false;
    }
    let Ok(bytes) = std::fs::read(run.join(BOOT_FILE)) else {
        return false;
    };
    let Ok(started) = serde_json::from_slice::<BootEvidence>(&bytes) else {
        return false;
    };
    BootEvidence::current().is_ok_and(|now| started.ended_before(&now))
}
async fn check_process(
    app: &App,
    path: &std::path::Path,
    inputs: Option<&BTreeMap<String, Value>>,
) -> ApiResult<()> {
    let mut cmd = Command::new(&app.engine);
    if app.restricted.is_some() {
        cmd.env_clear();
    }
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
async fn get_package(
    State(app): State<Arc<App>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let package = app
        .catalog
        .get(&name)
        .ok_or_else(|| failure(StatusCode::NOT_FOUND, "not-found", "unknown package"))?;
    Ok(Json(app.inspector.package(&name, package).await))
}
async fn push_graph(
    State(app): State<Arc<App>>,
    UniqueJson(body): UniqueJson<Value>,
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
    check_document(&app, &document, None).await?;
    let id = store_graph(&app, &document, parent).await?;
    Ok(Json(json!({"id":id,"link":format!("/graphs/{id}/view")})))
}
/// Run the engine's checks on a document that is not stored yet.
async fn check_document(
    app: &App,
    document: &Document,
    inputs: Option<&BTreeMap<String, Value>>,
) -> ApiResult<()> {
    let temp = app
        .root
        .join(format!("check-{}.json", uuid::Uuid::new_v4()));
    write_value(&temp, &rhysis_core::normalized_document(document)).await?;
    let checked = check_process(app, &temp, inputs).await;
    let _ = tokio::fs::remove_file(&temp).await;
    checked
}
async fn store_graph(app: &App, document: &Document, parent: Option<Value>) -> ApiResult<String> {
    let id = rhysis_core::graph_hash(document);
    let path = app.root.join("graphs").join(format!("{id}.json"));
    // Serialize first insertion and publish complete files with atomic rename.
    let _lock = app.graph_lock.lock().await;
    if !path.exists() {
        if let Some(parent) = parent {
            write_value(&path.with_extension("meta.json"), &json!({"parent":parent})).await?;
        }
        write_value(&path, &rhysis_core::normalized_document(document)).await?;
    }
    Ok(id)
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
    /// Chosen by the caller, so that repeating a request whose reply was lost
    /// finds the run instead of starting another.
    id: Option<uuid::Uuid>,
    #[serde(default)]
    inputs: BTreeMap<String, Value>,
    /// The job whose ended parent this run replaces.
    resume: Option<uuid::Uuid>,
    /// Where the caller says the request came from. Logged, never trusted.
    parent: Option<String>,
    node: Option<String>,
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
    Extension(caller): Extension<jobs::Caller>,
    Path(graph): Path<String>,
    UniqueJson(request): UniqueJson<RunRequest>,
) -> ApiResult<Json<Value>> {
    let graph_path = resource(&app, "graphs", &graph)?.with_extension("json");
    if app.managed.is_some() {
        return jobs::start(app, caller, graph, request).await;
    }
    if request.resume.is_some() || request.parent.is_some() || request.node.is_some() {
        return Err(failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "unsupported",
            "this server does not manage children",
        ));
    }
    if app.restricted.is_none() {
        read_value(graph_path.clone()).await?;
    }
    let id = request.id.unwrap_or_else(uuid::Uuid::new_v4).to_string();
    // Before the checks: a run that exists stays found under a changed catalog.
    if let Some(found) = existing_run(&app, &id, &graph, &request.inputs).await? {
        return Ok(found);
    }
    // A replay is a history read. Only a fresh launch needs current approval.
    let graph_path = match &app.restricted {
        Some(profile) => profile.admit(&graph).await?,
        None => graph_path,
    };
    check_process(&app, &graph_path, Some(&request.inputs)).await?;
    launch_run(&app, id, graph, graph_path, request.inputs, None).await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PackagePin {
    #[serde(rename = "storePath")]
    store_path: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GraphRunRequest {
    graph: Document,
    #[serde(default)]
    inputs: BTreeMap<String, Value>,
    packages: BTreeMap<String, PackagePin>,
}
/// Run an unregistered graph whose named packages are pinned to the store
/// roots of the server catalog. Nothing from the request is executed or built.
async fn run_graph(
    State(app): State<Arc<App>>,
    UniqueJson(body): UniqueJson<Value>,
) -> ApiResult<Json<Value>> {
    let reject = |message: String| {
        failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid-package-pin",
            message,
        )
    };
    use rhysis_core::{
        vm::{is_entrypoint_path, is_store_path},
        PackageRef, PinnedPackage,
    };
    let request: GraphRunRequest = serde_json::from_value(body).map_err(|e| {
        failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid-document",
            e.to_string(),
        )
    })?;
    let mut document = request.graph;
    let mut used = std::collections::BTreeSet::new();
    for (id, node) in &mut document.nodes {
        let name = node.package.name();
        let package = node
            .package
            .lookup(id, &app.catalog)
            .map_err(|e| ApiError(StatusCode::UNPROCESSABLE_ENTITY, json!({"errors":[e]})))?;
        let root = &request
            .packages
            .get(name)
            .ok_or_else(|| reject(format!("{name}: missing storePath")))?
            .store_path;
        if !is_store_path(root)
            || !is_entrypoint_path(&package.executable)
            || !package
                .executable
                .strip_prefix(root)
                .is_some_and(|tail| tail.starts_with('/'))
            || root
                .rsplit('/')
                .next()
                .and_then(|base| base.split_once('-'))
                .map(|(hash, _)| hash)
                != Some(package.hash.as_str())
        {
            return Err(reject(format!(
                "{name}: storePath does not match the approved package"
            )));
        }
        used.insert(name.to_owned());
        node.package = PackageRef::Pinned(PinnedPackage {
            name: name.into(),
            hash: package.hash.clone(),
        });
    }
    if used.len() != request.packages.len() {
        return Err(reject("packages contains unused entries".into()));
    }
    check_document(&app, &document, Some(&request.inputs)).await?;
    let id = store_graph(&app, &document, None).await?;
    let graph_path = app.root.join("graphs").join(format!("{id}.json"));
    let run = uuid::Uuid::new_v4().to_string();
    launch_run(&app, run, id, graph_path, request.inputs, None).await
}
/// The reply for a run that already has this ID. The ID names one graph and
/// one set of inputs; anything else under it is a conflict.
async fn existing_run(
    app: &App,
    id: &str,
    graph: &str,
    inputs: &BTreeMap<String, Value>,
) -> ApiResult<Option<Json<Value>>> {
    let path = app.root.join("runs").join(id);
    if !tokio::fs::try_exists(&path).await.map_err(internal)? {
        return Ok(None);
    }
    let record: RunRecord =
        serde_json::from_value(read_value(path.join("run.json")).await?).map_err(internal)?;
    if record.graph != graph || &record.inputs != inputs {
        return Err(failure(
            StatusCode::CONFLICT,
            "run-id-conflict",
            "a run with this ID has another graph or other inputs",
        ));
    }
    Ok(Some(Json(json!({"id":record.id,"link":record.link}))))
}
async fn launch_run(
    app: &Arc<App>,
    id: String,
    graph: String,
    graph_path: PathBuf,
    inputs: BTreeMap<String, Value>,
    scope: Option<&jobs::Scope>,
) -> ApiResult<Json<Value>> {
    let document: Document =
        serde_json::from_value(read_value(graph_path.clone()).await?).map_err(internal)?;
    // The shell refuses a runtime it does not support, so a graph that asks for
    // a VM fails instead of running on the host.
    let runtime = if document.vm.is_some() { "vm" } else { "local" };
    let dir = app.root.join("runs").join(&id);
    let boot = cfg!(target_os = "linux")
        .then(BootEvidence::current)
        .transpose()
        .map_err(internal)?;
    // Filled aside and renamed, so a run either has its record or does not exist.
    let staged = app.root.join(format!("run-{}.tmp", uuid::Uuid::new_v4()));
    tokio::fs::create_dir(&staged).await.map_err(internal)?;
    let link = format!("/runs/{id}/view");
    let record = RunRecord {
        id: id.clone(),
        graph,
        inputs,
        status: "running".into(),
        outputs: vec![],
        error: None,
        link: link.clone(),
    };
    write_value(
        &staged.join("run.json"),
        &serde_json::to_value(&record).map_err(internal)?,
    )
    .await?;
    tokio::fs::write(staged.join("events.jsonl"), b"")
        .await
        .map_err(internal)?;
    write_value(&staged.join("inputs.json"), &json!(record.inputs)).await?;
    // Recovery after a power loss needs the record and the boot it belongs to.
    if let Some(boot) = boot {
        write_value(&staged.join(BOOT_FILE), &json!(boot)).await?;
        sync(&staged.join(BOOT_FILE)).await?;
    }
    if let Some(scope) = scope {
        write_value(&staged.join(jobs::JOB_FILE), &json!(scope.owner)).await?;
        sync(&staged.join(jobs::JOB_FILE)).await?;
    }
    sync(&staged.join("run.json")).await?;
    sync(&staged).await?;
    // Keep engine outputs on disk; node stderr is already in its event log.
    let stdout = std::fs::File::create(staged.join("outputs.jsonl")).map_err(internal)?;
    let stderr = std::fs::File::create(staged.join("engine.log")).map_err(internal)?;
    let mut cmd = supervision::prepare(&app.writer, &dir, &app.shell).map_err(internal)?;
    if app.restricted.is_some() {
        cmd.env_clear();
    }
    if let Some(scope) = scope {
        cmd.envs(scope.env.iter().map(|(name, value)| (name, value)));
    }
    cmd.args(["run", "--runtime", runtime, "--"])
        .arg(&app.engine)
        .arg("run")
        .arg(graph_path)
        .arg("--catalog")
        .arg(&app.catalog_path)
        .arg("--events")
        .arg(dir.join("events.jsonl"))
        .arg("--run-id")
        .arg(&id)
        .arg("--json")
        // A request starts this run, not whichever node may have started the server.
        .env_remove("RHYSIS_PARENT_RUN")
        .env_remove("RHYSIS_PARENT_NODE");
    // The supervisor's stdin is the writer lock, and it must outlive this
    // server to clean up: neither replace its stdin nor kill it on drop.
    cmd.arg("--inputs").arg(dir.join("inputs.json"));
    cmd.stdout(stdout).stderr(stderr);
    std::fs::File::create_new(staged.join("stopped")).map_err(internal)?;
    // Publish and spawn without a cancellation point. The supervisor makes the
    // rename durable before it starts the engine.
    if let Err(e) = std::fs::rename(&staged, &dir) {
        let _ = tokio::fs::remove_dir_all(&staged).await;
        // A concurrent request with the same ID won; only it starts the engine.
        return existing_run(app, &id, &record.graph, &record.inputs)
            .await?
            .ok_or_else(|| internal(e));
    }
    match cmd.spawn() {
        Ok(mut child) => {
            let app = app.clone();
            tokio::spawn(async move {
                let status = child.wait().await;
                if let Some(managed) = &app.managed {
                    managed.revoke(&record.id).await;
                }
                if status.is_err() || !dir.join("stopped").is_file() {
                    if let Some(managed) = &app.managed {
                        managed.lose(&record.id).await;
                    }
                    eprintln!(
                        "{}: cannot confirm termination, leaving run unresolved",
                        record.id
                    );
                    return;
                }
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
                                        // run.json nests outputs deeper than outputs.jsonl,
                                        // which can exceed the parser's depth limit.
                                        let bytes = serde_json::to_vec(&record).unwrap();
                                        match serde_json::from_slice::<Value>(&bytes) {
                                            Ok(_) => record.status = "ok".into(),
                                            Err(e) => {
                                                record.outputs.clear();
                                                record.error =
                                                    Some(format!("cannot record outputs: {e}"));
                                            }
                                        }
                                    }
                                    Err(e) => record.error = Some(e.to_string()),
                                }
                            }
                            Err(e) => record.error = Some(e.to_string()),
                        }
                    }
                    Ok(status) => {
                        record.error = Some(format!(
                            "run exited with {status}: {}",
                            tokio::fs::read_to_string(dir.join("engine.log"))
                                .await
                                .unwrap_or_default()
                        ))
                    }
                    Err(e) => record.error = Some(e.to_string()),
                }
                let value = serde_json::to_value(&record).unwrap();
                let result = match &app.managed {
                    Some(managed) => managed.finish(&record.id, &dir, value).await,
                    None => finish_run(&dir, &value).await,
                };
                if let Err(e) = result {
                    eprintln!("could not finish run metadata: {}", e.1);
                }
            });
        }
        Err(e) => {
            let mut record = record;
            record.status = "failed".into();
            record.error = Some(e.to_string());
            let record = serde_json::to_value(record).map_err(internal)?;
            // In its own task, so that the client cannot cancel it either.
            tokio::spawn(async move { finish_run(&dir, &record).await })
                .await
                .map_err(internal)??;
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
    Extension(caller): Extension<jobs::Caller>,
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
            if let (Some(managed), jobs::Caller::Attempt(attempt)) = (&app.managed, &caller) {
                if managed.revoked(attempt).await { break; }
            }
            let mut line = String::new();
            match reader.read_line(&mut line).await {
                Ok(0) => {
                    let finished = read_value(dir.join("run.json")).await.ok().is_some_and(|r| r["status"] != "running");
                    if completed { break; }
                    if finished { completed = true; continue; }
                    // Drain recorded evidence before ending an uncertain stream.
                    if let (Some(managed), Some(run)) = (&app.managed, dir.file_name().and_then(|n| n.to_str())) {
                        if managed.uncertain(run).await { break; }
                    }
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
fn main() -> Result<(), Box<dyn std::error::Error>> {
    supervision::dispatch()?;
    serve()
}

#[tokio::main]
async fn serve() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut restricted = None;
    let mut root = None;
    let mut catalog_path = None;
    let mut listen = "127.0.0.1:3000".to_string();
    let mut engine = std::env::current_exe()?.with_file_name("rhysis");
    let mut shell = None;
    let mut ui = "ui/dist".to_string();
    while let Some(arg) = args.next() {
        let value = args.next().ok_or("option requires a value")?;
        match arg.as_str() {
            "--restricted" => restricted = Some(value),
            "--state-dir" => root = Some(PathBuf::from(value)),
            "--catalog" => catalog_path = Some(value),
            "--listen" => listen = value,
            "--engine" => engine = value.into(),
            "--shell" => shell = Some(value),
            "--ui" => ui = value,
            _ => return Err(format!("unknown option {arg}").into()),
        }
    }
    if restricted.is_some() && root.is_none() {
        return Err("--restricted requires --state-dir".into());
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
    let shell = shell.ok_or("--shell is required")?;
    // The shell accepts only an absolute program path.
    let engine = std::path::absolute(engine)?;
    let catalog: Catalog =
        validation::read_json(&catalog_path).map_err(|e| e.message.into_string())?;
    let restricted = restricted
        .as_deref()
        .map(|file| restricted::Restricted::load(file, &listen, &catalog_path, &catalog))
        .transpose()?;
    create_dir_durable(&root)
        .map_err(|error| format!("cannot create {}: {error}", root.display()))?;
    let writer = std::fs::File::open(&root)?;
    writer
        .try_lock()
        .map_err(|error| format!("cannot lock {}: {error}", root.display()))?;
    restricted::bind(&root, restricted.as_ref())?;
    for kind in ["graphs", "runs"] {
        tokio::fs::create_dir_all(root.join(kind)).await?;
    }
    let catalog_path = if let Some(profile) = &restricted {
        // Keep a history copy for inspection. Never execute from writable state.
        for (id, path) in profile.artifacts() {
            let graph = read_value(path.into()).await.map_err(|e| e.1.to_string())?;
            write_value(&root.join("graphs").join(format!("{id}.json")), &graph)
                .await
                .map_err(|e| e.1.to_string())?;
        }
        PathBuf::from(catalog_path)
    } else {
        // The engine must read the same catalog that approved the request, even
        // if the operator replaces the original file while the server is running.
        use sha2::{Digest, Sha256};
        let bytes = serde_json::to_vec(&catalog)?;
        let catalog_path = root.join(format!("catalog-{:x}.json", Sha256::digest(&bytes)));
        let temp = root.join(format!("{}.tmp", uuid::Uuid::new_v4()));
        tokio::fs::write(&temp, bytes).await?;
        tokio::fs::rename(temp, &catalog_path).await?;
        catalog_path
    };
    // A request that was cut off leaves its staging folder or the files of its check.
    let is_check_file = |name: &str| {
        let Some(rest) = name.strip_prefix("inputs-").or(name.strip_prefix("check-")) else {
            return false;
        };
        let generated = |s: &str| {
            uuid::Uuid::parse_str(s).is_ok_and(|id| {
                id.get_version_num() == 4
                    && id.get_variant() == uuid::Variant::RFC4122
                    && id.to_string() == s
            })
        };
        if let Some(id) = rest.strip_suffix(".json") {
            return generated(id);
        }
        rest.strip_suffix(".tmp")
            .and_then(|ids| ids.split_once('.'))
            .is_some_and(|(id, temp)| generated(id) && generated(temp))
    };
    let mut entries = tokio::fs::read_dir(&root).await?;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("run-") && name.ends_with(".tmp") {
            tokio::fs::remove_dir_all(entry.path()).await?;
        } else if is_check_file(&name) {
            let path = entry.path();
            tokio::fs::remove_file(&path)
                .await
                .map_err(|error| format!("cannot remove {}: {error}", path.display()))?;
        }
    }
    // No scheduler survives a server restart; interrupted records must terminate SSE replay.
    let mut runs = tokio::fs::read_dir(root.join("runs")).await?;
    let mut owners = std::collections::HashMap::new();
    while let Some(entry) = runs.next_entry().await? {
        let path = entry.path().join(jobs::JOB_FILE);
        match std::fs::read(&path) {
            Ok(bytes) => {
                let owner: jobs::Owner = serde_json::from_slice(&bytes)
                    .map_err(|error| format!("{}: {error}", path.display()))?;
                owners.insert(entry.file_name().to_string_lossy().into_owned(), owner);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("{}: {error}", path.display()).into()),
        }
        let path = entry.path().join("run.json");
        let mut record = read_value(path.clone()).await.map_err(|error| {
            format!(
                "{}: cannot read run record; confirm its processes ended, then restore it or replace it with a JSON object whose status is failed. Keep its folder, or a retry starts the run again: {}",
                path.display(),
                error.1
            )
        })?;
        if record["status"] == "running" {
            let error = match std::fs::metadata(entry.path().join("stopped")) {
                Ok(stopped) if stopped.is_file() => {
                    "server restarted during run. Local processes ended. External effects are unknown."
                }
                Err(error)
                    if error.kind() == std::io::ErrorKind::NotFound
                        && ended_with_prior_boot(&entry.path()) =>
                {
                    "machine restarted during run. Local processes ended. External effects are unknown."
                }
                _ => {
                    return Err(format!(
                        "{}: cannot confirm termination, reconcile before restarting",
                        path.display()
                    )
                    .into())
                }
            };
            // Only the record changes: the run is never started again.
            record["status"] = json!("failed");
            record["error"] = json!(error);
            let name = entry.file_name();
            jobs::apply_cancellation(
                &entry.path(),
                owners.get(name.to_string_lossy().as_ref()),
                &mut record,
            )?;
            finish_run(&entry.path(), &record)
                .await
                .map_err(|error| error.1.to_string())?;
        }
    }
    let managed = match &restricted {
        Some(profile) if profile.manages_children() => Some(
            jobs::Managed::open(&root, owners)
                .map_err(|error| format!("cannot prepare the runtime folder: {error}"))?,
        ),
        _ => None,
    };
    let app = Arc::new(App {
        restricted,
        managed,
        writer,
        root,
        catalog_path,
        catalog,
        engine,
        shell,
        graph_lock: tokio::sync::Mutex::new(()),
        inspector: inspection::Inspector::new(
            std::env::var_os("RHYSIS_ROOT")
                .map(PathBuf::from)
                .or_else(|| std::env::current_dir().ok()),
        ),
    });
    let index = PathBuf::from(&ui).join("index.html");
    let router = if app.restricted.is_some() {
        let deny = || async { StatusCode::FORBIDDEN };
        Router::new()
            .route("/graphs", post(deny))
            .route("/runs", post(deny))
            .route("/catalog/{name}", get(deny))
            .route("/jobs/{id}", get(jobs::status))
            .route("/jobs/{id}/cancel", post(jobs::cancel))
    } else {
        Router::new()
            .route("/graphs", post(push_graph))
            .route("/runs", post(run_graph))
            .route("/catalog/{name}", get(get_package))
    };
    let router = router
        .route("/catalog", get(get_catalog))
        .route("/graphs/{id}", get(graph_bundle))
        .route("/graphs/{id}/runs", post(start_run))
        .route("/runs/{id}", get(run_record))
        .route("/runs/{id}/events", get(run_events))
        .route_service("/graphs/{id}/view", ServeFile::new(index.clone()))
        .route_service("/runs/{id}/view", ServeFile::new(index.clone()))
        .fallback_service(ServeDir::new(ui).not_found_service(ServeFile::new(index)))
        .layer(DefaultBodyLimit::max(validation::MAX_BYTES))
        .with_state(app.clone());
    let router = if app.restricted.is_some() {
        router.layer(axum::middleware::from_fn_with_state(
            app,
            login::require_login,
        ))
    } else {
        // Without login every caller is the local operator.
        router.layer(Extension(jobs::Caller::Operator))
    };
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
    use super::BootEvidence;

    const OLD: &str = "0b5c1d9e-6a3f-4c82-9d17-2f4e8a6b0c31";
    const NOW: &str = "7e2a94c6-15bd-4f08-a3e9-c86d0f1b5a72";
    const MACHINE: &str = "4d8f0a2b6c1e4937b5a08e7d3c9f1264";

    fn evidence(boot: &str, machine: Option<&str>) -> BootEvidence {
        BootEvidence {
            boot: boot.into(),
            machine: machine.map(Into::into),
        }
    }

    #[test]
    fn only_another_boot_of_the_same_machine_proves_termination() {
        let now = evidence(NOW, Some(MACHINE));
        assert!(evidence(OLD, Some(MACHINE)).ended_before(&now));
        assert!(!evidence(NOW, Some(MACHINE)).ended_before(&now));

        let other = MACHINE.replace('4', "5");
        for machine in [None, Some(""), Some("uninitialized"), Some(other.as_str())] {
            assert!(
                !evidence(OLD, machine).ended_before(&now),
                "machine {machine:?}"
            );
        }
        // Two unknown or equally invalid machines are not the same machine.
        for machine in [None, Some(""), Some("00000000000000000000000000000000")] {
            assert!(!evidence(OLD, machine).ended_before(&evidence(NOW, machine)));
        }
    }

    #[test]
    fn malformed_boot_ids_prove_nothing() {
        let now = evidence(NOW, Some(MACHINE));
        for boot in [
            String::new(),
            "unknown".into(),
            "00000000-0000-0000-0000-000000000000".into(),
            OLD.to_uppercase(),
            OLD.replace('-', ""),
            format!("{{{OLD}}}"),
            format!("{OLD}\n"),
            NOW.to_uppercase(),
        ] {
            let malformed = evidence(&boot, Some(MACHINE));
            assert!(!malformed.ended_before(&now), "started in {boot:?}");
            assert!(!now.ended_before(&malformed), "now in {boot:?}");
        }
    }
}
