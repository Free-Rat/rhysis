//! One single-threaded supervisor per run. It holds the server's writer lock
//! through cleanup, even when the server dies. The engine never gets this fd.
use std::{
    fs::{self, File},
    io,
    os::unix::process::{CommandExt, ExitStatusExt},
    path::{Path, PathBuf},
    process::{self, Command, ExitStatus, Stdio},
    thread,
    time::Duration,
};

const MODE: &str = "--supervise-run";
const POLL: Duration = Duration::from_millis(10);

pub fn prepare(lock: &File, dir: &Path, program: &str) -> io::Result<tokio::process::Command> {
    let mut cmd = tokio::process::Command::new(std::env::current_exe()?);
    cmd.arg(MODE)
        .arg(process::id().to_string())
        .arg(dir.join("stopped"))
        .arg(program)
        .stdin(lock.try_clone()?);
    Ok(cmd)
}

/// Flush the entries of a folder to disk.
pub fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

extern "C" fn keep_supervising(_: libc::c_int) {}

pub fn dispatch() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(MODE.as_ref()) {
        return Ok(());
    }
    let missing = || io::Error::other("missing supervisor argument");
    let server = args
        .next()
        .ok_or_else(missing)?
        .to_string_lossy()
        .parse::<libc::pid_t>()
        .map_err(io::Error::other)?;
    let stopped = PathBuf::from(args.next().ok_or_else(missing)?);
    let mut folders = stopped.ancestors().skip(1);
    let (Some(run), Some(runs), Some(root)) = (folders.next(), folders.next(), folders.next())
    else {
        return Err(io::Error::other("the run has no state folder"));
    };
    let mut program = Command::new(args.next().ok_or_else(missing)?);
    program.args(args).stdin(Stdio::null()).process_group(0);

    // Leave the launcher's group and keep supervising through a service-wide
    // stop. Caught dispositions reset on exec, so the engine still gets TERM.
    if unsafe { libc::setsid() } < 0 {
        return Err(io::Error::last_os_error());
    }
    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        if unsafe { libc::signal(signal, keep_supervising as *const () as libc::sighandler_t) }
            == libc::SIG_ERR
        {
            return Err(io::Error::last_os_error());
        }
    }
    // Children must remain waitable, including if our own caller ignored SIGCHLD.
    unsafe { libc::signal(libc::SIGCHLD, libc::SIG_DFL) };
    #[cfg(target_os = "linux")]
    {
        if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } < 0 {
            return Err(io::Error::last_os_error());
        }
        // Never signal PIDs from a different namespace.
        if fs::read_link("/proc/self")? != Path::new(&process::id().to_string()) {
            return Err(io::Error::other("need /proc for this PID namespace"));
        }
        fs::metadata("/proc/thread-self/children")?;
    }

    // The server renamed the run from the state root into the runs folder just
    // before this. No engine may have effects for a run a power loss can undo.
    sync_dir(runs)?;
    sync_dir(root)?;
    let alive = || server == unsafe { libc::getppid() };
    if !alive() {
        return Err(io::Error::other("server exited before launch"));
    }
    // A marker that cannot be checked counts as a cancellation.
    let marker = super::jobs::watched_marker(run)?;
    let cancelled = || {
        marker
            .as_ref()
            .is_some_and(|marker| super::jobs::requested(marker).unwrap_or(true))
    };
    if cancelled() {
        return Err(io::Error::other("job cancelled before launch"));
    }
    // A supervisor crash during execution leaves no proof. Do not recover
    // such a run just because its lock was released.
    fs::remove_file(&stopped)?;
    // The proof must not reappear after a power loss either. If that cannot be
    // ensured no engine starts, so the proof is true again and is restored.
    let spawned = sync_dir(run).and_then(|()| {
        program.spawn().map_err(|error| {
            io::Error::other(format!("cannot start {:?}: {error}", program.get_program()))
        })
    });
    let status = match spawned {
        Ok(mut child) => Ok(supervise(&mut child, || alive() && !cancelled())?),
        Err(error) => Err(error),
    };
    File::create_new(stopped)?;
    let status = status?;
    // Like a shell, report death by signal n as 128 + n.
    let code = status.code().or(status.signal().map(|n| 128 + n));
    process::exit(code.unwrap())
}

fn supervise(child: &mut process::Child, alive: impl Fn() -> bool) -> io::Result<ExitStatus> {
    let pid = child.id() as libc::pid_t;
    while alive() {
        // Leave the leader unreaped so its process group cannot be reused.
        let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as _,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        if unsafe { info.si_pid() } != 0 {
            break;
        }
        thread::sleep(POLL);
    }
    unsafe { libc::killpg(pid, libc::SIGKILL) };
    let status = child.wait()?;
    #[cfg(target_os = "linux")]
    reap_descendants()?;
    #[cfg(not(target_os = "linux"))]
    while unsafe { libc::killpg(pid, 0) } == 0 {
        thread::sleep(POLL);
    }
    Ok(status)
}

#[cfg(target_os = "linux")]
fn reap_descendants() -> io::Result<()> {
    loop {
        // Orphans, including children in new sessions, are adopted here.
        // Only ECHILD proves completion. The proc listing can miss children
        // during exits, so repeat after each round of kills and reaping.
        match unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) } {
            -1 => {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return if err.raw_os_error() == Some(libc::ECHILD) {
                    Ok(())
                } else {
                    Err(err)
                };
            }
            0 => {
                for id in fs::read_to_string("/proc/thread-self/children")?.split_whitespace() {
                    let pid = id.parse::<libc::pid_t>().map_err(io::Error::other)?;
                    // Single waiter: a listed child's PID stays reserved until waitpid.
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
                thread::sleep(POLL);
            }
            _ => {}
        }
    }
}
