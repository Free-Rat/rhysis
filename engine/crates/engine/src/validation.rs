use rhysis_core::{
    Bundle, BundleNode, Catalog, Document, Graph, Interface, PackageRef, PayloadError,
    PinnedPackage, Port, ValidationError as Error,
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::Path;

pub const MAX_BYTES: usize = 1024 * 1024;
pub type Schemas = BTreeMap<String, jsonschema::Validator>;
pub struct Checked {
    pub graph: Graph,
    pub interfaces: BTreeMap<String, Interface>,
    pub schemas: Schemas,
}
pub fn read_json<T: DeserializeOwned>(path: &str) -> Result<T, Error> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|f| f.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes))
        .map_err(|e| Error::new("io", format!("{path}: {e}")))?;
    if bytes.len() > MAX_BYTES {
        return Err(Error::new("limits", format!("{path}: file exceeds 1 MiB")));
    }
    rhysis_core::parse_json(&bytes)
        .map_err(|e| Error::new("invalid-document", format!("{path}: {e}")))
}
/// A payload rejected by its port's schema: the human message as before, and
/// the structured location of the failure.
#[derive(Clone, Debug)]
pub struct Rejected {
    pub message: String,
    pub payload: Box<PayloadError>,
}
/// Where a payload is checked: node, port, and whether it is an input or output.
pub struct Site<'a> {
    pub node: &'a str,
    pub port: &'a str,
    pub output: bool,
}
pub fn payload(
    value: &Value,
    port: &Port,
    schemas: &Schemas,
    site: Site,
    context: &str,
) -> Result<(), Rejected> {
    schemas[&port.schema].validate(value).map_err(|e| {
        let pointer = e.instance_path().to_string();
        let reason = e.to_string();
        Rejected {
            message: format!(
                "{context}: schema validation failed at {pointer}: {reason} (schema {})",
                port.schema
            ),
            payload: Box::new(PayloadError {
                node: site.node.into(),
                port: site.port.into(),
                direction: if site.output { "output" } else { "input" }.into(),
                pointer,
                schema: port.schema.clone(),
                keyword: e.schema_path().to_string(),
                reason,
            }),
        }
    })
}
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}
pub fn check(document: &Document, catalog: &Catalog) -> Result<Checked, Vec<Error>> {
    let mut errors = Vec::new();
    if document.version != 1 {
        errors.push(Error::new(
            "versions",
            format!(
                "unsupported graph document version {}; expected 1",
                document.version
            ),
        ));
    }
    if document.nodes.is_empty() || document.nodes.len() > 64 || document.edges.len() > 256 {
        errors.push(Error::new(
            "limits",
            "expected 1–64 nodes and at most 256 edges",
        ));
        return Err(errors);
    }
    for (name, node) in &document.nodes {
        if !valid_name(name) {
            errors.push(
                Error::new(
                    "invalid-name",
                    "node names must use letters, numbers, underscores or hyphens",
                )
                .node(name),
            );
        }
        if let Err(e) = node.package.lookup(name, catalog) {
            errors.push(e);
        }
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    let graph = document
        .resolve(catalog)
        .map_err(|e| vec![Error::new("invalid-document", e)])?;
    let mut interfaces = BTreeMap::new();
    let mut schemas = BTreeMap::new();
    for (name, node) in &graph.nodes {
        if !Path::new(&node.executable).is_absolute() || !Path::new(&node.interface).is_absolute() {
            errors.push(
                Error::new(
                    "invalid-path",
                    format!("{name}: executable and interface paths must be absolute"),
                )
                .node(name),
            );
            continue;
        }
        let interface: Interface = match read_json(&node.interface) {
            Ok(i) => i,
            Err(e) => {
                errors.push(e.node(name));
                continue;
            }
        };
        if interface.protocol != 1 || interface.execution != "one-shot" {
            errors.push(
                Error::new(
                    "versions",
                    format!("{name}: only protocol 1 and one-shot execution are supported"),
                )
                .node(name),
            );
        }
        if interface.inputs.len() > 16 || interface.outputs.len() > 16 {
            errors.push(
                Error::new(
                    "limits",
                    format!("{name}: at most 16 ports in each direction are supported"),
                )
                .node(name),
            );
        }
        for (p, def) in interface.inputs.iter().chain(&interface.outputs) {
            if !valid_name(p) {
                errors.push(
                    Error::new("invalid-name", "invalid port name")
                        .node(name)
                        .port(p),
                );
            }
            let result = (|| {
                if !Path::new(&def.schema).is_absolute() {
                    return Err(Error::new(
                        "invalid-path",
                        format!("{name}: schema path must be absolute: {}", def.schema),
                    ));
                }
                if schemas.contains_key(&def.schema) {
                    return Ok(());
                }
                let schema: Value = read_json(&def.schema)?;
                if schema.get("$schema").and_then(Value::as_str)
                    != Some("https://json-schema.org/draft/2020-12/schema")
                {
                    return Err(Error::new(
                        "invalid-schema",
                        format!(
                            "{}: expected an explicit JSON Schema Draft 2020-12 declaration",
                            def.schema
                        ),
                    ));
                }
                jsonschema::draft202012::meta::validate(&schema).map_err(|e| {
                    Error::new(
                        "invalid-schema",
                        format!("{}: invalid schema: {e}", def.schema),
                    )
                })?;
                let validator = jsonschema::draft202012::options()
                    .should_validate_formats(true)
                    .should_ignore_unknown_formats(false)
                    .build(&schema)
                    .map_err(|e| {
                        Error::new(
                            "invalid-schema",
                            format!("{}: cannot compile schema: {e}", def.schema),
                        )
                    })?;
                schemas.insert(def.schema.clone(), validator);
                Ok(())
            })();
            if let Err(e) = result {
                errors.push(e.node(name).port(p));
            }
        }
        interfaces.insert(name.clone(), interface);
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    let mut targets = BTreeSet::new();
    for edge in &graph.edges {
        let mut ports = Vec::new();
        for (ep, output) in [(&edge.from, true), (&edge.to, false)] {
            if let Some(interface) = interfaces.get(&ep.node) {
                let defs = if output {
                    &interface.outputs
                } else {
                    &interface.inputs
                };
                if let Some(def) = defs.get(&ep.port) {
                    ports.push(def);
                } else {
                    errors.push(
                        Error::new(
                            "unknown-port",
                            format!(
                                "unknown {} port {}",
                                if output { "output" } else { "input" },
                                ep.id()
                            ),
                        )
                        .node(&ep.node)
                        .port(&ep.port)
                        .edge(edge),
                    );
                }
            } else {
                errors.push(
                    Error::new("unknown-node", format!("unknown node {}", ep.node))
                        .node(&ep.node)
                        .edge(edge),
                );
            }
        }
        if ports.len() == 2 && ports[0].schema != ports[1].schema {
            errors.push(Error::new("schema-mismatch", format!("schema mismatch: {} -> {}; connected ports must reference the same schema file", edge.from.id(), edge.to.id())).edge(edge));
        }
        if !targets.insert(edge.to.id()) {
            errors.push(
                Error::new(
                    "multiple-writers",
                    format!(
                        "multiple writers for {}; use separate join input ports",
                        edge.to.id()
                    ),
                )
                .node(&edge.to.node)
                .port(&edge.to.port)
                .edge(edge),
            );
        }
    }
    let mut remaining: BTreeSet<_> = graph.nodes.keys().cloned().collect();
    while !remaining.is_empty() {
        let ready: Vec<_> = remaining
            .iter()
            .filter(|name| {
                !graph
                    .edges
                    .iter()
                    .any(|e| &e.to.node == *name && remaining.contains(&e.from.node))
            })
            .cloned()
            .collect();
        if ready.is_empty() {
            for name in &remaining {
                errors.push(
                    Error::new(
                        "cycles",
                        "graph contains a cycle; this runner supports DAGs only",
                    )
                    .node(name),
                );
            }
            break;
        }
        for name in ready {
            remaining.remove(&name);
        }
    }
    if errors.is_empty() {
        Ok(Checked {
            graph,
            interfaces,
            schemas,
        })
    } else {
        Err(errors)
    }
}
/// Refuses a document that asks for a VM (ADR 0010), with one error per spec:
/// this engine starts every node as a host process. Such a document is still
/// valid, so only `run` calls this.
pub fn refuse_vm_specs(document: &Document) -> Result<(), Vec<Error>> {
    let errors: Vec<Error> = document
        .vm_specs()
        .map(|(node, _)| {
            let error = |who: &str| {
                Error::new(
                    "unsupported-isolation",
                    format!("{who} asks for a VM, which this engine cannot start"),
                )
            };
            match node {
                Some(node) => error(node).node(node),
                None => error("the graph"),
            }
        })
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}
/// Required unconnected ports are run parameters. They are valid in a graph,
/// and must be supplied when checking a concrete run.
pub fn check_inputs(
    checked: &Checked,
    seeds: &[(rhysis_core::Endpoint, Value)],
    require: bool,
) -> Result<(), Vec<Error>> {
    let mut errors = Vec::new();
    let mut supplied = BTreeSet::new();
    for (ep, value) in seeds {
        let def = checked
            .interfaces
            .get(&ep.node)
            .and_then(|i| i.inputs.get(&ep.port));
        let Some(def) = def else {
            errors.push(
                Error::new("unknown-port", format!("unknown input port {}", ep.id()))
                    .node(&ep.node)
                    .port(&ep.port),
            );
            continue;
        };
        if checked.graph.edges.iter().any(|e| e.to.id() == ep.id()) || !supplied.insert(ep.id()) {
            errors.push(
                Error::new(
                    "multiple-writers",
                    format!(
                        "duplicate input {}; port is already connected or supplied",
                        ep.id()
                    ),
                )
                .node(&ep.node)
                .port(&ep.port),
            );
        }
        let site = Site {
            node: &ep.node,
            port: &ep.port,
            output: false,
        };
        if let Err(e) = payload(
            value,
            def,
            &checked.schemas,
            site,
            &format!("input {}", ep.id()),
        ) {
            let mut error = Error::new("invalid-input", e.message)
                .node(&ep.node)
                .port(&ep.port);
            error.payload = Some(e.payload);
            errors.push(error);
        }
    }
    if require {
        for (name, interface) in &checked.interfaces {
            for (p, def) in &interface.inputs {
                if def.required
                    && !supplied.contains(&format!("{name}.{p}"))
                    && !checked
                        .graph
                        .edges
                        .iter()
                        .any(|e| e.to.node == *name && e.to.port == *p)
                {
                    errors.push(
                        Error::new(
                            "unwired-required-input",
                            format!("required input {name}.{p} is neither connected nor supplied"),
                        )
                        .node(name)
                        .port(p),
                    );
                }
            }
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}
pub fn bundle(document: &Document, catalog: &Catalog, checked: &Checked) -> Result<Bundle, Error> {
    let mut nodes = BTreeMap::new();
    let mut schemas = BTreeMap::new();
    for (name, node) in &document.nodes {
        let package = node.package.lookup(name, catalog)?;
        let interface = checked.interfaces[name].clone();
        for def in interface.inputs.values().chain(interface.outputs.values()) {
            if !schemas.contains_key(&def.schema) {
                schemas.insert(def.schema.clone(), read_json(&def.schema)?);
            }
        }
        nodes.insert(
            name.clone(),
            BundleNode {
                package: node.package.name().into(),
                hash: package.hash.clone(),
                interface,
            },
        );
    }
    Ok(Bundle {
        version: 1,
        graph: document.clone(),
        hash: rhysis_core::graph_hash(document),
        nodes,
        schemas,
        events: None,
        layout: None,
    })
}
/// The checked document with every node pinned to its catalog hash. Existing
/// pins must already match (see `check`); none is ever replaced.
pub fn pin(document: &Document, catalog: &Catalog) -> Result<Document, Vec<Error>> {
    check(document, catalog)?;
    let mut pinned = document.clone();
    for (name, node) in &mut pinned.nodes {
        let hash = node
            .package
            .lookup(name, catalog)
            .map_err(|e| vec![e])?
            .hash
            .clone();
        if hash.is_empty() {
            return Err(vec![Error::new(
                "invalid-package",
                format!(
                    "{name}: cannot pin package {:?} without a catalog hash",
                    node.package.name()
                ),
            )
            .node(name)]);
        }
        node.package = PackageRef::Pinned(PinnedPackage {
            name: node.package.name().into(),
            hash,
        });
    }
    Ok(pinned)
}
