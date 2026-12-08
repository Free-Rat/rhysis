//! Graph, catalog, interface and message types shared by the rhysis engine and tools.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub mod vm;
pub use vm::VmSpec;

/// A node's package reference. Only a catalog name today; an object form
/// (e.g. `{"name": ..., "hash": ...}`) can be added as another variant.
#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum PackageRef {
    Name(String),
}

impl PackageRef {
    pub fn name(&self) -> &str {
        match self {
            PackageRef::Name(name) => name,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentNode {
    pub package: PackageRef,
    /// The VM this node asks for (ADR 0010). The engine ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vm: Option<VmSpec>,
}

/// A node's port, written `[node, port]` in a graph document.
#[derive(Clone, Deserialize, Serialize)]
#[serde(from = "(String, String)", into = "(String, String)")]
pub struct Endpoint {
    pub node: String,
    pub port: String,
}

impl From<(String, String)> for Endpoint {
    fn from((node, port): (String, String)) -> Self {
        Endpoint { node, port }
    }
}

impl From<Endpoint> for (String, String) {
    fn from(ep: Endpoint) -> Self {
        (ep.node, ep.port)
    }
}
impl Endpoint {
    pub fn id(&self) -> String {
        format!("{}.{}", self.node, self.port)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Edge {
    pub from: Endpoint,
    pub to: Endpoint,
}

impl Edge {
    /// The edge id used in events and validation errors: `from.port->to.port`.
    pub fn id(&self) -> String {
        format!("{}->{}", self.from.id(), self.to.id())
    }
}

/// The declarative graph as authored: nodes named by catalog package, and edges.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Document {
    pub version: u32,
    /// The graph's own execution host (the graph VM, ADR 0007 and 0010). The engine ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vm: Option<VmSpec>,
    pub nodes: BTreeMap<String, DocumentNode>,
    pub edges: Vec<Edge>,
    /// Optional run limits (ADR 0013). Absent means unlimited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
}

/// Graph-level run limits. Loop control is the nodes' job; this is only a safety net.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    /// The most activations of all nodes together in one run.
    pub max_activations: u32,
}

/// One catalog package, built by `nix build .#catalog`.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Package {
    pub executable: String,
    pub interface: String,
    pub schemas: Vec<String>,
    pub hash: String,
}

pub type Catalog = BTreeMap<String, Package>;

#[derive(Clone)]
pub struct Node {
    pub executable: String,
    pub interface: String,
}

/// A graph document whose packages have been looked up in a catalog.
#[derive(Clone)]
pub struct Graph {
    pub nodes: BTreeMap<String, Node>,
    pub edges: Vec<Edge>,
    pub limits: Option<Limits>,
}

impl Document {
    pub fn resolve(&self, catalog: &Catalog) -> Result<Graph, String> {
        if self.version != 1 {
            return Err(format!(
                "unsupported graph document version {}; expected 1",
                self.version
            ));
        }
        let mut nodes = BTreeMap::new();
        for (id, node) in &self.nodes {
            let name = node.package.name();
            let package = catalog.get(name).ok_or_else(|| {
                let known: Vec<_> = catalog.keys().map(String::as_str).collect();
                format!(
                    "{id}: unknown package {name:?}; the catalog has: {}",
                    known.join(", ")
                )
            })?;
            nodes.insert(
                id.clone(),
                Node {
                    executable: package.executable.clone(),
                    interface: package.interface.clone(),
                },
            );
        }
        Ok(Graph {
            nodes,
            edges: self.edges.clone(),
            limits: self.limits.clone(),
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Port {
    pub schema: String,
    #[serde(default = "required")]
    pub required: bool,
    /// An input that keeps its last value across activations (ADR 0013): a new value
    /// replaces it, and its arrival alone does not trigger an activation.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sticky: bool,
    /// Presentation metadata; the engine ignores it.
    #[serde(default)]
    pub description: Option<String>,
}

fn required() -> bool {
    true
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Interface {
    pub protocol: u32,
    pub execution: String,
    pub inputs: BTreeMap<String, Port>,
    pub outputs: BTreeMap<String, Port>,
    /// Presentation metadata for agents and the UI palette; the engine ignores it.
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Message {
    pub port: String,
    pub data: Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> Catalog {
        serde_json::from_str(
            r#"{"square": {"executable": "/bin/square", "interface": "/i.json",
                "schemas": ["/s.json"], "hash": "abc"}}"#,
        )
        .unwrap()
    }

    #[test]
    fn resolves_package_names() {
        let document: Document = serde_json::from_str(
            r#"{"version": 1, "nodes": {"a": {"package": "square"}, "b": {"package": "square"}},
                "edges": [{"from": ["a", "value"], "to": ["b", "value"]}]}"#,
        )
        .unwrap();
        let graph = document.resolve(&catalog()).unwrap();
        assert_eq!(graph.nodes["b"].executable, "/bin/square");
        assert_eq!(graph.edges[0].from.node, "a");
        assert_eq!(graph.edges[0].to.port, "value");
    }

    #[test]
    fn unknown_package_names_the_node_and_package() {
        let document: Document = serde_json::from_str(
            r#"{"version": 1, "nodes": {"a": {"package": "sqare"}}, "edges": []}"#,
        )
        .unwrap();
        let error = document.resolve(&catalog()).err().unwrap();
        assert_eq!(
            error,
            r#"a: unknown package "sqare"; the catalog has: square"#
        );
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ValidationError {
    pub error: Box<str>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<Box<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<Box<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edge: Option<Box<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<Box<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<Box<str>>,
}
impl ValidationError {
    pub fn new(kind: &str, message: impl Into<String>) -> Self {
        Self {
            error: kind.into(),
            message: message.into(),
            node: None,
            port: None,
            edge: None,
            from: None,
            to: None,
        }
    }
    pub fn node(mut self, node: &str) -> Self {
        self.node = Some(node.into());
        self
    }
    pub fn port(mut self, port: &str) -> Self {
        self.port = Some(port.into());
        self
    }
    pub fn edge(mut self, edge: &Edge) -> Self {
        self.edge = Some(edge.id().into());
        self.from = Some(edge.from.id().into());
        self.to = Some(edge.to.id().into());
        self
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub struct BundleNode {
    pub package: String,
    pub hash: String,
    pub interface: Interface,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Bundle {
    pub version: u32,
    pub graph: Document,
    pub hash: String,
    pub nodes: BTreeMap<String, BundleNode>,
    pub schemas: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<Event>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<Value>,
}
/// Event envelope (protocol 2, ADR 0003 and 0013); timestamp is Unix milliseconds.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    #[serde(rename = "type")]
    pub kind: String,
    pub run: String,
    pub timestamp: u64,
    #[serde(flatten)]
    pub fields: BTreeMap<String, Value>,
}
/// Normalize semantic content, including order-independent edges.
pub fn normalized_document(document: &Document) -> Value {
    let mut value = serde_json::to_value(document).expect("document serialization");
    let edges = value["edges"].as_array_mut().unwrap();
    edges.sort_by_key(|edge| serde_json::to_string(edge).unwrap());
    value
}
pub fn graph_hash(document: &Document) -> String {
    use sha2::{Digest, Sha256};
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&normalized_document(document)).unwrap())
    )
}
