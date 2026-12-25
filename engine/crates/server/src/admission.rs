//! The one decision whether a run may start, for every route that starts runs.
//! A launch needs an [`Admitted`], and only [`admit`] makes one.

use crate::{failure, ApiResult};
use axum::http::StatusCode;
use rhysis_core::Document;

/// A graph version that may run as host processes on this machine.
pub struct Admitted {
    graph: String,
}

impl Admitted {
    pub fn into_graph(self) -> String {
        self.graph
    }
}

/// Decides for a request from an unauthenticated route, once its document and
/// inputs are known to be valid. `graph` is the hash of `document`.
///
/// Such a request names no trigger, so a VM spec fails step 1 of ADR 0011
/// whatever the policy allows its triggers (authenticated ones: TODO #81).
pub fn admit(graph: String, document: &Document) -> ApiResult<Admitted> {
    let asking: Vec<_> = document
        .vm_specs()
        .map(|(node, _)| node.map_or("the graph".into(), |node| format!("node {node}")))
        .collect();
    if asking.is_empty() {
        return Ok(Admitted { graph });
    }
    let reason = format!(
        "a VM needs an authenticated trigger, and this route has none; asked for by {}",
        asking.join(", ")
    );
    // No run records the denial, so the log has to.
    eprintln!("policy-denied: graph {graph}: {reason}");
    Err(failure(StatusCode::FORBIDDEN, "policy-denied", reason))
}
