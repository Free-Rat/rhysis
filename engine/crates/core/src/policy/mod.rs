//! The server policy of ADR 0011 as pure data and functions: which senders may
//! start which graphs, and what the VM specs in those graphs may ask for.
//!
//! [`Policy::from_json`] loads and validates the file, naming the JSON path of
//! every bad field. With no file configured the policy is [`Policy::default`].

mod json;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use json::{Check, Json};

/// The only policy schema version this build understands.
pub const POLICY_VERSION: u32 = 1;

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

#[cfg(test)]
mod tests;
