mod json;

use std::fmt;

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

mod tests;
