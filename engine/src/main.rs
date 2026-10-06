use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

type Result<T> = std::result::Result<T, String>;
const MAX_BYTES: usize = 1024 * 1024;
const MAX_NODES: usize = 64;
const MAX_PORTS: usize = 16;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Node {
    executable: String,
    interface: String,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Endpoint {
    node: String,
    port: String,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Edge {
    from: Endpoint,
    to: Endpoint,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Graph {
    version: u32,
    nodes: BTreeMap<String, Node>,
    edges: Vec<Edge>,
    outputs: Vec<Endpoint>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Port {
    schema: String,
    #[serde(default = "required")]
    required: bool,
}

fn required() -> bool {
    true
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Interface {
    protocol: u32,
    execution: String,
    inputs: BTreeMap<String, Port>,
    outputs: BTreeMap<String, Port>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    port: String,
    data: Value,
}

fn read_json<T: serde::de::DeserializeOwned>(path: &str) -> Result<T> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|e| format!("{path}: {e}"))?
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err(format!("{path}: file exceeds 1 MiB"));
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("{path}: {e}"))
}

type Schemas = BTreeMap<String, jsonschema::Validator>;

fn validate_payload(
    value: &Value,
    definition: &Port,
    schemas: &Schemas,
    context: &str,
) -> Result<()> {
    schemas[&definition.schema]
        .validate(value)
        .map_err(|error| {
            format!(
                "{context}: schema validation failed at {}: {error} (schema {})",
                error.instance_path(),
                definition.schema
            )
        })
}

fn port<'a>(
    interfaces: &'a BTreeMap<String, Interface>,
    ep: &Endpoint,
    output: bool,
) -> Result<&'a Port> {
    let interface = interfaces
        .get(&ep.node)
        .ok_or_else(|| format!("unknown node {}", ep.node))?;
    let ports = if output {
        &interface.outputs
    } else {
        &interface.inputs
    };
    ports.get(&ep.port).ok_or_else(|| {
        format!(
            "unknown {} port {}.{}",
            if output { "output" } else { "input" },
            ep.node,
            ep.port
        )
    })
}

fn validate(graph: &Graph) -> Result<(BTreeMap<String, Interface>, Schemas)> {
    if graph.version != 1
        || graph.nodes.is_empty()
        || graph.nodes.len() > MAX_NODES
        || graph.edges.len() > 256
    {
        return Err("expected graph version 1, 1–64 nodes, and at most 256 edges".into());
    }
    let mut interfaces = BTreeMap::new();
    let mut schemas = BTreeMap::new();
    for (name, node) in &graph.nodes {
        if !Path::new(&node.executable).is_absolute() || !Path::new(&node.interface).is_absolute() {
            return Err(format!(
                "{name}: executable and interface paths must be absolute"
            ));
        }
        let interface: Interface = read_json(&node.interface)?;
        if interface.protocol != 1 || interface.execution != "one-shot" {
            return Err(format!(
                "{name}: only protocol 1 and one-shot execution are supported"
            ));
        }
        if interface.inputs.len() > MAX_PORTS || interface.outputs.len() > MAX_PORTS {
            return Err(format!(
                "{name}: at most 16 ports in each direction are supported"
            ));
        }
        for p in interface.inputs.values().chain(interface.outputs.values()) {
            if !Path::new(&p.schema).is_absolute() {
                return Err(format!(
                    "{name}: schema path must be absolute: {}",
                    p.schema
                ));
            }
            if !schemas.contains_key(&p.schema) {
                let schema: Value = read_json(&p.schema)?;
                if schema.get("$schema").and_then(Value::as_str)
                    != Some("https://json-schema.org/draft/2020-12/schema")
                {
                    return Err(format!(
                        "{}: expected an explicit JSON Schema Draft 2020-12 declaration",
                        p.schema
                    ));
                }
                jsonschema::draft202012::meta::validate(&schema)
                    .map_err(|e| format!("{}: invalid schema: {e}", p.schema))?;
                let validator = jsonschema::draft202012::options()
                    .should_validate_formats(true)
                    .should_ignore_unknown_formats(false)
                    .build(&schema)
                    .map_err(|e| format!("{}: cannot compile schema: {e}", p.schema))?;
                schemas.insert(p.schema.clone(), validator);
            }
        }
        interfaces.insert(name.clone(), interface);
    }
    let mut targets = BTreeSet::new();
    for edge in &graph.edges {
        let source = port(&interfaces, &edge.from, true)?;
        let target = port(&interfaces, &edge.to, false)?;
        if source.schema != target.schema {
            return Err(format!(
                "schema mismatch: {}.{} -> {}.{}; connected ports must reference the same schema file",
                edge.from.node, edge.from.port, edge.to.node, edge.to.port
            ));
        }
        if !targets.insert((edge.to.node.clone(), edge.to.port.clone())) {
            return Err(format!(
                "multiple writers for {}.{}; use separate join input ports",
                edge.to.node, edge.to.port
            ));
        }
    }
    for ep in &graph.outputs {
        port(&interfaces, ep, true)?;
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
            return Err("graph contains a cycle; this demo supports DAGs only".into());
        }
        for name in ready {
            remaining.remove(&name);
        }
    }
    Ok((interfaces, schemas))
}

// Drain stdout while writing stdin, so a child can safely emit before reading EOF.
fn invoke(
    node: &Node,
    interface: &Interface,
    schemas: &Schemas,
    inputs: BTreeMap<String, Value>,
) -> Result<Vec<Message>> {
    let mut input = Vec::new();
    for (port, data) in inputs {
        validate_payload(
            &data,
            &interface.inputs[&port],
            schemas,
            &format!("input {port}"),
        )?;
        serde_json::to_writer(&mut input, &Message { port, data }).map_err(|e| e.to_string())?;
        input.push(b'\n');
        if input.len() > MAX_BYTES {
            return Err("node input exceeds 1 MiB".into());
        }
    }
    let mut child = Command::new(&node.executable)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("cannot execute {}: {e}", node.executable))?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let result = std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(&input));
        let read_result = (|| {
            let mut messages = Vec::new();
            let mut seen = BTreeSet::new();
            let mut total = 0;
            loop {
                let mut line = Vec::new();
                let size = stdout
                    .by_ref()
                    .take((MAX_BYTES - total + 1) as u64)
                    .read_until(b'\n', &mut line)
                    .map_err(|e| e.to_string())?;
                if size == 0 {
                    break;
                }
                total += size;
                if total > MAX_BYTES {
                    return Err("node output exceeds 1 MiB".into());
                }
                if !line.ends_with(b"\n") {
                    return Err("output record must end with a newline".into());
                }
                let message: Message = serde_json::from_slice(&line)
                    .map_err(|e| format!("invalid output JSON Line: {e}"))?;
                let definition = interface
                    .outputs
                    .get(&message.port)
                    .ok_or_else(|| format!("undeclared output port {}", message.port))?;
                validate_payload(
                    &message.data,
                    definition,
                    schemas,
                    &format!("output {}", message.port),
                )?;
                if !seen.insert(message.port.clone()) {
                    return Err(format!(
                        "duplicate output {}; only one value per port per activation is supported",
                        message.port
                    ));
                }
                messages.push(message);
            }
            Ok(messages)
        })();
        if read_result.is_err() {
            let _ = child.kill();
        }
        let status = child.wait().map_err(|e| e.to_string());
        let written = writer
            .join()
            .map_err(|_| "stdin writer panicked".to_string())?;
        let messages = read_result?;
        written.map_err(|e| format!("writing node stdin: {e}"))?;
        if !status?.success() {
            return Err("node exited unsuccessfully".into());
        }
        Ok(messages)
    });
    result
}

fn run(graph: &Graph, seeds: Vec<(Endpoint, Value)>) -> Result<Vec<Message>> {
    let (interfaces, schemas) = validate(graph)?;
    let mut inputs: BTreeMap<String, BTreeMap<String, Value>> = graph
        .nodes
        .keys()
        .map(|name| (name.clone(), BTreeMap::new()))
        .collect();
    for (ep, value) in seeds {
        let definition = port(&interfaces, &ep, false)?;
        validate_payload(
            &value,
            definition,
            &schemas,
            &format!("input {}.{}", ep.node, ep.port),
        )?;
        if graph
            .edges
            .iter()
            .any(|e| e.to.node == ep.node && e.to.port == ep.port)
        {
            return Err(format!("{}.{} is already connected", ep.node, ep.port));
        }
        if inputs
            .get_mut(&ep.node)
            .unwrap()
            .insert(ep.port.clone(), value)
            .is_some()
        {
            return Err(format!("duplicate input {}.{}", ep.node, ep.port));
        }
    }
    // Check required inputs before any process starts. Branches may still omit outputs.
    for (name, interface) in &interfaces {
        for (p, definition) in &interface.inputs {
            if definition.required
                && !inputs[name].contains_key(p)
                && !graph
                    .edges
                    .iter()
                    .any(|e| e.to.node == *name && e.to.port == *p)
            {
                return Err(format!(
                    "required input {name}.{p} is neither connected nor supplied"
                ));
            }
        }
    }
    let mut done = BTreeSet::new();
    let mut result = Vec::new();
    while done.len() < graph.nodes.len() {
        let ready: Vec<_> = graph
            .nodes
            .keys()
            .filter(|name| {
                !done.contains(*name)
                    && graph
                        .edges
                        .iter()
                        .filter(|e| &e.to.node == *name)
                        .all(|e| done.contains(&e.from.node))
            })
            .cloned()
            .collect();
        // Each topological wave runs concurrently. All join inputs are assembled first.
        let results = std::thread::scope(|scope| {
            let mut jobs = Vec::new();
            for name in &ready {
                let values = inputs.remove(name).unwrap();
                let interface = &interfaces[name];
                let missing = interface
                    .inputs
                    .iter()
                    .any(|(p, def)| def.required && !values.contains_key(p));
                if missing {
                    if values.is_empty() {
                        continue;
                    } // Unselected conditional branch.
                    return Err(format!(
                        "{name}: incomplete join; some required inputs were not emitted"
                    ));
                }
                let node = &graph.nodes[name];
                let schemas = &schemas;
                eprintln!("[paipes] start {name}");
                jobs.push((
                    name.clone(),
                    scope.spawn(move || invoke(node, interface, schemas, values)),
                ));
            }
            let mut completed = Vec::new();
            let mut error = None;
            for (name, job) in jobs {
                match job
                    .join()
                    .map_err(|_| format!("{name}: worker panicked"))
                    .and_then(|r| r.map_err(|e| format!("{name}: {e}")))
                {
                    Ok(messages) => completed.push((name, messages)),
                    Err(e) => {
                        error.get_or_insert(e);
                    }
                }
            }
            match error {
                Some(e) => Err(e),
                None => Ok(completed),
            }
        })?;
        for (name, messages) in results {
            for message in messages {
                for edge in graph
                    .edges
                    .iter()
                    .filter(|e| e.from.node == name && e.from.port == message.port)
                {
                    inputs
                        .get_mut(&edge.to.node)
                        .unwrap()
                        .insert(edge.to.port.clone(), message.data.clone());
                }
                if graph
                    .outputs
                    .iter()
                    .any(|ep| ep.node == name && ep.port == message.port)
                {
                    result.push(Message {
                        port: format!("{name}.{}", message.port),
                        data: message.data,
                    });
                }
            }
        }
        done.extend(ready);
    }
    Ok(result)
}

fn main_result() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let path = args
        .next()
        .ok_or("usage: paipes GRAPH.json [--input NODE.PORT JSON] [--text|--json]")?;
    let mut seeds = Vec::new();
    let mut text = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--text" => text = true,
            "--json" => text = false,
            "--input" => {
                let endpoint = args.next().ok_or("--input requires NODE.PORT and JSON")?;
                let (node, p) = endpoint.split_once('.').ok_or("expected NODE.PORT")?;
                let value = args.next().ok_or("--input requires a JSON value")?;
                if value.len() > MAX_BYTES {
                    return Err("input exceeds 1 MiB".into());
                }
                seeds.push((
                    Endpoint {
                        node: node.into(),
                        port: p.into(),
                    },
                    serde_json::from_str(&value).map_err(|e| e.to_string())?,
                ));
            }
            _ => return Err(format!("unknown argument {arg}")),
        }
    }
    let graph = read_json(&path)?;
    let messages = run(&graph, seeds)?;
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for message in messages {
        if text {
            match message.data.as_str() {
                Some(s) => {
                    out.write_all(s.as_bytes()).map_err(|e| e.to_string())?;
                }
                None => {
                    writeln!(out, "{}", message.data).map_err(|e| e.to_string())?;
                }
            }
        } else {
            serde_json::to_writer(&mut out, &message).map_err(|e| e.to_string())?;
            writeln!(out).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn main() {
    if let Err(error) = main_result() {
        eprintln!("[paipes] error: {error}");
        std::process::exit(1);
    }
}
