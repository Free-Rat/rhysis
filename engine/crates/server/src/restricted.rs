//! Deployment approval is independent of permission to launch. Nothing in
//! the request supplies the sender, trigger, ref or executable paths.
use super::{failure, login::Login, ApiError, StatusCode};
use rhysis_core::{
    policy::{self, TriggerKind},
    vm::{is_entrypoint_path, is_name},
    Catalog, Document, PackageRef, Policy,
};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Deployment {
    operator: String,
    trigger: String,
    policy: PathBuf,
    graphs: Vec<Approval>,
    /// Parent graph ID to the graph IDs it may start through this server.
    #[serde(default)]
    children: BTreeMap<String, BTreeSet<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    #[serde(rename = "ref")]
    name: String,
    id: String,
    path: String,
}

pub struct Restricted {
    pub login: Arc<Login>,
    trigger: String,
    policy: Policy,
    graphs: Vec<Approval>,
    children: BTreeMap<String, BTreeSet<String>>,
}

fn immutable(path: &str) -> bool {
    is_entrypoint_path(path) && fs::canonicalize(path).is_ok_and(|p| p == Path::new(path))
}

impl Restricted {
    pub fn load(path: &str, host: &str, catalog_path: &str, catalog: &Catalog) -> Result<Self> {
        let addr: SocketAddr = host.parse()?;
        if !addr.ip().is_loopback() || addr.port() == 0 || addr.to_string() != host {
            return Err(
                "restricted mode requires a numeric loopback address and fixed port".into(),
            );
        }
        let deployment: Deployment = rhysis_core::parse_json(&fs::read(path)?)?;
        if !is_name(&deployment.operator) || !is_name(&deployment.trigger) {
            return Err("invalid operator or API trigger".into());
        }
        let login = Arc::new(Login::load(&deployment.operator, host)?);
        let policy = Policy::from_json(&fs::read(deployment.policy)?)
            .map_err(|errors| format!("invalid policy: {errors:?}"))?;
        if !immutable(catalog_path) {
            return Err("restricted mode requires a Nix store catalog".into());
        }
        let mut ids = BTreeSet::new();
        let mut names = BTreeSet::new();
        for entry in &deployment.graphs {
            if entry.name.is_empty() || !names.insert(&entry.name) || !ids.insert(&entry.id) {
                return Err("expected one unique ref per approved version".into());
            }
            if !immutable(&entry.path) {
                return Err("expected a Nix store graph".into());
            }
            let doc: Document = rhysis_core::parse_json(&fs::read(&entry.path)?)?;
            if rhysis_core::graph_hash(&doc) != entry.id || doc.vm_specs().next().is_some() {
                return Err(format!("{}: graph drift or unsupported VM", entry.name).into());
            }
            for (id, node) in &doc.nodes {
                let PackageRef::Pinned(pin) = &node.package else {
                    return Err(format!("{id}: unpinned package").into());
                };
                let package = node
                    .package
                    .lookup(id, catalog)
                    .map_err(|e| e.message.into_string())?;
                let prefix = format!("/nix/store/{}-", pin.hash);
                if pin.hash.len() != 32
                    || !package.executable.starts_with(&prefix)
                    || !is_entrypoint_path(&package.executable)
                    || !package.interface.starts_with(&prefix)
                    || !is_entrypoint_path(&package.interface)
                    || !package.schemas.iter().all(|s| is_entrypoint_path(s))
                {
                    return Err(format!("{id}: package outside pinned store closure").into());
                }
            }
        }
        for (parent, children) in &deployment.children {
            if !ids.contains(parent) || !children.iter().all(|child| ids.contains(child)) {
                return Err("children must map approved graph IDs".into());
            }
            if children.iter().any(|c| deployment.children.contains_key(c)) {
                return Err("a child graph cannot have children".into());
            }
        }
        Ok(Self {
            login,
            trigger: deployment.trigger,
            policy,
            graphs: deployment.graphs,
            children: deployment.children,
        })
    }

    pub fn manages_children(&self) -> bool {
        !self.children.is_empty()
    }

    pub fn is_parent(&self, graph: &str) -> bool {
        self.children.contains_key(graph)
    }

    pub fn allows_child(&self, parent: &str, child: &str) -> bool {
        self.children.get(parent).is_some_and(|c| c.contains(child))
    }

    pub fn artifacts(&self) -> impl Iterator<Item = (&str, &str)> {
        self.graphs.iter().map(|g| (g.id.as_str(), g.path.as_str()))
    }

    pub async fn admit(&self, id: &str) -> std::result::Result<PathBuf, ApiError> {
        let denied = || failure(StatusCode::FORBIDDEN, "denied", "graph launch not approved");
        let entry = self.graphs.iter().find(|g| g.id == id).ok_or_else(denied)?;
        let document: Document = serde_json::from_slice(
            &tokio::fs::read(&entry.path)
                .await
                .map_err(super::internal)?,
        )
        .map_err(super::internal)?;
        if rhysis_core::graph_hash(&document) != id || document.vm_specs().next().is_some() {
            return Err(denied());
        }
        let request = policy::RunRequest {
            kind: TriggerKind::Api,
            trigger: &self.trigger,
            sender: &self.login.operator,
            graph: &entry.name,
        };
        policy::evaluate(&self.policy, &request, &document).map_err(|reason| {
            eprintln!("restricted launch denied at policy step {}", reason.step());
            denied()
        })?;
        Ok(PathBuf::from(&entry.path))
    }
}

// Hold the writer lock throughout. An interrupted stamp creation fails closed.
pub fn bind(root: &Path, profile: Option<&Restricted>) -> Result<()> {
    let path = root.join("restricted-operator");
    match profile {
        None if path.try_exists()? => Err("restricted state requires --restricted".into()),
        None => Ok(()),
        Some(profile) => {
            let stamp = format!("{}\n", profile.login.operator);
            if fs::read_dir(root)?.next().is_none() {
                use std::io::Write;
                let mut file = fs::File::create_new(&path)?;
                file.write_all(stamp.as_bytes())?;
                file.sync_all()?;
                super::supervision::sync_dir(root)?;
            } else if fs::read_to_string(path).as_ref().ok() != Some(&stamp) {
                return Err("state is not owned by this restricted operator".into());
            }
            Ok(())
        }
    }
}
