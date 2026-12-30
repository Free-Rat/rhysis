use rhysis::validation::{self, MAX_BYTES};
use rhysis_core::{Catalog, Document, Endpoint, Event, ValidationError};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};

type Result<T> = std::result::Result<T, Vec<ValidationError>>;
fn error(kind: &str, message: impl Into<String>) -> Vec<ValidationError> {
    vec![ValidationError::new(kind, message)]
}
/// The run and node that started this engine (ADR 0008). An engine always sets
/// both variables for its nodes, so one alone or an empty one is not a parent.
fn parent() -> Option<(String, String)> {
    let set = |name| std::env::var(name).ok().filter(|value| !value.is_empty());
    Some((set("RHYSIS_PARENT_RUN")?, set("RHYSIS_PARENT_NODE")?))
}
fn main_result() -> Result<()> {
    const USAGE: &str = "usage: rhysis run|check|bundle|pin GRAPH.json --catalog CATALOG.json [--input NODE.PORT JSON | --inputs INPUTS.json] [--events PATH] [--require-inputs] [--text|--json]";
    let mut args = std::env::args().skip(1);
    let command = args.next().ok_or_else(|| error("arguments", USAGE))?;
    if !["run", "check", "bundle", "pin"].contains(&command.as_str()) {
        return Err(error("arguments", USAGE));
    }
    let path = args.next().ok_or_else(|| error("arguments", USAGE))?;
    let mut catalog = None;
    let mut seeds = Vec::new();
    let mut text = false;
    let mut event_path = None;
    let mut run_id = None;
    let mut require_inputs = false;
    while let Some(arg) = args.next() {
        if command == "pin" && (arg != "--catalog" || catalog.is_some()) {
            return Err(error("arguments", "pin only accepts GRAPH and --catalog"));
        }
        match arg.as_str() {
            "--text" => text = true,
            "--json" => text = false,
            "--require-inputs" => require_inputs = true,
            "--catalog" => {
                catalog = Some(
                    args.next()
                        .ok_or_else(|| error("arguments", "--catalog requires a path"))?,
                )
            }
            "--events" => {
                event_path = Some(
                    args.next()
                        .ok_or_else(|| error("arguments", "--events requires a path"))?,
                )
            }
            "--run-id" => {
                run_id = Some(
                    args.next()
                        .ok_or_else(|| error("arguments", "--run-id requires an ID"))?,
                )
            }
            "--inputs" => {
                let path = args
                    .next()
                    .ok_or_else(|| error("arguments", "--inputs requires a JSON file"))?;
                let inputs: std::collections::BTreeMap<String, Value> =
                    validation::read_json(&path).map_err(|e| vec![e])?;
                for (ep, value) in inputs {
                    let (node, port) = ep
                        .split_once('.')
                        .ok_or_else(|| error("arguments", "expected NODE.PORT"))?;
                    seeds.push((
                        Endpoint {
                            node: node.into(),
                            port: port.into(),
                        },
                        value,
                    ));
                }
            }
            "--input" => {
                let endpoint = args
                    .next()
                    .ok_or_else(|| error("arguments", "--input requires NODE.PORT and JSON"))?;
                let (node, port) = endpoint
                    .split_once('.')
                    .ok_or_else(|| error("arguments", "expected NODE.PORT"))?;
                let value = args
                    .next()
                    .ok_or_else(|| error("arguments", "--input requires a JSON value"))?;
                if value.len() > MAX_BYTES {
                    return Err(error("limits", "input exceeds 1 MiB"));
                }
                seeds.push((
                    Endpoint {
                        node: node.into(),
                        port: port.into(),
                    },
                    rhysis_core::parse_json(value.as_bytes())
                        .map_err(|e| error("invalid-input", format!("{endpoint}: {e}")))?,
                ));
            }
            _ => return Err(error("arguments", format!("unknown argument {arg}"))),
        }
    }
    let catalog: Catalog =
        validation::read_json(&catalog.ok_or_else(|| error("arguments", USAGE))?)
            .map_err(|e| vec![e])?;
    let document: Document = validation::read_json(&path).map_err(|e| vec![e])?;
    if command == "pin" {
        let pinned = validation::pin(&document, &catalog)?;
        println!("{}", rhysis_core::normalized_document(&pinned));
        return Ok(());
    }
    let checked = validation::check(&document, &catalog)?;
    if command == "check" {
        validation::check_inputs(&checked, &seeds, require_inputs)?;
        println!("{}", json!({"errors":[]}));
        return Ok(());
    }
    if command == "bundle" {
        let mut bundle = validation::bundle(&document, &catalog, &checked).map_err(|e| vec![e])?;
        if let Some(path) = event_path {
            let file = std::fs::File::open(path).map_err(|e| error("io", e.to_string()))?;
            let mut events = Vec::new();
            // A single event may carry one capped payload plus its envelope.
            let mut reader = BufReader::new(file);
            loop {
                let mut line = Vec::new();
                let size = std::io::Read::by_ref(&mut reader)
                    .take((2 * MAX_BYTES + 1) as u64)
                    .read_until(b'\n', &mut line)
                    .map_err(|e| error("io", e.to_string()))?;
                if size == 0 {
                    break;
                }
                if size > 2 * MAX_BYTES || events.len() >= 100_000 {
                    return Err(error("limits", "event log exceeds bundle limits"));
                }
                let event: Event = serde_json::from_slice(&line)
                    .map_err(|e| error("invalid-event", e.to_string()))?;
                if event
                    .fields
                    .get("graph")
                    .and_then(Value::as_str)
                    .is_some_and(|h| h != bundle.hash)
                {
                    return Err(error(
                        "invalid-event",
                        "event log belongs to a different graph",
                    ));
                }
                events.push(event);
            }
            bundle.events = Some(events);
        }
        let sidecar = std::path::Path::new(&path).with_extension("layout.json");
        if sidecar.exists() {
            bundle.layout =
                Some(validation::read_json(&sidecar.to_string_lossy()).map_err(|e| vec![e])?);
        }
        println!(
            "{}",
            serde_json::to_string(&bundle).map_err(|e| error("serialization", e.to_string()))?
        );
        return Ok(());
    }
    let events =
        rhysis::Events::open(event_path.as_deref(), run_id).map_err(|e| error("events", e))?;
    let inputs: std::collections::BTreeMap<_, _> =
        seeds.iter().map(|(ep, v)| (ep.id(), v.clone())).collect();
    let mut started =
        json!({"protocol":1,"graph":rhysis_core::graph_hash(&document),"inputs":inputs});
    if let Some((run, node)) = parent() {
        started["parent_run"] = json!(run);
        started["parent_node"] = json!(node);
    }
    events
        .emit("run.started", started)
        .map_err(|e| error("events", e))?;
    let result = rhysis::run(&checked, seeds, &events);
    let fields = match &result {
        Ok(outputs) => json!({"status":"ok","outputs":outputs,"error":null}),
        Err(failure) => {
            let mut fields = json!({"status":"failed","outputs":[],"error":failure.message});
            if !failure.payload.is_empty() {
                fields["payload_errors"] = json!(failure.payload);
            }
            fields
        }
    };
    events
        .emit("run.finished", fields)
        .map_err(|e| error("events", e))?;
    let messages = result.map_err(|e| error("run-failed", e.message))?;
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for message in messages {
        if text {
            match message.data.as_str() {
                Some(s) => out
                    .write_all(s.as_bytes())
                    .map_err(|e| error("io", e.to_string()))?,
                None => {
                    writeln!(out, "{}", message.data).map_err(|e| error("io", e.to_string()))?
                }
            }
        } else {
            serde_json::to_writer(&mut out, &message).map_err(|e| error("io", e.to_string()))?;
            writeln!(out).map_err(|e| error("io", e.to_string()))?;
        }
    }
    Ok(())
}
fn main() {
    if let Err(errors) = main_result() {
        if std::env::args().nth(1).as_deref() == Some("check") {
            println!("{}", json!({"errors":errors}));
        }
        for e in errors {
            eprintln!("[rhysis] error: {}", e.message);
        }
        std::process::exit(1);
    }
}
