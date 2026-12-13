use super::*;
use axum::extract::{rejection::JsonRejection, Path as Param};
use dartclip_core::models::{
    CaptionOptions, ClipGoal, HookDisplayMode, HookOverlayDuration, MicroPromptBadge,
    WorkspaceCaptionContext,
};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde_json::Map;
use std::collections::HashSet;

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
const ENGAGEMENT_FIELDS: &[&str] = &[
    "hookDisplayMode",
    "hookOverlayDuration",
    "microPrompt",
    "youtubeCategoryId",
];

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
    let mut preset = workspace_preset(db, workspace_id)?;
    if let Some(fields) = preset.as_object_mut() {
        fields.remove("microPrompt");
        fields.remove("microPromptBadge");
        fields.remove("youtubeCategoryId");
    }
    Ok(WorkspaceCaptionContext::from_value(&preset))
}

fn workspace_preset(db: &Connection, workspace_id: Option<&str>) -> ApiResult<Value> {
    Ok(db
        .query_row(
            "SELECT preset_json FROM workspaces WHERE id=?1",
            [workspace_id],
            |row| db::json_field(row, "preset_json", Value::Null),
        )
        .optional()?
        .unwrap_or(Value::Null))
}

pub(crate) fn apply_caption_context(
    db: &Connection,
    options: &mut CaptionOptions,
    workspace_id: Option<&str>,
) -> ApiResult<()> {
    let mut fields = match json!(caption_context(db, workspace_id)?) {
        Value::Object(fields) => fields,
        _ => Map::new(),
    };
    if let Value::Object(overrides) = json!(options.workspace_context) {
        fields.extend(overrides);
    }
    options.workspace_context = WorkspaceCaptionContext::from_value(&Value::Object(fields));
    if options.clip_goal.is_none() {
        options.clip_goal = options
            .workspace_context
            .as_ref()
            .and_then(|context| context.default_clip_goal);
    }
    Ok(())
}

pub(crate) fn apply_engagement_defaults(
    db: &Connection,
    raw: &mut Value,
    workspace_id: Option<&str>,
) -> ApiResult<()> {
    let mut defaults = engagement_fields(&workspace_preset(db, workspace_id)?)?;
    defaults
        .entry("hookDisplayMode")
        .or_insert(json!(HookDisplayMode::LiveOverlay));
    defaults
        .entry("hookOverlayDuration")
        .or_insert(json!(HookOverlayDuration::default()));
    if let Some(fields) = raw.as_object_mut() {
        for (key, value) in defaults {
            if key == "hookDisplayMode" || key == "hookOverlayDuration" {
                if fields.get(&key).is_none_or(Value::is_null) {
                    let alias = if key == "hookDisplayMode" {
                        "hook_display_mode"
                    } else {
                        "hook_overlay_duration"
                    };
                    fields.insert(key, fields.get(alias).cloned().unwrap_or(value));
                }
            } else if key != "microPrompt"
                || (!fields.contains_key("microPromptBadge")
                    && !fields.contains_key("micro_prompt_badge"))
            {
                fields.entry(key).or_insert(value);
            }
        }
    }
    Ok(())
}

fn engagement_fields(raw: &Value) -> ApiResult<Map<String, Value>> {
    let mut settings = Map::new();
    for &key in ENGAGEMENT_FIELDS {
        let value = raw.get(key).or_else(|| {
            (key == "microPrompt")
                .then(|| raw.get("microPromptBadge"))
                .flatten()
        });
        let Some(value) = value else { continue };
        let setting = if value.is_null() {
            Value::Null
        } else {
            match key {
                "hookDisplayMode" => HookDisplayMode::from_value(value).map(|mode| json!(mode)),
                "hookOverlayDuration" => {
                    HookOverlayDuration::from_value(value).map(|duration| json!(duration))
                }
                "microPrompt" => MicroPromptBadge::from_value(value).map(|prompt| json!(prompt)),
                "youtubeCategoryId" => value
                    .as_str()
                    .map(str::trim)
                    .filter(|id| id.bytes().all(|byte| byte.is_ascii_digit()))
                    .map(|id| {
                        if id.is_empty() {
                            Value::Null
                        } else {
                            json!(id)
                        }
                    }),
                _ => unreachable!(),
            }
            .ok_or_else(|| ApiError::bad(format!("Invalid {key}")))?
        };
        settings.insert(key.to_owned(), setting);
    }
    Ok(settings)
}

pub(crate) fn validate_selection(raw: &Value) -> ApiResult<()> {
    engagement_fields(raw)?;
    if !raw["clipGoal"].is_null() && ClipGoal::from_value(&raw["clipGoal"]).is_none() {
        return Err(ApiError::bad("Invalid clipGoal"));
    }
    for (key, max) in [("niche", 100), ("brandVoice", 300), ("channelHandle", 100)] {
        if !raw[key].is_null()
            && !raw[key]
                .as_str()
                .is_some_and(|value| value.chars().count() <= max)
        {
            return Err(ApiError::bad(format!("Invalid {key}")));
        }
    }
    Ok(())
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

fn clean_preset(db: &Connection, mut preset: Value, strict_write: bool) -> ApiResult<Value> {
    if !preset.is_null() {
        preset = if strict_write {
            templates::sanitize_settings_write(preset)?
        } else {
            templates::sanitize_settings(preset)?
        };
        let engagement = engagement_fields(&preset)?;
        let fields = preset.as_object_mut().unwrap();
        let has_fields = !fields.is_empty();
        for key in ENGAGEMENT_FIELDS.iter().chain(&["microPromptBadge"]) {
            fields.remove(*key);
        }
        let context = WorkspaceCaptionContext::from_value(&preset);
        let fields = preset.as_object_mut().unwrap();
        for key in CAPTION_CONTEXT_FIELDS {
            fields.remove(*key);
        }
        if let Some(Value::Object(context)) = context.map(|value| json!(value)) {
            fields.extend(context);
        }
        fields.extend(engagement.into_iter().filter(|(_, value)| !value.is_null()));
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

fn take_social_account_ids(raw: &mut Map<String, Value>) -> ApiResult<Option<String>> {
    let Some(value) = raw.remove("socialAccountIds") else {
        return Ok(None);
    };
    let ids = serde_json::from_value::<Option<Vec<String>>>(value).map_err(ApiError::bad)?;
    Ok(ids.map(|mut ids| {
        let mut seen = HashSet::new();
        ids.retain(|id| seen.insert(id.clone()));
        json!(ids).to_string()
    }))
}

fn clear_other_assignments(
    db: &Connection,
    workspace_id: &str,
    account_ids: &str,
) -> ApiResult<()> {
    db.execute(
        "UPDATE workspaces
         SET social_account_ids_json = (
             SELECT json_group_array(value) FROM json_each(social_account_ids_json)
             WHERE value NOT IN (SELECT value FROM json_each(?2))
         ), updated_at=?3
         WHERE id<>?1 AND EXISTS (
             SELECT 1 FROM json_each(social_account_ids_json)
             WHERE value IN (SELECT value FROM json_each(?2))
         )",
        params![workspace_id, account_ids, now()],
    )?;
    Ok(())
}

fn map_workspace(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>("id")?,
        "name": row.get::<_, String>("name")?,
        "color": row.get::<_, Option<String>>("color")?,
        "icon": row.get::<_, Option<String>>("icon")?,
        "preset": db::json_field(row, "preset_json", Value::Null)?,
        "socialAccountIds": db::json_field(row, "social_account_ids_json", json!([]))?,
        "jobsCount": row.get::<_, i64>("jobs_count")?,
        "createdAt": row.get::<_, String>("created_at")?,
        "updatedAt": row.get::<_, String>("updated_at")?,
    }))
}

fn view(db: &Connection, mut workspace: Value) -> ApiResult<Value> {
    let preset = clean_preset(db, workspace["preset"].take(), false)?;
    for (key, value) in engagement_fields(&preset)? {
        workspace[key] = value;
    }
    if let Some(fields) = preset.as_object().filter(|fields| {
        !fields.is_empty()
            && fields.keys().all(|key| {
                CAPTION_CONTEXT_FIELDS.contains(&key.as_str())
                    || ENGAGEMENT_FIELDS.contains(&key.as_str())
            })
    }) {
        workspace["captionContext"] = json!(WorkspaceCaptionContext::from_value(&Value::Object(
            fields
                .iter()
                .filter(|(key, _)| CAPTION_CONTEXT_FIELDS.contains(&key.as_str()))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        )));
        if workspace["captionContext"].is_null() {
            workspace.as_object_mut().unwrap().remove("captionContext");
        }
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
    let social_account_ids = take_social_account_ids(&mut raw)?.unwrap_or_else(|| "[]".to_owned());
    let name = name(raw.get("name").unwrap_or(&Value::Null))?;
    let mut preset = raw.remove("preset").unwrap_or(Value::Null);
    let color = option(raw.get("color").unwrap_or(&Value::Null), "color", COLORS)?;
    let icon = option(raw.get("icon").unwrap_or(&Value::Null), "icon", ICONS)?;
    let mut db = state.db();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut engagement = engagement_fields(&preset)?;
    engagement.extend(engagement_fields(&Value::Object(raw.clone()))?);
    for (key, default) in [
        ("hookDisplayMode", json!(HookDisplayMode::LiveOverlay)),
        ("hookOverlayDuration", json!(HookOverlayDuration::default())),
    ] {
        if engagement.get(key).is_none_or(Value::is_null) {
            engagement.insert(key.to_owned(), default);
        }
    }
    set_engagement(&mut preset, engagement)?;
    let preset = clean_preset(&tx, preset, true)?;
    let workspace_id = id();
    let inserted = tx.execute(
        "INSERT INTO workspaces (id,name,color,icon,preset_json,social_account_ids_json,created_at,updated_at)
         SELECT ?1,?2,?3,?4,?5,?6,?7,?7 WHERE (SELECT COUNT(*) FROM workspaces) < ?8",
        params![
            workspace_id,
            name,
            color,
            icon,
            stored_preset(&preset),
            social_account_ids,
            now(),
            MAX_WORKSPACES
        ],
    )?;
    if inserted == 0 {
        return Err(ApiError::bad(
            "The workspace library is limited to 30 items",
        ));
    }
    clear_other_assignments(&tx, &workspace_id, &social_account_ids)?;
    let workspace = view(&tx, get_workspace(&tx, &workspace_id)?)?;
    tx.commit()?;
    Ok((StatusCode::CREATED, Json(workspace)))
}

fn set_engagement(preset: &mut Value, engagement: Map<String, Value>) -> ApiResult<()> {
    if preset.is_null() && !engagement.is_empty() {
        *preset = json!({});
    }
    if !preset.is_null() {
        let fields = preset
            .as_object_mut()
            .ok_or_else(|| ApiError::bad("Template settings must be an object"))?;
        fields.remove("microPromptBadge");
        fields.extend(engagement);
    }
    Ok(())
}

async fn update(
    State(state): State<AppState>,
    Param(workspace_id): Param<String>,
    body: Result<Json<Map<String, Value>>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(mut raw) = body.map_err(ApiError::bad)?;
    let social_account_ids = take_social_account_ids(&mut raw)?;
    let mut db = state.db();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing = get_workspace(&tx, &workspace_id)?;
    let preset_provided = raw.contains_key("preset");
    let mut engagement = engagement_fields(&existing["preset"])?;
    let mut preset = match raw.remove("preset") {
        Some(mut value) => {
            engagement.extend(engagement_fields(&value)?);
            if let Some(fields) = value.as_object_mut() {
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
            value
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
    let patch = engagement_fields(&Value::Object(raw.clone()))?;
    let engagement_provided = !patch.is_empty();
    engagement.extend(patch);
    set_engagement(&mut preset, engagement)?;
    let preset = clean_preset(&tx, preset, preset_provided)?;
    if name.is_some()
        || color.is_some()
        || icon.is_some()
        || preset_provided
        || engagement_provided
        || social_account_ids.is_some()
    {
        tx.execute(
            "UPDATE workspaces SET name=?2,color=?3,icon=?4,preset_json=?5,updated_at=?6,
                 social_account_ids_json=COALESCE(?7,social_account_ids_json) WHERE id=?1",
            params![
                workspace_id,
                name.as_deref().or_else(|| existing["name"].as_str()),
                color.unwrap_or_else(|| existing["color"].as_str()),
                icon.unwrap_or_else(|| existing["icon"].as_str()),
                stored_preset(&preset),
                now(),
                social_account_ids,
            ],
        )?;
    }
    if let Some(ids) = social_account_ids {
        clear_other_assignments(&tx, &workspace_id, &ids)?;
    }
    let workspace = view(&tx, get_workspace(&tx, &workspace_id)?)?;
    tx.commit()?;
    Ok(Json(workspace))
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
