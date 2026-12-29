//! Runs an already realized program on an explicitly chosen runtime.
//!
//! The local runtime replaces this process with the program, so stdio, signals
//! and the exit status need no forwarding. It provides no isolation.
use std::ffi::{c_char, CString, OsString};
use std::fmt;
use std::io;
use std::os::unix::ffi::OsStringExt;
use std::path::Path;
use std::process::ExitCode;

const USAGE: &str = "usage: rhysis-shell run --runtime local -- /absolute/program [ARG...]";

struct LocalCommand {
    program: OsString,
    args: Vec<OsString>,
}

enum UsageError {
    ExpectedRun,
    MissingSeparator,
    UnsupportedOption(OsString),
    MissingRuntime,
    UnsupportedRuntime(OsString),
    MissingProgram,
    RelativeProgram(OsString),
}

impl fmt::Display for UsageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ExpectedRun => write!(f, "expected the run command"),
            Self::MissingSeparator => write!(f, "expected -- before the program"),
            Self::UnsupportedOption(option) => {
                write!(f, "unsupported or repeated option {option:?}")
            }
            Self::MissingRuntime => write!(f, "--runtime is required"),
            Self::UnsupportedRuntime(runtime) => {
                write!(
                    f,
                    "unsupported runtime {runtime:?}; only local is available"
                )
            }
            Self::MissingProgram => write!(f, "expected a program after --"),
            Self::RelativeProgram(program) => {
                write!(f, "program {program:?} is not an absolute path")
            }
        }
    }
}

fn parse(mut args: impl Iterator<Item = OsString>) -> Result<LocalCommand, UsageError> {
    if args.next().is_none_or(|command| command != "run") {
        return Err(UsageError::ExpectedRun);
    }
    let mut runtime = None;
    loop {
        let option = args.next().ok_or(UsageError::MissingSeparator)?;
        if option == "--" {
            break;
        }
        if option != "--runtime" || runtime.is_some() {
            return Err(UsageError::UnsupportedOption(option));
        }
        runtime = Some(args.next().ok_or(UsageError::MissingRuntime)?);
    }
    let runtime = runtime.ok_or(UsageError::MissingRuntime)?;
    if runtime != "local" {
        return Err(UsageError::UnsupportedRuntime(runtime));
    }
    let program = args.next().ok_or(UsageError::MissingProgram)?;
    if !Path::new(&program).is_absolute() {
        return Err(UsageError::RelativeProgram(program));
    }
    Ok(LocalCommand {
        program,
        args: args.collect(),
    })
}

/// Replaces this process. Returns only if the program could not be started.
///
/// `CommandExt::exec` uses execvp, which in glibc hands a file the kernel does
/// not recognize to /bin/sh. execv reports the error instead.
fn exec(command: LocalCommand) -> io::Error {
    let argv: Result<Vec<CString>, _> = std::iter::once(command.program)
        .chain(command.args)
        .map(|arg| CString::new(arg.into_vec()))
        .collect();
    let argv = match argv {
        Ok(argv) => argv,
        Err(error) => return error.into(),
    };
    let pointers: Vec<*const c_char> = argv
        .iter()
        .map(|arg| arg.as_ptr())
        .chain(std::iter::once(std::ptr::null()))
        .collect();
    // SAFETY: argv owns the NUL-terminated strings behind the null-terminated
    // pointer array, whose first entry is the program, and both outlive the
    // calls. This process has a single thread.
    unsafe {
        // The Rust runtime ignores SIGPIPE, and exec would pass that on.
        if libc::signal(libc::SIGPIPE, libc::SIG_DFL) == libc::SIG_ERR {
            return io::Error::last_os_error();
        }
        libc::execv(pointers[0], pointers.as_ptr());
    }
    io::Error::last_os_error()
}

fn main() -> ExitCode {
    let command = match parse(std::env::args_os().skip(1)) {
        Ok(command) => command,
        Err(error) => {
            eprintln!("[rhysis-shell] error: {error}\n{USAGE}");
            return ExitCode::from(120);
        }
    };
    let program = command.program.clone();
    let error = exec(command);
    eprintln!("[rhysis-shell] error: cannot execute {program:?}: {error}");
    // The convention of env(1): 127 for a missing program, 126 otherwise.
    ExitCode::from(if error.kind() == io::ErrorKind::NotFound {
        127
    } else {
        126
    })
}
