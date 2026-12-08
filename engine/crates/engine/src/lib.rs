pub mod schedule;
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

/// One activation's stdin: validated `{port,data}` JSON Lines.
fn encode(
    interface: &Interface,
    schemas: &Schemas,
    inputs: BTreeMap<String, Value>,
) -> Result<Vec<u8>> {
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
    Ok(input)
}

// Drain stdout while writing stdin, so a child can safely emit before reading EOF.
// The caller has emitted node.started; this emits the activation's logs and node.finished.
fn invoke(
    name: &str,
    events: &Events,
    node: &Node,
    interface: &Interface,
    schemas: &Schemas,
    input: Vec<u8>,
    activation: u32,
) -> Result<Vec<Message>> {
    let tag = move |mut fields: Value| {
        fields["activation"] = json!(activation);
        fields
    };
    let mut child = Command::new(&node.executable)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            let error = format!("cannot execute {}: {e}", node.executable);
            let _ = events.emit(
                "node.finished",
                tag(json!({"node":name,"status":"failed","exit_code":null,"error":error})),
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
                    events.emit("node.log", tag(json!({"node":name,"line":line})))?;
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
            tag(json!({"node":name,
            "status":if result.is_ok() {"ok"} else {"failed"},
            "exit_code":status.code(), "error":result.as_ref().err()})),
        )?;
        result
    });
    result
}

/// Runs until quiescence in steps (ADR 0013). Each step starts every enabled node
/// once: their node.started events go out in node-name order before any process
/// spawns, the activations run concurrently, and their outputs are routed in
/// node-name order. Only the interleaving of node.log and node.finished events of
/// activations in the same step depends on timing.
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
    let mut state = schedule::State::new(&checked.topology);
    for (ep, value) in seeds {
        state.deliver(&ep.node, &ep.port, value);
    }
    let limit = graph.limits.as_ref().map(|l| l.max_activations);
    let mut total = 0;
    let mut result = Vec::new();
    loop {
        // Settle every node that can never fire again and that no more input can
        // reach. Queued input it would never consume is an error, reported before
        // any skip event.
        let live = state.live(None);
        let settled = |n: &String| {
            !live.contains(n)
                && !state.dead.contains(n)
                && !checked.topology.nodes[n]
                    .inputs
                    .values()
                    .any(|p| p.writers.iter().any(|w| live.contains(w)))
        };
        let dead: Vec<String> = graph.nodes.keys().filter(|n| settled(n)).cloned().collect();
        let incomplete = |name: &String| {
            format!("{name}: incomplete join; it holds queued input, but a required input can never arrive")
        };
        if let Some(name) = dead.iter().find(|n| state.queued(n)) {
            return Err(incomplete(name));
        }
        for name in dead {
            if state.activations[&name] == 0 {
                events.emit(
                    "node.skipped",
                    json!({"node":name,"reason":"can never fire"}),
                )?;
            }
            state.dead.insert(name);
        }
        let ready: Vec<String> = graph
            .nodes
            .keys()
            .filter(|n| state.enabled(n))
            .cloned()
            .collect();
        if ready.is_empty() {
            // Queued input left at quiescence: the node either lacks a required input
            // for good, or is live but waits on nodes that wait on it.
            if let Some(name) = graph.nodes.keys().find(|n| state.queued(n)) {
                if !live.contains(name) {
                    return Err(incomplete(name));
                }
                return Err(format!(
                    "{name}: deadlock; its optional inputs wait on nodes that wait on it"
                ));
            }
            break;
        }
        // The limit is checked for the whole step, so a step starts completely or not at all.
        if let Some(limit) = limit {
            if total + ready.len() as u64 > limit as u64 {
                return Err(format!(
                    "activation limit reached: limits.max_activations is {limit}, {total} activations ran and the next step needs {}",
                    ready.len()
                ));
            }
        }
        total += ready.len() as u64;
        let mut batch = Vec::new();
        for name in &ready {
            let (activation, values) = state.take(name);
            let input =
                encode(&interfaces[name], schemas, values).map_err(|e| format!("{name}: {e}"))?;
            batch.push((name, activation, input));
        }
        for (name, activation, _) in &batch {
            eprintln!("[rhysis] start {name}");
            events.emit("node.started", json!({"node":name,"activation":activation}))?;
        }
        let results = std::thread::scope(|scope| {
            let jobs: Vec<_> = batch
                .into_iter()
                .map(|(name, activation, input)| {
                    let (node, interface) = (&graph.nodes[name], &interfaces[name]);
                    let job = scope.spawn(move || {
                        invoke(name, events, node, interface, schemas, input, activation)
                    });
                    (name, activation, job)
                })
                .collect();
            let mut completed = Vec::new();
            let mut error = None;
            for (name, activation, job) in jobs {
                match job
                    .join()
                    .map_err(|_| format!("{name}: worker panicked"))
                    .and_then(|r| r.map_err(|e| format!("{name}: {e}")))
                {
                    Ok(messages) => completed.push((name, activation, messages)),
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
        for (name, activation, messages) in results {
            for message in messages {
                let mut routed = false;
                for edge in graph
                    .edges
                    .iter()
                    .filter(|e| &e.from.node == name && e.from.port == message.port)
                {
                    events.emit(
                        "edge.transferred",
                        json!({"edge":edge.id(),"from":edge.from.id(),"to":edge.to.id(),
                        "activation":activation,"data":message.data}),
                    )?;
                    state.deliver(&edge.to.node, &edge.to.port, message.data.clone());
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
    }
    Ok(result)
}
