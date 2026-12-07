use super::*;
use axum::extract::{rejection::JsonRejection, Path as Param};
use dartclip_core::{
    models::{CLIP_MERGE_MAX, CLIP_MERGE_MIN, CLIP_MERGE_TITLE_MAX},
    pipeline::MergedClip,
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
    inputs: Vec<PathBuf>,
    workspace_id: Option<String>,
    title: String,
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
    let (sources, workspace_id) = {
        let db = state.db();
        let mut query = db.prepare(
            "SELECT c.file_path,c.workspace_id FROM clips c JOIN jobs j ON j.id=c.job_id
             WHERE c.id=?1 AND j.status='done'",
        )?;
        let sources = ids
            .into_iter()
            .map(|id| {
                query.query_row([id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })
            })
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let workspace_id = match workspace {
            Some(value) => workspaces::resolve_id(&db, value)?.map(str::to_owned),
            None => sources[0].1.clone().filter(|common| {
                sources
                    .iter()
                    .all(|(_, workspace)| workspace.as_ref() == Some(common))
            }),
        };
        (sources, workspace_id)
    };
    let mut inputs = Vec::with_capacity(sources.len());
    for (file, _) in sources {
        let path = media::checked_path(&state.0.config.clips_dir, file)?;
        if path.metadata()?.len() == 0 {
            return Err(ApiError::missing());
        }
        inputs.push(path);
    }
    Ok(MergeRequest {
        inputs,
        workspace_id,
        title,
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
        pipeline.filter_threads = dartclip_core::tools::filter_threads_from_env(None);
        fs::create_dir(&dir)?;
        let merged = Pipeline::new(pipeline)
            .merge_clips(&request.inputs, &output, cancel)
            .await;
        let saved = merged.and_then(|merged| {
            anyhow::ensure!(!cancel.is_cancelled(), "merge cancelled");
            save(&state, &job_id, &clip_id, &file_path, &request, merged)
                .map_err(|ApiError(_, message)| anyhow::anyhow!(message))
        });
        if saved.is_err() {
            let _ = fs::remove_file(&output);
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
    tx.execute(
        "INSERT INTO jobs (id,workspace_id,url,mode,status,stage,progress,clip_count,target_duration_sec,aspect_ratio,created_at,updated_at,finished_at)
         VALUES (?1,?2,'Merged clips','manual','done','save',100,1,?3,?4,?5,?5,?5)",
        params![job_id, request.workspace_id, merged.duration_sec.round().max(1.), aspect.as_str(), now],
    )?;
    tx.execute(
        "INSERT INTO clips (id,job_id,workspace_id,title,start_sec,end_sec,file_path,created_at)
         VALUES (?1,?2,?3,?4,0,?5,?6,?7)",
        params![
            clip_id,
            job_id,
            request.workspace_id,
            request.title,
            merged.duration_sec,
            file_path,
            now
        ],
    )?;
    let clip = media::list_clip_by_id(&tx, clip_id)?;
    tx.commit()?;
    Ok(clip)
}
