use super::*;
use axum::{extract::Path as Param, http::HeaderMap};
use rusqlite::{params, Connection, OptionalExtension};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/clips/{id}/editor", get(view).post(save))
        .route("/api/clips/{id}/editor/source", get(source))
}
const KEYS: &[&str] = &[
    "reframe",
    "captions",
    "hookBanner",
    "hookTemplate",
    "normalizeAudio",
    "twoSpeakers",
    "facecam",
    "facecamLayout",
    "aspectRatio",
    "captionLanguage",
    "transcriptSource",
    "customHashtags",
    "captionStyle",
    "watermark",
    "sourceWatermark",
    "outro",
    "splitScreen",
];
fn public(v: &mut Value) {
    match v {
        Value::Object(obj) => {
            obj.remove("filePath");
            obj.remove("file_path");
            for v in obj.values_mut() {
                public(v)
            }
        }
        Value::Array(a) => a.iter_mut().for_each(public),
        _ => (),
    }
}
struct Context {
    clip: Value,
    job: Value,
    settings: Value,
    path: String,
}
fn load(db: &Connection, id: &str) -> ApiResult<Context> {
    let (job_id, path, mut clip): (String, String, Value) =
        db.query_row("SELECT * FROM clips WHERE id=?1", [id], |r| {
            Ok((r.get("job_id")?, r.get("file_path")?, db::clip(r)?))
        })?;
    let mut job = db.query_row("SELECT * FROM jobs WHERE id=?1", [&job_id], db::job)?;
    if let Some(snapshot) = db
        .query_row(
            "SELECT snapshot FROM editor_jobs WHERE job_id=?1",
            [&job_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        let v: Value = serde_json::from_str(&snapshot).map_err(anyhow::Error::from)?;
        for (k, v) in v.as_object().into_iter().flatten() {
            job[k] = v.clone()
        }
    }
    clip["jobId"] = json!(job_id);
    clip["url"] = job["url"].clone();
    clip["primarySource"] = job["primarySource"].clone();
    public(&mut clip);
    let mut settings =
        json!({"start":clip["startSec"],"end":clip["endSec"],"hookText":clip["hookText"]});
    for &key in KEYS {
        settings[key] = job[key].clone()
    }
    if settings["hookTemplate"].is_null() {
        settings["hookTemplate"] = json!("editorial")
    }
    if job["watermarks"].as_array().is_some_and(|a| !a.is_empty()) {
        settings["watermark"] = job["watermarks"].clone()
    }
    if let Some(saved) = db
        .query_row(
            "SELECT settings FROM editor_clips WHERE clip_id=?1",
            [id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        settings = serde_json::from_str(&saved).map_err(anyhow::Error::from)?
    }
    public(&mut settings);
    Ok(Context {
        job,
        clip,
        settings,
        path,
    })
}
fn local_source(state: &AppState, db: &Connection, src: &Value) -> ApiResult<Option<String>> {
    let root = &state.0.config.clips_dir;
    let path = match src["kind"].as_str() {
        Some("clip") => db.query_row(
            "SELECT file_path FROM clips WHERE id=?1",
            [src["clipId"].as_str()],
            |r| r.get::<_, String>(0),
        )?,
        Some("upload") => {
            let rel = src["filePath"].as_str().ok_or_else(ApiError::missing)?;
            let p = media::checked_path(root, rel)?;
            if !p.starts_with(root.join("media")) {
                return Err(ApiError::missing());
            }
            rel.to_owned()
        }
        _ => return Ok(None),
    };
    let p = media::checked_path(root, &path)?;
    Ok(Some(
        p.strip_prefix(root).unwrap().to_string_lossy().into_owned(),
    ))
}
async fn view(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<Json<Value>> {
    let db = state.db();
    let ctx = load(&db, &id)?;
    let source = local_source(&state, &db, &ctx.job["primarySource"])?;
    Ok(Json(
        json!({"clip":ctx.clip,"settings":ctx.settings,"sourceUrl":source.map(|_|format!("/api/clips/{id}/editor/source"))}),
    ))
}
async fn source(
    State(state): State<AppState>,
    Param(id): Param<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let path = {
        let db = state.db();
        local_source(&state, &db, &load(&db, &id)?.job["primarySource"])?
    }
    .ok_or_else(ApiError::missing)?;
    let mime = match Path::new(&path).extension().and_then(|e| e.to_str()) {
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        _ => "video/mp4",
    };
    media::serve(&state.0.config.clips_dir, &path, mime, &headers, None).await
}
fn prepare(
    state: &AppState,
    db: &Connection,
    ctx: &Context,
    s: &Value,
    render_id: &str,
) -> ApiResult<JobData> {
    let (Some(start), Some(end)) = (s["start"].as_f64(), s["end"].as_f64()) else {
        return Err(ApiError::bad("Missing trim range"));
    };
    if start < 0. || end <= start {
        return Err(ApiError::bad("Invalid trim range"));
    }
    let hook_text = s["hookText"].as_str().unwrap_or_default();
    let mut raw = json!({"jobId":render_id,"url":ctx.job["url"],"mode":"manual","ranges":[{"start":start,"end":end,"title":ctx.clip["title"],"hookText":hook_text}],"params":{"clipCount":1,"targetDurationSec":end-start},"hookText":hook_text});
    for &key in KEYS {
        raw[key] = s[key].clone()
    }
    raw["primarySource"] = ctx.job["primarySource"].clone();
    if let Some(path) = local_source(state, db, &raw["primarySource"])? {
        raw["primarySource"]["filePath"] = json!(path)
    } else {
        source_url(&raw["url"])?;
        raw["primarySource"] = Value::Null
    }
    if let Some(clips) = raw["splitScreen"]
        .get_mut("clips")
        .and_then(Value::as_array_mut)
    {
        for c in clips {
            match c["kind"].as_str() {
                Some("url") => {
                    source_url(&c["url"])?;
                }
                Some("clip") => {
                    c["filePath"] = json!(local_source(state, db, c)?);
                }
                Some("upload") => {
                    let orig = ctx.job["splitScreen"]["clips"]
                        .as_array()
                        .and_then(|a| {
                            a.iter().find(|x| {
                                x["kind"] == "upload"
                                    && !x["mediaId"].is_null()
                                    && x["mediaId"] == c["mediaId"]
                            })
                        })
                        .ok_or_else(ApiError::missing)?;
                    c["filePath"] = json!(local_source(state, db, orig)?);
                }
                _ => return Err(ApiError::bad("Invalid split-screen source")),
            }
        }
    }
    raw["watermark"] = assets::resolve_watermarks(db, &s["watermark"])?;
    raw["outro"] = assets::resolve_outro(db, &s["outro"])?;
    JobData::from_json(raw).map_err(ApiError::bad)
}
async fn save(
    State(state): State<AppState>,
    Param(original): Param<String>,
    Json(request): Json<Value>,
) -> ApiResult<Json<Value>> {
    let overwrite = match request["mode"].as_str() {
        Some("overwrite") => true,
        Some("new") => false,
        _ => return Err(ApiError::bad("Expected overwrite or new")),
    };
    let root = &state.0.config.clips_dir;
    let staging = tempfile::Builder::new().prefix("edit-").tempdir_in(root)?;
    let render_id = staging.path().file_name().unwrap().to_str().unwrap();
    let (ctx, settings, job) = {
        let db = state.db();
        let ctx = load(&db, &original)?;
        let patch = &request["settings"];
        let fields = patch
            .as_object()
            .ok_or_else(|| ApiError::bad("Missing settings"))?;
        if !fields.contains_key("start") || !fields.contains_key("end") {
            return Err(ApiError::bad("Missing trim range"));
        }
        let mut safe = patch.clone();
        public(&mut safe);
        if safe != *patch {
            return Err(ApiError::bad("File paths are not editor settings"));
        }
        let mut s = ctx.settings.clone();
        for (key, val) in fields {
            let valid = match key.as_str() {
                "start" | "end" => val.is_number(),
                "captions" | "normalizeAudio" | "hookBanner" | "twoSpeakers" | "facecam" => {
                    val.is_boolean()
                }
                "hookText" => {
                    val.is_null() || val.as_str().is_some_and(|s| s.trim().chars().count() <= 80)
                }
                "hookTemplate" => matches!(
                    val.as_str(),
                    Some(
                        "editorial"
                            | "bold_box"
                            | "paper_cut"
                            | "neon_pulse"
                            | "breaking"
                            | "comic_pop"
                    )
                ),
                "aspectRatio" => matches!(val.as_str(), Some("9:16" | "1:1" | "16:9")),
                "transcriptSource" => {
                    matches!(val.as_str(), Some("youtube" | "auto" | "live_chat_stt"))
                }
                "captionLanguage" => matches!(val.as_str(), Some("auto" | "en" | "id")),
                "reframe" => matches!(
                    val.as_str(),
                    Some("center_crop" | "blurred_fill" | "black_bars" | "face_tracking")
                ),
                "customHashtags" => val.as_array().is_some_and(|a| {
                    a.len() <= 30
                        && a.iter()
                            .all(|t| t.as_str().is_some_and(|t| t.chars().count() <= 100))
                }),
                "facecamLayout" => {
                    val.is_null()
                        || serde_json::from_value::<dartclip_core::models::FacecamLayout>(
                            val.clone(),
                        )
                        .is_ok_and(|v| v.is_valid())
                }
                "captionStyle" | "sourceWatermark" | "outro" | "splitScreen" => {
                    val.is_null() || val.is_object()
                }
                "watermark" => val.is_null() || val.is_object() || val.is_array(),
                _ => false,
            };
            if !valid {
                return Err(ApiError::bad(format!("Invalid editor setting: {key}")));
            }
            s[key] = val.clone();
        }
        let job = prepare(&state, &db, &ctx, &s, render_id)?;
        (ctx, s, job)
    };
    let (pipeline, _llm) = state.pipeline().await?;
    let result = pipeline
        .run_job(&job, &state.0.stop, |_| std::future::ready(()))
        .await?;
    let [c] = result.clips.as_slice() else {
        return Err(ApiError::bad("Expected exactly one rendered clip"));
    };
    let file = media::checked_path(staging.path(), &c.file)?;
    if file.metadata()?.len() == 0 {
        return Err(ApiError::bad("Empty rendered clip"));
    }
    let mut db = state.db();
    let tx = db.transaction()?;
    let current = load(&tx, &original)?;
    if current.path != ctx.path {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Clip changed while rendering".into(),
        ));
    }
    let clip_id = if overwrite { original.clone() } else { id() };
    let job_id = ctx.clip["jobId"].as_str().unwrap();
    let parent = media::checked_path(root, &ctx.path)?
        .parent()
        .unwrap()
        .to_owned();
    let dest = parent.join(format!("edit-{}.mp4", id()));
    let rel = dest.strip_prefix(root).unwrap().to_string_lossy();
    let sql = if overwrite {
        "UPDATE clips SET job_id=?2,title=?3,start_sec=?4,end_sec=?5,file_path=?6,caption=?7,hashtags_json=?8,platform_captions_json=?9,transcript=?10,viral_score=?11,hook_text=?12,downloaded_at=NULL WHERE id=?1 AND ?13 IS NOT NULL"
    } else {
        "INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,caption,hashtags_json,platform_captions_json,transcript,viral_score,hook_text,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)"
    };
    tx.execute(
        sql,
        params![
            clip_id,
            job_id,
            c.title,
            c.start,
            c.end,
            rel,
            c.caption,
            json!(c.hashtags).to_string(),
            json!(c.platform_captions).to_string(),
            c.transcript,
            c.viral_score,
            c.hook_text,
            now()
        ],
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO editor_clips(clip_id,settings) VALUES(?1,?2)",
        params![clip_id, settings.to_string()],
    )?;
    std::fs::rename(file, &dest)?;
    if let Err(e) = tx.commit() {
        let _ = std::fs::remove_file(dest);
        return Err(e.into());
    }
    if overwrite {
        let _ = media::remove_file(root, &ctx.path);
        media::remove_thumbnail(root, &clip_id)
    }
    Ok(Json(json!({"clipId":clip_id})))
}
