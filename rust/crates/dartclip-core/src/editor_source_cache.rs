use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

pub const CACHE_DIRECTORY: &str = ".editor-source/cache";
pub const CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
pub const CACHE_CAP: usize = 64;
pub const EOF_TOLERANCE_SEC: f64 = 1.5;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CacheMeta<'a> {
    pub(crate) url: &'a str,
    pub(crate) start_sec: f64,
    pub(crate) end_sec: f64,
    pub(crate) key_start_sec: f64,
    pub(crate) key_end_sec: f64,
    pub(crate) duration_sec: f64,
    pub(crate) reached_eof: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) eof_verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) secondary_clip_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) workspace_scope: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) source_display_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) source_display_height: Option<u32>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) source_display_pre_encode: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCacheMeta {
    url: String,
    start_sec: f64,
    end_sec: f64,
    key_start_sec: Option<f64>,
    key_end_sec: Option<f64>,
    #[serde(default)]
    key_segments: Option<serde_json::Value>,
    #[serde(default)]
    proxy_segments: Option<serde_json::Value>,
    duration_sec: f64,
    #[serde(default)]
    reached_eof: bool,
    #[serde(default)]
    eof_verified: bool,
    secondary_clip_id: Option<String>,
    workspace_scope: Option<String>,
    #[serde(default)]
    source_display_width: Option<u32>,
    #[serde(default)]
    source_display_height: Option<u32>,
    #[serde(default)]
    source_display_pre_encode: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn effective_cached_bounds(
    dir_fingerprint: &str,
    url: &str,
    start_sec: f64,
    end_sec: f64,
    key_start_sec: Option<f64>,
    key_end_sec: Option<f64>,
    duration_sec: f64,
    reached_eof: bool,
    eof_verified: bool,
    secondary_clip_id: Option<&str>,
    workspace_scope: Option<&str>,
) -> Option<(f64, bool)> {
    if !start_sec.is_finite()
        || start_sec < 0.
        || !end_sec.is_finite()
        || end_sec <= start_sec
        || !duration_sec.is_finite()
        || duration_sec <= 0.
        || key_start_sec.is_some() != key_end_sec.is_some()
    {
        return None;
    }
    let key_start = key_start_sec.unwrap_or(start_sec);
    let key_end = key_end_sec.unwrap_or(end_sec);
    if !key_start.is_finite()
        || !key_end.is_finite()
        || key_start < 0.
        || key_end <= key_start
        || round_sec(start_sec) != round_sec(key_start)
        || end_sec > round_sec(key_end) + 0.002
    {
        return None;
    }
    let expected = fingerprint(
        url,
        key_start,
        key_end,
        secondary_clip_id.filter(|s| !s.is_empty()),
        workspace_scope,
    );
    let fp_matches = expected.eq_ignore_ascii_case(dir_fingerprint);
    if !fp_matches
        && (workspace_scope.is_some()
            || key_start_sec.is_some()
            || key_end_sec.is_some()
            || !reached_eof)
    {
        return None;
    }
    let short_unverified = !eof_verified
        && (!fp_matches
            || duration_sec + EOF_TOLERANCE_SEC < key_end - key_start
            || duration_sec + EOF_TOLERANCE_SEC < end_sec - start_sec);
    let effective_end = round_sec(end_sec.min(start_sec + duration_sec));
    if effective_end <= start_sec {
        return None;
    }
    let effective_eof = if short_unverified { false } else { reached_eof };
    Some((effective_end, effective_eof))
}

#[derive(Debug, Clone)]
pub struct VerifiedCacheEntry {
    pub fingerprint: String,
    pub path: PathBuf,
    pub start_sec: f64,
    pub end_sec: f64,
    pub duration_sec: f64,
    pub reached_eof: bool,
    pub source_display_width: Option<u32>,
    pub source_display_height: Option<u32>,
    pub source_display_pre_encode: bool,
}

pub fn find_verified_entries(
    clips_root: &Path,
    url: &str,
    secondary_clip_id: Option<&str>,
    workspace_scope: Option<&str>,
) -> Vec<VerifiedCacheEntry> {
    let cache = clips_root.join(CACHE_DIRECTORY);
    if !cache
        .symlink_metadata()
        .is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
    {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(&cache) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for dir in entries.flatten() {
        let Ok(kind) = dir.file_type() else {
            continue;
        };
        if !kind.is_dir() || kind.is_symlink() {
            continue;
        }
        let name = dir.file_name();
        let name = name.to_string_lossy();
        if name.len() != 32 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let entry_dir = dir.path();
        let source_path = entry_dir.join("source.mp4");
        let meta_path = entry_dir.join("meta.json");
        let Ok(source_meta) = source_path.symlink_metadata() else {
            continue;
        };
        if !source_meta.is_file() || source_meta.file_type().is_symlink() || source_meta.len() == 0
        {
            continue;
        }
        if source_meta
            .modified()
            .ok()
            .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
            .is_some_and(|age| age > CACHE_TTL)
        {
            continue;
        }
        let Ok(meta_stat) = meta_path.symlink_metadata() else {
            continue;
        };
        if !meta_stat.is_file() || meta_stat.file_type().is_symlink() || meta_stat.len() > 65_536 {
            continue;
        }
        let Ok(bytes) = fs::read(&meta_path) else {
            continue;
        };
        let Ok(meta) = serde_json::from_slice::<StoredCacheMeta>(&bytes) else {
            continue;
        };
        if meta.key_segments.is_some()
            || meta.proxy_segments.is_some()
            || meta.url != url
            || meta.secondary_clip_id.as_deref().filter(|s| !s.is_empty())
                != secondary_clip_id.filter(|s| !s.is_empty())
            || meta.workspace_scope.as_deref() != workspace_scope
        {
            continue;
        }
        let Some((effective_end, effective_eof)) = effective_cached_bounds(
            &name,
            &meta.url,
            meta.start_sec,
            meta.end_sec,
            meta.key_start_sec,
            meta.key_end_sec,
            meta.duration_sec,
            meta.reached_eof,
            meta.eof_verified,
            secondary_clip_id,
            workspace_scope,
        ) else {
            continue;
        };
        out.push(VerifiedCacheEntry {
            fingerprint: name.to_ascii_lowercase(),
            path: source_path,
            start_sec: meta.start_sec,
            end_sec: meta.start_sec + meta.duration_sec.min(effective_end - meta.start_sec + 0.5),
            duration_sec: meta.duration_sec,
            reached_eof: effective_eof,
            source_display_width: meta
                .source_display_pre_encode
                .then_some(meta.source_display_width)
                .flatten(),
            source_display_height: meta
                .source_display_pre_encode
                .then_some(meta.source_display_height)
                .flatten(),
            source_display_pre_encode: meta.source_display_pre_encode
                && meta.source_display_width.is_some()
                && meta.source_display_height.is_some(),
        });
    }
    out.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec));
    out
}

pub fn format_range_key(start: f64, end: f64) -> String {
    format!("{}:{}", round_sec(start), round_sec(end))
}

pub fn format_segments_range_key(segments: &[crate::models::MediaCutSegment]) -> String {
    segments
        .iter()
        .map(|seg| format!("{}:{}", round_sec(seg.start_sec), round_sec(seg.end_sec)))
        .collect::<Vec<_>>()
        .join(",")
}

pub(crate) fn round_sec(sec: f64) -> f64 {
    let r = (sec * 1000.).round() / 1000.;
    if r == 0. {
        0.
    } else {
        r
    }
}

pub fn keyed_sha256_hex(secret: &[u8], parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    hash.update((secret.len() as u64).to_le_bytes());
    hash.update(secret);
    for part in parts {
        hash.update([0]);
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(*part);
    }
    format!("{:x}", hash.finalize())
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

pub fn fingerprint_segments(
    url: &str,
    segments: &[crate::models::MediaCutSegment],
    secondary_clip_id: Option<&str>,
    workspace_scope: Option<&str>,
) -> String {
    let mut hash = Sha256::new()
        .chain_update(b"stitched-cuts\0")
        .chain_update(url.as_bytes())
        .chain_update([0])
        .chain_update(format_segments_range_key(segments).as_bytes())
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

pub(crate) struct SeedStripeLock {
    file: fs::File,
}

impl Drop for SeedStripeLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.file);
    }
}

/// Non-blocking exclusive lock over 256 fixed `.locks/<2-hex>.lock` stripes.
/// Sidecars stay in place forever so concurrent openers never split across inodes.
pub(crate) fn try_lock_seed_stripe(
    cache_root: &Path,
    fingerprint: &str,
) -> io::Result<Option<SeedStripeLock>> {
    let Some(stripe) = fingerprint
        .get(..2)
        .filter(|s| s.bytes().all(|b| b.is_ascii_hexdigit()))
    else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid seed fingerprint",
        ));
    };
    if cache_root
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink() || !m.file_type().is_dir())
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid seed cache root",
        ));
    }
    let locks_dir = cache_root.join(".locks");
    match locks_dir.symlink_metadata() {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "invalid seed lock directory",
                ));
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&locks_dir)?;
            let meta = locks_dir.symlink_metadata()?;
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "invalid seed lock directory",
                ));
            }
        }
        Err(err) => return Err(err),
    }
    readable(&locks_dir, 0o700)?;

    let lock_path = locks_dir.join(format!("{}.lock", stripe.to_ascii_lowercase()));
    if let Ok(meta) = lock_path.symlink_metadata() {
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid seed lock file",
            ));
        }
    }
    let mut opts = fs::OpenOptions::new();
    opts.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(&lock_path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "seed lock is not a regular file",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(SeedStripeLock { file })),
        Err(err)
            if err.kind() == io::ErrorKind::WouldBlock
                || err.raw_os_error() == fs2::lock_contended_error().raw_os_error() =>
        {
            Ok(None)
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_matches_cross_language_parity_fixtures() {
        let url = "https://youtube.test/v";
        assert_eq!(
            fingerprint(url, 1.125, 9.25, None, None),
            "1d37082d810228719558d00c70d15d26"
        );
        assert_eq!(
            fingerprint(url, 1.125, 9.25, None, Some("workspace:owner")),
            "6155acea5690c8b25423b7723349505c"
        );
        assert_eq!(
            fingerprint(url, 1.125, 9.25, Some("b1"), Some("workspace:owner")),
            "65be1122a43b49e1cd507fa86b5e35cb"
        );
    }

    #[test]
    fn prunes_expired_and_oldest_entries_at_sixty_four_while_preserving_locks_dir() {
        let root = tempfile::tempdir().unwrap();
        let lock_guard = try_lock_seed_stripe(root.path(), &"ab".repeat(16))
            .unwrap()
            .unwrap();
        drop(lock_guard);
        let lock_file = root.path().join(".locks/ab.lock");
        fs::OpenOptions::new()
            .write(true)
            .open(&lock_file)
            .unwrap()
            .set_modified(SystemTime::now() - CACHE_TTL - Duration::from_secs(120))
            .unwrap();
        let active_seed = root.path().join(".seed-active");
        fs::create_dir(&active_seed).unwrap();
        let expired_seed = root.path().join(".seed-expired");
        fs::create_dir(&expired_seed).unwrap();
        let expired_seed_file = fs::File::create(expired_seed.join("source.mp4")).unwrap();
        expired_seed_file
            .set_modified(SystemTime::now() - CACHE_TTL - Duration::from_secs(120))
            .unwrap();
        #[cfg(unix)]
        {
            let mtime = libc::timeval {
                tv_sec: 1,
                tv_usec: 0,
            };
            let times = [mtime, mtime];
            let c_path = std::ffi::CString::new(expired_seed.to_str().unwrap()).unwrap();
            unsafe {
                libc::utimes(c_path.as_ptr(), times.as_ptr());
            }
        }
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
        assert!(lock_file.is_file(), ".locks stripe file must survive prune");
        assert!(active_seed.is_dir(), "fresh .seed-* dir must survive prune");
        #[cfg(unix)]
        assert!(!expired_seed.exists(), "expired .seed-* dir must be pruned");
        let hex_entries = fs::read_dir(root.path())
            .unwrap()
            .flatten()
            .filter(|e| {
                let n = e.file_name();
                let s = n.to_string_lossy();
                s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
            })
            .count();
        assert_eq!(hex_entries, CACHE_CAP);
        assert!(!root.path().join(format!("{:032x}", 0)).exists());
        assert!(!root.path().join(format!("{:032x}", 65)).exists());
    }

    #[cfg(unix)]
    #[test]
    fn stripe_lock_is_nonblocking_per_prefix_and_rejects_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let root = tempfile::tempdir().unwrap();
        let fp_a1 = format!("a1{}", "0".repeat(30));
        let fp_a1_other = format!("a1{}", "f".repeat(30));
        let fp_b2 = format!("b2{}", "0".repeat(30));

        let guard_a = try_lock_seed_stripe(root.path(), &fp_a1).unwrap().unwrap();
        assert!(
            try_lock_seed_stripe(root.path(), &fp_a1_other)
                .unwrap()
                .is_none(),
            "same 2-hex stripe must return None immediately without blocking"
        );
        let guard_b = try_lock_seed_stripe(root.path(), &fp_b2).unwrap();
        assert!(
            guard_b.is_some(),
            "distinct 2-hex stripe must lock independently"
        );
        drop(guard_a);
        assert!(
            try_lock_seed_stripe(root.path(), &fp_a1_other)
                .unwrap()
                .is_some(),
            "dropped guard must release stripe lock immediately"
        );

        let locks_mode = fs::metadata(root.path().join(".locks"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let file_mode = fs::metadata(root.path().join(".locks/a1.lock"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(locks_mode, 0o700);
        assert_eq!(file_mode, 0o600);

        let target = root.path().join("outside");
        fs::write(&target, b"secret").unwrap();
        symlink(&target, root.path().join(".locks/c3.lock")).unwrap();
        assert!(try_lock_seed_stripe(root.path(), &format!("c3{}", "0".repeat(30))).is_err());

        let sym_root = tempfile::tempdir().unwrap();
        symlink(&target, sym_root.path().join(".locks")).unwrap();
        assert!(try_lock_seed_stripe(sym_root.path(), &fp_a1).is_err());
    }

    #[test]
    fn segments_fingerprint_and_stitched_entry_isolation_hold_for_six_part_clip() {
        use crate::models::{EditorSourceSegmentMap, MediaCutSegment};

        let url = "https://youtube.test/v";
        let six_parts = [
            MediaCutSegment { start_sec: 311.0, end_sec: 348.0 },
            MediaCutSegment { start_sec: 642.0, end_sec: 674.0 },
            MediaCutSegment { start_sec: 1180.0, end_sec: 1212.0 },
            MediaCutSegment { start_sec: 1760.0, end_sec: 1790.0 },
            MediaCutSegment { start_sec: 2480.0, end_sec: 2514.0 },
            MediaCutSegment { start_sec: 3068.0, end_sec: 3110.0 },
        ];
        assert_eq!(
            format_segments_range_key(&six_parts),
            "311:348,642:674,1180:1212,1760:1790,2480:2514,3068:3110"
        );
        let zero_neg = [
            MediaCutSegment { start_sec: -0.0, end_sec: 1.5 },
            MediaCutSegment { start_sec: 20.0, end_sec: 22.0 },
        ];
        assert_eq!(format_segments_range_key(&zero_neg), "0:1.5,20:22");

        let fp_desktop = fingerprint_segments(url, &six_parts, None, None);
        let fp_scoped = fingerprint_segments(url, &six_parts, None, Some("workspace:owner"));
        let fp_window = fingerprint(url, 311.0, 3110.0, None, Some("workspace:owner"));
        assert_eq!(fp_desktop.len(), 32);
        assert_eq!(fp_scoped.len(), 32);
        assert_ne!(fp_desktop, fp_scoped);
        assert_ne!(fp_scoped, fp_window);

        let proxy_map = EditorSourceSegmentMap::build_list(&six_parts);
        assert_eq!(proxy_map.len(), 6);
        assert_eq!(proxy_map[4].source_start_sec, 2480.0);
        assert_eq!(proxy_map[4].proxy_start_sec, 131.0);
        assert_eq!(proxy_map[5].source_start_sec, 3068.0);
        assert_eq!(proxy_map[5].proxy_start_sec, 165.0);
        assert_eq!(proxy_map[5].proxy_end_sec, 207.0);
        assert!(EditorSourceSegmentMap::valid_list(&proxy_map));
        assert!(EditorSourceSegmentMap::covers_cuts(&proxy_map, &six_parts, 0.05));

        let clips_dir = tempfile::tempdir().unwrap();
        let cache_root = clips_dir.path().join(CACHE_DIRECTORY);
        let stitched_dir = cache_root.join(&fp_scoped);
        fs::create_dir_all(&stitched_dir).unwrap();
        fs::write(stitched_dir.join("source.mp4"), b"stitched-mp4").unwrap();
        fs::write(
            stitched_dir.join("meta.json"),
            serde_json::to_vec(&serde_json::json!({
                "url": url,
                "startSec": 0.0,
                "endSec": 3110.0,
                "durationSec": 204.0,
                "reachedEof": false,
                "workspaceScope": "workspace:owner",
                "keySegments": six_parts,
                "proxySegments": proxy_map,
            }))
            .unwrap(),
        )
        .unwrap();

        let single_fp = fingerprint(url, 311.0, 348.0, None, Some("workspace:owner"));
        let single_dir = cache_root.join(&single_fp);
        fs::create_dir_all(&single_dir).unwrap();
        fs::write(single_dir.join("source.mp4"), b"single-mp4").unwrap();
        fs::write(
            single_dir.join("meta.json"),
            serde_json::to_vec(&serde_json::json!({
                "url": url,
                "startSec": 311.0,
                "endSec": 348.0,
                "durationSec": 37.0,
                "reachedEof": false,
                "workspaceScope": "workspace:owner",
            }))
            .unwrap(),
        )
        .unwrap();

        let verified = find_verified_entries(clips_dir.path(), url, None, Some("workspace:owner"));
        assert_eq!(
            verified.len(),
            1,
            "find_verified_entries must ignore stitched preview entries so caption STT never reads stitched proxies"
        );
        assert_eq!(verified[0].fingerprint, single_fp);
    }
}
