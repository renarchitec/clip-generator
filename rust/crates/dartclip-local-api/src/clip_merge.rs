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
    let text: Option<String> = row.get("hook_text")?;
    let Some(text) = text
        .as_deref()
        .map(trim_hook_text)
        .filter(|text| !text.is_empty())
    else {
        return Ok(None);
    };
    if !row.get::<_, bool>("hook_banner")? {
        return Ok(None);
    }
    let editor = db::json_field(row, "clip_editor_settings", Value::Null)?;
    if editor["hookBanner"] == false {
        return Ok(None);
    }
    let job = db::json_field(row, "job_engagement", Value::Null)?;
    let mode = HookDisplayMode::from_value(&editor["hookDisplayMode"])
        .or_else(|| HookDisplayMode::from_value(&job["hookDisplayMode"]))
        .unwrap_or_default();
    let overlay_duration = HookOverlayDuration::from_value(&editor["hookOverlayDuration"])
        .or_else(|| HookOverlayDuration::from_value(&job["hookOverlayDuration"]))
        .unwrap_or_default();
    let job_template: Option<String> = row.get("hook_template")?;
    let template = HookTemplate::from_value(
        editor
            .get("hookTemplate")
            .filter(|value| !value.is_null())
            .unwrap_or(&json!(job_template)),
    );
    let job_motion = json!({
        "entrance": row.get::<_, String>("hook_motion_entrance")?,
        "exit": row.get::<_, String>("hook_motion_exit")?,
    });
    let motion = HookMotion::from_value(
        editor
            .get("hookMotion")
            .filter(|value| !value.is_null())
            .unwrap_or(&job_motion),
    );
    Ok(Some(SourceHook {
        style: MergeIntroHook {
            text: text.to_owned(),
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
            "SELECT c.file_path,c.workspace_id,c.hook_text,j.hook_banner,j.hook_template,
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
        let trim_intro = hook
            .as_ref()
            .is_some_and(|hook| hook.mode == HookDisplayMode::IntroCard)
            && (new_hook.is_some() || !keep_first || index > 0);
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
            save(&state, &job_id, &clip_id, &file_path, &request, merged)
                .map_err(|ApiError(_, message)| anyhow::anyhow!(message))
        });
        if saved.is_err() {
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
    tx.execute(
        "INSERT INTO jobs (id,workspace_id,url,mode,status,stage,progress,clip_count,target_duration_sec,aspect_ratio,created_at,updated_at,finished_at,
                           hook_banner,hook_template,hook_motion_entrance,hook_motion_exit,engagement_json)
         VALUES (?1,?2,'Merged clips','manual','done','save',100,1,?3,?4,?5,?5,?5,?6,?7,?8,?9,?10)",
        params![job_id, request.workspace_id, merged.duration_sec.round().max(1.), aspect.as_str(), now,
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
