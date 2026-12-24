//! Evidence for run inspection. A binding grants no permission to launch.
//! Supply only reviewed public Nix artifacts, including any VM arguments.
//! The graph is retained verbatim to preserve its hash. Runtime inputs, events
//! and policy have no place in this API.

use rhysis::validation;
use rhysis_core::{Bundle, Catalog, Document, ValidationError};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::path::Path;

const APPLICATION: i32 = i32::from_be_bytes(*b"RHYS");
// Covers both the SQL schema and the embedded Catalog and Bundle JSON.
const VERSION: i32 = 1;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("unsupported history format (application {0}, version {1})")]
    Format(i32, i32),
    #[error("catalog {0} has not been imported")]
    UnknownCatalog(String),
    #[error("run {0} already has a binding")]
    AlreadyBound(String),
    #[error("cannot freeze graph: {0:?}")]
    InvalidGraph(Vec<ValidationError>),
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

pub struct History(Connection);

pub struct Binding {
    pub catalog_id: String,
    /// Includes the graph version in `hash` (ADR 0004).
    pub bundle: Bundle,
}

impl History {
    /// Open a dedicated database. Only an empty file can be initialized.
    pub fn open(path: &Path) -> Result<Self, Error> {
        let mut db = Connection::open(path)?;
        db.pragma_update(None, "foreign_keys", true)?;
        // Include directory sync after deleting the rollback journal.
        db.pragma_update(None, "synchronous", "EXTRA")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if format(&tx)? == (0, 0) && !tx.prepare("SELECT 1 FROM sqlite_schema")?.exists([])? {
            tx.execute_batch(
                "CREATE TABLE catalogs (
                    id TEXT PRIMARY KEY,
                    document BLOB NOT NULL
                 ) STRICT;
                 CREATE TABLE bindings (
                    run_id TEXT PRIMARY KEY,
                    catalog_id TEXT NOT NULL REFERENCES catalogs(id),
                    bundle BLOB NOT NULL
                 ) STRICT;",
            )?;
            tx.pragma_update(None, "application_id", APPLICATION)?;
            tx.pragma_update(None, "user_version", VERSION)?;
        }
        check_format(&tx)?;
        tx.commit()?;
        Ok(Self(db))
    }

    fn write(&mut self) -> Result<Transaction<'_>, Error> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        check_format(&tx)?;
        Ok(tx)
    }

    /// Use the same digest as the engine's serialized catalog file.
    pub fn import(&mut self, catalog: &Catalog) -> Result<String, Error> {
        let bytes = serde_json::to_vec(catalog)?;
        let id = format!("{:x}", Sha256::digest(&bytes));
        let tx = self.write()?;
        tx.execute(
            "INSERT INTO catalogs VALUES (?1, ?2) ON CONFLICT(id) DO NOTHING",
            params![id, bytes],
        )?;
        tx.commit()?;
        Ok(id)
    }

    pub fn catalog(&self, id: &str) -> Result<Catalog, Error> {
        let bytes: Vec<u8> = self
            .0
            .query_row("SELECT document FROM catalogs WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()?
            .ok_or_else(|| Error::UnknownCatalog(id.into()))?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    /// Only for a newly allocated run ID. Never backfill legacy runs.
    /// Call before spawn while the Nix files are still available. Resolve from
    /// the named catalog so a caller cannot supply a mismatched bundle.
    pub fn bind(&mut self, run_id: &str, catalog_id: &str, graph: &Document) -> Result<(), Error> {
        let catalog = self.catalog(catalog_id)?;
        let checked = validation::check(graph, &catalog).map_err(Error::InvalidGraph)?;
        let bundle = validation::bundle(graph, &catalog, &checked)
            .map_err(|error| Error::InvalidGraph(vec![error]))?;
        let bytes = serde_json::to_vec(&bundle)?;
        let tx = self.write()?;
        if tx.execute(
            "INSERT INTO bindings VALUES (?1, ?2, ?3) ON CONFLICT(run_id) DO NOTHING",
            params![run_id, catalog_id, bytes],
        )? == 0
        {
            return Err(Error::AlreadyBound(run_id.into()));
        }
        tx.commit()?;
        Ok(())
    }

    /// None means unknown evidence, including for legacy runs.
    pub fn binding(&self, run_id: &str) -> Result<Option<Binding>, Error> {
        let row: Option<(String, Vec<u8>)> = self
            .0
            .query_row(
                "SELECT catalog_id, bundle FROM bindings WHERE run_id = ?1",
                [run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        row.map(|(catalog_id, bytes)| {
            Ok(Binding {
                catalog_id,
                bundle: serde_json::from_slice(&bytes)?,
            })
        })
        .transpose()
    }
}

fn format(db: &Connection) -> Result<(i32, i32), Error> {
    Ok((
        db.pragma_query_value(None, "application_id", |row| row.get(0))?,
        db.pragma_query_value(None, "user_version", |row| row.get(0))?,
    ))
}

fn check_format(db: &Connection) -> Result<(), Error> {
    match format(db)? {
        (APPLICATION, VERSION) => Ok(()),
        (app, version) => Err(Error::Format(app, version)),
    }
}

#[cfg(test)]
mod tests;
