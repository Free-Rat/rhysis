use super::*;
use serde_json::json;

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
fn no_configuration_is_the_empty_policy_and_denies() {
    let written_empty = load(&json!({"version": 1, "roles": {}, "triggers": {}})).unwrap();
    assert_eq!(written_empty, Policy::default());
    for doc in [
        document(None, &[("a", None)]),
        document(Some(spec()), &[]),
        document(None, &[("a", Some(spec()))]),
    ] {
        assert_eq!(
            evaluate(&Policy::default(), &ops(), &doc),
            Err(Denial::Trigger)
        );
    }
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
fn list_lengths_are_accepted_exactly_within_the_tables() {
    for (list, least, most) in [
        ("/roles/majtek/networks", 1, 16),
        ("/triggers/matrix-ops/senders", 1, 64),
        ("/triggers/matrix-ops/graphs", 1, 64),
        ("/triggers/matrix-ops/roles", 0, 16),
    ] {
        let with = |n: usize| {
            mutated(|v| {
                let names: Vec<_> = (0..n).map(|i| format!("n{i}")).collect();
                // Defined as roles, so only the length can be wrong.
                for name in &names {
                    v["roles"][name] = json!({"networks": ["forgejo"]});
                }
                *v.pointer_mut(list).unwrap() = json!(names);
            })
        };
        for n in [least, most] {
            assert!(load(&with(n)).is_ok(), "{list}: {n}");
        }
        for n in least.checked_sub(1).into_iter().chain([most + 1]) {
            let errors = rejected_at(&with(n), &format!("${}", list.replace('/', ".")));
            assert_eq!(errors.len(), 1, "{list}: {n}: {errors:?}");
        }
    }
}

#[test]
fn sender_lengths_count_characters() {
    rejected_at(
        &mutated(|v| v["triggers"]["matrix-ops"]["senders"] = json!(["x".repeat(257)])),
        "$.triggers.matrix-ops.senders[0]",
    );
    assert!(load(&mutated(
        |v| v["triggers"]["matrix-ops"]["senders"] = json!(["é".repeat(256)])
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
    // Senders are only comparable within one kind: a webhook token named like
    // a trigger's sender must not start a run under a Matrix trigger.
    let kinds = [
        ("matrix", TriggerKind::Matrix),
        ("webhook", TriggerKind::Webhook),
        ("api", TriggerKind::Api),
    ];
    let doc = document(None, &[("a", None)]);
    for (name, configured) in kinds {
        let v = mutated(|v| v["triggers"]["matrix-ops"]["kind"] = name.into());
        let policy = load(&v).unwrap();
        for (_, kind) in kinds {
            let result = evaluate(&policy, &RunRequest { kind, ..ops() }, &doc);
            if kind == configured {
                assert!(result.is_ok(), "{kind:?}");
            } else {
                assert_eq!(result, Err(Denial::Trigger), "{kind:?} on {name}");
            }
        }
    }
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
    // No role in the example lists `none`.
    let no_roles = spec_with(|s| s["roles"] = json!([]));
    let doc = document(Some(no_roles), &[("a", Some(spec()))]);
    assert!(evaluate(&policy(), &ops(), &doc).is_ok());
}

#[test]
fn network_other_than_none_needs_a_role() {
    let spec = spec_with(|s| {
        s["roles"] = json!([]);
        s["network"] = "forgejo".into();
    });
    let expected = |node: Option<&str>| json!([{"field": "network", "node": node, "asked": "forgejo", "limit": null}]);
    for (doc, node) in [
        (document(Some(spec.clone()), &[]), None),
        (document(None, &[("a", Some(spec.clone()))]), Some("a")),
    ] {
        let excess = widen(evaluate(&policy(), &ops(), &doc).unwrap_err());
        assert_eq!(json!(excess), expected(node));
        let assessment = assess_registration(&policy(), &doc);
        assert!(!assessment.eligible);
        assert_eq!(json!(assessment.reasons), expected(node));
    }
}

#[test]
fn step_4_3_limits_are_all_collected() {
    let limits = [
        ("vcpu", 4),
        ("memMiB", 4096),
        ("diskMiB", 20480),
        ("deadlineS", 3600),
    ];
    let at_limit = spec_with(|s| {
        for (field, limit) in limits {
            s[field] = limit.into();
        }
    });
    let run = |spec: &Value| {
        let doc = document(None, &[("build", Some(spec.clone()))]);
        evaluate(&policy(), &ops(), &doc)
    };
    assert!(run(&at_limit).is_ok());

    let mut all_over = at_limit.clone();
    let mut expected = Vec::new();
    for (field, limit) in limits {
        let excess = json!({"field": field, "node": "build", "asked": limit + 1, "limit": limit});
        let mut one_over = at_limit.clone();
        one_over[field] = (limit + 1).into();
        assert_eq!(
            widen(run(&one_over).unwrap_err()),
            std::slice::from_ref(&excess)
        );
        all_over[field] = (limit + 1).into();
        expected.push(excess);
    }
    assert_eq!(widen(run(&all_over).unwrap_err()), expected);
}

#[test]
fn step_5_counts_the_graph_vm_once_and_every_vm_node() {
    let with_ceiling = |max: u32| {
        load(&mutated(|v| {
            v["triggers"]["matrix-ops"]["limits"]["maxVms"] = max.into()
        }))
        .unwrap()
    };
    // Every VM has the same spec: VMs are counted, not distinct hashes.
    let vm = || Some(spec());
    for (doc, count) in [
        (document(None, &[("plain", None)]), 0),
        (document(vm(), &[("plain", None)]), 1),
        (document(None, &[("a", vm()), ("plain", None)]), 1),
        (document(vm(), &[("a", vm()), ("b", vm()), ("c", None)]), 3),
    ] {
        let capability = evaluate(&with_ceiling(count), &ops(), &doc).unwrap();
        assert_eq!(capability.max_vms, count);
        if count > 0 {
            let denial = evaluate(&with_ceiling(count - 1), &ops(), &doc).unwrap_err();
            assert_eq!(denial.step(), 5);
            assert_eq!(
                widen(denial),
                [json!({"field": "maxVms", "node": null, "asked": count, "limit": count - 1})]
            );
        }
    }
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
    assert_eq!(
        widen(denial),
        [
            json!({"field": "vcpu", "node": null, "asked": 3, "limit": 2}),
            json!({"field": "roles", "node": "a", "asked": "deployer", "limit": null}),
            json!({"field": "memMiB", "node": "b", "asked": 4096, "limit": 2048}),
            json!({"field": "maxVms", "node": null, "asked": 3, "limit": 1}),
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
    let specs = BTreeSet::from([SPEC_HASH.to_string(), other.hash()]);
    assert_eq!(specs.len(), 2);
    // The whole value: nothing else is handed out.
    assert_eq!(
        serde_json::to_value(&capability).unwrap(),
        json!({"specs": specs, "maxVms": 3, "roles": ["majtek"]})
    );
    let plain = evaluate(&policy(), &ops(), &document(None, &[("plain", None)])).unwrap();
    assert!(plain.specs.is_empty() && plain.roles.is_empty());
    // A role the trigger allows but no spec carries is not granted.
    let wider = evaluate(&two_role_policy(), &ops(), &doc).unwrap();
    assert_eq!(wider.roles, BTreeSet::from(["majtek".to_string()]));
}

// Registration (ADR 0011 "Registration and run start").

#[test]
fn registration_without_vm_is_eligible() {
    let doc = document(None, &[("a", None)]);
    for policy in [Policy::default(), policy()] {
        let assessment = assess_registration(&policy, &doc);
        assert!(assessment.eligible);
        assert!(assessment.reasons.is_empty());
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
    let assessment = assess_registration(&policy(), &doc);
    assert!(!assessment.eligible);
    assert_eq!(
        serde_json::to_value(&assessment.reasons).unwrap(),
        json!([{"field": "network", "node": "build", "asked": "internet", "limit": null}])
    );
    let deployer = spec_with(|s| {
        s["network"] = "internet".into();
        s["roles"] = json!(["deployer"]);
    });
    assert!(
        assess_registration(&policy(), &document(None, &[("b", Some(deployer))]))
            .reasons
            .is_empty()
    );
    let unknown_role = spec_with(|s| {
        s["network"] = "forgejo".into();
        s["roles"] = json!(["ghost"]);
    });
    assert!(
        !assess_registration(&policy(), &document(None, &[("b", Some(unknown_role))]))
            .reasons
            .is_empty()
    );
}

#[test]
fn registration_reports_each_trigger_and_is_eligible_if_one_passes() {
    let doc = document(
        None,
        &[("build", Some(spec_with(|s| s["memMiB"] = 4096.into())))],
    );
    let assessment = assess_registration(&policy(), &doc);
    assert!(assessment.eligible);
    assert!(assessment.reasons.is_empty());
    assert!(assessment.triggers["matrix-ops"].is_empty());
    assert_eq!(
        serde_json::to_value(&assessment.triggers["forgejo-push"]).unwrap(),
        json!([{"field": "memMiB", "node": "build", "asked": 4096, "limit": 2048}])
    );
    let huge = document(
        None,
        &[("build", Some(spec_with(|s| s["memMiB"] = 8192.into())))],
    );
    assert!(!assess_registration(&policy(), &huge).eligible);
}

#[test]
fn registration_under_the_empty_policy_is_not_eligible_with_a_vm() {
    let assessment = assess_registration(&Policy::default(), &document(Some(spec()), &[]));
    assert!(!assessment.eligible);
    assert!(assessment.triggers.is_empty());
}

#[test]
fn an_eligible_registration_grants_nothing() {
    let doc = document(None, &[("build", Some(spec()))]);
    let assessment = assess_registration(&policy(), &doc);
    // No spec hash, role or ceiling to mistake for a capability.
    assert_eq!(
        serde_json::to_value(&assessment).unwrap(),
        json!({"eligible": true, "reasons": [], "triggers": {"forgejo-push": [], "matrix-ops": []}})
    );
    let stranger = RunRequest {
        sender: "@mallory:matrix.example",
        ..ops()
    };
    assert_eq!(evaluate(&policy(), &stranger, &doc), Err(Denial::Sender));
}
