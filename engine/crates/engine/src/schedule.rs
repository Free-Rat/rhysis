//! The firing rules of ADR 0013, shared by the run loop and by validation, so that
//! `rhysis check` and `rhysis run` agree on which nodes can ever fire.
//!
//! - A non-sticky input port is a FIFO; one activation takes one value from each
//!   non-empty FIFO. A sticky port holds its last value, which every activation reads.
//! - A node is *triggered* by a queued non-sticky value. A source (a node no edge
//!   feeds) is triggered once, at the start, with whatever run inputs it was given.
//! - A triggered node fires once its required ports hold values and no empty port
//!   still waits on a writer that can fire without this node firing first.
use rhysis_core::{Graph, Interface};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub struct InputPort {
    pub required: bool,
    pub sticky: bool,
    /// The nodes whose edges write this port.
    pub writers: Vec<String>,
}

pub struct NodeTopology {
    pub inputs: BTreeMap<String, InputPort>,
    /// No edge feeds the node: it is triggered once, at the start.
    pub source: bool,
}

/// Incoming edges per port, precomputed once per graph.
pub struct Topology {
    pub nodes: BTreeMap<String, NodeTopology>,
}

impl Topology {
    pub fn new(graph: &Graph, interfaces: &BTreeMap<String, Interface>) -> Self {
        let nodes = interfaces
            .iter()
            .map(|(name, interface)| {
                let inputs = interface
                    .inputs
                    .iter()
                    .map(|(port, def)| {
                        let writers = graph
                            .edges
                            .iter()
                            .filter(|e| &e.to.node == name && &e.to.port == port)
                            .map(|e| e.from.node.clone())
                            .collect();
                        let input = InputPort {
                            required: def.required,
                            sticky: def.sticky,
                            writers,
                        };
                        (port.clone(), input)
                    })
                    .collect();
                let source = !graph.edges.iter().any(|e| &e.to.node == name);
                (name.clone(), NodeTopology { inputs, source })
            })
            .collect();
        Topology { nodes }
    }
}

#[derive(Default)]
struct PortState {
    queue: VecDeque<Value>,
    held: Option<Value>,
}

pub struct State<'a> {
    topology: &'a Topology,
    ports: BTreeMap<String, BTreeMap<String, PortState>>,
    pub activations: BTreeMap<String, u32>,
    /// Nodes found unable to fire again; this never changes back.
    pub dead: BTreeSet<String>,
}

impl<'a> State<'a> {
    pub fn new(topology: &'a Topology) -> Self {
        State {
            topology,
            ports: topology
                .nodes
                .iter()
                .map(|(name, node)| {
                    let ports = node
                        .inputs
                        .keys()
                        .map(|p| (p.clone(), PortState::default()));
                    (name.clone(), ports.collect())
                })
                .collect(),
            activations: topology.nodes.keys().map(|n| (n.clone(), 0)).collect(),
            dead: BTreeSet::new(),
        }
    }

    /// A value arrives: queued on a FIFO port, replacing the held one on a sticky port.
    pub fn deliver(&mut self, node: &str, port: &str, value: Value) {
        let state = self.ports.get_mut(node).unwrap().get_mut(port).unwrap();
        if self.topology.nodes[node].inputs[port].sticky {
            state.held = Some(value);
        } else {
            state.queue.push_back(value);
        }
    }

    fn has(&self, node: &str, port: &str) -> bool {
        let state = &self.ports[node][port];
        !state.queue.is_empty() || state.held.is_some()
    }

    /// The node holds queued (non-sticky) input that an activation would consume.
    pub fn queued(&self, node: &str) -> bool {
        self.ports[node].values().any(|s| !s.queue.is_empty())
    }

    fn triggered(&self, node: &str) -> bool {
        self.queued(node) || (self.topology.nodes[node].source && self.activations[node] == 0)
    }

    /// Nodes that may still fire (a sound over-approximation), as a least fixpoint:
    /// every required port holds a value or has a live writer, and the node is
    /// triggered or has a live writer on a non-sticky port. `without` pretends that
    /// one node never fires again.
    pub fn live(&self, without: Option<&str>) -> BTreeSet<String> {
        let mut live = BTreeSet::new();
        loop {
            let mut added = Vec::new();
            for (name, node) in &self.topology.nodes {
                if live.contains(name) || without == Some(name) || self.dead.contains(name) {
                    continue;
                }
                let fed = |port: &InputPort| port.writers.iter().any(|w| live.contains(w));
                let ready = node
                    .inputs
                    .iter()
                    .all(|(p, port)| !port.required || self.has(name, p) || fed(port));
                let trigger =
                    self.triggered(name) || node.inputs.values().any(|p| !p.sticky && fed(p));
                if ready && trigger {
                    added.push(name.clone());
                }
            }
            if added.is_empty() {
                return live;
            }
            live.extend(added);
        }
    }

    pub fn enabled(&self, name: &str) -> bool {
        let node = &self.topology.nodes[name];
        if self.dead.contains(name)
            || !self.triggered(name)
            || node
                .inputs
                .iter()
                .any(|(p, port)| port.required && !self.has(name, p))
        {
            return false;
        }
        let live = self.live(Some(name));
        !node
            .inputs
            .iter()
            .any(|(p, port)| !self.has(name, p) && port.writers.iter().any(|w| live.contains(w)))
    }

    /// Start one activation: take one value per FIFO port and every held sticky value.
    pub fn take(&mut self, name: &str) -> (u32, BTreeMap<String, Value>) {
        let activation = self.activations.get_mut(name).unwrap();
        *activation += 1;
        let values = self.ports.get_mut(name).unwrap().iter_mut();
        let values = values
            .filter_map(|(p, s)| {
                s.queue
                    .pop_front()
                    .or_else(|| s.held.clone())
                    .map(|v| (p.clone(), v))
            })
            .collect();
        (*activation, values)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rhysis_core::{Edge, Endpoint, Port};
    use serde_json::json;

    /// Input ports as (name, required, sticky).
    type Inputs<'a> = &'a [(&'a str, bool, bool)];

    /// `nodes`: name -> inputs; `edges`: ("a.out", "b.in").
    fn topology(nodes: &[(&str, Inputs)], edges: &[(&str, &str)]) -> Topology {
        let endpoint = |s: &str| {
            let (node, port) = s.split_once('.').unwrap();
            Endpoint {
                node: node.into(),
                port: port.into(),
            }
        };
        let graph = Graph {
            nodes: BTreeMap::new(),
            edges: edges
                .iter()
                .map(|(f, t)| Edge {
                    from: endpoint(f),
                    to: endpoint(t),
                })
                .collect(),
            limits: None,
        };
        let port = |required, sticky| Port {
            schema: "/s".into(),
            required,
            sticky,
            description: None,
        };
        let interfaces = nodes
            .iter()
            .map(|(name, inputs)| {
                let inputs = inputs
                    .iter()
                    .map(|(p, r, s)| (p.to_string(), port(*r, *s)))
                    .collect();
                let interface = Interface {
                    protocol: 1,
                    execution: "one-shot".into(),
                    inputs,
                    outputs: BTreeMap::new(),
                    label: None,
                    description: None,
                    category: None,
                };
                (name.to_string(), interface)
            })
            .collect();
        Topology::new(&graph, &interfaces)
    }

    #[test]
    fn a_never_triggered_inner_head_does_not_block_the_outer_head() {
        // Nested loops whose heads have separate init/back ports (review finding 1).
        let head: Inputs = &[("init", false, false), ("back", false, false)];
        let body: Inputs = &[("x", true, false)];
        let t = topology(
            &[
                ("start", body),
                ("A", head),
                ("I", head),
                ("J", body),
                ("K", body),
            ],
            &[
                ("start.out", "A.init"),
                ("A.cont", "I.init"),
                ("I.cont", "J.x"),
                ("J.out", "I.back"),
                ("I.done", "K.x"),
                ("K.out", "A.back"),
            ],
        );
        let mut state = State::new(&t);
        state.deliver("start", "x", json!(1));
        assert!(state.enabled("start"));
        state.take("start");
        state.deliver("A", "init", json!(2));
        assert!(!state.live(Some("A")).contains("I"));
        assert!(state.enabled("A"));
    }

    #[test]
    fn sticky_values_are_kept_and_do_not_trigger() {
        let t = topology(
            &[
                ("src", &[]),
                ("B", &[("x", true, false), ("k", true, true)]),
            ],
            &[("src.k", "B.k"), ("src.x", "B.x")],
        );
        let mut state = State::new(&t);
        state.take("src");
        state.deliver("B", "k", json!(7));
        assert!(!state.enabled("B"), "a sticky value alone must not trigger");
        state.deliver("B", "x", json!(1));
        state.deliver("B", "x", json!(2));
        assert_eq!(
            state.take("B"),
            (
                1,
                BTreeMap::from([("k".into(), json!(7)), ("x".into(), json!(1))])
            )
        );
        state.deliver("B", "k", json!(8));
        assert_eq!(
            state.take("B"),
            (
                2,
                BTreeMap::from([("k".into(), json!(8)), ("x".into(), json!(2))])
            )
        );
        assert!(!state.enabled("B"));
    }

    #[test]
    fn a_source_fires_once_and_a_fed_node_only_when_triggered() {
        let t = topology(
            &[
                ("src", &[("v", false, false)]),
                ("B", &[("x", false, false)]),
            ],
            &[("src.out", "B.x")],
        );
        let mut state = State::new(&t);
        assert!(state.enabled("src"));
        assert!(!state.enabled("B"));
        state.take("src");
        assert!(!state.enabled("src"));
        assert!(
            state.live(None).is_empty(),
            "B is all-optional, but nothing can reach it"
        );
    }
}
