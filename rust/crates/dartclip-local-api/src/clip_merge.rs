use super::*;
use axum::extract::{rejection::JsonRejection, Path as Param};
use dartclip_core::{
    hook_thumbnail::{poster_path, HOOK_INTRO_DURATION_SEC},
    models::{
        HookDisplayMode, HookMotion, HookOverlayDuration, HookTemplate, CLIP_MERGE_HOOK_TEXT_MAX,
        CLIP_MERGE_MAX, CLIP_MERGE_MIN, CLIP_MERGE_TITLE_MAX,
    },
    pipeline::{MergeClipInput, MergeIntroHook, MergedClip},
    tools::ToolPaths,
};
use rusqlite::params;
use std::{
    collections::HashSet,
    fs,
    time::{Duration, Instant},
};

const MERGE_TTL: Duration = Duration::from_secs(30 * 60);
const MERGE_FAILED: &str = "Tidak dapat menggabungkan klip.";
pub(crate) const MERGED_CLIPS_URL: &str = "Merged clips";
const MERGED_MASTERS_DIR: &str = ".merged-masters";

pub(crate) fn is_merged_master(primary: &Value) -> bool {
    primary["mergedMaster"].as_bool() == Some(true)
}

pub(crate) fn is_legacy_merged_job(job: &Value) -> bool {
    job["mode"] == "manual"
        && job["status"] == "done"
        && job["url"] == MERGED_CLIPS_URL
        && job["primarySource"].is_null()
}

pub(crate) fn merged_master_source(duration_sec: f64) -> Value {
    json!({
        "kind": "clip",
        "mergedMaster": true,
        "label": MERGED_CLIPS_URL,
        "durationSec": duration_sec,
    })
}

fn valid_master_job_id(job_id: &str) -> bool {
    !job_id.is_empty()
        && job_id.len() <= 128
        && job_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) fn merged_master_rel(job_id: &str) -> Option<String> {
    valid_master_job_id(job_id).then(|| format!("{MERGED_MASTERS_DIR}/{job_id}.mp4"))
}

pub(crate) fn verify_merged_master(clips_dir: &Path, job_id: &str) -> Option<String> {
    let rel = merged_master_rel(job_id)?;
    let dir_meta = clips_dir.join(MERGED_MASTERS_DIR).symlink_metadata().ok()?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return None;
    }
    let file_meta = clips_dir.join(&rel).symlink_metadata().ok()?;
    if file_meta.file_type().is_symlink() || !file_meta.is_file() || file_meta.len() == 0 {
        return None;
    }
    media::checked_path(clips_dir, &rel).ok()?;
    Some(rel)
}

pub(crate) fn publish_merged_master(
    clips_dir: &Path,
    job_id: &str,
    source_rel: &str,
) -> ApiResult<String> {
    let rel = merged_master_rel(job_id).ok_or_else(ApiError::missing)?;
    if let Some(existing) = verify_merged_master(clips_dir, job_id) {
        return Ok(existing);
    }
    let raw_src = clips_dir.join(source_rel);
    let src_meta = raw_src.symlink_metadata()?;
    if src_meta.file_type().is_symlink() || !src_meta.is_file() || src_meta.len() == 0 {
        return Err(ApiError::missing());
    }
    let source_abs = media::checked_path(clips_dir, source_rel)?;
    let masters_dir = clips_dir.join(MERGED_MASTERS_DIR);
    match masters_dir.symlink_metadata() {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(ApiError::unavailable("Merged master directory invalid"));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(&masters_dir)?;
            let meta = masters_dir.symlink_metadata()?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(ApiError::unavailable("Merged master directory invalid"));
            }
        }
        Err(err) => return Err(err.into()),
    }
    let dest = masters_dir.join(format!("{job_id}.mp4"));
    match fs::hard_link(&source_abs, &dest) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => {
            let tmp = masters_dir.join(format!(".tmp-{job_id}-{}.mp4", id()));
            let copy_res = (|| -> std::io::Result<()> {
                let mut input = fs::File::open(&source_abs)?;
                let mut output = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&tmp)?;
                let copied = std::io::copy(&mut input, &mut output)?;
                if copied == 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "empty merged master copy",
                    ));
                }
                output.sync_all()?;
                Ok(())
            })();
            if let Err(err) = copy_res {
                let _ = fs::remove_file(&tmp);
                return Err(err.into());
            }
            match fs::hard_link(&tmp, &dest) {
                Ok(()) => {
                    let _ = fs::remove_file(&tmp);
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    let _ = fs::remove_file(&tmp);
                }
                Err(_) => {
                    if matches!(dest.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
                    {
                        let res = fs::rename(&tmp, &dest);
                        let _ = fs::remove_file(&tmp);
                        res?;
                    } else {
                        let _ = fs::remove_file(&tmp);
                    }
                }
            }
        }
    }
    verify_merged_master(clips_dir, job_id)
        .filter(|verified| *verified == rel)
        .ok_or_else(|| ApiError::unavailable("Merged source unavailable"))
}

pub(crate) fn remove_merged_master(clips_dir: &Path, job_id: &str) {
    let Some(rel) = merged_master_rel(job_id) else {
        return;
    };
    let Ok(dir_meta) = clips_dir.join(MERGED_MASTERS_DIR).symlink_metadata() else {
        return;
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return;
    }
    let target = clips_dir.join(&rel);
    if let Ok(meta) = target.symlink_metadata() {
        if !meta.file_type().is_symlink() && meta.is_file() {
            let _ = fs::remove_file(target);
        }
    }
}

pub(crate) struct MergeTask {
    response: Value,
    finished_at: Option<Instant>,
}

struct MergeRequest {
    inputs: Vec<MergeClipInput>,
    workspace_id: Option<String>,
    title: String,
    new_hook: Option<MergeIntroHook>,
    first_hook: Option<SourceHook>,
    copy_poster_from: Option<PathBuf>,
}

struct SourceHook {
    style: MergeIntroHook,
    mode: HookDisplayMode,
    overlay_duration: HookOverlayDuration,
}

fn trim_hook_text(text: &str) -> &str {
    text.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}')
}

fn source_hook(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<SourceHook>> {
    let raw_text: Option<String> = row.get("hook_text")?;
    let editor = db::json_field(row, "clip_editor_settings", Value::Null)?;
    let job_hooks = media::job_hook_settings(row)?;
    let mut hooks = json!({});
    db::apply_clip_hooks(&mut hooks, &editor, &job_hooks);
    let job_url: String = row.get("job_url")?;
    let first_cut_start = editor["primarySegments"]
        .as_array()
        .and_then(|cuts| cuts.first())
        .and_then(|cut| cut["startSec"].as_f64())
        .or_else(|| editor["start"].as_f64())
        .unwrap_or(0.);
    let retains_baked_merge_hook = hooks["hookBanner"] != true
        && job_url == MERGED_CLIPS_URL
        && job_hooks["hookBanner"] == true
        && first_cut_start < 0.05;
    if retains_baked_merge_hook {
        hooks = job_hooks;
    }
    if hooks["hookBanner"] != true {
        return Ok(None);
    }
    let mode = HookDisplayMode::from_value(&hooks["hookDisplayMode"]).unwrap_or_default();
    let text = match raw_text.as_deref().map(trim_hook_text) {
        Some(text) if !text.is_empty() => text.to_owned(),
        // Empty string is an explicit editor override that suppresses the title fallback.
        Some(_) => return Ok(None),
        // NULL text means the renderer used the clip title for the intro card.
        None if mode == HookDisplayMode::IntroCard => {
            let title: String = row.get("title")?;
            let title = title.trim();
            if title.is_empty() {
                return Ok(None);
            }
            title.to_owned()
        }
        None => return Ok(None),
    };
    let overlay_duration =
        HookOverlayDuration::from_value(&hooks["hookOverlayDuration"]).unwrap_or_default();
    let job_template: Option<String> = row.get("hook_template")?;
    let template_src = if retains_baked_merge_hook {
        None
    } else {
        editor.get("hookTemplate").filter(|value| !value.is_null())
    };
    let template = HookTemplate::from_value(template_src.unwrap_or(&json!(job_template)));
    let motion = HookMotion::from_value(&hooks["hookMotion"]);
    Ok(Some(SourceHook {
        style: MergeIntroHook {
            text,
            template,
            motion,
        },
        mode,
        overlay_duration,
    }))
}

fn prepare(state: &AppState, raw: Value) -> ApiResult<MergeRequest> {
    let entries = raw["clipIds"]
        .as_array()
        .filter(|entries| (CLIP_MERGE_MIN..=CLIP_MERGE_MAX).contains(&entries.len()))
        .ok_or_else(|| {
            ApiError::bad(format!(
                "clipIds must contain {CLIP_MERGE_MIN} to {CLIP_MERGE_MAX} IDs"
            ))
        })?;
    let mut ids = Vec::with_capacity(entries.len());
    let mut seen = HashSet::new();
    for entry in entries {
        let id = entry
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| ApiError::bad("clipIds must contain non-empty strings"))?;
        if !seen.insert(id) {
            return Err(ApiError::bad("clipIds must be unique"));
        }
        ids.push(id);
    }
    let title = match raw.get("title") {
        Some(value) => value
            .as_str()
            .map(str::trim)
            .filter(|title| {
                title.encode_utf16().count() <= CLIP_MERGE_TITLE_MAX && !title.contains('\0')
            })
            .ok_or_else(|| {
                ApiError::bad(format!(
                    "title must be a string of up to {CLIP_MERGE_TITLE_MAX} characters"
                ))
            })?,
        None => "",
    };
    let title = if title.is_empty() {
        "Merged clips"
    } else {
        title
    }
    .to_owned();
    let workspace = raw.get("workspaceId");
    if workspace.is_some_and(|value| !value.is_null() && value.as_str().is_none_or(str::is_empty)) {
        return Err(ApiError::bad(
            "workspaceId must be a non-empty string or null",
        ));
    }
    let keep_first = match raw.get("introHookMode") {
        None => false,
        Some(mode) if mode == "strip_all" => false,
        Some(mode) if mode == "keep_first" => true,
        _ => {
            return Err(ApiError::bad(
                "introHookMode must be strip_all or keep_first",
            ))
        }
    };
    let hook_text = if raw["hookText"].is_null() {
        ""
    } else {
        raw["hookText"].as_str().map(trim_hook_text)
            .filter(|text| text.encode_utf16().count() <= CLIP_MERGE_HOOK_TEXT_MAX && !text.contains('\0'))
            .ok_or_else(|| ApiError::bad(format!("hookText must be a string of up to {CLIP_MERGE_HOOK_TEXT_MAX} characters or null")))?
    };
    let template: HookTemplate = raw
        .get("hookTemplate")
        .map(|value| {
            if !value.is_string() {
                return Err(ApiError::bad("Invalid hookTemplate"));
            }
            serde_json::from_value(value.clone()).map_err(|_| ApiError::bad("Invalid hookTemplate"))
        })
        .transpose()?
        .unwrap_or_default();
    let motion: HookMotion = raw
        .get("hookMotion")
        .map(|value| {
            if !value.is_object() || !value["entrance"].is_string() || !value["exit"].is_string() {
                return Err(ApiError::bad("Invalid hookMotion"));
            }
            serde_json::from_value(value.clone()).map_err(|_| ApiError::bad("Invalid hookMotion"))
        })
        .transpose()?
        .unwrap_or_default();
    let new_hook = (!hook_text.is_empty()).then(|| MergeIntroHook {
        text: hook_text.to_owned(),
        template,
        motion,
    });
    let (sources, workspace_id) = {
        let db = state.db();
        let mut query = db.prepare(
            "SELECT c.file_path,c.workspace_id,c.title,c.hook_text,j.url AS job_url,j.hook_banner,j.hook_template,
             j.hook_motion_entrance,j.hook_motion_exit,j.engagement_json AS job_engagement,
             e.settings AS clip_editor_settings FROM clips c JOIN jobs j ON j.id=c.job_id
             LEFT JOIN editor_clips e ON e.clip_id=c.id
             WHERE c.id=?1 AND j.status='done'",
        )?;
        let sources = ids
            .into_iter()
            .map(|id| {
                query.query_row([id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        source_hook(row)?,
                    ))
                })
            })
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let workspace_id = match workspace {
            Some(value) => workspaces::resolve_id(&db, value)?.map(str::to_owned),
            None => sources[0].1.clone().filter(|common| {
                sources
                    .iter()
                    .all(|(_, workspace, _)| workspace.as_ref() == Some(common))
            }),
        };
        (sources, workspace_id)
    };
    let mut inputs = Vec::with_capacity(sources.len());
    let mut first_hook = None;
    let mut copy_poster_from = None;
    let root = &state.0.config.clips_dir;
    for (index, (file, _, hook)) in sources.into_iter().enumerate() {
        let path = media::checked_path(root, &file)?;
        if path.metadata()?.len() == 0 {
            return Err(ApiError::missing());
        }
        let trim_intro = should_trim_intro(hook.as_ref(), new_hook.is_some(), keep_first, index);
        inputs.push(MergeClipInput {
            path,
            trim_start_sec: if trim_intro {
                HOOK_INTRO_DURATION_SEC
            } else {
                0.
            },
        });
        if index == 0 && new_hook.is_none() {
            if hook.is_some() {
                copy_poster_from = media::checked_path(root, poster_path(Path::new(&file))).ok();
            }
            first_hook = hook;
        }
    }
    Ok(MergeRequest {
        inputs,
        workspace_id,
        title,
        new_hook,
        first_hook,
        copy_poster_from,
    })
}

fn should_trim_intro(
    hook: Option<&SourceHook>,
    has_new_hook: bool,
    keep_first: bool,
    index: usize,
) -> bool {
    hook.is_some_and(|hook| hook.mode == HookDisplayMode::IntroCard)
        && (has_new_hook || !keep_first || index > 0)
}

fn prune(merges: &mut HashMap<String, MergeTask>) {
    merges.retain(|_, task| task.finished_at.is_none_or(|at| at.elapsed() < MERGE_TTL));
}

pub(crate) async fn start(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let request = prepare(&state, raw)?;
    let merge_id = id();
    let response = json!({"mergeId": merge_id, "status": "merging"});
    {
        let mut merges = state.0.merges.write().unwrap_or_else(|e| e.into_inner());
        prune(&mut merges);
        merges.insert(
            merge_id.clone(),
            MergeTask {
                response: response.clone(),
                finished_at: None,
            },
        );
    }
    tokio::spawn(finish(state, merge_id, request));
    Ok((StatusCode::ACCEPTED, Json(response)))
}

pub(crate) async fn status(
    State(state): State<AppState>,
    Param(merge_id): Param<String>,
) -> ApiResult<Json<Value>> {
    let mut merges = state.0.merges.write().unwrap_or_else(|e| e.into_inner());
    prune(&mut merges);
    let task = merges.get(&merge_id).ok_or_else(ApiError::missing)?;
    Ok(Json(task.response.clone()))
}

async fn finish(state: AppState, merge_id: String, request: MergeRequest) {
    let job_id = id();
    let clip_id = id();
    let file_path = format!("{job_id}/{clip_id}.mp4");
    let dir = state.0.config.clips_dir.join(&job_id);
    let output = state.0.config.clips_dir.join(&file_path);
    let cancel = &state.0.stop;
    let result = async {
        let _slot = tokio::select! { biased;
            _ = cancel.cancelled() => anyhow::bail!("merge cancelled"),
            slot = state.0.merge_slots.acquire() => slot?,
        };
        let config = &state.0.config;
        let mut pipeline =
            PipelineConfig::new(ToolPaths::for_merge(&config.data_dir)?, &config.clips_dir);
        pipeline.video_encoder = state.settings().encoder().to_owned();
        pipeline.font_dir = config.fonts_dir.clone();
        pipeline.filter_threads = dartclip_core::tools::filter_threads_from_env(None);
        fs::create_dir(&dir)?;
        let merged = Pipeline::new(pipeline)
            .with_face_analyzer(Arc::new(OnnxFaceAnalyzer))
            .merge_clips(
                &request.inputs,
                &output,
                request.new_hook.as_ref(),
                request.copy_poster_from.as_deref(),
                cancel,
            )
            .await;
        let saved = merged.and_then(|merged| {
            anyhow::ensure!(!cancel.is_cancelled(), "merge cancelled");
            publish_merged_master(&state.0.config.clips_dir, &job_id, &file_path)
                .map_err(|ApiError(_, message)| anyhow::anyhow!(message))?;
            save(&state, &job_id, &clip_id, &file_path, &request, merged)
                .map_err(|ApiError(_, message)| anyhow::anyhow!(message))
        });
        if saved.is_err() {
            remove_merged_master(&state.0.config.clips_dir, &job_id);
            let _ = fs::remove_file(&output);
            let _ = fs::remove_file(poster_path(&output));
            let _ = fs::remove_dir(&dir);
        }
        saved
    }
    .await;
    let response = match result {
        Ok(clip) => {
            json!({"mergeId": merge_id, "status": "done", "clipId": clip_id, "jobId": job_id, "clip": clip})
        }
        Err(error) => {
            eprintln!("Merge {merge_id} failed: {error:#}");
            json!({"mergeId": merge_id, "status": "failed", "error": MERGE_FAILED})
        }
    };
    let mut merges = state.0.merges.write().unwrap_or_else(|e| e.into_inner());
    if let Some(task) = merges.get_mut(&merge_id) {
        task.response = response;
        task.finished_at = Some(Instant::now());
    }
}

fn save(
    state: &AppState,
    job_id: &str,
    clip_id: &str,
    file_path: &str,
    request: &MergeRequest,
    merged: MergedClip,
) -> ApiResult<Value> {
    let mut db = state.db();
    let tx = db.transaction()?;
    let now = now();
    let aspect = json!(merged.aspect_ratio);
    let (style, display, overlay_duration) = if let Some(hook) = &request.new_hook {
        (Some(hook), Some(HookDisplayMode::IntroCard), None)
    } else if let Some(hook) = request
        .first_hook
        .as_ref()
        .filter(|_| !merged.first_trimmed)
    {
        (
            Some(&hook.style),
            Some(hook.mode),
            Some(hook.overlay_duration),
        )
    } else {
        (None, None, None)
    };
    let template = json!(style.map(|hook| hook.template).unwrap_or_default());
    let motion = style.map(|hook| hook.motion).unwrap_or_default();
    let engagement = display.map(|mode| {
        match overlay_duration {
            Some(duration) => json!({"hookDisplayMode": mode, "hookOverlayDuration": duration}),
            None => json!({"hookDisplayMode": mode}),
        }
        .to_string()
    });
    let primary_source = merged_master_source(merged.duration_sec).to_string();
    tx.execute(
        "INSERT INTO jobs (id,workspace_id,url,mode,status,stage,progress,clip_count,target_duration_sec,aspect_ratio,reframe,captions,normalize_audio,primary_source_json,created_at,updated_at,finished_at,
                           hook_banner,hook_template,hook_motion_entrance,hook_motion_exit,engagement_json)
         VALUES (?1,?2,'Merged clips','manual','done','save',100,1,?3,?4,'black_bars',0,0,?5,?6,?6,?6,?7,?8,?9,?10,?11)",
        params![job_id, request.workspace_id, merged.duration_sec.round().max(1.), aspect.as_str(), primary_source, now,
            style.is_some(), template.as_str(), motion.entrance.as_str(), motion.exit.as_str(), engagement],
    )?;
    tx.execute(
        "INSERT INTO clips (id,job_id,workspace_id,title,start_sec,end_sec,file_path,created_at,hook_text)
         VALUES (?1,?2,?3,?4,0,?5,?6,?7,?8)",
        params![
            clip_id,
            job_id,
            request.workspace_id,
            request.title,
            merged.duration_sec,
            file_path,
            now,
            style.map(|hook| hook.text.as_str()),
        ],
    )?;
    let mut clip = media::list_clip_by_id(&tx, clip_id)?;
    clip["hookTemplate"] = template;
    tx.commit()?;
    Ok(clip)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hook_row(
        title: &str,
        hook_text: Option<&str>,
        hook_banner: bool,
        editor: Option<&str>,
        engagement: &str,
    ) -> Option<SourceHook> {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE t(title TEXT, hook_text TEXT, clip_editor_settings TEXT,
             job_url TEXT, hook_banner BOOLEAN, hook_template TEXT,
             hook_motion_entrance TEXT, hook_motion_exit TEXT, job_engagement TEXT);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO t VALUES (?1,?2,?3,?4,?5,'editorial','none','none',?6)",
            rusqlite::params![
                title,
                hook_text,
                editor,
                "https://example.com",
                hook_banner,
                engagement
            ],
        )
        .unwrap();
        db.query_row("SELECT * FROM t", [], source_hook).unwrap()
    }

    #[test]
    fn title_fallback_is_intro_card_and_trimmed_by_merge_mode() {
        let hook = hook_row(
            "Fallback title",
            None,
            true,
            None,
            r#"{"hookDisplayMode":"intro_card","hookOverlayDuration":3.2}"#,
        )
        .expect("title fallback hook");
        assert_eq!(hook.style.text, "Fallback title");
        assert_eq!(hook.mode, HookDisplayMode::IntroCard);
        assert!(should_trim_intro(Some(&hook), true, false, 0));
        assert!(should_trim_intro(Some(&hook), false, false, 0));
        assert!(should_trim_intro(Some(&hook), false, true, 1));
        assert!(!should_trim_intro(Some(&hook), false, true, 0));
    }

    #[test]
    fn empty_override_banner_off_and_live_overlay_are_not_intro_cards() {
        let intro = r#"{"hookDisplayMode":"intro_card"}"#;
        assert!(hook_row("Title", Some(""), true, None, intro).is_none());
        assert!(hook_row("Title", Some("   "), true, None, intro).is_none());
        assert!(hook_row("Title", None, false, None, intro).is_none());
        assert!(hook_row(
            "Title",
            None,
            true,
            None,
            r#"{"hookDisplayMode":"live_overlay"}"#
        )
        .is_none());
        let explicit = hook_row("Title", Some("Real hook"), true, None, intro).unwrap();
        assert_eq!(explicit.style.text, "Real hook");
        assert!(should_trim_intro(Some(&explicit), true, true, 0));
    }
}
