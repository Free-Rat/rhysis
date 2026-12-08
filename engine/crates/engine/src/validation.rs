use rhysis_core::{
    Bundle, BundleNode, Catalog, Document, Graph, Interface, Port, ValidationError as Error,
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
    /// Event protocol for runs of this graph: 1 for DAGs with one writer per port, else 2.
    pub protocol: u32,
}
pub fn read_json<T: DeserializeOwned>(path: &str) -> Result<T, Error> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|f| f.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes))
        .map_err(|e| Error::new("io", format!("{path}: {e}")))?;
    if bytes.len() > MAX_BYTES {
        return Err(Error::new("limits", format!("{path}: file exceeds 1 MiB")));
    }
    serde_json::from_slice(&bytes)
        .map_err(|e| Error::new("invalid-document", format!("{path}: {e}")))
}
pub fn payload(value: &Value, port: &Port, schemas: &Schemas, context: &str) -> Result<(), String> {
    schemas[&port.schema].validate(value).map_err(|e| {
        format!(
            "{context}: schema validation failed at {}: {e} (schema {})",
            e.instance_path(),
            port.schema
        )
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
        if !catalog.contains_key(node.package.name()) {
            errors.push(
                Error::new(
                    "unknown-package",
                    format!(
                        "{name}: unknown package {:?}; the catalog has: {}",
                        node.package.name(),
                        catalog.keys().cloned().collect::<Vec<_>>().join(", ")
                    ),
                )
                .node(name),
            );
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
        let key = (edge.from.id(), edge.to.id());
        if !targets.insert(key) {
            errors.push(
                Error::new(
                    "multiple-writers",
                    format!(
                        "multiple identical edges {} -> {}",
                        edge.from.id(),
                        edge.to.id()
                    ),
                )
                .node(&edge.to.node)
                .port(&edge.to.port)
                .edge(edge),
            );
        }
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    let cycles = cycles(&graph);
    for cycle in &cycles {
        let names = cycle.iter().cloned().collect::<Vec<_>>().join(", ");
        let inside = |node: &str| cycle.contains(node);
        // An exit is an edge leaving the cycle, or an unconnected output (a graph output).
        let exits = graph
            .edges
            .iter()
            .any(|e| inside(&e.from.node) && !inside(&e.to.node))
            || cycle.iter().any(|n| {
                interfaces[n].outputs.keys().any(|p| {
                    !graph
                        .edges
                        .iter()
                        .any(|e| &e.from.node == n && &e.from.port == p)
                })
            });
        if !exits {
            errors.push(
                Error::new(
                    "cycles",
                    format!("cycle {{{names}}} has no exit: no edge leaves it and it has no graph output"),
                )
                .node(cycle.iter().next().unwrap()),
            );
        }
        // An entry node can fire first: each required port has a writer outside the
        // cycle or is a run parameter, and some input can come from outside.
        let outside = |n: &str, p: &str| {
            let writers: Vec<_> = graph
                .edges
                .iter()
                .filter(|e| e.to.node == n && e.to.port == p)
                .collect();
            writers.is_empty() || writers.iter().any(|e| !inside(&e.from.node))
        };
        let entry = cycle.iter().any(|n| {
            let inputs = &interfaces[n].inputs;
            inputs.iter().all(|(p, def)| !def.required || outside(n, p))
                && inputs.keys().any(|p| outside(n, p))
        });
        if !entry {
            errors.push(
                Error::new(
                    "cycles",
                    format!("cycle {{{names}}} can never start: every node needs an input that only the cycle writes"),
                )
                .node(cycle.iter().next().unwrap()),
            );
        }
    }
    // Event protocol 2 (activations, edge IDs `from->to`) only where protocol 1 is ambiguous.
    let mut ports = BTreeSet::new();
    let shared = graph.edges.iter().any(|e| !ports.insert(e.to.id()));
    let protocol = if cycles.is_empty() && !shared { 1 } else { 2 };
    if errors.is_empty() {
        Ok(Checked {
            graph,
            interfaces,
            schemas,
            protocol,
        })
    } else {
        Err(errors)
    }
}
/// The graph's cycles: strongly connected components with an internal edge.
fn cycles(graph: &Graph) -> Vec<BTreeSet<String>> {
    let reach = |start: &str| {
        let mut seen = BTreeSet::new();
        let mut stack = vec![start.to_string()];
        while let Some(n) = stack.pop() {
            for e in graph.edges.iter().filter(|e| e.from.node == n) {
                if seen.insert(e.to.node.clone()) {
                    stack.push(e.to.node.clone());
                }
            }
        }
        seen
    };
    let reach: BTreeMap<_, _> = graph.nodes.keys().map(|n| (n.clone(), reach(n))).collect();
    let mut cycles: Vec<BTreeSet<String>> = Vec::new();
    for (n, from_n) in &reach {
        if !from_n.contains(n) || cycles.iter().any(|c| c.contains(n)) {
            continue;
        }
        cycles.push(
            from_n
                .iter()
                .filter(|m| reach[*m].contains(n))
                .cloned()
                .collect(),
        );
    }
    cycles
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
        if let Err(e) = payload(value, def, &checked.schemas, &format!("input {}", ep.id())) {
            errors.push(Error::new("invalid-input", e).node(&ep.node).port(&ep.port));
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
        let package = &catalog[node.package.name()];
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
