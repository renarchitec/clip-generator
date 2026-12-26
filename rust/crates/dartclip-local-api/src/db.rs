use super::*;
use dartclip_core::models::{HookDisplayMode, HookOverlayDuration};
use rusqlite::{params, Connection, OptionalExtension, Row};

pub(crate) const JOB_ENGAGEMENT_FIELDS: &[&str] = &[
    "clipGoal",
    "workspaceContext",
    "shareSaveAction",
    "hookDisplayMode",
    "hookOverlayDuration",
    "hookOverlayPosition",
    "microPrompt",
    "youtubeCategoryId",
];
pub(crate) const CLIP_ENGAGEMENT_FIELDS: &[&str] = &[
    "scores",
    "primaryGoalFit",
    "selectionReason",
    "hookVariants",
    "microPrompt",
];

pub(crate) fn engagement_json(value: &Value, keys: &[&str]) -> Option<String> {
    let fields: serde_json::Map<String, Value> = keys
        .iter()
        .filter_map(|&key| value.get(key).map(|value| (key.to_owned(), value.clone())))
        .collect();
    (!fields.is_empty()).then(|| Value::Object(fields).to_string())
}

fn is_legacy_prisma_db(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Ok(conn) = Connection::open(path) else {
        return false;
    };
    let mut stmt = match conn.prepare("PRAGMA table_info(clips)") {
        Ok(s) => s,
        Err(_) => return false,
    };
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .ok()
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default();
    !cols.is_empty() && !cols.iter().any(|c| c == "job_id")
}

pub(crate) fn open(dir: &Path) -> anyhow::Result<Connection> {
    let default_path = dir.join("dartclip.db");
    let db_path = if is_legacy_prisma_db(&default_path) {
        dir.join("dartclip-local.db")
    } else {
        default_path
    };
    let mut db = Connection::open(db_path)?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.execute_batch(include_str!("schema.sql"))?;
    let has_watermark_kind: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('watermarks') WHERE name='kind')",
        [],
        |row| row.get(0),
    )?;
    if !has_watermark_kind {
        db.execute(
            "ALTER TABLE watermarks ADD COLUMN kind TEXT NOT NULL DEFAULT 'image'",
            [],
        )?;
    }
    let has_social_account_ids: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('workspaces') WHERE name='social_account_ids_json')",
        [],
        |row| row.get(0),
    )?;
    if !has_social_account_ids {
        db.execute(
            "ALTER TABLE workspaces ADD COLUMN social_account_ids_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )?;
    }
    let columns = db
        .prepare("PRAGMA table_info(jobs)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (column, ddl) in [
        (
            "transcript_source",
            "transcript_source TEXT NOT NULL DEFAULT 'youtube'",
        ),
        ("primary_source_json", "primary_source_json TEXT"),
        ("live_stream_id", "live_stream_id TEXT"),
        ("split_screen_json", "split_screen_json TEXT"),
        ("free_crop_json", "free_crop_json TEXT"),
        ("hook_template", "hook_template TEXT"),
        ("engagement_json", "engagement_json TEXT"),
        (
            "hook_motion_entrance",
            "hook_motion_entrance TEXT NOT NULL DEFAULT 'none'",
        ),
        (
            "hook_motion_exit",
            "hook_motion_exit TEXT NOT NULL DEFAULT 'none'",
        ),
        ("source_watermark_json", "source_watermark_json TEXT"),
        ("run_seq", "run_seq INTEGER NOT NULL DEFAULT 1"),
        (
            "workspace_id",
            "workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL",
        ),
    ] {
        if !columns.iter().any(|name| name == column) {
            db.execute(&format!("ALTER TABLE jobs ADD COLUMN {ddl}"), [])?;
        }
    }
    db.execute(
        "CREATE INDEX IF NOT EXISTS jobs_workspace_index ON jobs(workspace_id)",
        [],
    )?;
    let columns = db
        .prepare("PRAGMA table_info(clips)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for column in [
        "remote_clip_id",
        "remote_api_base_url",
        "engagement_json",
        "editor_caption_source_json",
    ] {
        if !columns.iter().any(|name| name == column) {
            db.execute(&format!("ALTER TABLE clips ADD COLUMN {column} TEXT"), [])?;
        }
    }
    if !columns.iter().any(|name| name == "editor_revision") {
        db.execute(
            "ALTER TABLE clips ADD COLUMN editor_revision INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !columns.iter().any(|name| name == "workspace_id") {
        let tx = db.transaction()?;
        tx.execute(
            "ALTER TABLE clips ADD COLUMN workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL",
            [],
        )?;
        tx.execute(
            "UPDATE clips SET workspace_id = (SELECT workspace_id FROM jobs WHERE jobs.id = clips.job_id) WHERE workspace_id IS NULL",
            [],
        )?;
        tx.commit()?;
    }
    db.execute(
        "CREATE INDEX IF NOT EXISTS clips_workspace_index ON clips(workspace_id)",
        [],
    )?;
    db.execute("UPDATE jobs SET run_seq=1 WHERE run_seq<1", [])?;
    db.execute("UPDATE jobs SET status='failed', error='The desktop app closed before this job finished', finished_at=?1, updated_at=?1 WHERE status IN ('queued','running')", [now()])?;
    prune_editor_renders(&db)?;
    db.execute("UPDATE editor_renders SET status='failed', error='The desktop app closed before this render finished', updated_at=?1 WHERE status='rendering'", [now()])?;
    Ok(db)
}

pub(crate) fn prune_editor_renders(db: &Connection) -> rusqlite::Result<usize> {
    db.execute(
        "DELETE FROM editor_renders WHERE status <> 'rendering' AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')",
        [],
    )
}

pub(crate) fn json_field(row: &Row<'_>, name: &str, default: Value) -> rusqlite::Result<Value> {
    let Some(text) = row.get::<_, Option<String>>(name)? else {
        return Ok(default);
    };
    serde_json::from_str(&text).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            row.as_ref().column_index(name).unwrap_or_default(),
            rusqlite::types::Type::Text,
            Box::new(e),
        )
    })
}

pub(crate) fn job(row: &Row<'_>) -> rusqlite::Result<Value> {
    let value = json!({
        "id":row.get::<_,String>("id")?, "url":row.get::<_,String>("url")?,
        "workspaceId":row.get::<_,Option<String>>("workspace_id")?,
        "transcriptSource": row.get::<_, String>("transcript_source")?,
        "status":row.get::<_,String>("status")?, "stage":row.get::<_,Option<String>>("stage")?,
        "progress":row.get::<_,f64>("progress")?, "mode":row.get::<_,String>("mode")?,
        "freeCrop":json_field(row,"free_crop_json",Value::Null)?,
        "reframe":row.get::<_,String>("reframe")?, "captions":row.get::<_,bool>("captions")?,
        "twoSpeakers":row.get::<_,bool>("two_speakers")?, "facecam":row.get::<_,bool>("facecam")?,
        "aspectRatio":row.get::<_,String>("aspect_ratio")?, "captionLanguage":row.get::<_,String>("caption_language")?,
        "customHashtags":json_field(row,"custom_hashtags_json",json!([]))?, "maxSourceSec":row.get::<_,Option<i64>>("max_source_sec")?,
        "description":row.get::<_,Option<String>>("description")?, "clipCount":row.get::<_,i64>("clip_count")?,
        "targetDurationSec":row.get::<_,f64>("target_duration_sec")?, "ranges":json_field(row,"ranges_json",Value::Null)?,
        "captionStyle":json_field(row,"caption_style_json",Value::Null)?, "watermark":json_field(row,"watermark_json",Value::Null)?,
        "outro":json_field(row,"outro_json",Value::Null)?,
        "primarySource":json_field(row,"primary_source_json",Value::Null)?,
        "liveStreamId":row.get::<_,Option<String>>("live_stream_id")?,
        "splitScreen":json_field(row,"split_screen_json",Value::Null)?,
        "sourceWatermark":json_field(row,"source_watermark_json",Value::Null)?,
        "hookTemplate":row.get::<_,Option<String>>("hook_template")?,
        "hookMotion":{"entrance":row.get::<_,String>("hook_motion_entrance")?,"exit":row.get::<_,String>("hook_motion_exit")?},
        "runSeq":row.get::<_,i64>("run_seq")?, "hookBanner":row.get::<_,bool>("hook_banner")?,
        "normalizeAudio":row.get::<_,bool>("normalize_audio")?, "error":row.get::<_,Option<String>>("error")?,
        "message":row.get::<_,Option<String>>("message")?, "createdAt":row.get::<_,String>("created_at")?,
        "updatedAt":row.get::<_,String>("updated_at")?, "startedAt":row.get::<_,Option<String>>("started_at")?,
        "finishedAt":row.get::<_,Option<String>>("finished_at")?,
    });
    with_engagement(row, value, JOB_ENGAGEMENT_FIELDS)
}

pub(crate) fn clip(row: &Row<'_>) -> rusqlite::Result<Value> {
    let value = json!({
        "id":row.get::<_,String>("id")?, "title":row.get::<_,String>("title")?,
        "workspaceId":row.get::<_,Option<String>>("workspace_id")?,
        "editorRevision":row.get::<_,i64>("editor_revision")?,
        "startSec":row.get::<_,f64>("start_sec")?, "endSec":row.get::<_,f64>("end_sec")?,
        "createdAt":row.get::<_,String>("created_at")?, "downloadedAt":row.get::<_,Option<String>>("downloaded_at")?,
        "deletedAt":null, "caption":row.get::<_,Option<String>>("caption")?,
        "hashtags":json_field(row,"hashtags_json",json!([]))?, "platformCaptions":json_field(row,"platform_captions_json",Value::Null)?,
        "remoteClipId":row.get::<_,Option<String>>("remote_clip_id")?,
        "remoteApiBaseUrl":row.get::<_,Option<String>>("remote_api_base_url")?,
        "viralScore":row.get::<_,Option<i64>>("viral_score")?, "hookText":row.get::<_,Option<String>>("hook_text")?, "publications":[],
    });
    with_engagement(row, value, CLIP_ENGAGEMENT_FIELDS)
}

pub(crate) fn clip_with_hooks(row: &Row<'_>, job: &Value) -> rusqlite::Result<Value> {
    let mut clip = clip(row)?;
    let settings = json_field(row, "clip_editor_settings", Value::Null)?;
    apply_clip_hooks(&mut clip, &settings, job);
    Ok(clip)
}

pub(crate) fn apply_clip_hooks(clip: &mut Value, settings: &Value, job: &Value) {
    for (key, default) in [
        ("hookBanner", json!(false)),
        ("hookMotion", json!({"entrance": "none", "exit": "none"})),
        ("hookDisplayMode", json!(HookDisplayMode::default())),
        ("hookOverlayDuration", json!(HookOverlayDuration::default())),
    ] {
        clip[key] = settings
            .get(key)
            .or_else(|| job.get(key))
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(default);
    }
}

fn with_engagement(row: &Row<'_>, mut value: Value, keys: &[&str]) -> rusqlite::Result<Value> {
    let engagement = json_field(row, "engagement_json", Value::Null)?;
    for &key in keys {
        if let Some(field) = engagement.get(key).or_else(|| {
            (key == "microPrompt")
                .then(|| engagement.get("microPromptBadge"))
                .flatten()
        }) {
            value[key] = field.clone();
        }
    }
    Ok(value)
}

pub(crate) fn snapshot(db: &Connection, id: &str) -> ApiResult<Value> {
    let mut value = db.query_row("SELECT * FROM jobs WHERE id=?", [id], job)?;
    attach_clips(db, &mut value)?;
    Ok(value)
}
pub(crate) fn attach_clips(db: &Connection, job: &mut Value) -> ApiResult<()> {
    let mut query = db.prepare(
        "SELECT c.*, e.settings AS clip_editor_settings FROM clips c
         LEFT JOIN editor_clips e ON e.clip_id=c.id WHERE c.job_id=? ORDER BY c.start_sec, c.rowid",
    )?;
    let rows = query.query_map([job["id"].as_str()], |row| {
        Ok((
            clip_with_hooks(row, job)?,
            row.get::<_, String>("file_path")?,
        ))
    })?;
    let pending = matches!(job["status"].as_str(), Some("queued" | "running"));
    let run_seq = job["runSeq"].as_i64().unwrap_or(1);
    let prefix = format!("r{run_seq}-");
    let mut produced = 0;
    let mut clips = Vec::new();
    for row in rows {
        let (clip, path) = row?;
        let basename = path.rsplit('/').next().unwrap_or(&path);
        let from_current_run = if run_seq <= 1 {
            !basename
                .strip_prefix('r')
                .and_then(|name| name.split_once('-'))
                .is_some_and(|(seq, _)| !seq.is_empty() && seq.bytes().all(|b| b.is_ascii_digit()))
        } else {
            basename.starts_with(&prefix)
        };
        if pending && from_current_run {
            produced += 1;
        }
        clips.push(clip);
    }
    let expected = job["ranges"]
        .as_array()
        .filter(|ranges| job["mode"] == "manual" && !ranges.is_empty())
        .map_or_else(|| job["clipCount"].as_u64().unwrap_or(3) as usize, Vec::len);
    job["pendingClipsCount"] = json!(if pending {
        expected.saturating_sub(produced)
    } else {
        0
    });
    job["clipsCount"] = json!(clips.len());
    job["previewClip"] = clips
        .iter()
        .min_by(|a, b| {
            let a_start = a["startSec"].as_f64().unwrap_or(f64::INFINITY);
            let b_start = b["startSec"].as_f64().unwrap_or(f64::INFINITY);
            a_start.total_cmp(&b_start).then_with(|| {
                a["id"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(b["id"].as_str().unwrap_or(""))
            })
        })
        .map_or(
            Value::Null,
            |clip| json!({"id": clip["id"], "editorRevision": clip["editorRevision"]}),
        );
    job["clips"] = json!(clips);
    Ok(())
}

pub(crate) fn setting(db: &Connection, key: &str) -> ApiResult<Value> {
    Ok(db
        .query_row(
            "SELECT value_json FROM kv_settings WHERE key=?",
            [key],
            |r| json_field(r, "value_json", Value::Null),
        )
        .optional()?
        .unwrap_or(Value::Null))
}
pub(crate) fn set_setting(db: &Connection, key: &str, value: &Value) -> ApiResult<()> {
    db.execute("INSERT INTO kv_settings (key,value_json) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", params![key, value.to_string()])?;
    Ok(())
}

pub(crate) fn brief(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>("id")?, "text":row.get::<_,String>("text")?, "useCount":row.get::<_,i64>("use_count")?, "lastUsedAt":row.get::<_,String>("last_used_at")?, "createdAt":row.get::<_,String>("created_at")?}),
    )
}
pub(crate) fn record_brief(db: &Connection, text: &str) -> ApiResult<Value> {
    let record = db.query_row("INSERT INTO brief_history (id,text,use_count,last_used_at,created_at) VALUES (?1,?2,1,?3,?3) ON CONFLICT(text) DO UPDATE SET use_count=use_count+1,last_used_at=excluded.last_used_at RETURNING *", params![id(),text,now()], brief)?;
    db.execute("DELETE FROM brief_history WHERE id IN (SELECT id FROM brief_history ORDER BY last_used_at DESC,rowid DESC LIMIT -1 OFFSET 30)", [])?;
    Ok(record)
}
