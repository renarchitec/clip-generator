use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::Path,
    time::{Duration, SystemTime},
};

pub const CACHE_DIRECTORY: &str = ".editor-source/cache";
pub const CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
pub const CACHE_CAP: usize = 64;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CacheMeta<'a> {
    pub(crate) url: &'a str,
    pub(crate) start_sec: f64,
    pub(crate) end_sec: f64,
    pub(crate) duration_sec: f64,
    pub(crate) reached_eof: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) workspace_scope: Option<&'a str>,
}

pub fn format_range_key(start: f64, end: f64) -> String {
    format!("{}:{}", round_sec(start), round_sec(end))
}

pub(crate) fn round_sec(sec: f64) -> f64 {
    (sec * 1000.).round() / 1000.
}

pub fn fingerprint(
    url: &str,
    start: f64,
    end: f64,
    secondary_clip_id: Option<&str>,
    workspace_scope: Option<&str>,
) -> String {
    let mut hash = Sha256::new()
        .chain_update(b"exact-cut\0")
        .chain_update(url.as_bytes())
        .chain_update([0])
        .chain_update(format_range_key(start, end).as_bytes())
        .chain_update([0])
        .chain_update(secondary_clip_id.unwrap_or_default().as_bytes());
    if let Some(scope) = workspace_scope {
        hash.update([0]);
        hash.update(scope.as_bytes());
    }
    format!("{:x}", hash.finalize())[..32].to_owned()
}

pub(crate) fn prune(root: &Path) -> io::Result<()> {
    let mut entries = Vec::new();
    for dir in fs::read_dir(root)?.flatten() {
        if !dir.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let name = dir.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(".seed-") {
            if dir
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|mtime| {
                    SystemTime::now()
                        .duration_since(mtime)
                        .is_ok_and(|age| age > CACHE_TTL)
                })
            {
                let _ = fs::remove_dir_all(dir.path());
            }
            continue;
        }
        if name.len() != 32 || !name.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            continue;
        }
        let path = dir.path();
        let mtime = fs::metadata(path.join("source.mp4"))
            .or_else(|_| dir.metadata())
            .and_then(|m| m.modified());
        if let Ok(mtime) = mtime {
            if SystemTime::now()
                .duration_since(mtime)
                .is_ok_and(|age| age > CACHE_TTL)
            {
                let _ = fs::remove_dir_all(path);
            } else {
                entries.push((mtime, path));
            }
        }
    }
    entries.sort_unstable();
    let mut excess = entries.len().saturating_sub(CACHE_CAP);
    for (_, path) in entries {
        if excess == 0 {
            break;
        }
        if fs::remove_dir_all(path).is_ok() {
            excess -= 1;
        }
    }
    Ok(())
}

pub(crate) fn readable(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prunes_expired_and_oldest_entries_at_sixty_four() {
        let root = tempfile::tempdir().unwrap();
        for i in 0..66 {
            let dir = root.path().join(format!("{i:032x}"));
            fs::create_dir(&dir).unwrap();
            let source = fs::File::create(dir.join("source.mp4")).unwrap();
            let age = if i == 65 {
                CACHE_TTL.as_secs() + 30
            } else {
                100 - i
            };
            source
                .set_modified(SystemTime::now() - Duration::from_secs(age))
                .unwrap();
        }
        prune(root.path()).unwrap();
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), CACHE_CAP);
        assert!(!root.path().join(format!("{:032x}", 0)).exists());
        assert!(!root.path().join(format!("{:032x}", 65)).exists());
    }
}
