//! The server's use of the ADR 0011 policy: loading the file, and telling
//! clients where a graph version stands. The rules are in `rhysis_core::policy`.

use rhysis_core::{
    policy::{assess_registration, RegistrationAssessment},
    Document, Policy,
};
use serde::Serialize;

/// Reads and validates a policy file. The error has one line per problem.
pub fn load(path: &str) -> Result<Policy, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    Policy::from_json(&bytes).map_err(|errors| {
        let lines: Vec<_> = errors.iter().map(|e| format!("{path}: {e}")).collect();
        lines.join("\n")
    })
}

/// `policy check FILE`: the validation of [`load`] without starting a server.
pub fn command(args: &[String]) -> Result<(), String> {
    match args {
        [check, file] if check == "check" => {
            load(file)?;
            println!("{file}: policy OK");
            Ok(())
        }
        _ => Err("usage: rhysis-server policy check FILE".into()),
    }
}

/// Prints a policy error as written and exits. Returned from `main`, its lines
/// would be quoted into one.
pub fn or_exit<T>(result: Result<T, String>) -> T {
    result.unwrap_or_else(|message| {
        eprintln!("{message}");
        std::process::exit(1)
    })
}

/// Where a valid graph version stands beyond its validity. Computed on every
/// request from the policy loaded at start and never stored. Information only:
/// each run request gets its own decision.
#[derive(Serialize)]
pub struct Readiness {
    pub policy: RegistrationAssessment,
    pub runners: Runners,
}

/// Whether the VMs a version asks for have been built.
#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Runners {
    /// The version asks for no VM.
    NotRequired,
    /// It does, and the server has no way yet to ask the host (TODO #81).
    Unknown,
}

pub fn readiness(policy: &Policy, document: &Document) -> Readiness {
    Readiness {
        policy: assess_registration(policy, document),
        runners: match document.vm_specs().next() {
            None => Runners::NotRequired,
            Some(_) => Runners::Unknown,
        },
    }
}
