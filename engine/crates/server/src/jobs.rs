//! Jobs whose approved parent graph may start children through this server.
//!
//! A job is named by its first parent attempt. Each attempt has its own token,
//! which dies with it. Children are supervised on their own and outlive it.
//! One lock orders admission, resume and revocation. A waiting parent does not
//! hold it, and slow checks run before it is taken.
use super::{grant::Grant, StatusCode};
use axum::http::Method;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs, io,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt},
    },
    path::{Path, PathBuf},
};
use tokio::sync::Mutex;
use uuid::Uuid;

/// Stored next to run.json before the run is published, and never changed.
/// A run that an operator started outside any job has none.
pub const JOB_FILE: &str = "job.json";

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
        fs::remove_dir(&managed.runtime).unwrap();
    }
}
