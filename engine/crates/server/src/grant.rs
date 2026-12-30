//! Ephemeral bearer grant for one trusted parent attempt.

use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions, Permissions};
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use subtle::ConstantTimeEq;
use uuid::Uuid;

/// Live grant: holds only the bearer's digest. Deliberately not `Debug` or `Clone`.
pub struct Grant {
    path: PathBuf,
    digest: [u8; 32],
}

impl Grant {
    /// Writes a fresh bearer (no trailing newline) to a new 0600 file in `runtime`.
    pub fn issue(runtime: &Path) -> io::Result<Self> {
        // Absolute path, so cleanup survives a later change of working directory.
        let path = runtime
            .canonicalize()?
            .join(format!("grant-{}", Uuid::new_v4().simple()));
        // Two v4 UUIDs: 244 random bits as 64 hex characters.
        let bearer = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let digest = Sha256::digest(bearer.as_bytes()).into();
        // create_new is O_EXCL: never reuses a file or follows a planted symlink.
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        // Own the file from here on, so any error below removes it via Drop.
        let grant = Self { path, digest };
        file.set_permissions(Permissions::from_mode(0o600))?;
        file.write_all(bearer.as_bytes())?;
        Ok(grant)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn accepts(&self, presented: &[u8]) -> bool {
        let presented: [u8; 32] = Sha256::digest(presented).into();
        self.digest.as_slice().ct_eq(presented.as_slice()).into()
    }
}

impl Drop for Grant {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issues_verifies_and_removes() {
        let dir = std::env::temp_dir().join(format!("grant-test-{}", Uuid::new_v4()));
        assert!(Grant::issue(&dir).is_err());
        fs::create_dir(&dir).unwrap();

        let grant = Grant::issue(&dir).unwrap();
        let other = Grant::issue(&dir).unwrap();
        let path = grant.path().to_path_buf();
        let bearer = fs::read(&path).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(bearer.len() == 64 && bearer.is_ascii());
        assert!(grant.accepts(&bearer));
        assert!(!other.accepts(&bearer));
        assert!(!grant.accepts(b"") && !grant.accepts(&bearer[..63]));

        drop(grant);
        assert!(!path.exists() && other.path().exists());
        drop(other);
        fs::remove_dir(&dir).unwrap(); // Succeeds only if nothing was left behind.
    }
}
