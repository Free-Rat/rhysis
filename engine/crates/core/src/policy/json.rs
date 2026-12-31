//! A JSON tree that keeps repeated object keys (serde_json's `Value` keeps the
//! last one silently), and the checks that turn it into policy types while
//! collecting errors by path.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};

use super::PolicyError;
use crate::vm::is_name;

/// `Value` replaces an object that starts with this key by the JSON text in its
/// string, where a repeat would stay hidden.
const RAW_VALUE: &str = "$serde_json::private::RawValue";

pub(crate) enum Json {
    Null,
    Bool,
    Int(i128),
    Float,
    String(String),
    Array(Vec<Json>),
    /// Entries in document order, repeats included.
    Object(Vec<(String, Json)>),
}

impl Json {
    /// The keys of an object; `None` for any other value.
    pub fn keys(&self) -> Option<BTreeSet<&str>> {
        match self {
            Json::Object(entries) => Some(entries.iter().map(|(key, _)| key.as_str()).collect()),
            _ => None,
        }
    }

    /// The path of the first key that a parse into other types would lose, and
    /// what is wrong with it.
    pub fn refused_key(&self) -> Option<String> {
        match self {
            Json::Object(entries) => {
                let mut seen = BTreeSet::new();
                entries.iter().find_map(|(key, value)| {
                    let rest = if key == RAW_VALUE {
                        ": reserved key".into()
                    } else if !seen.insert(key) {
                        ": duplicate key".into()
                    } else {
                        value.refused_key()?
                    };
                    Some(field("", key) + &rest)
                })
            }
            Json::Array(items) => items
                .iter()
                .enumerate()
                .find_map(|(i, item)| Some(index("", i) + &item.refused_key()?)),
            _ => None,
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            Json::Null => "null",
            Json::Bool => "a boolean",
            Json::Int(_) => "an integer",
            Json::Float => "a non-integer number",
            Json::String(_) => "a string",
            Json::Array(_) => "an array",
            Json::Object(_) => "an object",
        }
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Tree;
        impl<'de> Visitor<'de> for Tree {
            type Value = Json;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_unit<E>(self) -> Result<Json, E> {
                Ok(Json::Null)
            }
            fn visit_bool<E>(self, _: bool) -> Result<Json, E> {
                Ok(Json::Bool)
            }
            fn visit_i64<E>(self, n: i64) -> Result<Json, E> {
                Ok(Json::Int(n.into()))
            }
            fn visit_u64<E>(self, n: u64) -> Result<Json, E> {
                Ok(Json::Int(n.into()))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Json, E> {
                Ok(Json::Float)
            }
            fn visit_str<E>(self, s: &str) -> Result<Json, E> {
                Ok(Json::String(s.into()))
            }
            fn visit_string<E>(self, s: String) -> Result<Json, E> {
                Ok(Json::String(s))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(Json::Array(items))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
                let mut entries = Vec::new();
                while let Some(entry) = map.next_entry()? {
                    entries.push(entry);
                }
                Ok(Json::Object(entries))
            }
        }
        deserializer.deserialize_any(Tree)
    }
}

/// `path.key`, or `path["key"]` when the key is not a plain word.
pub(super) fn field(path: &str, key: &str) -> String {
    let plain = !key.is_empty()
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_');
    if plain {
        format!("{path}.{key}")
    } else {
        format!("{path}[{}]", serde_json::Value::from(key))
    }
}

pub(super) fn index(path: &str, i: usize) -> String {
    format!("{path}[{i}]")
}

#[derive(Default)]
pub(super) struct Check {
    pub errors: Vec<PolicyError>,
}

impl Check {
    pub fn fail<T>(&mut self, path: &str, message: impl Into<String>) -> Option<T> {
        self.errors.push(PolicyError {
            path: path.into(),
            message: message.into(),
        });
        None
    }

    fn expected<T>(&mut self, path: &str, what: &str, v: &Json) -> Option<T> {
        self.fail(path, format!("expected {what}, got {}", v.kind()))
    }

    /// Object entries once each; a repeated key is an error at its path.
    fn entries<'a>(&mut self, v: &'a Json, path: &str) -> Option<Vec<(&'a str, &'a Json)>> {
        let Json::Object(entries) = v else {
            return self.expected(path, "an object", v);
        };
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for (key, value) in entries {
            if seen.insert(key) {
                out.push((key.as_str(), value));
            } else {
                self.fail::<()>(&field(path, key), "duplicate key");
            }
        }
        Some(out)
    }

    /// An object with exactly `fields`: unknown and missing ones are errors.
    /// Returns the fields present.
    pub fn object<'a>(
        &mut self,
        v: &'a Json,
        path: &str,
        fields: &[&'static str],
    ) -> Option<BTreeMap<&'static str, &'a Json>> {
        let entries = self.entries(v, path)?;
        let mut present = BTreeMap::new();
        for (key, value) in entries {
            match fields.iter().find(|f| **f == key) {
                Some(f) => {
                    present.insert(*f, value);
                }
                None => {
                    self.fail::<()>(&field(path, key), "unknown field");
                }
            }
        }
        for f in fields {
            if !present.contains_key(f) {
                self.fail::<()>(&field(path, f), "missing required field");
            }
        }
        Some(present)
    }

    /// An object from names to `T`, each value checked by `item`.
    pub fn map<T>(
        &mut self,
        v: &Json,
        path: &str,
        mut item: impl FnMut(&mut Check, &Json, &str) -> Option<T>,
    ) -> Option<BTreeMap<String, T>> {
        let mut out = BTreeMap::new();
        for (key, value) in self.entries(v, path)? {
            let path = field(path, key);
            if !is_name(key) {
                self.fail::<()>(&path, format!("{key:?} is not a valid name"));
                continue;
            }
            if let Some(value) = item(self, value, &path) {
                out.insert(key.to_string(), value);
            }
        }
        Some(out)
    }

    /// An integer, within `range` when given.
    pub fn int(&mut self, v: &Json, path: &str, range: Option<(u32, u32)>) -> Option<i128> {
        let Json::Int(n) = *v else {
            return self.expected(path, "an integer", v);
        };
        match range {
            Some((min, max)) if !(i128::from(min)..=i128::from(max)).contains(&n) => {
                self.fail(path, format!("{n} is out of range {min}..={max}"))
            }
            _ => Some(n),
        }
    }

    pub fn string<'a>(&mut self, v: &'a Json, path: &str) -> Option<&'a str> {
        match v {
            Json::String(s) => Some(s),
            _ => self.expected(path, "a string", v),
        }
    }

    fn list<'a>(
        &mut self,
        v: &'a Json,
        path: &str,
        (min, max): (usize, usize),
    ) -> Option<&'a [Json]> {
        let Json::Array(items) = v else {
            return self.expected(path, "an array", v);
        };
        if !(min..=max).contains(&items.len()) {
            return self.fail(
                path,
                format!("has {} entries; expected {min} to {max}", items.len()),
            );
        }
        Some(items)
    }

    /// A list of strings, each `chars` characters long.
    pub fn strings(
        &mut self,
        v: &Json,
        path: &str,
        len: (usize, usize),
        (min, max): (usize, usize),
    ) -> Option<Vec<String>> {
        let items = self.list(v, path, len)?;
        let mut out = Vec::new();
        let mut ok = true;
        for (i, item) in items.iter().enumerate() {
            let path = index(path, i);
            let Some(s) = self.string(item, &path) else {
                ok = false;
                continue;
            };
            let chars = s.chars().count();
            if (min..=max).contains(&chars) {
                out.push(s.to_string());
                continue;
            }
            ok = false;
            if chars == 0 {
                self.fail::<()>(&path, "must not be empty");
            } else {
                self.fail::<()>(
                    &path,
                    format!("is {chars} characters long; expected at most {max}"),
                );
            }
        }
        ok.then_some(out)
    }

    /// A list of names (`^[a-z0-9][a-z0-9-]{0,30}$`).
    pub fn names(&mut self, v: &Json, path: &str, len: (usize, usize)) -> Option<Vec<String>> {
        let items = self.list(v, path, len)?;
        let mut out = Vec::new();
        let mut ok = true;
        for (i, item) in items.iter().enumerate() {
            let path = index(path, i);
            match self.string(item, &path) {
                Some(s) if is_name(s) => out.push(s.to_string()),
                Some(s) => {
                    ok = false;
                    self.fail::<()>(&path, format!("{s:?} is not a valid name"));
                }
                None => ok = false,
            }
        }
        ok.then_some(out)
    }
}

#[cfg(test)]
mod tests {
    use crate::parse_json;
    use serde_json::Value;

    #[test]
    fn a_lost_key_is_named_by_its_path() {
        for (json, error) in [
            (r#"{"a": 1, "a": 1}"#, "$.a: duplicate key"),
            (r#"{"a": 1, "\u0061": 2}"#, "$.a: duplicate key"),
            (
                r#"{"nodes": {"a.b": 1, "c": 2, "a.b": 3}}"#,
                r#"$.nodes["a.b"]: duplicate key"#,
            ),
            (
                r#"[{"x": 1}, {"x": [{"y": 1, "y": 2}]}]"#,
                "$[1].x[0].y: duplicate key",
            ),
            (
                r#"{"x": {"$serde_json::private::RawValue": "{\"a\": 1, \"a\": 2}"}}"#,
                r#"$.x["$serde_json::private::RawValue"]: reserved key"#,
            ),
        ] {
            assert_eq!(parse_json::<Value>(json.as_bytes()).unwrap_err(), error);
        }
        let json = r#"[{"a": {"a": 1}}, {"a": 2}]"#;
        assert!(parse_json::<Value>(json.as_bytes()).is_ok());
    }

    #[test]
    fn malformed_json_fails_as_in_serde_json() {
        let nested = |depth| "[".repeat(depth) + &"]".repeat(depth);
        assert!(parse_json::<Value>(nested(127).as_bytes()).is_ok());
        for json in [&nested(128), "", "{} {}", "1e400", r#""\ud800""#, "[1,]"] {
            assert_eq!(
                parse_json::<Value>(json.as_bytes()).unwrap_err(),
                serde_json::from_str::<Value>(json).unwrap_err().to_string()
            );
        }
    }
}
