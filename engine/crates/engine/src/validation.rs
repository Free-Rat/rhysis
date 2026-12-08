use crate::schedule::{State, Topology};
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
    /// Incoming edges per port, for the scheduler.
    pub topology: Topology,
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
        for p in interface
            .outputs
            .iter()
            .filter(|(_, d)| d.sticky)
            .map(|(p, _)| p)
        {
            errors.push(
                Error::new(
                    "invalid-interface",
                    format!("{name}: only input ports can be sticky"),
                )
                .node(name)
                .port(p),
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
        if !targets.insert(edge.id()) {
            errors.push(
                Error::new("duplicate-edge", format!("duplicate edge {}", edge.id()))
                    .node(&edge.to.node)
                    .port(&edge.to.port)
                    .edge(edge),
            );
        }
    }
    if graph
        .limits
        .as_ref()
        .is_some_and(|l| l.max_activations == 0)
    {
        errors.push(Error::new(
            "limits",
            "limits.max_activations must be at least 1",
        ));
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    let topology = Topology::new(&graph, &interfaces);
    let arcs: Vec<(String, String)> = graph
        .edges
        .iter()
        .map(|e| (e.from.node.clone(), e.to.node.clone()))
        .collect();
    let cycles = cycles(&graph.nodes.keys().cloned().collect(), &arcs);
    // Each value on a non-sticky port with several writers is one activation (a merge).
    // Every other required input must then be sticky, or the second activation finds
    // it empty. Sticky values do not trigger, so a sticky port may have several writers.
    for (name, node) in &topology.nodes {
        let merge = node
            .inputs
            .iter()
            .find(|(_, p)| !p.sticky && p.writers.len() > 1);
        let Some((merge, _)) = merge else {
            continue;
        };
        for (p, port) in &node.inputs {
            if p != merge && port.required && !port.sticky {
                errors.push(
                    Error::new(
                        "merge-needs-sticky",
                        format!("{name}.{merge} has several writers, so {name} fires once per value; its required input {name}.{p} must be sticky"),
                    )
                    .node(name)
                    .port(p),
                );
            }
        }
    }
    // Each round of a loop is one activation of its nodes, so a required input must be
    // written from inside the innermost loop around its node, or be sticky.
    for (name, inner) in innermost_loops(&topology, &arcs, &cycles) {
        let names = inner.iter().cloned().collect::<Vec<_>>().join(", ");
        for (p, port) in &topology.nodes[&name].inputs {
            if port.required && !port.sticky && !port.writers.iter().any(|w| inner.contains(w)) {
                errors.push(
                    Error::new(
                        "loop-input-needs-sticky",
                        format!("{name} is in loop {{{names}}} but its required input {name}.{p} is written only from outside it; mark it sticky so every round reuses it"),
                    )
                    .node(&name)
                    .port(p),
                );
            }
        }
    }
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
    }
    // Start rule: run the scheduler's own liveness on the initial state, assuming every
    // unconnected input is supplied. A node that is not live then can never fire.
    let mut state = State::new(&topology);
    for (name, node) in &topology.nodes {
        for (p, port) in &node.inputs {
            if port.writers.is_empty() {
                state.deliver(name, p, Value::Null);
            }
        }
    }
    let live = state.live(None);
    for cycle in &cycles {
        if !cycle.iter().any(|n| live.contains(n)) {
            let names = cycle.iter().cloned().collect::<Vec<_>>().join(", ");
            errors.push(
                Error::new(
                    "cycles",
                    format!("cycle {{{names}}} can never start: no node in it can fire before another one in it has fired"),
                )
                .node(cycle.iter().next().unwrap()),
            );
        }
    }
    // Report nodes that are dead by themselves, not their consumers (whose writers are
    // dead too), and not the members of a cycle already reported as never starting.
    for (name, node) in &topology.nodes {
        let writers_live = node
            .inputs
            .values()
            .flat_map(|p| &p.writers)
            .all(|w| live.contains(w));
        let unstarted =
            |c: &&BTreeSet<String>| c.contains(name) && !c.iter().any(|n| live.contains(n));
        if !live.contains(name) && writers_live && !cycles.iter().any(|c| unstarted(&c)) {
            errors.push(
                Error::new(
                    "never-fires",
                    format!("{name} can never fire: only sticky inputs are connected, and their values do not trigger it"),
                )
                .node(name),
            );
        }
    }
    if errors.is_empty() {
        Ok(Checked {
            graph,
            interfaces,
            schemas,
            topology,
        })
    } else {
        Err(errors)
    }
}
/// Strongly connected components of `nodes` under `arcs` that have an internal arc.
fn cycles(nodes: &BTreeSet<String>, arcs: &[(String, String)]) -> Vec<BTreeSet<String>> {
    let reach = |start: &str| {
        let mut seen = BTreeSet::new();
        let mut stack = vec![start.to_string()];
        while let Some(n) = stack.pop() {
            for (_, to) in arcs.iter().filter(|(f, t)| *f == n && nodes.contains(t)) {
                if seen.insert(to.clone()) {
                    stack.push(to.clone());
                }
            }
        }
        seen
    };
    let reach: BTreeMap<_, _> = nodes.iter().map(|n| (n.clone(), reach(n))).collect();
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
/// The innermost loop around each node that is in a cycle. Loops nest like natural
/// loops: a loop's headers are its nodes that input can enter from outside it (an edge
/// or a run input), and the cycles left after removing the arcs back into the headers
/// are its inner loops.
fn innermost_loops(
    topology: &Topology,
    arcs: &[(String, String)],
    outer: &[BTreeSet<String>],
) -> BTreeMap<String, BTreeSet<String>> {
    let mut innermost = BTreeMap::new();
    let mut work: Vec<_> = outer.iter().map(|c| (c.clone(), arcs.to_vec())).collect();
    while let Some((cycle, arcs)) = work.pop() {
        for n in &cycle {
            innermost.insert(n.clone(), cycle.clone());
        }
        let entered = |n: &String| {
            topology.nodes[n]
                .inputs
                .values()
                .any(|p| p.writers.is_empty() || p.writers.iter().any(|w| !cycle.contains(w)))
        };
        let mut headers: BTreeSet<_> = cycle.iter().filter(|n| entered(n)).cloned().collect();
        if headers.is_empty() {
            headers.insert(cycle.first().unwrap().clone());
        }
        let inner: Vec<_> = arcs
            .into_iter()
            .filter(|(f, t)| cycle.contains(f) && cycle.contains(t) && !headers.contains(t))
            .collect();
        work.extend(
            cycles(&cycle, &inner)
                .into_iter()
                .map(|c| (c, inner.clone())),
        );
    }
    innermost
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
                    "duplicate-input",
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
