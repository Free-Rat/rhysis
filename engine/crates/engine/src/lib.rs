pub mod validation;
use rhysis_core::{Endpoint, Event, Interface, Message, Node};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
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
    activation: Option<u32>,
) -> Result<Vec<Message>> {
    // Protocol 2 tags node events with the activation number; protocol 1 is unchanged.
    let tag = move |mut fields: Value| {
        if let Some(a) = activation {
            fields["activation"] = json!(a);
        }
        fields
    };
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
    events.emit("node.started", tag(json!({"node":name})))?;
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

/// Default for `--max-activations`: how often any one node may run in one run.
pub const DEFAULT_MAX_ACTIVATIONS: u32 = 100;

/// Scheduler state: one FIFO per input port, and an activation counter per node.
struct State<'a> {
    checked: &'a validation::Checked,
    queues: BTreeMap<String, BTreeMap<String, VecDeque<Value>>>,
    activations: BTreeMap<String, u32>,
    skipped: BTreeSet<String>,
}

impl State<'_> {
    fn queued(&self, node: &str, port: &str) -> bool {
        self.queues[node].get(port).is_some_and(|q| !q.is_empty())
    }
    fn any_queued(&self, node: &str) -> bool {
        self.queues[node].values().any(|q| !q.is_empty())
    }
    /// Nodes that may still fire (a sound over-approximation), as a least fixpoint:
    /// every empty required port has a live writer, and the node has queued input,
    /// has never fired, or has any live writer. `without` pretends one node never fires.
    fn live(&self, without: Option<&str>) -> BTreeSet<String> {
        let edges = &self.checked.graph.edges;
        let mut live = BTreeSet::new();
        loop {
            let mut added = Vec::new();
            for (name, interface) in &self.checked.interfaces {
                if live.contains(name) || without == Some(name) || self.skipped.contains(name) {
                    continue;
                }
                let fed = |port: &str| {
                    edges.iter().any(|e| {
                        &e.to.node == name && e.to.port == port && live.contains(&e.from.node)
                    })
                };
                let required = interface
                    .inputs
                    .iter()
                    .all(|(p, def)| !def.required || self.queued(name, p) || fed(p));
                let pending = self.any_queued(name)
                    || self.activations[name] == 0
                    || interface.inputs.keys().any(|p| fed(p));
                if required && pending {
                    added.push(name.clone());
                }
            }
            if added.is_empty() {
                return live;
            }
            live.extend(added);
        }
    }
    /// Required inputs have arrived, and no empty port still waits on a writer that
    /// can fire without this node firing first (protocol-1 join semantics).
    fn enabled(&self, name: &str) -> bool {
        let interface = &self.checked.interfaces[name];
        if self.skipped.contains(name)
            || !(self.any_queued(name) || self.activations[name] == 0)
            || interface
                .inputs
                .iter()
                .any(|(p, def)| def.required && !self.queued(name, p))
        {
            return false;
        }
        let live = self.live(Some(name));
        !self.checked.graph.edges.iter().any(|e| {
            e.to.node == name && !self.queued(name, &e.to.port) && live.contains(&e.from.node)
        })
    }
}

/// Runs until quiescence in wave-synchronous steps: every enabled node fires once per
/// step, concurrently, and outputs are routed in node-name order, so replay is stable.
pub fn run(
    checked: &validation::Checked,
    seeds: Vec<(Endpoint, Value)>,
    events: &Events,
    max_activations: u32,
) -> Result<Vec<Message>> {
    let graph = &checked.graph;
    let interfaces = &checked.interfaces;
    let schemas = &checked.schemas;
    let protocol2 = checked.protocol >= 2;
    validation::check_inputs(checked, &seeds, true).map_err(|errors| {
        errors
            .iter()
            .map(|e| e.message.clone())
            .collect::<Vec<_>>()
            .join("; ")
    })?;
    let mut state = State {
        checked,
        queues: graph
            .nodes
            .keys()
            .map(|name| (name.clone(), BTreeMap::new()))
            .collect(),
        activations: graph.nodes.keys().map(|name| (name.clone(), 0)).collect(),
        skipped: BTreeSet::new(),
    };
    for (ep, value) in seeds {
        state
            .queues
            .get_mut(&ep.node)
            .unwrap()
            .entry(ep.port)
            .or_default()
            .push_back(value);
    }
    let mut result = Vec::new();
    loop {
        // A node that can never fire again is settled now, not at the end: an
        // unselected branch is skipped, and partial inputs are an incomplete join.
        let live = state.live(None);
        let dead: Vec<String> = graph
            .nodes
            .keys()
            .filter(|n| !live.contains(*n) && !state.skipped.contains(*n))
            .cloned()
            .collect();
        for name in dead {
            if state.any_queued(&name) {
                return Err(format!(
                    "{name}: incomplete join; some required inputs were not emitted"
                ));
            }
            if state.activations[&name] == 0 {
                events.emit(
                    "node.skipped",
                    json!({"node":name,"reason":"unselected branch"}),
                )?;
                state.skipped.insert(name);
            }
        }
        let ready: Vec<String> = graph
            .nodes
            .keys()
            .filter(|n| state.enabled(n))
            .cloned()
            .collect();
        if ready.is_empty() {
            break;
        }
        // The budget is checked for the whole step before anything starts.
        if let Some(name) = ready
            .iter()
            .find(|n| state.activations[*n] >= max_activations)
        {
            return Err(format!(
                "{name}: activation budget exhausted ({max_activations} activations per node; raise --max-activations)"
            ));
        }
        let mut batch = Vec::new();
        for name in &ready {
            let values: BTreeMap<String, Value> = state
                .queues
                .get_mut(name)
                .unwrap()
                .iter_mut()
                .filter_map(|(p, q)| q.pop_front().map(|v| (p.clone(), v)))
                .collect();
            let activation = state.activations.get_mut(name).unwrap();
            *activation += 1;
            batch.push((name, *activation, values));
        }
        let results = std::thread::scope(|scope| {
            let jobs: Vec<_> = batch
                .into_iter()
                .map(|(name, activation, values)| {
                    eprintln!("[rhysis] start {name}");
                    let (node, interface) = (&graph.nodes[name], &interfaces[name]);
                    let tag = protocol2.then_some(activation);
                    let job = scope
                        .spawn(move || invoke(name, events, node, interface, schemas, values, tag));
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
                    let fields = if protocol2 {
                        json!({"edge":format!("{}->{}", edge.from.id(), edge.to.id()),
                        "from":edge.from.id(),"to":edge.to.id(),"activation":activation,
                        "data":message.data})
                    } else {
                        json!({"edge":edge.to.id(),
                        "from":edge.from.id(),"to":edge.to.id(),"data":message.data})
                    };
                    events.emit("edge.transferred", fields)?;
                    state
                        .queues
                        .get_mut(&edge.to.node)
                        .unwrap()
                        .entry(edge.to.port.clone())
                        .or_default()
                        .push_back(message.data.clone());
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
    // Quiescence with live nodes left means their joins wait on each other.
    for name in graph.nodes.keys() {
        if state.any_queued(name) {
            return Err(format!(
                "{name}: inputs left at quiescence; its joins wait on each other"
            ));
        }
        if state.activations[name] == 0 && !state.skipped.contains(name) {
            events.emit(
                "node.skipped",
                json!({"node":name,"reason":"never enabled"}),
            )?;
        }
    }
    Ok(result)
}
