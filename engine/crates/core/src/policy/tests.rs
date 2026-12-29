use super::json::{index, Check, Json};

#[test]
fn duplicate_and_missing_fields_are_reported_together() {
    let v: Json = serde_json::from_str(r#"{"n":1,"n":2,"a.b":3}"#).unwrap();
    assert_eq!(v.keys().unwrap().len(), 2);
    let mut c = Check::default();
    let fields = c.object(&v, "$", &["n", "s"]).unwrap();
    assert_eq!(c.int(fields["n"], "$.n", None), Some(1));
    let paths: Vec<_> = c.errors.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(paths, ["$.n", r#"$["a.b"]"#, "$.s"]);
}

#[test]
fn named_entries_and_array_items_keep_their_paths() {
    let v: Json = serde_json::from_str(r#"{"ok":["value",0],"BAD":[]}"#).unwrap();
    let mut c = Check::default();
    let values = c
        .map(&v, "$", |check, value, path| {
            let Json::Array(items) = value else {
                return None;
            };
            assert_eq!(check.string(&items[0], &index(path, 0)), Some("value"));
            check.int(&items[1], &index(path, 1), Some((1, 2)))
        })
        .unwrap();
    assert!(values.is_empty());
    assert_eq!(c.errors[0].path, "$.ok[1]");
    assert_eq!(c.errors[1].path, "$.BAD");
}
