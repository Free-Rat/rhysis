//! The VM spec of ADR 0010: the data a node (or the graph itself) declares
//! about the microVM it needs.
//!
//! The spec is plain data and strictly validated when it is deserialized:
//! unknown fields, malformed store paths or names, and out-of-range integers
//! are errors. The engine never looks at it; rhysis-server reads it for policy.
//! Its identity is [`VmSpec::hash`], the SHA-256 of its canonical JSON, written
//! `sha256:<hex>`.

use std::fmt;
use std::marker::PhantomData;

use serde::de::value::MapAccessDeserializer;
use serde::de::{Error as _, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

/// The only schema version understood today. Part of the spec hash.
pub const VM_SPEC_VERSION: u32 = 1;

// Fixed bounds of the schema. They only reject nonsense values; the policy
// file (ADR 0011) is the real envelope the server enforces, and a host can
// tighten it. The lower bound of every integer is 1, except `diskMiB`, where 0
// means no writable store layer in the guest (ADR 0010).
/// Most virtual CPUs a spec may ask for.
pub const MAX_VCPU: u32 = 64;
/// Most guest memory, MiB (256 GiB).
pub const MAX_MEM_MIB: u32 = 262_144;
/// Largest writable store layer, MiB (1 TiB).
pub const MAX_DISK_MIB: u32 = 1_048_576;
/// Longest wall-clock deadline, seconds (7 days).
pub const MAX_DEADLINE_S: u32 = 604_800;
/// Most entries in `entrypoint.args`.
pub const MAX_ARGS: usize = 64;
/// Longest single argument, bytes.
pub const MAX_ARG_BYTES: usize = 4096;
/// Most entries in `packages`.
pub const MAX_PACKAGES: usize = 256;
/// Most entries in `roles`.
pub const MAX_ROLES: usize = 16;

/// Transient or persistent VM. Only `worker` is implemented first.
/// Deserialized from the bare string only, not serde's tagged map form.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase", try_from = "String")]
pub enum VmKind {
    Worker,
    Service,
}

impl TryFrom<String> for VmKind {
    type Error = String;
    fn try_from(s: String) -> Result<Self, String> {
        match s.as_str() {
            "worker" => Ok(VmKind::Worker),
            "service" => Ok(VmKind::Service),
            _ => Err(format!("kind must be \"worker\" or \"service\", got {s:?}")),
        }
    }
}

impl VmKind {
    fn as_str(self) -> &'static str {
        match self {
            VmKind::Worker => "worker",
            VmKind::Service => "service",
        }
    }
}

/// Deserializes `T` from a JSON object only. Serde's derived struct impls
/// also take a positional array, a shape neither ADR 0010 nor graph documents define.
pub(crate) fn object<'de, D, T>(deserializer: D, expecting: &'static str) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct Object<T>(&'static str, PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Object<T> {
        type Value = T;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str(self.0)
        }
        fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<T, A::Error> {
            T::deserialize(MapAccessDeserializer::new(map))
        }
    }
    deserializer.deserialize_map(Object(expecting, PhantomData))
}

/// The executable and its argv. Args are never passed through a shell.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Entrypoint {
    pub path: String,
    pub args: Vec<String>,
}

impl<'de> Deserialize<'de> for Entrypoint {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Raw {
            path: String,
            args: Vec<String>,
        }
        let Raw { path, args } = object(deserializer, "an entrypoint object")?;
        Ok(Entrypoint { path, args })
    }
}

/// The VM spec. Construct it by deserializing (which validates; only a JSON
/// object is accepted) or call [`VmSpec::validate`] on a hand-built value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct VmSpec {
    pub version: u32,
    pub kind: VmKind,
    pub entrypoint: Entrypoint,
    pub packages: Vec<String>,
    pub vcpu: u32,
    #[serde(rename = "memMiB")]
    pub mem_mib: u32,
    #[serde(rename = "diskMiB")]
    pub disk_mib: u32,
    #[serde(rename = "deadlineS")]
    pub deadline_s: u32,
    pub network: String,
    pub roles: Vec<String>,
    pub workspace: bool,
}

/// Unvalidated mirror of [`VmSpec`], the target of deserialization.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawVmSpec {
    version: u32,
    kind: VmKind,
    entrypoint: Entrypoint,
    packages: Vec<String>,
    vcpu: u32,
    #[serde(rename = "memMiB")]
    mem_mib: u32,
    #[serde(rename = "diskMiB")]
    disk_mib: u32,
    #[serde(rename = "deadlineS")]
    deadline_s: u32,
    network: String,
    roles: Vec<String>,
    workspace: bool,
}

impl TryFrom<RawVmSpec> for VmSpec {
    type Error = String;
    fn try_from(raw: RawVmSpec) -> Result<Self, String> {
        let spec = VmSpec {
            version: raw.version,
            kind: raw.kind,
            entrypoint: raw.entrypoint,
            packages: raw.packages,
            vcpu: raw.vcpu,
            mem_mib: raw.mem_mib,
            disk_mib: raw.disk_mib,
            deadline_s: raw.deadline_s,
            network: raw.network,
            roles: raw.roles,
            workspace: raw.workspace,
        };
        spec.validate()?;
        Ok(spec)
    }
}

impl<'de> Deserialize<'de> for VmSpec {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw: RawVmSpec = object(deserializer, "a VM spec object")?;
        VmSpec::try_from(raw).map_err(D::Error::custom)
    }
}

/// `^/nix/store/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$`
pub fn is_store_path(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("/nix/store/") else {
        return false;
    };
    let b = rest.as_bytes();
    b.len() > 33
        && b[..32]
            .iter()
            .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
        && b[32] == b'-'
        && b[33..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || b"+._?=-".contains(c))
}

/// A store path or a path inside one:
/// `^/nix/store/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+(/[A-Za-z0-9+._?=-]+)*$`,
/// with no `.` or `..` segment.
pub fn is_entrypoint_path(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("/nix/store/") else {
        return false;
    };
    let (top, inner) = match rest.split_once('/') {
        Some((top, inner)) => (top, Some(inner)),
        None => (rest, None),
    };
    is_store_path(&format!("/nix/store/{top}"))
        && inner.is_none_or(|inner| {
            inner.split('/').all(|seg| {
                !seg.is_empty()
                    && seg != "."
                    && seg != ".."
                    && seg
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"+._?=-".contains(&c))
            })
        })
}

/// `^[a-z0-9][a-z0-9-]{0,30}$`
pub fn is_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 31
        && (b[0].is_ascii_digit() || b[0].is_ascii_lowercase())
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase() || *c == b'-')
}

fn bounded(field: &str, value: u32, min: u32, max: u32) -> Result<(), String> {
    if (min..=max).contains(&value) {
        Ok(())
    } else {
        Err(format!("vm.{field} is {value}; expected {min}..={max}"))
    }
}

impl VmSpec {
    pub fn validate(&self) -> Result<(), String> {
        if self.version != VM_SPEC_VERSION {
            return Err(format!(
                "unsupported vm spec version {}; expected {VM_SPEC_VERSION}",
                self.version
            ));
        }
        if !is_entrypoint_path(&self.entrypoint.path) {
            return Err(format!(
                "vm.entrypoint.path {:?} is not a store path or a path inside one",
                self.entrypoint.path
            ));
        }
        if self.entrypoint.args.len() > MAX_ARGS {
            return Err(format!(
                "vm.entrypoint.args has more than {MAX_ARGS} entries"
            ));
        }
        for arg in &self.entrypoint.args {
            if arg.len() > MAX_ARG_BYTES {
                return Err(format!(
                    "a vm.entrypoint.args entry is longer than {MAX_ARG_BYTES} bytes"
                ));
            }
            if arg.contains('\0') {
                return Err("a vm.entrypoint.args entry contains a NUL byte".into());
            }
        }
        if self.packages.len() > MAX_PACKAGES {
            return Err(format!("vm.packages has more than {MAX_PACKAGES} entries"));
        }
        if let Some(bad) = self.packages.iter().find(|p| !is_store_path(p)) {
            return Err(format!("vm.packages entry {bad:?} is not a store path"));
        }
        bounded("vcpu", self.vcpu, 1, MAX_VCPU)?;
        bounded("memMiB", self.mem_mib, 1, MAX_MEM_MIB)?;
        // 0: no writable store layer, the guest gets the read-only store only.
        bounded("diskMiB", self.disk_mib, 0, MAX_DISK_MIB)?;
        bounded("deadlineS", self.deadline_s, 1, MAX_DEADLINE_S)?;
        if !is_name(&self.network) {
            return Err(format!("vm.network {:?} is not a valid name", self.network));
        }
        if self.roles.len() > MAX_ROLES {
            return Err(format!("vm.roles has more than {MAX_ROLES} entries"));
        }
        if let Some(bad) = self.roles.iter().find(|r| !is_name(r)) {
            return Err(format!("vm.roles entry {bad:?} is not a valid name"));
        }
        Ok(())
    }

    /// Canonical JSON (RFC 8785): sorted keys, no whitespace, UTF-8, integers
    /// only. Array order is kept as given (it is meaningful for `args`).
    pub fn canonical_json(&self) -> String {
        fn list(items: &[String]) -> String {
            let parts: Vec<String> = items.iter().map(|s| quote(s)).collect();
            format!("[{}]", parts.join(","))
        }
        // Keys in code-unit order; all keys are ASCII, so byte order is the same.
        format!(
            concat!(
                r#"{{"deadlineS":{},"diskMiB":{},"entrypoint":{{"args":{},"path":{}}},"#,
                r#""kind":{},"memMiB":{},"network":{},"packages":{},"roles":{},"#,
                r#""vcpu":{},"version":{},"workspace":{}}}"#
            ),
            self.deadline_s,
            self.disk_mib,
            list(&self.entrypoint.args),
            quote(&self.entrypoint.path),
            quote(self.kind.as_str()),
            self.mem_mib,
            quote(&self.network),
            list(&self.packages),
            list(&self.roles),
            self.vcpu,
            self.version,
            self.workspace,
        )
    }

    /// `sha256:<lowercase hex>` of [`VmSpec::canonical_json`], the form used
    /// everywhere (documents, capabilities, logs, CLI). The same on every host.
    pub fn hash(&self) -> String {
        format!(
            "sha256:{:x}",
            Sha256::digest(self.canonical_json().as_bytes())
        )
    }
}

/// JSON string with the escapes RFC 8785 prescribes: `\" \\ \b \f \n \r \t`,
/// other control characters as lowercase `\u00xx`, everything else literal.
fn quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Document;

    const SH: &str = "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-agent-1.0";

    fn json() -> serde_json::Value {
        serde_json::json!({
            "version": 1, "kind": "worker",
            "entrypoint": {"path": SH, "args": ["--fast", "a\"b"]},
            "packages": ["/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-git-2.4+x"],
            "vcpu": 2, "memMiB": 1024, "diskMiB": 4096, "deadlineS": 600,
            "network": "none", "roles": ["majtek"], "workspace": true
        })
    }

    fn parse(v: serde_json::Value) -> Result<VmSpec, serde_json::Error> {
        serde_json::from_value(v)
    }

    #[test]
    fn canonical_json_vector() {
        let spec = parse(json()).unwrap();
        let expected = concat!(
            r#"{"deadlineS":600,"diskMiB":4096,"entrypoint":{"args":["--fast","a\"b"],"#,
            r#""path":"/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-agent-1.0"},"#,
            r#""kind":"worker","memMiB":1024,"network":"none","#,
            r#""packages":["/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-git-2.4+x"],"#,
            r#""roles":["majtek"],"vcpu":2,"version":1,"workspace":true}"#
        );
        assert_eq!(spec.canonical_json(), expected);
        // Computed independently: printf '%s' '<expected>' | sha256sum
        assert_eq!(
            spec.hash(),
            "sha256:4b0ca8ac7e69666c86afae5a28660a236cea9fd69d09c788da4dbb566847e985"
        );
    }

    #[test]
    fn hash_is_prefixed_lowercase_hex() {
        let h = parse(json()).unwrap().hash();
        let hex = h.strip_prefix("sha256:").expect("sha256: prefix");
        assert_eq!(hex.len(), 64);
        assert!(hex
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)));
    }

    #[test]
    fn disk_may_be_zero() {
        let mut v = json();
        v["diskMiB"] = 0.into();
        let spec = parse(v).unwrap();
        assert_eq!(spec.disk_mib, 0);
        assert!(spec.canonical_json().contains(r#""diskMiB":0,"#));
    }

    #[test]
    fn entrypoint_inside_a_store_path() {
        let mut v = json();
        v["entrypoint"]["path"] = format!("{SH}/bin/agent").into();
        let spec = parse(v).unwrap();
        assert!(spec.entrypoint.path.ends_with("-agent-1.0/bin/agent"));
        assert!(is_entrypoint_path(SH));
        assert!(is_entrypoint_path(&format!("{SH}/libexec/x/run-1.2+b")));
        assert!(is_entrypoint_path(&format!("{SH}/bin/.hidden")));
    }

    #[test]
    fn entrypoint_refuses_dot_segments_and_empty_segments() {
        for bad in [
            "/..",
            "/bin/../../etc/passwd",
            "/bin/..",
            "/./bin",
            "//bin",
            "/bin//x",
            "/",
            "/bin/",
            "/bin/a b",
        ] {
            assert!(!is_entrypoint_path(&format!("{SH}{bad}")), "accepted {bad}");
            let mut v = json();
            v["entrypoint"]["path"] = format!("{SH}{bad}").into();
            assert!(parse(v).is_err(), "parsed {bad}");
        }
        assert!(!is_entrypoint_path("/nix/store/../etc/passwd"));
        assert!(!is_entrypoint_path(
            "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-/bin/x"
        ));
        assert!(!is_entrypoint_path(
            "/nix/storex/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-a/bin/x"
        ));
    }

    #[test]
    fn packages_stay_top_level_store_paths() {
        let mut v = json();
        v["packages"] = serde_json::json!([format!("{SH}/bin/agent")]);
        assert!(parse(v).is_err());
    }

    #[test]
    fn hash_ignores_input_key_order_and_whitespace() {
        let a = parse(json()).unwrap();
        let text = serde_json::to_string_pretty(&a).unwrap();
        let b: VmSpec = serde_json::from_str(&text).unwrap();
        assert_eq!(a.hash(), b.hash());
        let mut c = a.clone();
        c.vcpu = 3;
        assert_ne!(a.hash(), c.hash());
    }

    #[test]
    fn escapes_follow_rfc8785() {
        assert_eq!(quote("a\u{1}\u{8}\n\u{7f}é/"), "\"a\\u0001\\b\\n\u{7f}é/\"");
    }

    #[test]
    fn round_trips() {
        let spec = parse(json()).unwrap();
        let back = parse(serde_json::to_value(&spec).unwrap()).unwrap();
        assert_eq!(spec, back);
        assert_eq!(serde_json::to_value(&spec).unwrap(), json());
    }

    fn rejects(mutate: impl FnOnce(&mut serde_json::Value)) {
        let mut v = json();
        mutate(&mut v);
        assert!(parse(v.clone()).is_err(), "accepted {v}");
    }

    #[test]
    fn rejects_bad_specs() {
        let path = |v: &mut serde_json::Value, p: &str| v["entrypoint"]["path"] = p.into();
        rejects(|v| v["extra"] = 1.into());
        rejects(|v| v["entrypoint"]["extra"] = 1.into());
        rejects(|v| {
            v.as_object_mut().unwrap().remove("workspace");
        });
        rejects(|v| v["version"] = 2.into());
        rejects(|v| v["kind"] = "daemon".into());
        rejects(|v| path(v, "/bin/sh"));
        rejects(|v| path(v, "/nix/store/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-x"));
        rejects(|v| path(v, "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-x"));
        rejects(|v| path(v, "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-"));
        rejects(|v| path(v, "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-x y"));
        rejects(|v| v["packages"] = serde_json::json!(["x"]));
        rejects(|v| v["vcpu"] = 0.into());
        rejects(|v| v["vcpu"] = (MAX_VCPU + 1).into());
        rejects(|v| v["memMiB"] = (MAX_MEM_MIB + 1).into());
        rejects(|v| v["diskMiB"] = (MAX_DISK_MIB + 1).into());
        rejects(|v| v["deadlineS"] = (MAX_DEADLINE_S + 1).into());
        rejects(|v| v["vcpu"] = 1.5.into());
        rejects(|v| v["vcpu"] = (-1).into());
        rejects(|v| v["network"] = "Net".into());
        rejects(|v| v["network"] = "".into());
        rejects(|v| v["network"] = "-a".into());
        rejects(|v| v["roles"] = serde_json::json!(["a".repeat(32)]));
        rejects(|v| v["entrypoint"]["args"] = serde_json::json!(["a\u{0}b"]));
    }

    #[test]
    fn accepts_upper_bounds() {
        let mut v = json();
        v["vcpu"] = MAX_VCPU.into();
        v["memMiB"] = MAX_MEM_MIB.into();
        v["diskMiB"] = MAX_DISK_MIB.into();
        v["deadlineS"] = MAX_DEADLINE_S.into();
        assert!(parse(v).is_ok());
    }

    #[test]
    fn name_boundaries() {
        assert!(is_name(&"a".repeat(31)));
        assert!(!is_name(&"a".repeat(32)));
        assert!(is_name("0a-b"));
    }

    #[test]
    fn document_without_vm_is_unchanged() {
        let text = r#"{"version":1,"nodes":{"a":{"package":"square"}},"edges":[]}"#;
        let doc: Document = serde_json::from_str(text).unwrap();
        assert!(doc.vm.is_none() && doc.nodes["a"].vm.is_none());
        assert_eq!(serde_json::to_string(&doc).unwrap(), text);
    }

    #[test]
    fn document_and_node_carry_vm() {
        let mut doc = serde_json::json!({
            "version": 1, "vm": json(),
            "nodes": {"a": {"package": "square", "vm": json()}}, "edges": []
        });
        let parsed: Document = serde_json::from_value(doc.clone()).unwrap();
        assert!(parsed.vm.is_some() && parsed.nodes["a"].vm.is_some());
        assert_eq!(serde_json::to_value(&parsed).unwrap(), doc);
        let plain: Document = serde_json::from_value(serde_json::json!({
            "version": 1, "nodes": {"a": {"package": "square"}}, "edges": []
        }))
        .unwrap();
        assert_ne!(crate::graph_hash(&parsed), crate::graph_hash(&plain));
        doc["nodes"]["a"]["vm"]["bogus"] = 1.into();
        assert!(serde_json::from_value::<Document>(doc).is_err());
    }

    // ADR 0010 defines only the object shapes; serde's derived positional and
    // externally tagged forms must not be accepted.
    /// `json()` as a positional array in field order, the shape serde's
    /// derived `Deserialize` would otherwise accept.
    fn positional() -> serde_json::Value {
        let fields = [
            "version",
            "kind",
            "entrypoint",
            "packages",
            "vcpu",
            "memMiB",
            "diskMiB",
            "deadlineS",
            "network",
            "roles",
            "workspace",
        ];
        let v = json();
        fields.iter().map(|f| v[f].clone()).collect()
    }

    #[test]
    fn rejects_spec_as_array() {
        let err = parse(positional()).unwrap_err();
        assert!(err.to_string().contains("VM spec"), "{err}");
    }

    #[test]
    fn rejects_entrypoint_as_array() {
        rejects(|v| v["entrypoint"] = serde_json::json!([SH, ["--fast"]]));
    }

    #[test]
    fn rejects_kind_as_tagged_map() {
        rejects(|v| v["kind"] = serde_json::json!({"worker": null}));
        rejects(|v| v["kind"] = serde_json::json!({"service": null}));
    }

    #[test]
    fn document_with_array_vm_fails_naming_the_vm_spec() {
        let node = serde_json::json!({
            "version": 1,
            "nodes": {"a": {"package": "square", "vm": positional()}}, "edges": []
        });
        let own = serde_json::json!({
            "version": 1, "vm": positional(),
            "nodes": {"a": {"package": "square"}}, "edges": []
        });
        for doc in [node, own] {
            let Err(err) = serde_json::from_str::<Document>(&doc.to_string()) else {
                panic!("accepted {doc}");
            };
            assert!(err.to_string().contains("VM spec"), "{err}");
        }
    }
}
