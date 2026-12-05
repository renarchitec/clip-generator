use super::*;
use axum::extract::{rejection::JsonRejection, Path as Param};
use dartclip_core::models::WorkspaceCaptionContext;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Map;

const MAX_WORKSPACES: i64 = 30;
const MAX_NAME: usize = 40;
const COLORS: &[&str] = &[
    "slate", "red", "orange", "amber", "emerald", "teal", "sky", "indigo", "violet", "rose",
];
const ICONS: &[&str] = &[
    "folder",
    "gamepad",
    "mic",
    "graduation",
    "trophy",
    "laugh",
    "film",
    "music",
    "code",
    "tv",
];
const SELECT_WORKSPACE: &str = "SELECT w.*, (SELECT COUNT(*) FROM jobs WHERE workspace_id=w.id) AS jobs_count FROM workspaces w";
const CAPTION_CONTEXT_FIELDS: &[&str] = &[
    "niche",
    "channelHandle",
    "brandVoice",
    "defaultClipGoal",
    "captionCreditTemplate",
];
const ENGAGEMENT_FIELDS: &[&str] = &["microPromptBadge", "youtubeCategoryId"];

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/workspaces", get(list).post(create))
        .route(
            "/api/workspaces/{id}",
            axum::routing::patch(update).delete(remove),
        )
}

pub(crate) fn job_filter(query: &HashMap<String, String>) -> (&'static str, Option<&str>) {
    match query.get("workspaceId").map(String::as_str) {
        None | Some("all") => ("?1 IS NULL", None),
        Some("uncategorized") => ("j.workspace_id IS ?1", None),
        Some(workspace_id) => ("j.workspace_id IS ?1", Some(workspace_id)),
    }
}

pub(crate) fn clip_filter(query: &HashMap<String, String>) -> (&'static str, Option<&str>) {
    match query.get("workspaceId").map(String::as_str) {
        None | Some("all") => ("?1 IS NULL", None),
        Some("uncategorized") => ("c.workspace_id IS ?1", None),
        Some(workspace_id) => ("c.workspace_id IS ?1", Some(workspace_id)),
    }
}

pub(crate) fn resolve_id<'a>(db: &Connection, value: &'a Value) -> ApiResult<Option<&'a str>> {
    if value.is_null() {
        return Ok(None);
    }
    let workspace_id = value
        .as_str()
        .ok_or_else(|| ApiError::bad("workspaceId must be a string or null"))?;
    db.query_row(
        "SELECT 1 FROM workspaces WHERE id=?1",
        [workspace_id],
        |_| Ok(()),
    )?;
    Ok(Some(workspace_id))
}

pub(crate) fn caption_context(
    db: &Connection,
    workspace_id: Option<&str>,
) -> ApiResult<Option<WorkspaceCaptionContext>> {
    let Some(id) = workspace_id else {
        return Ok(None);
    };
    let preset = db
        .query_row(
            "SELECT preset_json FROM workspaces WHERE id=?1",
            [id],
            |row| db::json_field(row, "preset_json", Value::Null),
        )
        .optional()?;
    Ok(preset
        .as_ref()
        .and_then(WorkspaceCaptionContext::from_value))
}

fn name(raw: &Value) -> ApiResult<String> {
    let value = raw
        .as_str()
        .ok_or_else(|| ApiError::bad("Workspace name must be a string"))?
        .split(|c: char| c.is_whitespace() || c == '\u{feff}')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if value.is_empty() || value.chars().count() > MAX_NAME {
        return Err(ApiError::bad("Workspace name must be 1–40 characters"));
    }
    Ok(value)
}

fn option<'a>(value: &'a Value, field: &str, allowed: &[&str]) -> ApiResult<Option<&'a str>> {
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_str()
        .filter(|value| allowed.contains(value))
        .map(Some)
        .ok_or_else(|| ApiError::bad(format!("Invalid workspace {field}")))
}

fn clean_preset(db: &Connection, mut preset: Value) -> ApiResult<Value> {
    if !preset.is_null() {
        preset = templates::sanitize_settings(preset)?;
        let context = WorkspaceCaptionContext::from_value(&preset);
        let fields = preset.as_object_mut().unwrap();
        let has_fields = !fields.is_empty();
        for key in CAPTION_CONTEXT_FIELDS.iter().chain(ENGAGEMENT_FIELDS) {
            fields.remove(*key);
        }
        if let Some(Value::Object(context)) = context.map(|value| json!(value)) {
            fields.extend(context);
        }
        if has_fields && fields.is_empty() {
            return Ok(Value::Null);
        }
        templates::prune_assets(db, &mut preset)?;
    }
    Ok(preset)
}

fn stored_preset(value: &Value) -> Option<String> {
    (!value.is_null()).then(|| value.to_string())
}

fn map_workspace(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>("id")?,
        "name": row.get::<_, String>("name")?,
        "color": row.get::<_, Option<String>>("color")?,
        "icon": row.get::<_, Option<String>>("icon")?,
        "preset": db::json_field(row, "preset_json", Value::Null)?,
        "jobsCount": row.get::<_, i64>("jobs_count")?,
        "createdAt": row.get::<_, String>("created_at")?,
        "updatedAt": row.get::<_, String>("updated_at")?,
    }))
}

fn view(db: &Connection, mut workspace: Value) -> ApiResult<Value> {
    let preset = clean_preset(db, workspace["preset"].take())?;
    if let Some(fields) = preset.as_object().filter(|fields| {
        !fields.is_empty()
            && fields
                .keys()
                .all(|key| CAPTION_CONTEXT_FIELDS.contains(&key.as_str()))
    }) {
        workspace["captionContext"] = json!(fields);
    } else {
        workspace["preset"] = preset;
    }
    Ok(workspace)
}

fn get_workspace(db: &Connection, workspace_id: &str) -> ApiResult<Value> {
    Ok(db.query_row(
        &format!("{SELECT_WORKSPACE} WHERE w.id=?1"),
        [workspace_id],
        map_workspace,
    )?)
}

async fn list(State(state): State<AppState>) -> ApiResult<Json<Vec<Value>>> {
    let db = state.db();
    let mut stmt = db.prepare(&format!(
        "{SELECT_WORKSPACE} ORDER BY created_at ASC, id ASC"
    ))?;
    let rows = stmt.query_map([], map_workspace)?;
    let workspaces = rows
        .map(|row| view(&db, row?))
        .collect::<ApiResult<Vec<_>>>()?;
    Ok(Json(workspaces))
}

async fn create(
    State(state): State<AppState>,
    body: Result<Json<Map<String, Value>>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(mut raw) = body.map_err(ApiError::bad)?;
    let name = name(raw.get("name").unwrap_or(&Value::Null))?;
    let preset = raw.remove("preset").unwrap_or(Value::Null);
    let color = option(raw.get("color").unwrap_or(&Value::Null), "color", COLORS)?;
    let icon = option(raw.get("icon").unwrap_or(&Value::Null), "icon", ICONS)?;
    let db = state.db();
    let preset = clean_preset(&db, preset)?;
    let workspace_id = id();
    let inserted = db.execute(
        "INSERT INTO workspaces (id,name,color,icon,preset_json,created_at,updated_at)
         SELECT ?1,?2,?3,?4,?5,?6,?6 WHERE (SELECT COUNT(*) FROM workspaces) < ?7",
        params![
            workspace_id,
            name,
            color,
            icon,
            stored_preset(&preset),
            now(),
            MAX_WORKSPACES
        ],
    )?;
    if inserted == 0 {
        return Err(ApiError::bad(
            "The workspace library is limited to 30 items",
        ));
    }
    Ok((
        StatusCode::CREATED,
        Json(view(&db, get_workspace(&db, &workspace_id)?)?),
    ))
}

async fn update(
    State(state): State<AppState>,
    Param(workspace_id): Param<String>,
    body: Result<Json<Map<String, Value>>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(mut raw) = body.map_err(ApiError::bad)?;
    let db = state.db();
    let existing = get_workspace(&db, &workspace_id)?;
    let preset_provided = raw.contains_key("preset");
    let preset = match raw.remove("preset") {
        Some(mut value) => {
            if let Some(fields) = value.as_object_mut() {
                for &key in ENGAGEMENT_FIELDS {
                    if let Some(saved) = existing["preset"].get(key) {
                        fields.entry(key).or_insert_with(|| saved.clone());
                    }
                }
                if !CAPTION_CONTEXT_FIELDS
                    .iter()
                    .any(|key| fields.contains_key(*key))
                {
                    for &key in CAPTION_CONTEXT_FIELDS {
                        if let Some(saved) = existing["preset"].get(key) {
                            fields.insert(key.to_owned(), saved.clone());
                        }
                    }
                }
            }
            clean_preset(&db, value)?
        }
        None => existing["preset"].clone(),
    };
    let name = raw.get("name").map(name).transpose()?;
    let color = raw
        .get("color")
        .map(|value| option(value, "color", COLORS))
        .transpose()?;
    let icon = raw
        .get("icon")
        .map(|value| option(value, "icon", ICONS))
        .transpose()?;
    if name.is_some() || color.is_some() || icon.is_some() || preset_provided {
        db.execute(
            "UPDATE workspaces SET name=?2,color=?3,icon=?4,preset_json=?5,updated_at=?6 WHERE id=?1",
            params![
                workspace_id,
                name.as_deref().or_else(|| existing["name"].as_str()),
                color.unwrap_or_else(|| existing["color"].as_str()),
                icon.unwrap_or_else(|| existing["icon"].as_str()),
                stored_preset(&preset),
                now(),
            ],
        )?;
    }
    Ok(Json(view(&db, get_workspace(&db, &workspace_id)?)?))
}

async fn remove(
    State(state): State<AppState>,
    Param(workspace_id): Param<String>,
) -> ApiResult<StatusCode> {
    if state
        .db()
        .execute("DELETE FROM workspaces WHERE id=?1", [workspace_id])?
        == 0
    {
        return Err(ApiError::missing());
    }
    Ok(StatusCode::NO_CONTENT)
}
