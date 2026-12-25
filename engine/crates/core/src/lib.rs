//! Graph, catalog, interface and message types shared by the rhysis engine and tools.

use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub mod policy;
pub mod vm;
pub use policy::Policy;
use vm::object;
pub use vm::VmSpec;

/// Parses JSON that came from a file, an argument or a request. An object that
/// repeats a key is refused, because maps and `Value` would keep the last value
/// and silently drop the first, which may be a VM spec. serde_json's private
/// keys are refused too, because `Value` replaces their object, and can hide a
/// repeat in a string.
pub fn parse_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, String> {
    let tree: policy::json::Json = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    if let Some(refused) = tree.refused_key() {
        return Err(format!("${refused}"));
    }
    serde_json::from_slice(bytes).map_err(|e| e.to_string())
}

/// A node's package reference: a catalog name, or `{"name": ..., "hash": ...}`
/// pinning that name to one catalog build. A bare name serializes as before,
/// so legacy documents keep their bytes and graph hash.
#[derive(Clone, Serialize)]
#[serde(untagged)]
pub enum PackageRef {
    Name(String),
    Pinned(PinnedPackage),
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PinnedPackage {
    pub name: String,
    pub hash: String,
}

impl<'de> Deserialize<'de> for PackageRef {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct Reference;
        impl<'de> serde::de::Visitor<'de> for Reference {
            type Value = PackageRef;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a package name or a pinned package object")
            }
            fn visit_str<E: serde::de::Error>(self, name: &str) -> Result<Self::Value, E> {
                Ok(PackageRef::Name(name.into()))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                map: A,
            ) -> Result<Self::Value, A::Error> {
                PinnedPackage::deserialize(serde::de::value::MapAccessDeserializer::new(map))
                    .map(PackageRef::Pinned)
            }
        }
        de.deserialize_any(Reference)
    }
}

impl PackageRef {
    pub fn name(&self) -> &str {
        match self {
            PackageRef::Name(name) => name,
            PackageRef::Pinned(pin) => &pin.name,
        }
    }

    /// The catalog entry for node `id`. A pin must carry a nonempty hash equal
    /// to the catalog's hash for that name; nothing is ever repinned.
    pub fn lookup<'a>(
        &self,
        id: &str,
        catalog: &'a Catalog,
    ) -> Result<&'a Package, ValidationError> {
        let name = self.name();
        let package = catalog.get(name).ok_or_else(|| {
            let known: Vec<_> = catalog.keys().map(String::as_str).collect();
            ValidationError::new(
                "unknown-package",
                format!(
                    "{id}: unknown package {name:?}; the catalog has: {}",
                    known.join(", ")
                ),
            )
            .node(id)
        })?;
        if let PackageRef::Pinned(pin) = self {
            if pin.hash.is_empty() {
                return Err(ValidationError::new(
                    "invalid-package",
                    format!("{id}: package {name:?} is pinned to an empty hash"),
                )
                .node(id));
            }
            if pin.hash != package.hash {
                return Err(ValidationError::new(
                    "package-hash-mismatch",
                    format!(
                        "{id}: package {name:?} is pinned to hash {:?}, but the catalog has {:?}",
                        pin.hash, package.hash
                    ),
                )
                .node(id));
            }
        }
        Ok(package)
    }
}

/// A graph document node. Only a JSON object is accepted.
#[derive(Clone, Serialize)]
pub struct DocumentNode {
    pub package: PackageRef,
    /// The VM this node asks for (ADR 0010).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vm: Option<VmSpec>,
}

impl<'de> Deserialize<'de> for DocumentNode {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Raw {
            package: PackageRef,
            #[serde(default)]
            vm: Option<VmSpec>,
        }
        let Raw { package, vm } = object(deserializer, "a document node object")?;
        Ok(DocumentNode { package, vm })
    }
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

/// Only a JSON object is accepted.
#[derive(Clone, Serialize)]
pub struct Edge {
    pub from: Endpoint,
    pub to: Endpoint,
}

impl<'de> Deserialize<'de> for Edge {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Raw {
            from: Endpoint,
            to: Endpoint,
        }
        let Raw { from, to } = object(deserializer, "an edge object")?;
        Ok(Edge { from, to })
    }
}

/// The declarative graph as authored: nodes named by catalog package, and edges.
/// Only a JSON object is accepted.
#[derive(Clone, Serialize)]
pub struct Document {
    pub version: u32,
    /// The graph's own execution host (the graph VM, ADR 0007 and 0010).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vm: Option<VmSpec>,
    pub nodes: BTreeMap<String, DocumentNode>,
    pub edges: Vec<Edge>,
}

impl<'de> Deserialize<'de> for Document {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Raw {
            version: u32,
            #[serde(default)]
            vm: Option<VmSpec>,
            nodes: BTreeMap<String, DocumentNode>,
            edges: Vec<Edge>,
        }
        let Raw {
            version,
            vm,
            nodes,
            edges,
        } = object(deserializer, "a graph document object")?;
        Ok(Document {
            version,
            vm,
            nodes,
            edges,
        })
    }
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
}

impl Document {
    /// The graph's own VM spec (node `None`), if any, then every node's in
    /// node order. Each VM the version asks for appears exactly once.
    pub fn vm_specs(&self) -> impl Iterator<Item = (Option<&str>, &VmSpec)> {
        let own = self.vm.iter().map(|vm| (None, vm));
        let nodes = self
            .nodes
            .iter()
            .filter_map(|(id, node)| node.vm.as_ref().map(|vm| (Some(id.as_str()), vm)));
        own.chain(nodes)
    }

    pub fn resolve(&self, catalog: &Catalog) -> Result<Graph, String> {
        if self.version != 1 {
            return Err(format!(
                "unsupported graph document version {}; expected 1",
                self.version
            ));
        }
        let mut nodes = BTreeMap::new();
        for (id, node) in &self.nodes {
            let package = node
                .package
                .lookup(id, catalog)
                .map_err(|e| e.message.into_string())?;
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
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Port {
    pub schema: String,
    #[serde(default = "required")]
    pub required: bool,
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

    #[test]
    fn parse_json_refuses_repeated_and_reserved_keys_at_any_depth() {
        for (json, error) in [
            (r#"{"a": 1, "a": 1}"#, "$.a: duplicate key"),
            (r#"{"vm": {}, "v\u006d": null}"#, "$.vm: duplicate key"),
            (
                r#"{"nodes": {"a.b": 1, "c": 2, "a.b": 3}}"#,
                r#"$.nodes["a.b"]: duplicate key"#,
            ),
            (
                r#"[{"x": 1}, {"x": [{"y": 1, "y": 2}]}]"#,
                "$[1].x[0].y: duplicate key",
            ),
            (
                r#"{"$serde_json::private::RawValue": "{\"vm\": {}, \"vm\": null}"}"#,
                r#"$["$serde_json::private::RawValue"]: reserved key"#,
            ),
            (
                r#"[{"x": 1, "\u0024serde_json::private::Number": "1"}]"#,
                r#"$[0]["$serde_json::private::Number"]: reserved key"#,
            ),
        ] {
            assert_eq!(parse_json::<Value>(json.as_bytes()).unwrap_err(), error);
        }
        let json = r#"{"a": {"x": 1.5, "y": null}, "b": [{"x": 1}, {"x": -1}]}"#;
        assert_eq!(
            parse_json::<Value>(json.as_bytes()).unwrap(),
            serde_json::from_str::<Value>(json).unwrap()
        );
    }

    #[test]
    fn graph_hash_is_stable() {
        let document: Document = serde_json::from_str(
            r#"{"version": 1, "nodes": {"a": {"package": "square"}, "b": {"package": "square"}},
                "edges": [{"from": ["a", "value"], "to": ["b", "value"]}]}"#,
        )
        .unwrap();
        assert_eq!(
            graph_hash(&document),
            "e36d84f43626ea260f5cbfeb0b83d50e6d0c6390f994ab29ff69c7c4aa5af92d"
        );
    }

    fn document(package: &str) -> Document {
        serde_json::from_str(&format!(
            r#"{{"version": 1, "nodes": {{"a": {{"package": {package}}}}}, "edges": []}}"#
        ))
        .unwrap()
    }

    #[test]
    fn resolves_a_matching_pin() {
        let graph = document(r#"{"name": "square", "hash": "abc"}"#)
            .resolve(&catalog())
            .unwrap();
        assert_eq!(graph.nodes["a"].executable, "/bin/square");
    }

    #[test]
    fn refuses_mismatched_empty_and_unknown_pins() {
        for (package, kind) in [
            (
                r#"{"name": "square", "hash": "abd"}"#,
                "package-hash-mismatch",
            ),
            (r#"{"name": "square", "hash": ""}"#, "invalid-package"),
            (r#"{"name": "sqare", "hash": "abc"}"#, "unknown-package"),
        ] {
            let document = document(package);
            let error = document.nodes["a"]
                .package
                .lookup("a", &catalog())
                .err()
                .unwrap();
            assert_eq!(&*error.error, kind);
            assert_eq!(error.node.as_deref(), Some("a"));
            assert!(document.resolve(&catalog()).is_err());
        }
    }

    #[test]
    fn refuses_malformed_pins() {
        for package in [
            r#"["square","abc"]"#,
            r#"{"name": "square"}"#,
            r#"{"hash": "abc"}"#,
            r#"{"name": "square", "hash": "abc", "extra": 1}"#,
            r#"{"name": "square", "hash": 1}"#,
            "1",
        ] {
            let json = format!(r#"{{"package": {package}}}"#);
            assert!(
                serde_json::from_str::<DocumentNode>(&json).is_err(),
                "{package}"
            );
        }
    }

    #[test]
    fn pins_change_the_graph_hash_and_names_keep_their_bytes() {
        let legacy = document(r#""square""#);
        assert_eq!(
            serde_json::to_string(&normalized_document(&legacy)).unwrap(),
            r#"{"edges":[],"nodes":{"a":{"package":"square"}},"version":1}"#
        );
        let pinned = document(r#"{"name": "square", "hash": "abc"}"#);
        assert_eq!(
            serde_json::to_string(&normalized_document(&pinned)).unwrap(),
            r#"{"edges":[],"nodes":{"a":{"package":{"hash":"abc","name":"square"}}},"version":1}"#
        );
        let other = document(r#"{"name": "square", "hash": "abd"}"#);
        assert_ne!(graph_hash(&legacy), graph_hash(&pinned));
        assert_ne!(graph_hash(&pinned), graph_hash(&other));
    }

    /// The error serde_json gives for `json` read as `T`.
    fn array_error<T: serde::de::DeserializeOwned>(json: &str) -> String {
        serde_json::from_str::<T>(json).err().unwrap().to_string()
    }

    // Only the object shapes are graph documents; serde's derived impls would
    // also take a positional array, which the viewer and other readers don't.
    #[test]
    fn document_node_refuses_an_array() {
        assert_eq!(
            array_error::<DocumentNode>(r#"["square"]"#),
            "invalid type: sequence, expected a document node object at line 1 column 0"
        );
    }

    #[test]
    fn edge_refuses_an_array() {
        assert_eq!(
            array_error::<Edge>(r#"[["a", "value"], ["b", "value"]]"#),
            "invalid type: sequence, expected an edge object at line 1 column 0"
        );
    }

    #[test]
    fn document_refuses_an_array() {
        assert_eq!(
            array_error::<Document>(r#"[1, null, {"a": {"package": "square"}}, []]"#),
            "invalid type: sequence, expected a graph document object at line 1 column 0"
        );
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ValidationError {
    pub error: Box<str>,
    pub message: Box<str>,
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
    /// Set when a payload failed its port's JSON Schema.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Box<PayloadError>>,
}
/// A payload the engine rejected against its port's JSON Schema. The engine is
/// the only validator; readers locate the failure with these fields and never
/// parse `message` strings.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PayloadError {
    pub node: String,
    pub port: String,
    /// `input` or `output`.
    pub direction: String,
    /// RFC 6901 JSON Pointer into the payload; `""` is the payload itself.
    pub pointer: String,
    /// The schema file of the port.
    pub schema: String,
    /// JSON Pointer of the failing keyword inside that schema.
    pub keyword: String,
    pub reason: String,
}
impl ValidationError {
    pub fn new(kind: &str, message: impl Into<String>) -> Self {
        Self {
            error: kind.into(),
            message: message.into().into_boxed_str(),
            node: None,
            port: None,
            edge: None,
            from: None,
            to: None,
            payload: None,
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
        self.edge = Some(edge.to.id().into());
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
/// Protocol 1 envelope; timestamp is Unix milliseconds.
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
