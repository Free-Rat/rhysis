use super::*;
use rhysis_core::graph_hash;
use serde_json::json;
use std::{env, fs, process};
use tempfile::tempdir;

fn fixture(dir: &Path, build: &str, kind: &str) -> Catalog {
    let schema = dir.join("schema.json");
    let interface = dir.join("interface.json");
    fs::write(
        &schema,
        json!({
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": kind
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        &interface,
        json!({
            "protocol": 1, "execution": "one-shot", "label": build,
            "inputs": {"value": {"schema": schema}}, "outputs": {}
        })
        .to_string(),
    )
    .unwrap();
    serde_json::from_value(json!({
        "example": {
            "hash": build, "executable": dir.join("bin/example"),
            "interface": interface, "schemas": [schema]
        }
    }))
    .unwrap()
}

fn graph() -> Document {
    serde_json::from_value(json!({
        "version": 1, "nodes": {"a": {"package": "example"}}, "edges": []
    }))
    .unwrap()
}

#[test]
fn same_graph_keeps_both_catalogs_and_bundles_after_collection() {
    let state = tempdir().unwrap();
    let path = state.path().join("history.db");
    let mut db = History::open(&path).unwrap();
    let files = tempdir().unwrap();
    let first = fixture(files.path(), "old", "integer");
    let id = db.import(&first).unwrap();
    assert_eq!(db.import(&first).unwrap(), id);
    db.bind("one", &id, &graph()).unwrap();
    files.close().unwrap();

    let files = tempdir().unwrap();
    let next = fixture(files.path(), "new", "string");
    let next_id = db.import(&next).unwrap();
    assert_ne!(id, next_id);
    db.bind("two", &next_id, &graph()).unwrap();
    assert!(matches!(
        db.bind("one", &next_id, &graph()),
        Err(Error::AlreadyBound(_))
    ));
    drop(db);
    files.close().unwrap();

    let db = History::open(&path).unwrap();
    assert!(db.binding("legacy").unwrap().is_none());
    for (run, catalog_id, build, kind) in [
        ("one", id, "old", "integer"),
        ("two", next_id, "new", "string"),
    ] {
        let binding = db.binding(run).unwrap().unwrap();
        assert_eq!(binding.catalog_id, catalog_id);
        let catalog = db.catalog(&catalog_id).unwrap();
        assert_eq!(catalog["example"].hash, build);
        let bundle = binding.bundle;
        assert_eq!(bundle.hash, graph_hash(&graph()));
        assert_eq!(bundle.hash, graph_hash(&bundle.graph));
        assert_eq!(bundle.nodes["a"].hash, build);
        let interface = &bundle.nodes["a"].interface;
        assert_eq!(interface.label.as_deref(), Some(build));
        assert_eq!(
            bundle.schemas[&interface.inputs["value"].schema]["type"],
            kind
        );
        assert!(bundle.events.is_none());
    }
}

#[test]
fn failed_resolution_leaves_no_evidence() {
    let state = tempdir().unwrap();
    let mut db = History::open(&state.path().join("history.db")).unwrap();
    assert!(matches!(
        db.bind("one", "missing", &graph()),
        Err(Error::UnknownCatalog(_))
    ));
    let id = db.import(&Catalog::new()).unwrap();
    assert!(matches!(
        db.bind("one", &id, &graph()),
        Err(Error::InvalidGraph(_))
    ));
    assert!(db.binding("one").unwrap().is_none());
}

#[test]
fn reject_unknown_formats_even_on_an_open_connection() {
    let state = tempdir().unwrap();
    let path = state.path().join("history.db");
    let mut db = History::open(&path).unwrap();
    let catalog = fixture(state.path(), "old", "integer");
    let id = db.import(&catalog).unwrap();
    let other = Connection::open(&path).unwrap();
    other
        .pragma_update(None, "user_version", VERSION + 1)
        .unwrap();
    assert!(matches!(db.import(&catalog), Err(Error::Format(..))));
    assert!(matches!(
        db.bind("one", &id, &graph()),
        Err(Error::Format(..))
    ));
    assert!(matches!(History::open(&path), Err(Error::Format(..))));
    assert_eq!(format(&other).unwrap(), (APPLICATION, VERSION + 1));
    other.pragma_update(None, "user_version", 0).unwrap();
    other.pragma_update(None, "application_id", 0).unwrap();
    assert!(matches!(History::open(&path), Err(Error::Format(0, 0))));
}

#[test]
fn interrupted_transaction_preserves_only_committed_rows() {
    const CHILD: &str = "RHYSIS_HISTORY_TEST_DB";
    if let Some(path) = env::var_os(CHILD) {
        let mut db = History::open(Path::new(&path)).unwrap();
        let tx = db.write().unwrap();
        tx.execute_batch(
            "INSERT INTO catalogs VALUES ('pending', x'7b7d');
             INSERT INTO bindings VALUES ('pending-run', 'pending', x'7b7d');",
        )
        .unwrap();
        tx.cache_flush().unwrap();
        // Exit with dirty pages on disk, without running rollback destructors.
        process::exit(42);
    }
    let state = tempdir().unwrap();
    let path = state.path().join("history.db");
    let mut db = History::open(&path).unwrap();
    let id = db.import(&Catalog::new()).unwrap();
    drop(db);
    let status = process::Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            "history::tests::interrupted_transaction_preserves_only_committed_rows",
        ])
        .env(CHILD, &path)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(42));
    let db = History::open(&path).unwrap();
    assert!(db.catalog(&id).unwrap().is_empty());
    assert!(matches!(
        db.catalog("pending"),
        Err(Error::UnknownCatalog(_))
    ));
    assert!(db.binding("pending-run").unwrap().is_none());
}

#[test]
fn import_uses_the_canonical_catalog_file_digest() {
    let state = tempdir().unwrap();
    let mut db = History::open(&state.path().join("history.db")).unwrap();
    let a = r#""a":{"executable":"/a","interface":"/i","schemas":[],"hash":"a"}"#;
    let b = r#""b":{"executable":"/b","interface":"/i","schemas":[],"hash":"b"}"#;
    let canonical = format!("{{{a},{b}}}");
    let expected = format!("{:x}", Sha256::digest(&canonical));
    for raw in [canonical, format!("{{ {b}, {a} }}")] {
        let catalog = serde_json::from_str(&raw).unwrap();
        assert_eq!(db.import(&catalog).unwrap(), expected);
    }
}

#[test]
fn reads_version_one_evidence() {
    let state = tempdir().unwrap();
    let db = History::open(&state.path().join("history.db")).unwrap();
    let catalog = br#"{"example":{"executable":"/x","interface":"/i","schemas":[],"hash":"old"}}"#;
    let bundle = br#"{
        "version":1,"graph":{"version":1,"nodes":{"a":{"package":"example"}},"edges":[]},
        "hash":"022e77f1385c2e4a379c6c8f3fbd100179073c9fa771883239f2d42b6a334976",
        "nodes":{"a":{"package":"example","hash":"old","interface":{
            "protocol":1,"execution":"one-shot","inputs":{},"outputs":{}
        }}},
        "schemas":{}
    }"#;
    let id = format!("{:x}", Sha256::digest(catalog));
    db.0.execute(
        "INSERT INTO catalogs VALUES (?1, ?2)",
        params![id, catalog.as_slice()],
    )
    .unwrap();
    db.0.execute(
        "INSERT INTO bindings VALUES ('one', ?1, ?2)",
        params![id, bundle.as_slice()],
    )
    .unwrap();
    let evidence = db.binding("one").unwrap().unwrap();
    assert_eq!(
        db.catalog(&evidence.catalog_id).unwrap()["example"].hash,
        "old"
    );
    assert_eq!(evidence.bundle.hash, graph_hash(&graph()));
    assert_eq!(evidence.bundle.nodes["a"].hash, "old");
}
