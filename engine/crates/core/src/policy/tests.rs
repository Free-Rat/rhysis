use super::*;
use serde_json::json;

/// The example policy of ADR 0011, as `builtins.toJSON` writes it.
fn example() -> Value {
    json!({
        "version": 1,
        "roles": {
            "majtek": {"networks": ["forgejo"]},
            "deployer": {"networks": ["forgejo", "internet"]}
        },
        "triggers": {
            "matrix-ops": {
                "kind": "matrix",
                "senders": ["@tomasz:matrix.example"],
                "graphs": ["agent-task", "deploy-site"],
                "roles": ["majtek"],
                "limits": {"vcpu": 4, "memMiB": 4096, "diskMiB": 20480, "deadlineS": 3600, "maxVms": 3}
            },
            "forgejo-push": {
                "kind": "webhook",
                "senders": ["forgejo-push"],
                "graphs": ["agent-task"],
                "roles": ["majtek"],
                "limits": {"vcpu": 2, "memMiB": 2048, "diskMiB": 10240, "deadlineS": 1800, "maxVms": 1}
            }
        }
    })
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
    let policy = load(&example()).unwrap();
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
fn empty_policy_loads_and_is_the_default() {
    let policy = load(&json!({"version": 1, "roles": {}, "triggers": {}})).unwrap();
    assert_eq!(policy, Policy::default());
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
fn rejects_a_missing_limit_field() {
    let v = mutated(|v| {
        v["triggers"]["matrix-ops"]["limits"]
            .as_object_mut()
            .unwrap()
            .remove("maxVms");
    });
    let errors = rejected_at(&v, "$.triggers.matrix-ops.limits");
    assert!(errors[0].message.contains("maxVms"), "{errors:?}");
}

#[test]
fn rejects_a_role_the_policy_does_not_define() {
    let v = mutated(|v| v["triggers"]["forgejo-push"]["roles"] = json!(["majtek", "ghost"]));
    let errors = rejected_at(&v, "$.triggers.forgejo-push.roles[1]");
    assert!(errors[0].message.contains("ghost"), "{errors:?}");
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

// Evaluation (ADR 0011 "Default deny and evaluation order").

/// The spec of the canonical-JSON vector in `vm.rs`; its hash is known.
fn spec() -> Value {
    json!({
        "version": 1, "kind": "worker",
        "entrypoint": {"path": "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-agent-1.0", "args": ["--fast", "a\"b"]},
        "packages": ["/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-git-2.4+x"],
        "vcpu": 2, "memMiB": 1024, "diskMiB": 4096, "deadlineS": 600,
        "network": "none", "roles": ["majtek"], "workspace": true
    })
}
const SPEC_HASH: &str = "sha256:4b0ca8ac7e69666c86afae5a28660a236cea9fd69d09c788da4dbb566847e985";

fn spec_with(mutate: impl FnOnce(&mut Value)) -> Value {
    let mut v = spec();
    mutate(&mut v);
    v
}

/// A document whose graph VM is `graph_vm` and whose nodes carry `nodes`.
fn document(graph_vm: Option<Value>, nodes: &[(&str, Option<Value>)]) -> Document {
    let mut doc = json!({"version": 1, "nodes": {}, "edges": []});
    if let Some(vm) = graph_vm {
        doc["vm"] = vm;
    }
    for (name, vm) in nodes {
        let mut node = json!({"package": "square"});
        if let Some(vm) = vm {
            node["vm"] = vm.clone();
        }
        doc["nodes"][*name] = node;
    }
    serde_json::from_value(doc).unwrap()
}

fn policy() -> Policy {
    load(&example()).unwrap()
}

fn ops<'a>() -> RunRequest<'a> {
    RunRequest {
        kind: TriggerKind::Matrix,
        trigger: "matrix-ops",
        sender: "@tomasz:matrix.example",
        graph: "deploy-site",
    }
}

fn widen(denial: Denial) -> Vec<Value> {
    match denial {
        Denial::Widen(excess) => excess
            .iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect(),
        other => panic!("denied at step {} instead of 4/5", other.step()),
    }
}

#[test]
fn step_1_unknown_trigger() {
    let request = RunRequest {
        trigger: "cron",
        ..ops()
    };
    let doc = document(None, &[("a", None)]);
    let denial = evaluate(&policy(), &request, &doc).unwrap_err();
    assert_eq!(denial, Denial::Trigger);
    assert_eq!(denial.step(), 1);
    assert_eq!(
        evaluate(&Policy::default(), &ops(), &doc).unwrap_err(),
        Denial::Trigger
    );
}

#[test]
fn step_1_a_trigger_of_another_kind_is_unknown() {
    // A webhook token named like the trigger's sender must not start a run
    // under a Matrix trigger: senders are only comparable within one kind.
    let request = RunRequest {
        kind: TriggerKind::Webhook,
        ..ops()
    };
    let doc = document(None, &[("a", None)]);
    assert_eq!(
        evaluate(&policy(), &request, &doc).unwrap_err(),
        Denial::Trigger
    );
}

#[test]
fn step_2_sender_not_listed_stops_before_the_graph() {
    let request = RunRequest {
        sender: "@mallory:matrix.example",
        graph: "unknown-graph",
        ..ops()
    };
    let denial = evaluate(&policy(), &request, &document(None, &[])).unwrap_err();
    assert_eq!((denial.step(), denial), (2, Denial::Sender));
}

#[test]
fn step_3_graph_not_listed_gets_no_widening() {
    let request = RunRequest {
        kind: TriggerKind::Webhook,
        trigger: "forgejo-push",
        sender: "forgejo-push",
        graph: "deploy-site",
    };
    let doc = document(
        None,
        &[("a", Some(spec_with(|s| s["memMiB"] = 60000.into())))],
    );
    let denial = evaluate(&policy(), &request, &doc).unwrap_err();
    assert_eq!((denial.step(), denial), (3, Denial::Graph));
}

#[test]
fn step_4_1_role_outside_the_trigger() {
    let doc = document(
        None,
        &[(
            "build",
            Some(spec_with(|s| s["roles"] = json!(["deployer"]))),
        )],
    );
    let excess = widen(evaluate(&policy(), &ops(), &doc).unwrap_err());
    assert_eq!(
        excess,
        [json!({"field": "roles", "node": "build", "asked": "deployer", "limit": null})]
    );
}

#[test]
fn step_4_2_network_outside_a_role() {
    let doc = document(
        None,
        &[(
            "build",
            Some(spec_with(|s| s["network"] = "internet".into())),
        )],
    );
    let excess = widen(evaluate(&policy(), &ops(), &doc).unwrap_err());
    assert_eq!(
        excess,
        [json!({"field": "network", "node": "build", "asked": "internet", "limit": null})]
    );
    let allowed = document(
        None,
        &[(
            "build",
            Some(spec_with(|s| s["network"] = "forgejo".into())),
        )],
    );
    assert!(evaluate(&policy(), &ops(), &allowed).is_ok());
}

/// The example policy, with `matrix-ops` also allowing `deployer`.
fn two_role_policy() -> Policy {
    load(&mutated(|p| {
        p["triggers"]["matrix-ops"]["roles"] = json!(["majtek", "deployer"])
    }))
    .unwrap()
}

#[test]
fn network_must_be_in_every_role_the_spec_carries() {
    let both = |roles: [&str; 2], network: &str| {
        let network = network.to_string();
        document(
            None,
            &[(
                "build",
                Some(spec_with(|s| {
                    s["roles"] = json!(roles);
                    s["network"] = network.into();
                })),
            )],
        )
    };
    // deployer lists internet, majtek does not; the order must not matter.
    for roles in [["majtek", "deployer"], ["deployer", "majtek"]] {
        let denial = evaluate(&two_role_policy(), &ops(), &both(roles, "internet")).unwrap_err();
        assert_eq!(
            widen(denial),
            [json!({"field": "network", "node": "build", "asked": "internet", "limit": null})]
        );
        assert!(evaluate(&two_role_policy(), &ops(), &both(roles, "forgejo")).is_ok());
    }
}

#[test]
fn network_none_is_always_allowed() {
    let no_roles = spec_with(|s| s["roles"] = json!([]));
    let doc = document(Some(no_roles), &[("a", Some(spec()))]);
    assert!(evaluate(&policy(), &ops(), &doc).is_ok());
    let mut policy = policy();
    policy.roles.get_mut("majtek").unwrap().networks = vec!["forgejo".into()];
    assert!(evaluate(&policy, &ops(), &document(None, &[("a", Some(spec()))])).is_ok());
}

#[test]
fn network_other_than_none_needs_a_role() {
    let doc = document(
        None,
        &[(
            "a",
            Some(spec_with(|s| {
                s["roles"] = json!([]);
                s["network"] = "forgejo".into();
            })),
        )],
    );
    let excess = widen(evaluate(&policy(), &ops(), &doc).unwrap_err());
    assert_eq!(excess[0]["field"], "network");
}

#[test]
fn step_4_3_limits_are_all_collected() {
    let big = spec_with(|s| {
        s["vcpu"] = 8.into();
        s["memMiB"] = 8192.into();
        s["diskMiB"] = 20481.into();
        s["deadlineS"] = 3601.into();
    });
    let doc = document(None, &[("build", Some(big))]);
    let excess = widen(evaluate(&policy(), &ops(), &doc).unwrap_err());
    assert_eq!(
        excess,
        [
            json!({"field": "vcpu", "node": "build", "asked": 8, "limit": 4}),
            json!({"field": "memMiB", "node": "build", "asked": 8192, "limit": 4096}),
            json!({"field": "diskMiB", "node": "build", "asked": 20481, "limit": 20480}),
            json!({"field": "deadlineS", "node": "build", "asked": 3601, "limit": 3600}),
        ]
    );
    let at_limit = spec_with(|s| {
        s["vcpu"] = 4.into();
        s["memMiB"] = 4096.into();
        s["diskMiB"] = 20480.into();
        s["deadlineS"] = 3600.into();
    });
    assert!(evaluate(
        &policy(),
        &ops(),
        &document(None, &[("build", Some(at_limit))])
    )
    .is_ok());
}

#[test]
fn step_5_counts_the_graph_vm_and_every_vm_node() {
    let request = RunRequest {
        kind: TriggerKind::Webhook,
        trigger: "forgejo-push",
        sender: "forgejo-push",
        graph: "agent-task",
    };
    let one = document(Some(spec()), &[("plain", None)]);
    assert!(evaluate(&policy(), &request, &one).is_ok());
    let two = document(Some(spec()), &[("a", Some(spec())), ("plain", None)]);
    let denial = evaluate(&policy(), &request, &two).unwrap_err();
    assert_eq!(denial.step(), 5);
    let excess = widen(denial);
    assert_eq!(
        excess,
        [json!({"field": "maxVms", "node": null, "asked": 2, "limit": 1})]
    );
}

#[test]
fn steps_4_and_5_collect_failures_across_specs() {
    let request = RunRequest {
        kind: TriggerKind::Webhook,
        trigger: "forgejo-push",
        sender: "forgejo-push",
        graph: "agent-task",
    };
    let doc = document(
        Some(spec_with(|s| s["vcpu"] = 3.into())),
        &[
            ("a", Some(spec_with(|s| s["roles"] = json!(["deployer"])))),
            ("b", Some(spec_with(|s| s["memMiB"] = 4096.into()))),
        ],
    );
    let denial = evaluate(&policy(), &request, &doc).unwrap_err();
    assert_eq!(denial.step(), 4);
    let excess = widen(denial);
    let summary: Vec<_> = excess
        .iter()
        .map(|e| (e["node"].clone(), e["field"].clone()))
        .collect();
    assert_eq!(
        summary,
        [
            (Value::Null, json!("vcpu")),
            (json!("a"), json!("roles")),
            (json!("b"), json!("memMiB")),
            (Value::Null, json!("maxVms")),
        ]
    );
}

#[test]
fn allow_returns_the_capability() {
    let other = spec_with(|s| s["roles"] = json!([]));
    let doc = document(
        Some(spec()),
        &[
            ("a", Some(spec())),
            ("b", Some(other.clone())),
            ("plain", None),
        ],
    );
    let capability = evaluate(&policy(), &ops(), &doc).unwrap();
    let other: VmSpec = serde_json::from_value(other).unwrap();
    assert_eq!(
        capability.specs,
        BTreeSet::from([SPEC_HASH.to_string(), other.hash()])
    );
    assert_eq!(capability.max_vms, 3);
    assert_eq!(capability.roles, BTreeSet::from(["majtek".to_string()]));
    let plain = evaluate(&policy(), &ops(), &document(None, &[("plain", None)])).unwrap();
    assert!(plain.specs.is_empty() && plain.roles.is_empty());
    // A role the trigger allows but no spec carries is not granted.
    let wider = evaluate(&two_role_policy(), &ops(), &doc).unwrap();
    assert_eq!(wider.roles, BTreeSet::from(["majtek".to_string()]));
}

// Registration (ADR 0011 "Registration and run start").

#[test]
fn registration_without_vm_is_runnable() {
    let doc = document(None, &[("a", None)]);
    for policy in [Policy::default(), policy()] {
        let registration = register(&policy, &doc);
        assert!(registration.runnable);
        assert!(registration.reasons.is_empty());
    }
}

#[test]
fn registration_marks_a_network_no_role_allows() {
    let doc = document(
        None,
        &[(
            "build",
            Some(spec_with(|s| s["network"] = "internet".into())),
        )],
    );
    let registration = register(&policy(), &doc);
    assert!(!registration.runnable);
    assert_eq!(
        serde_json::to_value(&registration.reasons).unwrap(),
        json!([{"field": "network", "node": "build", "asked": "internet", "limit": null}])
    );
    let deployer = spec_with(|s| {
        s["network"] = "internet".into();
        s["roles"] = json!(["deployer"]);
    });
    assert!(
        register(&policy(), &document(None, &[("b", Some(deployer.clone()))]))
            .reasons
            .is_empty()
    );
    let unknown_role = spec_with(|s| {
        s["network"] = "forgejo".into();
        s["roles"] = json!(["ghost"]);
    });
    assert!(
        !register(&policy(), &document(None, &[("b", Some(unknown_role))]))
            .reasons
            .is_empty()
    );
}

#[test]
fn registration_reports_each_trigger_and_is_runnable_if_one_passes() {
    let doc = document(
        None,
        &[("build", Some(spec_with(|s| s["memMiB"] = 4096.into())))],
    );
    let registration = register(&policy(), &doc);
    assert!(registration.runnable);
    assert!(registration.reasons.is_empty());
    assert!(registration.triggers["matrix-ops"].is_empty());
    assert_eq!(
        serde_json::to_value(&registration.triggers["forgejo-push"]).unwrap(),
        json!([{"field": "memMiB", "node": "build", "asked": 4096, "limit": 2048}])
    );
    let huge = document(
        None,
        &[("build", Some(spec_with(|s| s["memMiB"] = 8192.into())))],
    );
    assert!(!register(&policy(), &huge).runnable);
}

#[test]
fn registration_under_the_empty_policy_is_not_runnable_with_a_vm() {
    let registration = register(&Policy::default(), &document(Some(spec()), &[]));
    assert!(!registration.runnable);
    assert!(registration.triggers.is_empty());
}
