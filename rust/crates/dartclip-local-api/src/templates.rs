use super::*;
use axum::extract::{rejection::JsonRejection, Path as Param};
use dartclip_core::models::WATERMARK_MAX_PER_JOB;
use rusqlite::{params, Connection, OptionalExtension, Row};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/templates", get(list).post(create))
        .route(
            "/api/templates/{id}",
            axum::routing::patch(update).delete(remove),
        )
}

const MAX_TEMPLATES: i64 = 30;
const MAX_NAME: usize = 60;

struct Template {
    id: String,
    name: String,
    is_default: bool,
    settings: Value,
    created: String,
    updated: String,
}

impl Template {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        let text: String = row.get("settings_json")?;
        let settings = serde_json::from_str(&text).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                row.as_ref()
                    .column_index("settings_json")
                    .unwrap_or_default(),
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?;
        Ok(Self {
            id: row.get("id")?,
            name: row.get("name")?,
            is_default: row.get("is_default")?,
            settings,
            created: row.get("created_at")?,
            updated: row.get("updated_at")?,
        })
    }

    fn view(mut self, db: &Connection) -> ApiResult<Value> {
        self.settings = sanitize_settings(self.settings)?;
        prune_assets(db, &mut self.settings)?;
        Ok(json!({
            "id": self.id,
            "name": self.name,
            "isDefault": self.is_default,
            "settings": self.settings,
            "createdAt": self.created,
            "updatedAt": self.updated,
        }))
    }
}

fn name(raw: &Value) -> ApiResult<String> {
    let value = raw
        .as_str()
        .map(|value| value.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiError::bad("Template name is required"))?;
    if value.chars().count() > MAX_NAME {
        return Err(ApiError::bad("Template name must be at most 60 characters"));
    }
    Ok(value)
}

fn strip_server_fields(value: &mut Value) {
    match value {
        Value::Array(items) => {
            for item in items {
                strip_server_fields(item);
            }
        }
        Value::Object(fields) => {
            for key in ["filePath", "resolvedText", "resolvedPlatform"] {
                fields.remove(key);
            }
            for value in fields.values_mut() {
                strip_server_fields(value);
            }
        }
        _ => {}
    }
}

pub(crate) fn sanitize_settings_write(value: Value) -> ApiResult<Value> {
    if !value.is_object() {
        return Err(ApiError::bad("Template settings must be an object"));
    }
    if let Some(crop) = value.get("freeCrop") {
        if crop.as_object().is_some_and(|obj| obj.contains_key("layers"))
            && dartclip_core::models::FreeCrop::from_value(crop).is_none()
        {
            return Err(ApiError::bad(
                "freeCrop.layers must contain 1 to 4 valid normalized crop layers",
            ));
        }
    }
    sanitize_settings(value)
}

pub(crate) fn sanitize_settings(mut value: Value) -> ApiResult<Value> {
    if !value.is_object() {
        return Err(ApiError::bad("Template settings must be an object"));
    }
    if let Some(layers) = value.get_mut("watermarks").and_then(Value::as_array_mut) {
        for layer in layers.iter_mut().take(WATERMARK_MAX_PER_JOB) {
            if let Some(fields) = layer.as_object_mut() {
                if fields
                    .get("text")
                    .is_some_and(|text| !assets::valid_watermark_text(text))
                {
                    fields.remove("text");
                }
            }
        }
    }
    strip_server_fields(&mut value);
    let is_free_crop = value.get("reframe").and_then(Value::as_str) == Some("free_crop");
    if !is_free_crop {
        if let Some(fields) = value.as_object_mut() {
            fields.remove("freeCrop");
        }
    } else if let Some(crop) = value.get_mut("freeCrop") {
        *crop = json!(dartclip_core::models::FreeCrop::from_value(crop));
    }
    if let Some(split) = value.get_mut("splitScreen").and_then(Value::as_object_mut) {
        let is_three = split.get("layout").and_then(Value::as_str) == Some("three_panel");
        if !is_three && split.get("loopSecondary").and_then(Value::as_bool) == Some(true) {
            split.insert("loopSecondary".into(), json!(true));
        } else {
            split.remove("loopSecondary");
        }
    }
    Ok(value)
}

fn exists(db: &Connection, table: &str, id: &str) -> ApiResult<bool> {
    let query = format!("SELECT 1 FROM {table} WHERE id=?1");
    Ok(db.query_row(&query, [id], |_| Ok(())).optional()?.is_some())
}

pub(crate) fn prune_assets(db: &Connection, settings: &mut Value) -> ApiResult<()> {
    if let Some(watermarks) = settings.get_mut("watermarks").and_then(Value::as_array_mut) {
        let mut kept = Vec::with_capacity(watermarks.len().min(WATERMARK_MAX_PER_JOB));
        for watermark in watermarks.drain(..).take(WATERMARK_MAX_PER_JOB) {
            let valid = match watermark["watermarkId"].as_str() {
                Some(id) => exists(db, "watermarks", id)?,
                None => false,
            };
            if valid {
                kept.push(watermark);
            }
        }
        *watermarks = kept;
    }
    if let Some(outro_id) = settings["outroId"].as_str() {
        if !exists(db, "outros", outro_id)? {
            settings["outroId"] = Value::Null;
        }
    }
    if let Some(clips) = settings
        .get_mut("splitScreen")
        .and_then(|split| split.get_mut("clips"))
        .and_then(Value::as_array_mut)
    {
        let mut kept = Vec::with_capacity(clips.len().min(10));
        for clip in clips.drain(..).take(10) {
            let valid = match clip["kind"].as_str() {
                Some("upload") => match clip["mediaId"].as_str() {
                    Some(id) => exists(db, "media_assets", id)?,
                    None => false,
                },
                Some("clip") => match clip["clipId"].as_str() {
                    Some(id) => exists(db, "clips", id)?,
                    None => false,
                },
                Some("url") => clip["url"]
                    .as_str()
                    .is_some_and(|url| matches!(reqwest::Url::parse(url), Ok(parsed) if matches!(parsed.scheme(), "http" | "https"))),
                _ => false,
            };
            if valid {
                kept.push(clip);
            }
        }
        *clips = kept;
    }
    Ok(())
}

fn get_template(db: &Connection, id: &str) -> ApiResult<Template> {
    db.query_row(
        "SELECT * FROM workspace_templates WHERE id=?1",
        [id],
        Template::read,
    )
    .optional()?
    .ok_or_else(ApiError::missing)
}

async fn list(State(state): State<AppState>) -> ApiResult<Json<Vec<Value>>> {
    let db = state.db();
    let mut stmt = db.prepare(
        "SELECT * FROM workspace_templates ORDER BY is_default DESC, updated_at DESC, rowid DESC LIMIT 30",
    )?;
    let templates = stmt
        .query_map([], Template::read)?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(|template| template.view(&db))
        .collect::<ApiResult<Vec<_>>>()?;
    Ok(Json(templates))
}

async fn create(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    if !raw.is_object() {
        return Err(ApiError::bad("Request body must be an object"));
    }
    let template_name = name(&raw["name"])?;
    let mut settings = sanitize_settings_write(raw["settings"].clone())?;
    let make_default = match raw["isDefault"].as_bool() {
        Some(value) => value,
        None if raw["isDefault"].is_null() => false,
        None => return Err(ApiError::bad("isDefault must be a boolean")),
    };
    let mut db = state.db();
    prune_assets(&db, &mut settings)?;
    let count: i64 = db.query_row("SELECT count(*) FROM workspace_templates", [], |row| {
        row.get(0)
    })?;
    if count >= MAX_TEMPLATES {
        return Err(ApiError::bad("The template library is limited to 30 items"));
    }
    let template_id = id();
    let at = now();
    let transaction = db.transaction()?;
    if make_default {
        transaction.execute(
            "UPDATE workspace_templates SET is_default=0 WHERE is_default=1",
            [],
        )?;
    }
    transaction.execute(
        "INSERT INTO workspace_templates (id,name,is_default,settings_json,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?5)",
        params![template_id, template_name, make_default, settings.to_string(), at],
    )?;
    transaction.commit()?;
    Ok((
        StatusCode::CREATED,
        Json(get_template(&db, &template_id)?.view(&db)?),
    ))
}

async fn update(
    State(state): State<AppState>,
    Param(template_id): Param<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    if !raw.is_object() {
        return Err(ApiError::bad("Request body must be an object"));
    }
    let mut db = state.db();
    let existing = get_template(&db, &template_id)?;
    let next_name = match raw.get("name") {
        Some(value) => name(value)?,
        None => existing.name,
    };
    let mut settings = match raw.get("settings") {
        Some(value) => sanitize_settings_write(value.clone())?,
        None => existing.settings,
    };
    prune_assets(&db, &mut settings)?;
    let make_default = match raw.get("isDefault") {
        Some(value) => value
            .as_bool()
            .ok_or_else(|| ApiError::bad("isDefault must be a boolean"))?,
        None => existing.is_default,
    };
    let transaction = db.transaction()?;
    if make_default {
        transaction.execute(
            "UPDATE workspace_templates SET is_default=0 WHERE id<>?1 AND is_default=1",
            [&template_id],
        )?;
    }
    transaction.execute(
        "UPDATE workspace_templates SET name=?2,is_default=?3,settings_json=?4,updated_at=?5 WHERE id=?1",
        params![template_id, next_name, make_default, settings.to_string(), now()],
    )?;
    transaction.commit()?;
    Ok(Json(get_template(&db, &template_id)?.view(&db)?))
}

async fn remove(
    State(state): State<AppState>,
    Param(template_id): Param<String>,
) -> ApiResult<StatusCode> {
    if state
        .db()
        .execute("DELETE FROM workspace_templates WHERE id=?1", [template_id])?
        == 0
    {
        return Err(ApiError::missing());
    }
    Ok(StatusCode::NO_CONTENT)
}
