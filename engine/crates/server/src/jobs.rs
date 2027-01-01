//! Jobs whose approved parent graph may start children through this server.
//!
//! A job is named by its first parent attempt. Each attempt has its own token,
//! which dies with it. Children are supervised on their own and outlive it.
//! One lock orders admission, resume and revocation. A waiting parent does not
//! hold it, and slow checks run before it is taken.
use super::{
    check_process, existing_run, failure, grant::Grant, internal, launch_run,
    restricted::Restricted, supervision, ApiError, ApiResult, App, RunRequest, StatusCode,
};
use axum::{
    extract::{self, State},
    http::Method,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ffi::OsString,
    fs, io,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt},
    },
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::{Mutex, MutexGuard};
use uuid::Uuid;

/// Stored next to run.json before the run is published, and never changed.
/// A run that an operator started outside any job has none.
pub const JOB_FILE: &str = "job.json";
/// Empty file in the folder of a job's first attempt. Once it exists, the
/// whole job is cancelled for good.
const CANCEL_FILE: &str = "cancel";

/// The cancellation marker of `job`, given the folder of any run.
fn marker(run: &Path, job: &str) -> PathBuf {
    run.with_file_name(job).join(CANCEL_FILE)
}

/// Do not follow links. A dangling link conflicts with create_new but
/// looks absent to try_exists, so accepting it would lose the request.
pub fn requested(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err(io::Error::other("invalid cancellation marker")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// The marker that the supervisor of a run must watch, if a job owns the run.
pub fn watched_marker(run: &Path) -> io::Result<Option<PathBuf>> {
    let bytes = match fs::read(run.join(JOB_FILE)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    let owner: Owner = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
    Ok(Some(marker(run, &owner.job)))
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Attempt,
    Child,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Owner {
    /// Run ID of the job's first attempt.
    job: String,
    role: Role,
}

/// Who sent a request, as established by the login middleware.
#[derive(Clone)]
pub enum Caller {
    Operator,
    /// Run ID of a live parent attempt.
    Attempt(String),
}

/// What a managed run adds to a launch. Only attempts get an environment.
pub struct Scope {
    pub owner: Owner,
    pub env: Vec<(&'static str, OsString)>,
}

struct Live {
    job: String,
    graph: String,
    grant: Grant,
}

#[derive(Default)]
struct Jobs {
    owners: HashMap<String, Owner>,
    /// Attempts whose token is valid, by run ID.
    live: HashMap<String, Live>,
    /// Managed runs that are not proven to have ended.
    unresolved: HashSet<String>,
    /// The unresolved runs that lost their supervisor.
    uncertain: HashSet<String>,
}

impl Jobs {
    // The supervisor failed to spawn. Only a confirmed terminal write can
    // release a published slot. A missing record inside the directory is unsafe.
    async fn failed_spawn(&mut self, dir: &Path, id: &str, owner: Owner) {
        if matches!(dir.try_exists(), Ok(false)) {
            return;
        }
        let terminal = super::read_value(dir.join("run.json"))
            .await
            .is_ok_and(|record| record["status"] == "failed");
        if !terminal {
            self.unresolved.insert(id.into());
            self.uncertain.insert(id.into());
        }
        self.owners.insert(id.into(), owner);
    }

    fn owns(&self, job: &str, role: Role, run: &str) -> bool {
        self.owners
            .get(run)
            .is_some_and(|owner| owner.job == job && owner.role == role)
    }
    fn busy(&self, job: &str, role: Role) -> bool {
        self.unresolved.iter().any(|run| self.owns(job, role, run))
    }
    /// How far the cancellation of a job has come.
    fn progress(&self, job: &str) -> &'static str {
        let mut left = self
            .unresolved
            .iter()
            .filter(|run| self.owners.get(*run).is_some_and(|owner| owner.job == job))
            .peekable();
        if left.peek().is_none() {
            "cancelled"
        } else if left.any(|run| self.uncertain.contains(run)) {
            "uncertain"
        } else {
            "stopping"
        }
    }
}

pub struct Managed {
    /// Holds the token files. Private, and outside the state folder.
    runtime: PathBuf,
    jobs: Mutex<Jobs>,
}

impl Managed {
    /// Call with the writer lock held and every recorded run ended.
    pub fn open(root: &Path, owners: HashMap<String, Owner>) -> io::Result<Self> {
        let base = std::env::var_os("RUNTIME_DIRECTORY")
            .and_then(|dirs| std::env::split_paths(&dirs).next())
            .or_else(|| std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from))
            .filter(|dir| dir.is_absolute())
            .unwrap_or_else(std::env::temp_dir);
        // A fixed name per state folder, so that a restart finds the token
        // files of a killed server. Those tokens are already worthless.
        let key = Sha256::digest(root.canonicalize()?.as_os_str().as_bytes());
        let runtime = base.join(format!("rhysis-{key:x}"));
        match fs::DirBuilder::new().mode(0o700).create(&runtime) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                let meta = fs::symlink_metadata(&runtime)?;
                if !meta.is_dir()
                    || meta.mode() & 0o077 != 0
                    || meta.uid() != unsafe { libc::geteuid() }
                {
                    return Err(io::Error::other("expected a private runtime directory"));
                }
                for file in fs::read_dir(&runtime)? {
                    let file = file?;
                    if file.file_name().as_bytes().starts_with(b"grant-") {
                        fs::remove_file(file.path())?;
                    }
                }
            }
            result => result?,
        }
        let jobs = Jobs {
            owners,
            ..Jobs::default()
        };
        Ok(Self {
            runtime,
            jobs: Mutex::new(jobs),
        })
    }

    /// Authenticate a parent attempt and limit it to its own job's children.
    pub async fn authorize(
        &self,
        bearer: &[u8],
        method: &Method,
        path: &str,
    ) -> Result<Caller, StatusCode> {
        let jobs = self.jobs.lock().await;
        let (attempt, live) = jobs
            .live
            .iter()
            .find(|(_, live)| live.grant.accepts(bearer))
            .ok_or(StatusCode::UNAUTHORIZED)?;
        let parts: Vec<&str> = path.split('/').collect();
        match (method.as_str(), parts.as_slice()) {
            // `start` decides, and decides again when it commits.
            ("POST", ["", "graphs", _, "runs"]) => {}
            ("GET", ["", "runs", run] | ["", "runs", run, "events"]) => {
                let run = Uuid::parse_str(run)
                    .map_err(|_| StatusCode::NOT_FOUND)?
                    .to_string();
                if !jobs.owns(&live.job, Role::Child, &run) {
                    return Err(StatusCode::NOT_FOUND);
                }
                // Its record still says "running", which nothing can confirm.
                if jobs.uncertain.contains(&run) {
                    return Err(StatusCode::SERVICE_UNAVAILABLE);
                }
            }
            _ => return Err(StatusCode::FORBIDDEN),
        }
        Ok(Caller::Attempt(attempt.clone()))
    }

    /// Invalidate the token of an attempt that ended or lost its supervisor.
    pub async fn revoke(&self, run: &str) {
        self.jobs.lock().await.live.remove(run);
    }

    /// Keep a run unresolved for good: its supervisor left no proof of cleanup.
    pub async fn lose(&self, run: &str) {
        self.jobs.lock().await.uncertain.insert(run.into());
    }

    pub async fn revoked(&self, attempt: &str) -> bool {
        !self.jobs.lock().await.live.contains_key(attempt)
    }

    pub async fn uncertain(&self, run: &str) -> bool {
        self.jobs.lock().await.uncertain.contains(run)
    }

    /// Publish the terminal record and release the slot together. On I/O
    /// failure stop waiters but leave the slot reserved until reconciliation.
    /// A cancellation overrules the result.
    pub async fn finish(&self, run: &str, dir: &Path, mut value: Value) -> ApiResult<()> {
        let mut jobs = self.jobs.lock().await;
        let result = match apply_cancellation(dir, jobs.owners.get(run), &mut value) {
            Ok(()) => super::finish_run(dir, &value).await,
            Err(e) => Err(internal(e)),
        };
        if result.is_ok() {
            jobs.unresolved.remove(run);
        } else {
            jobs.uncertain.insert(run.into());
        }
        result
    }
}

/// Turn the terminal record of a run into that of a cancelled one.
pub fn apply_cancellation(dir: &Path, owner: Option<&Owner>, record: &mut Value) -> io::Result<()> {
    let Some(owner) = owner else { return Ok(()) };
    if !requested(&marker(dir, &owner.job))? {
        return Ok(());
    }
    let earlier = if record["status"] == "ok" {
        "The run had finished; its outputs are kept in outputs.jsonl."
    } else {
        record["error"].as_str().unwrap_or_default()
    };
    let error = format!(
        "operator requested job cancellation. This run has stopped. External effects are unknown. {earlier}"
    );
    record["status"] = json!("failed");
    record["outputs"] = json!([]);
    record["error"] = json!(error);
    Ok(())
}

/// Lock the jobs and find the one that `id` names.
async fn find<'a>(app: &'a App, id: &str) -> ApiResult<(MutexGuard<'a, Jobs>, String)> {
    let unknown = || failure(StatusCode::NOT_FOUND, "not-found", "unknown job");
    let job = Uuid::parse_str(id).map_err(|_| unknown())?.to_string();
    let managed = app.managed.as_ref().ok_or_else(unknown)?;
    let jobs = managed.jobs.lock().await;
    if !jobs.owns(&job, Role::Attempt, &job) {
        return Err(unknown());
    }
    Ok((jobs, job))
}

/// Cancel a job for good. Supervisors see the marker and stop their runs.
pub async fn cancel(
    State(app): State<Arc<App>>,
    extract::Path(id): extract::Path<String>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    // No await once this holds the lock: a lost client cannot split the rest,
    // and every launch is either visible here or sees the marker.
    let (jobs, job) = find(&app, &id).await?;
    let dir = app.root.join("runs").join(&job);
    let path = dir.join(CANCEL_FILE);
    let file = match fs::File::create_new(&path) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && is_cancelled(&app, &job)? => {
            fs::File::open(path)
        }
        result => result,
    };
    // Also on a repeat, which must not hide that an earlier flush failed.
    file.and_then(|file| file.sync_all()).map_err(internal)?;
    supervision::sync_dir(&dir).map_err(internal)?;
    // The supervisor may not have flushed the initial run's rename yet.
    supervision::sync_dir(&app.root.join("runs")).map_err(internal)?;
    supervision::sync_dir(&app.root).map_err(internal)?;
    let status = jobs.progress(&job);
    let code = match status {
        "cancelled" => StatusCode::OK,
        "stopping" => StatusCode::ACCEPTED,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    Ok((code, Json(json!({"job":job,"status":status}))))
}

pub async fn status(
    State(app): State<Arc<App>>,
    extract::Path(id): extract::Path<String>,
) -> ApiResult<Json<Value>> {
    let (jobs, job) = find(&app, &id).await?;
    let status = if is_cancelled(&app, &job)? {
        jobs.progress(&job)
    } else {
        "not-requested"
    };
    Ok(Json(json!({"job":job,"status":status})))
}

fn is_cancelled(app: &App, job: &str) -> ApiResult<bool> {
    let dir = app.root.join("runs").join(job);
    requested(&dir.join(CANCEL_FILE)).map_err(internal)
}
fn refuse_cancelled(app: &App, job: &str) -> ApiResult<()> {
    if is_cancelled(app, job)? {
        return Err(conflict("job-cancelled", "the operator cancelled this job"));
    }
    Ok(())
}
fn conflict(kind: &str, message: &str) -> ApiError {
    failure(StatusCode::CONFLICT, kind, message)
}
fn denied(message: &str) -> ApiError {
    failure(StatusCode::FORBIDDEN, "denied", message)
}

struct Launch {
    caller: Caller,
    id: String,
    graph: String,
    inputs: BTreeMap<String, Value>,
    resume: Option<String>,
}

impl Launch {
    /// The reply for a run that exists, or `None` if a fresh one may start.
    async fn decide(
        &self,
        app: &App,
        profile: &Restricted,
        jobs: &Jobs,
    ) -> ApiResult<Option<Json<Value>>> {
        let owner = jobs.owners.get(&self.id);
        let foreign = || conflict("run-id-conflict", "this ID belongs to another request");
        // Never compare another job's graph or inputs, even on a retry.
        let live = if let Caller::Attempt(attempt) = &self.caller {
            let live = jobs.live.get(attempt).ok_or_else(|| {
                failure(
                    StatusCode::UNAUTHORIZED,
                    "attempt-ended",
                    "the parent attempt has ended",
                )
            })?;
            if !jobs.owns(&live.job, Role::Child, &self.id)
                && (owner.is_some()
                    || app
                        .root
                        .join("runs")
                        .join(&self.id)
                        .try_exists()
                        .map_err(internal)?)
            {
                return Err(foreign());
            }
            Some(live)
        } else {
            None
        };
        if live.is_some() && jobs.uncertain.contains(&self.id) {
            return Err(failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "run-uncertain",
                "child termination is unconfirmed",
            ));
        }
        let found = existing_run(app, &self.id, &self.graph, &self.inputs).await?;
        if found.is_none() && owner.is_some() {
            return Err(failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "run-unavailable",
                "the record of this run is unavailable",
            ));
        }
        match live {
            Some(live) => {
                if found.is_some() {
                    return Ok(found);
                }
                if !profile.allows_child(&live.graph, &self.graph) {
                    return Err(denied("graph is not an approved child"));
                }
                refuse_cancelled(app, &live.job)?;
                if jobs.busy(&live.job, Role::Child) {
                    return Err(conflict(
                        "child-active",
                        "another child of this job has not ended or cannot be confirmed to have",
                    ));
                }
            }
            None => {
                if found.is_some() {
                    let resumed = owner
                        .filter(|owner| owner.role == Role::Attempt && owner.job != self.id)
                        .map(|owner| &owner.job);
                    return if resumed == self.resume.as_ref() {
                        Ok(found)
                    } else {
                        Err(foreign())
                    };
                }
                if let Some(job) = &self.resume {
                    if !profile.is_parent(&self.graph) {
                        return Err(denied("graph is not an approved parent"));
                    }
                    let unknown =
                        || failure(StatusCode::NOT_FOUND, "not-found", "unknown job to resume");
                    if !jobs.owns(job, Role::Attempt, job) {
                        return Err(unknown());
                    }
                    // Another graph or other inputs are a conflict.
                    let _ = existing_run(app, job, &self.graph, &self.inputs)
                        .await?
                        .ok_or_else(unknown)?;
                    refuse_cancelled(app, job)?;
                    if jobs.busy(job, Role::Attempt) {
                        return Err(conflict(
                            "attempt-active",
                            "the previous parent has not ended or cannot be confirmed to have",
                        ));
                    }
                }
            }
        }
        Ok(None)
    }
}

/// Start or find a run on a server that manages children.
pub async fn start(
    app: Arc<App>,
    caller: Caller,
    graph: String,
    request: RunRequest,
) -> ApiResult<Json<Value>> {
    let (profile, managed) = parts(&app)?;
    let child = matches!(caller, Caller::Attempt(_));
    if child && request.resume.is_some() {
        return Err(denied("only the operator can resume a job"));
    }
    if request.id.is_none() && (child || request.resume.is_some()) {
        return Err(failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "missing-id",
            "this request needs an explicit run ID",
        ));
    }
    let launch = Launch {
        caller,
        id: request.id.unwrap_or_else(Uuid::new_v4).to_string(),
        graph,
        inputs: request.inputs,
        resume: request.resume.map(|job| job.to_string()),
    };
    // A replay is a history read. Only a fresh launch needs current approval.
    let jobs = managed.jobs.lock().await;
    let found = launch.decide(&app, profile, &jobs).await?;
    drop(jobs);
    if let Some(found) = found {
        return Ok(found);
    }
    let graph_path = profile.admit(&launch.graph).await?;
    check_process(&app, &graph_path, Some(&launch.inputs)).await?;
    if request.parent.is_some() || request.node.is_some() {
        eprintln!(
            "{}: caller reports parent {:?}, node {:?} (not verified)",
            launch.id, request.parent, request.node
        );
    }
    // In its own task, so that a lost client cannot interrupt the commit.
    tokio::spawn(commit(app.clone(), launch, graph_path))
        .await
        .map_err(internal)?
}

fn parts(app: &App) -> ApiResult<(&Restricted, &Managed)> {
    app.restricted
        .as_ref()
        .zip(app.managed.as_ref())
        .ok_or_else(|| internal("this server does not manage children"))
}

/// Decide again and launch under one lock. The caller's attempt may have ended,
/// or been replaced, while the request was being checked.
async fn commit(app: Arc<App>, launch: Launch, graph_path: PathBuf) -> ApiResult<Json<Value>> {
    let (profile, managed) = parts(&app)?;
    let mut jobs = managed.jobs.lock().await;
    if let Some(found) = launch.decide(&app, profile, &jobs).await? {
        return Ok(found);
    }
    let Launch {
        caller,
        id,
        graph,
        inputs,
        resume,
    } = launch;
    let mut grant = None;
    let scope = match &caller {
        Caller::Attempt(attempt) => jobs.live.get(attempt).map(|live| Scope {
            owner: Owner {
                job: live.job.clone(),
                role: Role::Child,
            },
            env: vec![],
        }),
        Caller::Operator if profile.is_parent(&graph) => {
            let job = resume.unwrap_or_else(|| id.clone());
            let issued = Grant::issue(&managed.runtime).map_err(internal)?;
            let env = vec![
                ("RHYSIS_TOKEN_FILE", issued.path().into()),
                ("RHYSIS_JOB_ID", job.clone().into()),
                (
                    "RHYSIS_SERVER",
                    format!("http://{}", profile.login.host).into(),
                ),
            ];
            grant = Some(issued);
            Some(Scope {
                owner: Owner {
                    job,
                    role: Role::Attempt,
                },
                env,
            })
        }
        Caller::Operator => None,
    };
    let started = launch_run(
        &app,
        id.clone(),
        graph.clone(),
        graph_path,
        inputs,
        scope.as_ref(),
    )
    .await;
    // The run cannot be seen as ended before this: that needs the lock.
    if let Some(Scope { owner, .. }) = scope {
        if started.is_ok() {
            jobs.unresolved.insert(id.clone());
            if let Some(grant) = grant {
                let job = owner.job.clone();
                jobs.live.insert(id.clone(), Live { job, graph, grant });
            }
            jobs.owners.insert(id, owner);
        } else {
            jobs.failed_spawn(&app.root.join("runs").join(&id), &id, owner)
                .await;
        }
    }
    started
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_failed_spawn_needs_a_terminal_record_to_release_the_slot() {
        let dir = std::env::temp_dir().join(format!("spawn-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        for status in ["running", "failed"] {
            let mut jobs = Jobs::default();
            let owner = Owner {
                job: "job".into(),
                role: Role::Child,
            };
            fs::write(
                dir.join("run.json"),
                serde_json::json!({"status":status}).to_string(),
            )
            .unwrap();
            jobs.failed_spawn(&dir, "child", owner).await;
            assert!(jobs.owns("job", Role::Child, "child"));
            assert_eq!(jobs.busy("job", Role::Child), status == "running");
            assert_eq!(jobs.uncertain.contains("child"), status == "running");
        }
        fs::remove_file(dir.join("run.json")).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[tokio::test]
    async fn a_token_reaches_only_its_own_children_until_revoked() {
        let runtime = std::env::temp_dir().join(format!("rhysis-jobs-{}", Uuid::new_v4()));
        fs::create_dir(&runtime).unwrap();
        let [parent, child, stranger, bare] = [(); 4].map(|()| Uuid::new_v4().to_string());
        let grant = Grant::issue(&runtime).unwrap();
        let token = fs::read(grant.path()).unwrap();
        let mut jobs = Jobs::default();
        for (run, job, role) in [
            (&parent, &parent, Role::Attempt),
            (&child, &parent, Role::Child),
            (&stranger, &bare, Role::Child),
        ] {
            let job = job.clone();
            jobs.owners.insert(run.clone(), Owner { job, role });
        }
        jobs.live.insert(
            parent.clone(),
            Live {
                job: parent.clone(),
                graph: "graph".into(),
                grant,
            },
        );
        let managed = Managed {
            runtime: runtime.clone(),
            jobs: Mutex::new(jobs),
        };
        let status = |method: Method, path: String| {
            let (managed, token) = (&managed, &token);
            async move { managed.authorize(token, &method, &path).await.err() }
        };

        assert_eq!(status(Method::POST, "/graphs/x/runs".into()).await, None);
        assert_eq!(status(Method::GET, format!("/runs/{child}")).await, None);
        let events = format!("/runs/{child}/events");
        assert_eq!(status(Method::GET, events.clone()).await, None);
        for run in [&parent, &stranger, &bare] {
            assert_eq!(
                status(Method::GET, format!("/runs/{run}")).await,
                Some(StatusCode::NOT_FOUND)
            );
        }
        for (method, path) in [
            (Method::GET, "/catalog".to_string()),
            (Method::POST, "/runs".into()),
            (Method::HEAD, format!("/runs/{child}")),
            (Method::GET, format!("/runs/{child}/view")),
        ] {
            assert_eq!(status(method, path).await, Some(StatusCode::FORBIDDEN));
        }

        managed.lose(&child).await;
        assert_eq!(
            status(Method::GET, events.clone()).await,
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );
        managed.revoke(&parent).await;
        assert_eq!(
            status(Method::GET, events).await,
            Some(StatusCode::UNAUTHORIZED)
        );
        // The token file went with the grant.
        fs::remove_dir(&runtime).unwrap();
    }
}
