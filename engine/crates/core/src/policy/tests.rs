use super::*;
use serde_json::json;
use serde_json::Value;

/// The example of ADR 0011 as Nix writes it: `nix eval --json` of the policy
/// attribute set in the ADR.
const EXAMPLE: &str = include_str!("../../testdata/policy.json");

fn example() -> Value {
    serde_json::from_str(EXAMPLE).unwrap()
}

fn load(v: &Value) -> Result<Policy, Vec<PolicyError>> {
    Policy::from_json(v.to_string().as_bytes())
}

/// The policy fails to load, and one of its errors names `path`.
fn rejected_at(v: &Value, path: &str) -> Vec<PolicyError> {
    let errors = load(v).expect_err("policy loaded");
    assert!(
        errors.iter().any(|e| e.path == path),
        "no error at {path}: {errors:?}"
    );
    errors
}

fn mutated(mutate: impl FnOnce(&mut Value)) -> Value {
    let mut v = example();
    mutate(&mut v);
    v
}

#[test]
fn loads_the_adr_example() {
    let policy = Policy::from_json(EXAMPLE.as_bytes()).unwrap();
    assert_eq!(policy.version, 1);
    assert_eq!(policy.roles["deployer"].networks, ["forgejo", "internet"]);
    let ops = &policy.triggers["matrix-ops"];
    assert_eq!(ops.kind, TriggerKind::Matrix);
    assert_eq!(ops.senders, ["@tomasz:matrix.example"]);
    assert_eq!(ops.graphs, ["agent-task", "deploy-site"]);
    assert_eq!(ops.roles, ["majtek"]);
    assert_eq!(
        ops.limits,
        Limits {
            vcpu: 4,
            mem_mib: 4096,
            disk_mib: 20480,
            deadline_s: 3600,
            max_vms: 3
        }
    );
    assert_eq!(policy.triggers["forgejo-push"].kind, TriggerKind::Webhook);
}

#[test]
fn malformed_configuration_is_an_error_not_the_empty_policy() {
    for raw in ["", "null", "[]", "{\"version\": 1,", "{} {}"] {
        let errors = Policy::from_json(raw.as_bytes()).unwrap_err();
        assert_eq!(errors[0].path, "$", "{raw:?}: {errors:?}");
    }
    let errors = Policy::from_json(b"{}").unwrap_err();
    let paths: Vec<_> = errors.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(paths, ["$.version", "$.roles", "$.triggers"]);
}

#[test]
fn every_field_is_required_and_named_when_missing() {
    for (parent, fields) in [
        ("", &["version", "roles", "triggers"][..]),
        ("/roles/majtek", &["networks"]),
        (
            "/triggers/matrix-ops",
            &["kind", "senders", "graphs", "roles", "limits"],
        ),
        (
            "/triggers/matrix-ops/limits",
            &["vcpu", "memMiB", "diskMiB", "deadlineS", "maxVms"],
        ),
    ] {
        for field in fields {
            let v = mutated(|v| {
                let parent = v.pointer_mut(parent).unwrap().as_object_mut().unwrap();
                parent.remove(*field).unwrap();
            });
            let path = format!("${}.{field}", parent.replace('/', "."));
            // Exactly one error: a missing field causes no follow-up errors.
            assert_eq!(
                load(&v).unwrap_err(),
                [PolicyError {
                    path,
                    message: "missing required field".into()
                }]
            );
        }
    }
}

#[test]
fn rejects_unknown_fields() {
    rejected_at(&mutated(|v| v["extra"] = 1.into()), "$.extra");
    rejected_at(
        &mutated(|v| v["roles"]["majtek"]["subnet"] = 1.into()),
        "$.roles.majtek.subnet",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["limits"]["gpu"] = 1.into()),
        "$.triggers.matrix-ops.limits.gpu",
    );
}

#[test]
fn rejects_bad_names() {
    for (key, path) in [
        ("Deployer", "$.roles.Deployer"),
        ("the deployer", r#"$.roles["the deployer"]"#),
    ] {
        let v = mutated(|v| {
            let roles = v["roles"].as_object_mut().unwrap();
            let role = roles.remove("deployer").unwrap();
            roles.insert(key.into(), role);
        });
        let errors = rejected_at(&v, path);
        assert!(errors[0].message.contains("not a valid name"), "{errors:?}");
    }
    rejected_at(
        &mutated(|v| v["roles"]["majtek"]["networks"][0] = "the net".into()),
        "$.roles.majtek.networks[0]",
    );
    let v = mutated(|v| {
        let t = v["triggers"]["forgejo-push"].take();
        v["triggers"]["a".repeat(32)] = t;
    });
    rejected_at(&v, &format!("$.triggers.{}", "a".repeat(32)));
}

#[test]
fn rejects_out_of_range_limits() {
    let limit = |field: &str, value: i64| {
        mutated(|v| v["triggers"]["matrix-ops"]["limits"][field] = value.into())
    };
    for (field, low, high) in [
        ("vcpu", 0, 33),
        ("memMiB", 127, 65537),
        ("diskMiB", 63, 262145),
        ("deadlineS", 0, 86401),
        ("maxVms", -1, 65),
    ] {
        let path = format!("$.triggers.matrix-ops.limits.{field}");
        rejected_at(&limit(field, low), &path);
        rejected_at(&limit(field, high), &path);
        assert!(load(&limit(field, low + 1)).is_ok(), "{field} {}", low + 1);
        assert!(
            load(&limit(field, high - 1)).is_ok(),
            "{field} {}",
            high - 1
        );
    }
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["limits"]["vcpu"] = 2.0.into()),
        "$.triggers.matrix-ops.limits.vcpu",
    );
}

#[test]
fn rejects_a_role_the_policy_does_not_define() {
    let v = mutated(|v| v["triggers"]["forgejo-push"]["roles"] = json!(["majtek", "ghost"]));
    let errors = rejected_at(&v, "$.triggers.forgejo-push.roles[1]");
    assert!(errors[0].message.contains("ghost"), "{errors:?}");
}

#[test]
fn a_broken_role_is_not_also_reported_as_undefined() {
    let v = mutated(|v| v["roles"]["majtek"]["networks"] = json!([]));
    let errors = rejected_at(&v, "$.roles.majtek.networks");
    assert_eq!(errors.len(), 1, "{errors:?}");
    let errors = rejected_at(&mutated(|v| v["roles"] = json!([])), "$.roles");
    assert_eq!(errors.len(), 1, "{errors:?}");
}

#[test]
fn rejects_empty_senders_and_graphs() {
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["senders"] = json!([])),
        "$.triggers.matrix-ops.senders",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["graphs"] = json!([])),
        "$.triggers.matrix-ops.graphs",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["senders"] = json!([""])),
        "$.triggers.matrix-ops.senders[0]",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["graphs"] = json!([""])),
        "$.triggers.matrix-ops.graphs[0]",
    );
}

#[test]
fn rejects_list_lengths_outside_the_tables() {
    let names = |n: usize| Value::from((0..n).map(|i| format!("n{i}")).collect::<Vec<_>>());
    rejected_at(
        &mutated(|v| v["roles"]["majtek"]["networks"] = json!([])),
        "$.roles.majtek.networks",
    );
    rejected_at(
        &mutated(|v| v["roles"]["majtek"]["networks"] = names(17)),
        "$.roles.majtek.networks",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["senders"] = names(65)),
        "$.triggers.matrix-ops.senders",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["graphs"] = names(65)),
        "$.triggers.matrix-ops.graphs",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["senders"] = json!(["x".repeat(257)])),
        "$.triggers.matrix-ops.senders[0]",
    );
    assert!(load(&mutated(
        |v| v["triggers"]["matrix-ops"]["senders"] = json!(["é".repeat(256)])
    ))
    .is_ok());
    assert!(load(&mutated(
        |v| v["triggers"]["matrix-ops"]["roles"] = json!([])
    ))
    .is_ok());
}

#[test]
fn rejects_a_trigger_kind_outside_the_three() {
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["kind"] = "schedule".into()),
        "$.triggers.matrix-ops.kind",
    );
}

#[test]
fn rejects_duplicate_keys_instead_of_keeping_the_last() {
    let text = example()
        .to_string()
        .replacen(r#""vcpu":4"#, r#""vcpu":4,"vcpu":32"#, 1);
    let errors = Policy::from_json(text.as_bytes()).unwrap_err();
    assert_eq!(
        errors[0].path, "$.triggers.matrix-ops.limits.vcpu",
        "{errors:?}"
    );
    let text = example().to_string().replacen(
        r#""roles":{"#,
        r#""roles":{"deployer":{"networks":["none"]},"#,
        1,
    );
    let errors = Policy::from_json(text.as_bytes()).unwrap_err();
    assert_eq!(errors[0].path, "$.roles.deployer", "{errors:?}");
}

#[test]
fn rejects_other_versions_naming_the_supported_one() {
    let errors = rejected_at(&mutated(|v| v["version"] = 2.into()), "$.version");
    assert_eq!(errors.len(), 1);
    assert!(
        errors[0].message.contains("supports version 1"),
        "{errors:?}"
    );
}

#[test]
fn a_repeated_version_is_reported_with_the_unsupported_one() {
    let raw = br#"{"version": 2, "version": 1, "roles": {}, "triggers": {}}"#;
    let errors = Policy::from_json(raw).unwrap_err();
    assert_eq!(errors.len(), 2, "{errors:?}");
    assert!(errors.iter().all(|e| e.path == "$.version"), "{errors:?}");
    assert!(
        errors.iter().any(|e| e.message == "duplicate key"),
        "{errors:?}"
    );
    assert!(
        errors
            .iter()
            .any(|e| e.message.contains("supports version 1")),
        "{errors:?}"
    );
}

#[test]
fn rejects_shapes_other_than_objects_and_strings() {
    rejected_at(&json!([1, {}, {}]), "$");
    rejected_at(
        &mutated(|v| v["roles"]["majtek"] = json!([["forgejo"]])),
        "$.roles.majtek",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["kind"] = json!({"matrix": null})),
        "$.triggers.matrix-ops.kind",
    );
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["senders"] = json!([1])),
        "$.triggers.matrix-ops.senders[0]",
    );
    let errors = Policy::from_json(b"{\"version\": 1,").unwrap_err();
    assert_eq!(errors[0].path, "$");
}

#[test]
fn collects_every_error_with_its_path() {
    let v = mutated(|v| {
        v["extra"] = 1.into();
        v["triggers"]["matrix-ops"]["limits"]["vcpu"] = 0.into();
    });
    let errors = load(&v).unwrap_err();
    let paths: Vec<_> = errors.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(paths, ["$.extra", "$.triggers.matrix-ops.limits.vcpu"]);
    assert_eq!(
        errors[1].to_string(),
        "$.triggers.matrix-ops.limits.vcpu: 0 is out of range 1..=32"
    );
}
