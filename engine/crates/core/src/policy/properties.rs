//! Generated cases for policy evaluation (ADR 0011). Regression evidence, not a
//! proof.
//!
//! A case starts from VMs, and a trigger built to cover exactly what they ask
//! for. [`Break`]s then spoil known places. The expected decision is the record
//! of those breaks, so nothing here compares a request with a policy the way
//! [`evaluate`] does.

use super::*;
use proptest::prelude::*;
use proptest::sample::{subsequence, Index};
use proptest::test_runner::{Config, RngSeed, TestRunner};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::cell::RefCell;

// Names that are prefixes of each other, so a loose match shows.
const ROLES: [&str; 5] = ["build", "build-2", "deploy", "read", "sign"];
const NETWORKS: [&str; 3] = ["forge", "forge-2", "wan"];
const SENDERS: [&str; 4] = ["@ann:example.org", "@Bob:example.org", "token", "token-1"];
const GRAPHS: [&str; 4] = ["deploy", "deploy-site", "Nightly", "agent-task"];

const KINDS: [(TriggerKind, &str); 3] = [
    (TriggerKind::Matrix, "matrix"),
    (TriggerKind::Webhook, "webhook"),
    (TriggerKind::Api, "api"),
];
const NUMBERS: [&str; 4] = ["vcpu", "memMiB", "diskMiB", "deadlineS"];
/// What a policy file may set as the limit of each of [`NUMBERS`] (ADR 0011).
const LIMIT: [(u32, u32); 4] = [(1, 32), (128, 65_536), (64, 262_144), (1, 86_400)];
/// What a spec may ask for (ADR 0010).
const DEMAND: [(u32, u32); 4] = [(1, 64), (1, 262_144), (0, 1_048_576), (1, 604_800)];

#[derive(Clone, Debug)]
struct Vm {
    roles: Vec<String>,
    network: String,
    demand: [u32; 4],
    arg: u8,
}

impl Vm {
    fn json(&self) -> Value {
        let mut spec = json!({
            "version": 1, "kind": "worker", "packages": [], "workspace": false,
            "entrypoint": {
                "path": format!("/nix/store/{}-agent/bin/agent", "a".repeat(32)),
                "args": [format!("\"{}\"\n", self.arg)],
            },
            "roles": self.roles, "network": self.network,
        });
        for (field, demand) in NUMBERS.iter().zip(self.demand) {
            spec[*field] = demand.into();
        }
        spec
    }

    /// The keys of a [`Value`] are sorted, so its text is the canonical JSON of
    /// ADR 0010.
    fn hash(&self) -> String {
        format!("sha256:{:x}", Sha256::digest(self.json().to_string()))
    }
}

/// A name that a comparison looser than equality would accept.
#[derive(Clone, Copy, Debug)]
enum Near {
    Case,
    Shorter,
    Longer,
}

impl Near {
    fn to(self, name: &str) -> String {
        match self {
            Near::Case if name.to_lowercase() != name => name.to_lowercase(),
            Near::Case => name.to_uppercase(),
            Near::Shorter => name[..name.len() - 1].into(),
            Near::Longer => format!("{name}x"),
        }
    }
}

/// One place where a covered request stops being covered.
#[derive(Clone, Debug)]
enum Break {
    TriggerName(Near),
    Kind,
    /// `None`: a sender of another trigger only.
    Sender(Option<Near>),
    /// `None`: a graph of another trigger only.
    Graph(Option<Near>),
    /// A role the trigger does not list, somewhere among the roles of a VM.
    /// When `defined`, the policy knows it and it allows the VM's network.
    Role {
        vm: Index,
        at: Index,
        defined: bool,
    },
    /// A network that every role of a VM lists, except one.
    Network {
        vm: Index,
        spared: Index,
    },
    /// A demand `by` over the limit.
    Number {
        vm: Index,
        field: usize,
        by: u32,
    },
    /// A ceiling `by` under the number of VMs, or 0.
    Count {
        by: u32,
    },
}

fn breaks() -> impl Strategy<Value = Vec<Break>> {
    let near = || prop_oneof![Just(Near::Case), Just(Near::Shorter), Just(Near::Longer)];
    let index = any::<Index>;
    let by = || prop_oneof![3 => Just(1), 1 => 1..5000u32];
    let one = prop_oneof![
        1 => near().prop_map(Break::TriggerName),
        1 => Just(Break::Kind),
        2 => prop::option::of(near()).prop_map(Break::Sender),
        2 => prop::option::of(near()).prop_map(Break::Graph),
        4 => (index(), index(), any::<bool>())
            .prop_map(|(vm, at, defined)| Break::Role { vm, at, defined }),
        3 => (index(), index()).prop_map(|(vm, spared)| Break::Network { vm, spared }),
        6 => (index(), 0..4usize, by()).prop_map(|(vm, field, by)| Break::Number { vm, field, by }),
        3 => by().prop_map(|by| Break::Count { by }),
    ];
    prop_oneof![
        2 => Just(vec![]),
        3 => prop::collection::vec(one.clone(), 1),
        1 => prop::collection::vec(one, 2..4),
    ]
}

/// The trigger the request names, before its limits are known.
#[derive(Clone, Debug)]
struct Listed {
    kind: usize,
    roles: Vec<&'static str>,
    senders: Vec<&'static str>,
    graphs: Vec<&'static str>,
}

/// What a request asks for, the policy that covers it, and what was broken.
#[derive(Clone, Debug)]
struct Setup {
    listed: Listed,
    kind: usize,
    trigger: String,
    sender: String,
    graph: String,
    /// The networks of every role the policy defines.
    roles: BTreeMap<String, BTreeSet<String>>,
    limits: [u32; 4],
    max_vms: u32,
    vms: Vec<Placed>,
    /// The first step of the evaluation order that was broken, of steps 1 to 3.
    identity: Option<Denial>,
}

/// A VM on a node, or on the graph itself, and what was broken about it.
#[derive(Clone, Debug)]
struct Placed {
    node: Option<String>,
    vm: Vm,
    unlisted: Vec<String>,
    cut: bool,
    over: BTreeSet<usize>,
}

/// A VM before the trigger's roles are known: the indexes choose among them,
/// and may choose one twice.
type VmDraft = (Vec<Index>, Option<&'static str>, [u32; 4], u8);

fn vm_draft() -> impl Strategy<Value = VmDraft> {
    let demand: [_; 4] = std::array::from_fn(|i| DEMAND[i].0..=LIMIT[i].1);
    let network = prop::option::of(prop::sample::select(&NETWORKS[..]));
    (
        prop::collection::vec(any::<Index>(), 0..4),
        network,
        demand,
        0..3u8,
    )
}

/// A request and a policy that allows it, with no room to spare where a slack
/// is 0.
fn covered() -> impl Strategy<Value = Setup> {
    let slack = || prop_oneof![2 => Just(0), 1 => Just(1), 1 => 2..5000u32];
    let listed = (
        0..KINDS.len(),
        subsequence(ROLES.to_vec(), 0..=ROLES.len()),
        subsequence(SENDERS.to_vec(), 1..=SENDERS.len()),
        subsequence(GRAPHS.to_vec(), 1..=GRAPHS.len()),
    )
        .prop_map(|(kind, roles, senders, graphs)| Listed {
            kind,
            roles,
            senders,
            graphs,
        });
    let networks = prop::collection::vec(subsequence(NETWORKS.to_vec(), 1..=3), ROLES.len());
    // Fewer drafts than places, so specs repeat. Place 0 is the graph's own.
    let drafts = prop::collection::vec(vm_draft(), 1..3);
    let places = prop::collection::vec(prop::option::weighted(0.7, any::<Index>()), 1..5);
    let slack = ([slack(), slack(), slack(), slack()], 0..3u32);
    let caller = any::<(Index, Index)>();
    (listed, networks, drafts, places, slack, caller).prop_map(
        |(listed, networks, drafts, places, (slack, spare_vms), (sender, graph))| {
            let mut roles: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
            for (role, networks) in ROLES.iter().zip(networks) {
                roles.insert(
                    role.to_string(),
                    networks.into_iter().map(String::from).collect(),
                );
            }
            let mut vms = Vec::new();
            for (i, place) in places.iter().enumerate() {
                let Some(place) = place else { continue };
                let (picks, network, demand, arg) = place.get(&drafts).clone();
                let mut vm = Vm {
                    roles: vec![],
                    network: "none".into(),
                    demand,
                    arg,
                };
                if !listed.roles.is_empty() {
                    vm.roles = picks
                        .iter()
                        .map(|p| p.get(&listed.roles).to_string())
                        .collect();
                }
                if let Some(network) = network.filter(|_| !vm.roles.is_empty()) {
                    vm.network = network.into();
                    for role in &vm.roles {
                        roles.get_mut(role).unwrap().insert(network.into());
                    }
                }
                vms.push(Placed {
                    node: (i > 0).then(|| format!("n{i}")),
                    vm,
                    unlisted: vec![],
                    cut: false,
                    over: BTreeSet::new(),
                });
            }
            let limits = std::array::from_fn(|i| {
                let most = vms.iter().map(|placed| placed.vm.demand[i]).max();
                (most.unwrap_or(0) + slack[i]).clamp(LIMIT[i].0, LIMIT[i].1)
            });
            Setup {
                kind: listed.kind,
                trigger: "main".into(),
                sender: sender.get(&listed.senders).to_string(),
                graph: graph.get(&listed.graphs).to_string(),
                roles,
                limits,
                max_vms: vms.len() as u32 + spare_vms,
                vms,
                identity: None,
                listed,
            }
        },
    )
}

impl Setup {
    fn deny(&mut self, denial: Denial) {
        if self
            .identity
            .as_ref()
            .is_none_or(|known| denial.step() < known.step())
        {
            self.identity = Some(denial);
        }
    }

    /// Applies one break and records it. Without VMs, there is nothing to break
    /// about them, and the request stays covered.
    fn spoil(&mut self, i: usize, one: Break) {
        let count = self.vms.len();
        match one {
            Break::TriggerName(near) => {
                self.trigger = near.to("main");
                self.deny(Denial::Trigger);
            }
            Break::Kind => {
                self.kind = (self.listed.kind + 1) % KINDS.len();
                self.deny(Denial::Trigger);
            }
            Break::Sender(near) => {
                let listed = self.listed.senders[0];
                self.sender = near.map_or("@other:example.org".into(), |near| near.to(listed));
                self.deny(Denial::Sender);
            }
            Break::Graph(near) => {
                let listed = self.listed.graphs[0];
                self.graph = near.map_or("other-graph".into(), |near| near.to(listed));
                self.deny(Denial::Graph);
            }
            _ if count == 0 => {}
            Break::Count { by } => self.max_vms = (count as u32).saturating_sub(by),
            Break::Role { vm, at, defined } => {
                let placed = &mut self.vms[vm.index(count)];
                let role = if defined {
                    let mut others = ROLES.iter().filter(|r| !self.listed.roles.contains(r));
                    let role = others.next().unwrap_or(&"rogue").to_string();
                    let networks = self.roles.entry(role.clone()).or_default();
                    networks.extend(NETWORKS.map(String::from));
                    role
                } else {
                    placed.cut |= placed.vm.network != "none";
                    format!("{}x", self.listed.roles.first().unwrap_or(&"ghost"))
                };
                let at = at.index(placed.vm.roles.len() + 1);
                placed.vm.roles.insert(at, role.clone());
                placed.unlisted.push(role);
            }
            Break::Network { vm, spared } => {
                let placed = &mut self.vms[vm.index(count)];
                placed.cut = true;
                placed.vm.network = format!("{}-cut-{i}", NETWORKS[0]);
                let mut carried: Vec<&String> = placed.vm.roles.iter().collect();
                carried.sort();
                carried.dedup();
                if !carried.is_empty() {
                    carried.remove(spared.index(carried.len()));
                }
                for role in carried {
                    if let Some(networks) = self.roles.get_mut(role) {
                        networks.insert(placed.vm.network.clone());
                    }
                }
            }
            Break::Number { vm, field, by } => {
                let placed = &mut self.vms[vm.index(count)];
                placed.vm.demand[field] = (self.limits[field] + by).min(DEMAND[field].1);
                placed.over.insert(field);
            }
        }
    }

    /// Steps 4 and 5, as recorded.
    fn excess(&self) -> Vec<Excess> {
        let mut out = Vec::new();
        for Placed {
            node,
            vm,
            unlisted,
            cut,
            over,
        } in &self.vms
        {
            let mut push = |field, asked: Value, limit: Value| {
                let node = node.clone();
                out.push(Excess {
                    field,
                    node,
                    asked,
                    limit,
                });
            };
            for role in unlisted {
                push("roles", role.clone().into(), Value::Null);
            }
            if *cut {
                push("network", vm.network.clone().into(), Value::Null);
            }
            for &i in over {
                push(NUMBERS[i], vm.demand[i].into(), self.limits[i].into());
            }
        }
        let count = self.vms.len() as u32;
        if self.max_vms < count {
            out.push(Excess {
                field: "maxVms",
                node: None,
                asked: count.into(),
                limit: self.max_vms.into(),
            });
        }
        out
    }

    fn document(&self) -> Value {
        let nodes = json!({"plain": {"package": "square"}});
        let mut document = json!({"version": 1, "nodes": nodes, "edges": []});
        for Placed { node, vm, .. } in &self.vms {
            match node {
                None => document["vm"] = vm.json(),
                Some(node) => {
                    document["nodes"][node] = json!({"package": "square", "vm": vm.json()});
                }
            }
        }
        document
    }

    /// The trigger `other` allows all that `main` does not, to nobody and for
    /// no graph that `main` lists.
    fn policy(&self) -> Value {
        let numbers = |numbers: [u32; 4], max_vms: u32| {
            let mut limits = json!({"maxVms": max_vms});
            for (field, limit) in NUMBERS.iter().zip(numbers) {
                limits[*field] = limit.into();
            }
            limits
        };
        let mut roles = json!({});
        for (role, networks) in &self.roles {
            roles[role] = json!({"networks": networks});
        }
        let kind = KINDS[self.listed.kind].1;
        json!({"version": 1, "roles": roles, "triggers": {
            "main": {
                "kind": kind,
                "senders": self.listed.senders,
                "graphs": self.listed.graphs,
                "roles": self.listed.roles,
                "limits": numbers(self.limits, self.max_vms),
            },
            "other": {
                "kind": kind,
                "senders": ["@other:example.org"],
                "graphs": ["other-graph"],
                "roles": self.roles.keys().collect::<Vec<_>>(),
                "limits": numbers(LIMIT.map(|(_, most)| most), 64),
            },
        }})
    }
}

#[derive(Clone)]
struct Case {
    setup: Setup,
    policy: Value,
    document: Value,
    /// The excesses of steps 4 and 5, whatever the identity.
    excess: Vec<Excess>,
    expected: Result<(), Denial>,
}

fn case() -> impl Strategy<Value = Case> {
    (covered(), breaks()).prop_map(|(mut setup, mut breaks)| {
        // Roles first: a network break has to see every role of its VM.
        breaks.sort_by_key(|one| !matches!(one, Break::Role { .. }));
        for (i, one) in breaks.into_iter().enumerate() {
            setup.spoil(i, one);
        }
        let excess = setup.excess();
        let expected = match &setup.identity {
            Some(denial) => Err(denial.clone()),
            None if excess.is_empty() => Ok(()),
            None => Err(Denial::Widen(excess.clone())),
        };
        Case {
            policy: setup.policy(),
            document: setup.document(),
            setup,
            excess,
            expected,
        }
    })
}

/// The failing input as JSON, to copy into an example test.
impl fmt::Debug for Case {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let Setup {
            kind,
            trigger,
            sender,
            graph,
            ..
        } = &self.setup;
        let request = (KINDS[*kind].1, trigger, sender, graph);
        writeln!(f, "\n  request: {request:?}\n  policy: {}", self.policy)?;
        writeln!(
            f,
            "  document: {}\n  expected: {:?}",
            self.document, self.expected
        )
    }
}

impl Case {
    fn decide(&self, policy: &Value, document: &Value) -> Result<Capability, Denial> {
        let request = RunRequest {
            kind: KINDS[self.setup.kind].0,
            trigger: &self.setup.trigger,
            sender: &self.setup.sender,
            graph: &self.setup.graph,
        };
        evaluate(&load(policy), &request, &parse(document))
    }

    fn vms(&self) -> impl Iterator<Item = &Vm> {
        self.setup.vms.iter().map(|placed| &placed.vm)
    }
}

/// Every generated or transformed policy must be valid.
fn load(policy: &Value) -> Policy {
    Policy::from_json(policy.to_string().as_bytes()).expect("a valid policy")
}

fn parse(document: &Value) -> Document {
    serde_json::from_value(document.clone()).expect("a valid document")
}

/// Runs TEST on generated cases: the same ones every time, unless the
/// environment picks others. A failure is shrunk and says how to replay it.
/// TEST names what a case covers, and each name in FLOORS must cover at least
/// that share of the cases, in percent.
fn check<T: fmt::Debug>(
    name: &str,
    strategy: impl Strategy<Value = T>,
    floors: &[(&str, usize)],
    test: impl Fn(&T) -> Result<Vec<&'static str>, TestCaseError>,
) {
    let mut config = Config {
        failure_persistence: None,
        ..Config::default()
    };
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = 2000;
    }
    if config.rng_seed == RngSeed::Random {
        config.rng_seed = RngSeed::Fixed(80);
    }
    let (cases, seed) = (config.cases, config.rng_seed);
    let covered = RefCell::new(BTreeMap::<&str, usize>::new());
    let result = TestRunner::new(config).run(&strategy, |value| {
        for what in test(&value)? {
            *covered.borrow_mut().entry(what).or_default() += 1;
        }
        Ok(())
    });
    if let Err(error) = result {
        panic!(
            "{error}\nreplay: PROPTEST_RNG_SEED={seed} PROPTEST_CASES={cases} \
             cargo test --manifest-path engine/Cargo.toml -p rhysis-core {name}"
        );
    }
    let covered = covered.into_inner();
    println!("{name}: {cases} cases, {covered:?}");
    // Too few cases say nothing about shares.
    for (what, percent) in floors.iter().filter(|_| cases >= 1000) {
        let seen = covered.get(what).copied().unwrap_or(0);
        assert!(
            seen * 100 >= percent * cases as usize,
            "{name}: only {seen} of {cases} cases cover {what}"
        );
    }
}

/// The order of the excesses is not part of the contract.
fn sorted<'a>(excess: impl IntoIterator<Item = &'a Excess>) -> Vec<String> {
    let mut lines: Vec<String> = excess.into_iter().map(|e| json!(e).to_string()).collect();
    lines.sort();
    lines
}

/// What a case is good for, so a generator that drifts fails instead of
/// passing on empty cases.
fn coverage(case: &Case) -> Vec<&'static str> {
    let vms = &case.setup.vms;
    let mut out = match &case.expected {
        Ok(()) if vms.is_empty() => vec!["allowed", "allowed, no VM"],
        Ok(()) if case.setup.max_vms > vms.len() as u32 => vec!["allowed", "allowed, spare VMs"],
        Ok(()) => vec!["allowed"],
        Err(Denial::Trigger) => vec!["trigger"],
        Err(Denial::Sender) => vec!["sender"],
        Err(Denial::Graph) => vec!["graph"],
        Err(Denial::Widen(excess)) => {
            let fields: BTreeSet<_> = excess.iter().map(|e| e.field).collect();
            fields.into_iter().collect()
        }
    };
    if case.setup.identity.is_some() && case.excess.is_empty() {
        out.push("identity only");
    }
    let hides = |placed: &Placed| {
        let first = placed.vm.roles.first();
        !placed.unlisted.is_empty() && first.is_some_and(|r| !placed.unlisted.contains(r))
    };
    if vms.iter().any(hides) {
        out.push("unlisted role after a listed one");
    }
    if case.vms().map(Vm::hash).collect::<BTreeSet<_>>().len() < vms.len() {
        out.push("a spec twice");
    }
    if vms.len() > 1 && vms[0].node.is_none() {
        out.push("graph and node VMs");
    }
    out
}

#[test]
fn decisions_match_what_was_broken() {
    let floors = [
        ("allowed", 30),
        ("allowed, no VM", 3),
        ("allowed, spare VMs", 10),
        ("trigger", 3),
        ("sender", 3),
        ("graph", 3),
        ("identity only", 5),
        ("roles", 5),
        ("unlisted role after a listed one", 3),
        ("network", 5),
        ("vcpu", 3),
        ("memMiB", 3),
        ("diskMiB", 3),
        ("deadlineS", 3),
        ("maxVms", 3),
        ("a spec twice", 20),
        ("graph and node VMs", 20),
    ];
    let name = "decisions_match_what_was_broken";
    check(name, case(), &floors, |case| {
        let decision = case.decide(&case.policy, &case.document);
        match &case.expected {
            Ok(()) => {
                let specs: BTreeSet<String> = case.vms().map(Vm::hash).collect();
                let roles: BTreeSet<&String> = case.vms().flat_map(|vm| &vm.roles).collect();
                // The whole value: nothing else is handed out.
                prop_assert_eq!(
                    decision.map(|capability| json!(capability)),
                    Ok(json!({"specs": specs, "roles": roles, "maxVms": case.setup.max_vms}))
                );
            }
            Err(Denial::Widen(expected)) => match &decision {
                Err(Denial::Widen(excess)) => prop_assert_eq!(sorted(excess), sorted(expected)),
                other => prop_assert!(false, "{other:?} instead of a widening"),
            },
            // No capability and no widening, even where registration is eligible.
            Err(identity) => prop_assert_eq!(decision, Err(identity.clone())),
        }

        let assessment = assess_registration(&load(&case.policy), &parse(&case.document));
        let networks = case.excess.iter().filter(|e| e.field == "network");
        prop_assert_eq!(sorted(&assessment.triggers["main"]), sorted(&case.excess));
        prop_assert_eq!(sorted(&assessment.reasons), sorted(networks));
        prop_assert!(assessment.eligible || !case.excess.is_empty());
        Ok(coverage(case))
    });
}

/// Fails if BEFORE denies what AFTER permits, where AFTER asks for more or
/// allows less. Where both allow, the run must not gain anything either.
fn never_gains(
    before: Result<Capability, Denial>,
    after: Result<Capability, Denial>,
) -> Result<Vec<&'static str>, TestCaseError> {
    Ok(vec![match (before, after) {
        (Err(_), Err(_)) => "still denied",
        (Ok(_), Err(_)) => "now denied",
        (Err(denial), Ok(_)) => {
            return Err(TestCaseError::fail(format!("{denial:?} became permission")))
        }
        (Ok(before), Ok(after)) => {
            prop_assert!(after.roles.is_subset(&before.roles));
            prop_assert!(after.max_vms <= before.max_vms);
            "still allowed"
        }
    }])
}

const MOVES: [(&str, usize); 3] = [
    ("still denied", 30),
    ("now denied", 5),
    ("still allowed", 5),
];

/// Cuts entries and ceilings in every part of a policy, keeping it valid. Each
/// set bit of CUT removes one entry.
fn tighten(policy: &Value, mut cut: u64, lower: [u32; 5]) -> Value {
    let mut policy = policy.clone();
    let mut keep = move || {
        cut = cut.rotate_right(1);
        cut >> 63 == 0
    };
    let mut shorten = |list: &mut Value, least: usize| {
        let list = list.as_array_mut().unwrap();
        let first = list.first().cloned();
        list.retain(|_| keep());
        if list.len() < least {
            list.extend(first);
        }
    };
    for (_, trigger) in policy["triggers"].as_object_mut().unwrap() {
        shorten(&mut trigger["senders"], 1);
        shorten(&mut trigger["graphs"], 1);
        shorten(&mut trigger["roles"], 0);
        let floors = LIMIT.map(|(least, _)| least).into_iter().chain([0]);
        for ((field, least), by) in NUMBERS.iter().chain(&["maxVms"]).zip(floors).zip(lower) {
            let limit = trigger["limits"][*field].as_u64().unwrap() as u32;
            trigger["limits"][*field] = limit.saturating_sub(by).max(least).into();
        }
    }
    for (_, role) in policy["roles"].as_object_mut().unwrap() {
        shorten(&mut role["networks"], 1);
    }
    policy
}

#[test]
fn a_tighter_policy_never_turns_a_denial_into_permission() {
    // Two masks, so that about a quarter of the entries go.
    let cut = (any::<u64>(), any::<u64>()).prop_map(|(a, b)| a & b);
    let by = || prop_oneof![4 => Just(0), 1 => Just(1), 1 => 1..100_000u32];
    let strategy = (case(), cut, [by(), by(), by(), by(), by()])
        .prop_map(|(case, cut, lower)| (tighten(&case.policy, cut, lower), case));
    let name = "a_tighter_policy_never_turns_a_denial_into_permission";
    check(name, strategy, &MOVES, |(tighter, case)| {
        never_gains(
            case.decide(&case.policy, &case.document),
            case.decide(tighter, &case.document),
        )
    });
}

#[test]
fn asking_for_more_never_turns_a_denial_into_permission() {
    let by = || prop_oneof![3 => Just(0), 1 => Just(1), 1 => 1..100_000u32];
    let raises = prop::collection::vec([by(), by(), by(), by()], 5);
    // One more VM like the last one is a higher demand too.
    let strategy = (case(), raises, any::<bool>()).prop_map(|(case, raises, one_more)| {
        let mut greedier = case.setup.clone();
        for (placed, raise) in greedier.vms.iter_mut().zip(raises) {
            for (i, by) in raise.into_iter().enumerate() {
                placed.vm.demand[i] = (placed.vm.demand[i] + by).min(DEMAND[i].1);
            }
        }
        if let Some(last) = greedier.vms.last().filter(|_| one_more).cloned() {
            let node = Some("one-more".into());
            greedier.vms.push(Placed { node, ..last });
        }
        (greedier.document(), case)
    });
    let name = "asking_for_more_never_turns_a_denial_into_permission";
    check(name, strategy, &MOVES, |(greedier, case)| {
        never_gains(
            case.decide(&case.policy, &case.document),
            case.decide(&case.policy, greedier),
        )
    });
}
