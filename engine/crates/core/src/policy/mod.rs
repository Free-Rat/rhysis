//! The server policy of ADR 0011 as pure data and functions: which senders may
//! start which graphs, and what the VM specs in those graphs may ask for.
//!
//! [`Policy::from_json`] loads and validates the file, naming the JSON path of
//! every bad field. With no file configured the policy is [`Policy::default`].
//! [`evaluate`] is the check at run start and the only source of a
//! [`Capability`]; [`assess_registration`] only reports.

pub(crate) mod json;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::Serialize;
use serde_json::Value;

use crate::vm::VmSpec;
use crate::Document;
use json::{Check, Json};

/// The only policy schema version this build understands.
pub const POLICY_VERSION: u32 = 1;
/// The network profile every spec may use, with or without roles.
pub const NETWORK_NONE: &str = "none";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Policy {
    pub version: u32,
    pub roles: BTreeMap<String, Role>,
    pub triggers: BTreeMap<String, Trigger>,
}

/// The empty policy, in force when no file is configured: every request that
/// names a trigger is denied.
impl Default for Policy {
    fn default() -> Self {
        Policy {
            version: POLICY_VERSION,
            roles: BTreeMap::new(),
            triggers: BTreeMap::new(),
        }
    }
}

/// What a VM with this role may reach.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Role {
    pub networks: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TriggerKind {
    Matrix,
    Webhook,
    Api,
}

/// A named way a run starts, and what it may do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trigger {
    pub kind: TriggerKind,
    pub senders: Vec<String>,
    pub graphs: Vec<String>,
    pub roles: Vec<String>,
    pub limits: Limits,
}

/// Ceilings for one run started by a trigger.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Limits {
    pub vcpu: u32,
    pub mem_mib: u32,
    pub disk_mib: u32,
    pub deadline_s: u32,
    /// All VMs of the run, the graph VM included.
    pub max_vms: u32,
}

/// One problem in a policy file, at a JSONPath such as
/// `$.triggers.matrix-ops.limits.vcpu`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyError {
    pub path: String,
    pub message: String,
}

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}: {}", self.path, self.message)
    }
}

// Bounds of the schema (ADR 0011 tables), as (min, max).
const NETWORKS: (usize, usize) = (1, 16);
const SENDERS: (usize, usize) = (1, 64);
const SENDER_CHARS: (usize, usize) = (1, 256);
const GRAPHS: (usize, usize) = (1, 64);
const TRIGGER_ROLES: (usize, usize) = (0, 16);
const VCPU: (u32, u32) = (1, 32);
const MEM_MIB: (u32, u32) = (128, 65_536);
const DISK_MIB: (u32, u32) = (64, 262_144);
const DEADLINE_S: (u32, u32) = (1, 86_400);
const MAX_VMS: (u32, u32) = (0, 64);

impl Policy {
    /// Parses and validates a policy file. Every error is collected, each
    /// naming the path of the bad field; a wrong `version` is reported alone
    /// (with a repeat of the key, if any), since the rest may follow another
    /// schema.
    pub fn from_json(bytes: &[u8]) -> Result<Policy, Vec<PolicyError>> {
        let root: Json = serde_json::from_slice(bytes).map_err(|e| {
            vec![PolicyError {
                path: "$".into(),
                message: format!("not valid JSON: {e}"),
            }]
        })?;
        let mut check = Check::default();
        let policy = policy(&mut check, &root, "$");
        match policy {
            Some(policy) if check.errors.is_empty() => Ok(policy),
            _ => Err(check.errors),
        }
    }
}

fn policy(c: &mut Check, v: &Json, path: &str) -> Option<Policy> {
    let fields = c.object(v, path, &["version", "roles", "triggers"])?;
    let version_path = json::field(path, "version");
    let version = fields
        .get("version")
        .and_then(|v| c.int(v, &version_path, None))?;
    if version != i128::from(POLICY_VERSION) {
        // Keep a repeated `version`: it decides which value was read.
        c.errors.retain(|e| e.path == version_path);
        c.errors.push(PolicyError {
            path: version_path,
            message: format!(
                "unsupported policy version {version}; this server supports version {POLICY_VERSION}"
            ),
        });
        return None;
    }
    // The names the file defines, valid or not, so one bad role is not also
    // reported as undefined by every trigger that uses it.
    let defined = fields.get("roles").and_then(|v| v.keys());
    let roles = fields
        .get("roles")
        .and_then(|v| c.map(v, &json::field(path, "roles"), role))
        .unwrap_or_default();
    let triggers = fields
        .get("triggers")
        .and_then(|v| {
            c.map(v, &json::field(path, "triggers"), |c, v, path| {
                trigger(c, v, path, defined.as_ref())
            })
        })
        .unwrap_or_default();
    Some(Policy {
        version: POLICY_VERSION,
        roles,
        triggers,
    })
}

fn role(c: &mut Check, v: &Json, path: &str) -> Option<Role> {
    let fields = c.object(v, path, &["networks"])?;
    let networks = c.names(
        fields.get("networks")?,
        &json::field(path, "networks"),
        NETWORKS,
    )?;
    Some(Role { networks })
}

/// `defined` is `None` when `$.roles` is missing or not an object. That is an
/// error of its own, so the file is refused without checking role names here.
fn trigger(
    c: &mut Check,
    v: &Json,
    path: &str,
    defined: Option<&BTreeSet<&str>>,
) -> Option<Trigger> {
    let fields = c.object(v, path, &["kind", "senders", "graphs", "roles", "limits"])?;
    let get = |name| fields.get(name).copied();
    let kind = get("kind").and_then(|v| {
        let path = json::field(path, "kind");
        match c.string(v, &path)? {
            "matrix" => Some(TriggerKind::Matrix),
            "webhook" => Some(TriggerKind::Webhook),
            "api" => Some(TriggerKind::Api),
            other => c.fail(
                &path,
                format!("kind must be \"matrix\", \"webhook\" or \"api\", got {other:?}"),
            ),
        }
    });
    let senders = get("senders")
        .and_then(|v| c.strings(v, &json::field(path, "senders"), SENDERS, SENDER_CHARS));
    // Ref names have no rule yet (ADR 0004); a blank entry is still refused.
    let graphs = get("graphs")
        .and_then(|v| c.strings(v, &json::field(path, "graphs"), GRAPHS, (1, usize::MAX)));
    let trigger_roles = get("roles").and_then(|v| {
        let path = json::field(path, "roles");
        let names = c.names(v, &path, TRIGGER_ROLES)?;
        for (i, name) in names.iter().enumerate() {
            if defined.is_some_and(|defined| !defined.contains(name.as_str())) {
                c.fail::<()>(
                    &json::index(&path, i),
                    format!("role {name:?} is not defined in $.roles"),
                );
            }
        }
        Some(names)
    });
    let limits = get("limits").and_then(|v| limits(c, v, &json::field(path, "limits")));
    Some(Trigger {
        kind: kind?,
        senders: senders?,
        graphs: graphs?,
        roles: trigger_roles?,
        limits: limits?,
    })
}

fn limits(c: &mut Check, v: &Json, path: &str) -> Option<Limits> {
    let fields = c.object(
        v,
        path,
        &["vcpu", "memMiB", "diskMiB", "deadlineS", "maxVms"],
    )?;
    let mut get = |name, range| {
        let v = fields.get(name)?;
        c.int(v, &json::field(path, name), Some(range))
            .map(|n| n as u32)
    };
    let vcpu = get("vcpu", VCPU);
    let mem_mib = get("memMiB", MEM_MIB);
    let disk_mib = get("diskMiB", DISK_MIB);
    let deadline_s = get("deadlineS", DEADLINE_S);
    let max_vms = get("maxVms", MAX_VMS);
    Some(Limits {
        vcpu: vcpu?,
        mem_mib: mem_mib?,
        disk_mib: disk_mib?,
        deadline_s: deadline_s?,
        max_vms: max_vms?,
    })
}

/// A run request as the server's front end identified it. Every field must
/// come from the server; evaluation cannot tell a caller's claim apart.
#[derive(Clone, Copy, Debug)]
pub struct RunRequest<'a> {
    /// Senders are Matrix user ids or token names by kind, so a trigger only
    /// matches a request from its own kind of front end.
    pub kind: TriggerKind,
    pub trigger: &'a str,
    pub sender: &'a str,
    /// The ref the server resolved to the document under evaluation.
    pub graph: &'a str,
}

/// What an allowed run may do. Holds no token; minting one is the caller's job.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Capability {
    /// `sha256:<hex>` hashes of the resolved version's specs.
    pub specs: BTreeSet<String>,
    /// The trigger's total ceiling, the graph VM included. It is not a count
    /// of children the graph VM may still spawn.
    #[serde(rename = "maxVms")]
    pub max_vms: u32,
    /// The roles the specs carry (a subset of the trigger's).
    pub roles: BTreeSet<String>,
}

/// Why a run request is denied, by evaluation step. Steps 1 to 3 stop at the
/// first failure and get no widening request; steps 4 and 5 collect every
/// failure of the version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Denial {
    /// Step 1: the policy has no such trigger of the request's kind.
    Trigger,
    /// Step 2: the sender is not in the trigger's `senders`.
    Sender,
    /// Step 3: the graph is not in the trigger's `graphs`.
    Graph,
    /// Steps 4 and 5: what the version asks beyond the trigger's envelope.
    Widen(Vec<Excess>),
}

impl Denial {
    /// The failing step; a widening is step 5 when only the VM count fails.
    pub fn step(&self) -> u8 {
        match self {
            Denial::Trigger => 1,
            Denial::Sender => 2,
            Denial::Graph => 3,
            Denial::Widen(excess) if excess.iter().all(|e| e.field == "maxVms") => 5,
            Denial::Widen(_) => 4,
        }
    }
}

/// One field a version asks beyond the policy, in the shape of a widening
/// request's `widen` entry. `node` is `None` for the graph's own VM and for
/// the VM count; `limit` is `null` for allowlists (`roles`, `network`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Excess {
    pub field: &'static str,
    pub node: Option<String>,
    pub asked: Value,
    pub limit: Value,
}

/// Step 4.2, which holds for every trigger: `none`, or a profile listed by
/// every role the spec carries. A spec without roles gets `none` only; a role
/// the policy does not define allows nothing.
fn network_allowed(policy: &Policy, spec: &VmSpec) -> bool {
    spec.network == NETWORK_NONE
        || (!spec.roles.is_empty()
            && spec.roles.iter().all(|role| {
                policy
                    .roles
                    .get(role)
                    .is_some_and(|r| r.networks.contains(&spec.network))
            }))
}

fn network_excess(node: Option<&str>, spec: &VmSpec) -> Excess {
    Excess {
        field: "network",
        node: node.map(str::to_string),
        asked: spec.network.clone().into(),
        limit: Value::Null,
    }
}

/// Steps 4 and 5 for one trigger; empty when the version fits.
fn excesses(policy: &Policy, trigger: &Trigger, document: &Document) -> Vec<Excess> {
    let mut out = Vec::new();
    let limits = &trigger.limits;
    let mut count = 0u32;
    for (node, spec) in document.vm_specs() {
        count += 1;
        let excess = |field, asked: Value, limit: Value| Excess {
            field,
            node: node.map(str::to_string),
            asked,
            limit,
        };
        for role in &spec.roles {
            if !trigger.roles.contains(role) {
                out.push(excess("roles", role.clone().into(), Value::Null));
            }
        }
        if !network_allowed(policy, spec) {
            out.push(network_excess(node, spec));
        }
        for (field, asked, limit) in [
            ("vcpu", spec.vcpu, limits.vcpu),
            ("memMiB", spec.mem_mib, limits.mem_mib),
            ("diskMiB", spec.disk_mib, limits.disk_mib),
            ("deadlineS", spec.deadline_s, limits.deadline_s),
        ] {
            if asked > limit {
                out.push(excess(field, asked.into(), limit.into()));
            }
        }
    }
    if count > limits.max_vms {
        out.push(Excess {
            field: "maxVms",
            node: None,
            asked: count.into(),
            limit: limits.max_vms.into(),
        });
    }
    out
}

/// The full check at run start (ADR 0011 steps 1 to 5), against the resolved
/// version's document. On allow, the capability for the run.
pub fn evaluate(
    policy: &Policy,
    request: &RunRequest,
    document: &Document,
) -> Result<Capability, Denial> {
    let trigger = policy
        .triggers
        .get(request.trigger)
        .filter(|trigger| trigger.kind == request.kind)
        .ok_or(Denial::Trigger)?;
    if !trigger.senders.iter().any(|s| s == request.sender) {
        return Err(Denial::Sender);
    }
    if !trigger.graphs.iter().any(|g| g == request.graph) {
        return Err(Denial::Graph);
    }
    let excess = excesses(policy, trigger, document);
    if !excess.is_empty() {
        return Err(Denial::Widen(excess));
    }
    Ok(Capability {
        specs: document.vm_specs().map(|(_, spec)| spec.hash()).collect(),
        max_vms: trigger.limits.max_vms,
        roles: document
            .vm_specs()
            .flat_map(|(_, spec)| spec.roles.iter().cloned())
            .collect(),
    })
}

/// Policy eligibility of a version at registration, for information only. It
/// says nothing about sender, ref or runners, and grants nothing.
#[derive(Clone, Debug, Serialize)]
pub struct RegistrationAssessment {
    /// False when `reasons` is not empty, or the version has a VM spec and no
    /// trigger's list in `triggers` is empty.
    pub eligible: bool,
    /// Failures that hold for every trigger: networks the spec's own roles do
    /// not allow.
    pub reasons: Vec<Excess>,
    /// Per trigger, what steps 4 and 5 would deny; empty means it would pass
    /// them. Steps 1 and 2 need a request; for step 3 see (TODO #50).
    pub triggers: BTreeMap<String, Vec<Excess>>,
}

pub fn assess_registration(policy: &Policy, document: &Document) -> RegistrationAssessment {
    let reasons: Vec<Excess> = document
        .vm_specs()
        .filter(|(_, spec)| !network_allowed(policy, spec))
        .map(|(node, spec)| network_excess(node, spec))
        .collect();
    let triggers: BTreeMap<String, Vec<Excess>> = policy
        .triggers
        .iter()
        .map(|(name, trigger)| (name.clone(), excesses(policy, trigger, document)))
        .collect();
    let has_vm = document.vm_specs().next().is_some();
    let eligible = reasons.is_empty() && (!has_vm || triggers.values().any(Vec::is_empty));
    RegistrationAssessment {
        eligible,
        reasons,
        triggers,
    }
}

#[cfg(test)]
mod properties;
#[cfg(test)]
mod tests;
