pub mod validation;
use rhysis_core::{Endpoint, Event, Interface, Message, Node};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use validation::{payload as validate_payload, Schemas, MAX_BYTES};

type Result<T> = std::result::Result<T, String>;

/// A serialized, flushed stream shared by parallel workers; files and FIFOs work.
pub struct Events {
    run: String,
    writer: Mutex<Option<std::fs::File>>,
}
impl Events {
    pub fn open(path: Option<&str>, run: Option<String>) -> Result<Self> {
        let writer = path
            .map(|p| {
                std::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(p)
            })
            .transpose()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            run: run.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            writer: Mutex::new(writer),
        })
    }
    pub fn enabled(&self) -> bool {
        self.writer.lock().unwrap().is_some()
    }
    pub fn emit(&self, kind: &str, fields: Value) -> Result<()> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| "event writer poisoned".to_string())?;
        if let Some(file) = writer.as_mut() {
            let event = Event {
                kind: kind.into(),
                run: self.run.clone(),
                timestamp: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64,
                fields: serde_json::from_value(fields).map_err(|e| e.to_string())?,
            };
            serde_json::to_writer(&mut *file, &event).map_err(|e| e.to_string())?;
            writeln!(file)
                .and_then(|_| file.flush())
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

// Drain stdout while writing stdin, so a child can safely emit before reading EOF.
fn invoke(
    name: &str,
    events: &Events,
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
    events.emit("node.started", json!({"node":name}))?;
    let mut child = Command::new(&node.executable)
        // ADR 0008: a node learns its run and its own name, so a nested run can
        // record its parent and an agent node can mark its commits.
        .env("RHYSIS_PARENT_RUN", &events.run)
        .env("RHYSIS_PARENT_NODE", name)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            let error = format!("cannot execute {}: {e}", node.executable);
            let _ = events.emit(
                "node.finished",
                json!({"node":name,"status":"failed","exit_code":null,"error":error}),
            );
            error
        })?;
    let mut stdin = child.stdin.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let result = std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(&input));
        let logger = scope.spawn(move || -> Result<()> {
            let mut reader = BufReader::new(stderr);
            let mut total = 0;
            let mut exceeded = false;
            loop {
                let mut line = Vec::new();
                let size = reader
                    .by_ref()
                    .take((MAX_BYTES - total + 1) as u64)
                    .read_until(b'\n', &mut line)
                    .map_err(|e| e.to_string())?;
                if size == 0 {
                    break;
                }
                total += size;
                if total > MAX_BYTES {
                    exceeded = true;
                    // Drain without retaining excess output so stderr cannot deadlock the child.
                    std::io::copy(&mut reader, &mut std::io::sink()).map_err(|e| e.to_string())?;
                    break;
                }
                let line = String::from_utf8_lossy(&line)
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                if events.enabled() {
                    events.emit("node.log", json!({"node":name,"line":line}))?;
                } else {
                    eprintln!("[{name}] {line}");
                }
            }
            if exceeded {
                Err("node stderr exceeds 1 MiB".into())
            } else {
                Ok(())
            }
        });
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
        let logged = logger
            .join()
            .map_err(|_| "stderr reader panicked".to_string())?;
        let status = status?;
        let result = (|| {
            let messages = read_result?;
            written.map_err(|e| format!("writing node stdin: {e}"))?;
            logged?;
            if !status.success() {
                return Err("node exited unsuccessfully".into());
            }
            Ok(messages)
        })();
        events.emit(
            "node.finished",
            json!({"node":name,
            "status":if result.is_ok() {"ok"} else {"failed"},
            "exit_code":status.code(), "error":result.as_ref().err()}),
        )?;
        result
    });
    result
}

pub fn run(
    checked: &validation::Checked,
    seeds: Vec<(Endpoint, Value)>,
    events: &Events,
) -> Result<Vec<Message>> {
    let graph = &checked.graph;
    let interfaces = &checked.interfaces;
    let schemas = &checked.schemas;
    validation::check_inputs(checked, &seeds, true).map_err(|errors| {
        errors
            .iter()
            .map(|e| e.message.clone())
            .collect::<Vec<_>>()
            .join("; ")
    })?;
    let mut inputs: BTreeMap<String, BTreeMap<String, Value>> = graph
        .nodes
        .keys()
        .map(|name| (name.clone(), BTreeMap::new()))
        .collect();
    for (ep, value) in seeds {
        inputs.get_mut(&ep.node).unwrap().insert(ep.port, value);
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
                        events.emit(
                            "node.skipped",
                            json!({"node":name,"reason":"unselected branch"}),
                        )?;
                        continue;
                    } // Unselected conditional branch.
                    return Err(format!(
                        "{name}: incomplete join; some required inputs were not emitted"
                    ));
                }
                let node = &graph.nodes[name];
                eprintln!("[rhysis] start {name}");
                jobs.push((
                    name.clone(),
                    scope.spawn(move || {
                        let result = invoke(name, events, node, interface, schemas, values);
                        // Spawn/input errors happen before invoke can emit a completion.
                        result
                    }),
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
                let mut routed = false;
                for edge in graph
                    .edges
                    .iter()
                    .filter(|e| e.from.node == name && e.from.port == message.port)
                {
                    events.emit(
                        "edge.transferred",
                        json!({"edge":edge.to.id(),
                        "from":edge.from.id(),"to":edge.to.id(),"data":message.data}),
                    )?;
                    inputs
                        .get_mut(&edge.to.node)
                        .unwrap()
                        .insert(edge.to.port.clone(), message.data.clone());
                    routed = true;
                }
                // Unconnected output ports are the graph's outputs.
                if !routed {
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
