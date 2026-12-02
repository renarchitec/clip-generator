use super::*;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::{
    extract::{Path as Param, Query},
    http::HeaderMap,
    response::Html,
};
use rusqlite::params;
use serde::Deserialize;
use serde_json::json;
use settings::{hex_encode, SocialApps};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub(crate) const NOT_CONFIGURED: &str =
    "Add this platform's developer credentials in Settings, then connect again.";

pub(crate) struct Pending {
    pub state: String,
    pub platform: String,
    pub verifier: String,
    pub redirect_uri: String,
    pub expires_ms: i64,
}

pub(crate) struct ReadyApps {
    pub youtube: Option<(String, String)>,
    pub instagram: Option<(String, String, String)>,
    pub tiktok: Option<(String, String)>,
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/social/app-credentials", get(credentials).put(save_credentials))
        .route("/api/social/providers", get(providers))
        .route("/api/social/accounts", get(accounts))
        .route("/api/social/accounts/{id}", axum::routing::delete(remove_account))
        .route("/api/social/accounts/{id}/tiktok/creator-info", get(creator_info))
        .route("/api/social/youtube/connect", get(connect_youtube))
        .route("/api/social/instagram/connect", get(connect_instagram))
        .route("/api/social/tiktok/connect", get(connect_tiktok))
        .route("/api/social/youtube/callback", get(callback_youtube))
        .route("/api/social/instagram/callback", get(callback_instagram))
        .route("/api/social/tiktok/callback", get(callback_tiktok))
}

pub(crate) fn ready_apps(state: &AppState) -> ReadyApps {
    let saved = state.settings().social_apps();
    ReadyApps {
        youtube: pair(&saved.youtube_client_id, &saved.youtube_client_secret),
        instagram: triple(
            &saved.instagram_client_id,
            &saved.instagram_client_secret,
            &saved.instagram_config_id,
        ),
        tiktok: pair_key(&saved.tiktok_client_key, &saved.tiktok_client_secret),
    }
}

async fn credentials(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    Json(view(&state.settings().social_apps(), &redirects(&headers)))
}

async fn save_credentials(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let mut apps = state.settings().social_apps();
    apply_patch(&mut apps, &body)?;
    state.settings().save_social_apps(apps.clone())?;
    Ok(Json(view(&apps, &redirects(&headers))))
}

async fn providers(State(state): State<AppState>) -> Json<Value> {
    let apps = ready_apps(&state);
    Json(json!([
        {"platform": "youtube", "configured": apps.youtube.is_some(), "available": true},
        {"platform": "instagram", "configured": apps.instagram.is_some(), "available": true},
        {"platform": "tiktok", "configured": apps.tiktok.is_some(), "available": true},
    ]))
}

async fn accounts(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let db = state.db();
    let mut stmt = db.prepare(
        "SELECT id, platform, display_name, avatar_url, created_at, expires_at, refresh_token_enc FROM social_accounts ORDER BY created_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        let expires: Option<String> = row.get(5)?;
        let refresh: Option<String> = row.get(6)?;
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "platform": row.get::<_, String>(1)?,
            "displayName": row.get::<_, String>(2)?,
            "avatarUrl": row.get::<_, Option<String>>(3)?,
            "connectedAt": row.get::<_, String>(4)?,
            "expiresAt": expires,
            "needsReconnect": needs_reconnect(expires.as_deref(), refresh.as_deref()),
        }))
    })?;
    Ok(Json(json!(rows.collect::<Result<Vec<_>, _>>()?)))
}

async fn remove_account(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<StatusCode> {
    let account = load_account(&state, &id)?;
    if let Ok(token) = decrypt_account_token(&state, &account.access_enc) {
        let apps = ready_apps(&state);
        let _ = revoke(&account.platform, &token, &apps).await;
    }
    let changed = state.db().execute("DELETE FROM social_accounts WHERE id=?", [&id])?;
    if changed == 0 {
        return Err(ApiError::missing());
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn creator_info(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<Json<Value>> {
    let account = load_account(&state, &id)?;
    if account.platform != "tiktok" {
        return Err(ApiError::bad("platform_unavailable"));
    }
    let token = access_token(&state, &id).await?;
    let data = tiktok_post("/v2/post/publish/creator_info/query/", &token, json!({})).await.map_err(ApiError::bad)?;
    let options = data["privacy_level_options"]
        .as_array()
        .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect::<Vec<_>>())
        .unwrap_or_default();
    Ok(Json(json!({
        "nickname": data["creator_nickname"].as_str().unwrap_or(&account.display_name),
        "username": data["creator_username"].as_str().unwrap_or(""),
        "avatarUrl": data["creator_avatar_url"].as_str(),
        "privacyLevelOptions": options,
        "commentDisabled": data["comment_disabled"].as_bool().unwrap_or(false),
        "duetDisabled": data["duet_disabled"].as_bool().unwrap_or(false),
        "stitchDisabled": data["stitch_disabled"].as_bool().unwrap_or(false),
        "maxVideoPostDurationSec": data["max_video_post_duration_sec"].as_i64().unwrap_or(0),
    })))
}

async fn connect_youtube(State(state): State<AppState>, headers: HeaderMap) -> Response {
    connect(&state, &headers, "youtube").await
}
async fn connect_instagram(State(state): State<AppState>, headers: HeaderMap) -> Response {
    connect(&state, &headers, "instagram").await
}
async fn connect_tiktok(State(state): State<AppState>, headers: HeaderMap) -> Response {
    connect(&state, &headers, "tiktok").await
}
async fn callback_youtube(State(state): State<AppState>, Query(query): Query<CallbackQuery>) -> Response {
    callback(&state, "youtube", query).await
}
async fn callback_instagram(State(state): State<AppState>, Query(query): Query<CallbackQuery>) -> Response {
    callback(&state, "instagram", query).await
}
async fn callback_tiktok(State(state): State<AppState>, Query(query): Query<CallbackQuery>) -> Response {
    callback(&state, "tiktok", query).await
}

async fn connect(state: &AppState, headers: &HeaderMap, platform: &str) -> Response {
    let apps = ready_apps(state);
    let uris = redirects(headers);
    let redirect_uri = match platform {
        "youtube" => uris.youtube,
        "instagram" => uris.instagram,
        "tiktok" => uris.tiktok,
        _ => return page(NOT_CONFIGURED),
    };
    let Some(url) = authorize_url(platform, &apps, &redirect_uri) else {
        return page(NOT_CONFIGURED);
    };
    let state_key = random_token(43);
    let pending = Pending {
        state: state_key.clone(),
        platform: platform.to_owned(),
        verifier: random_token(64),
        redirect_uri: redirect_uri.clone(),
        expires_ms: chrono::Utc::now().timestamp_millis() + 600_000,
    };
    let location = url(&pending);
    state.oauth().insert(state_key, pending);
    (
        StatusCode::FOUND,
        [(axum::http::header::LOCATION, location)],
    )
        .into_response()
}

fn authorize_url<'a>(
    platform: &str,
    apps: &'a ReadyApps,
    redirect_uri: &'a str,
) -> Option<Box<dyn Fn(&Pending) -> String + 'a>> {
    match platform {
        "youtube" => {
            let (id, _) = apps.youtube.clone()?;
            Some(Box::new(move |pending: &Pending| {
                let mut url = reqwest::Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap();
                url.query_pairs_mut()
                    .append_pair("client_id", &id)
                    .append_pair("redirect_uri", redirect_uri)
                    .append_pair("response_type", "code")
                    .append_pair("scope", "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly")
                    .append_pair("state", &state_of(pending))
                    .append_pair("code_challenge", &pkce_s256(&pending.verifier))
                    .append_pair("code_challenge_method", "S256")
                    .append_pair("access_type", "offline")
                    .append_pair("prompt", "consent")
                    .append_pair("include_granted_scopes", "true");
                url.to_string()
            }))
        }
        "instagram" => {
            let (id, _, config) = apps.instagram.clone()?;
            Some(Box::new(move |pending: &Pending| {
                let mut url = reqwest::Url::parse("https://www.facebook.com/dialog/oauth").unwrap();
                url.query_pairs_mut()
                    .append_pair("client_id", &id)
                    .append_pair("config_id", &config)
                    .append_pair("display", "popup")
                    .append_pair("override_default_response_type", "true")
                    .append_pair("redirect_uri", redirect_uri)
                    .append_pair("response_type", "code")
                    .append_pair("state", &state_of(pending))
                    .append_pair("prompt", "login");
                url.to_string()
            }))
        }
        "tiktok" => {
            let (key, _) = apps.tiktok.clone()?;
            Some(Box::new(move |pending: &Pending| {
                let mut url = reqwest::Url::parse("https://www.tiktok.com/v2/auth/authorize/").unwrap();
                url.query_pairs_mut()
                    .append_pair("client_key", &key)
                    .append_pair("scope", "user.info.basic,video.upload,video.publish")
                    .append_pair("response_type", "code")
                    .append_pair("redirect_uri", redirect_uri)
                    .append_pair("state", &state_of(pending))
                    .append_pair("code_challenge", &pkce_hex(&pending.verifier))
                    .append_pair("code_challenge_method", "S256")
                    .append_pair("disable_auto_auth", "1");
                url.to_string()
            }))
        }
        _ => None,
    }
}

fn state_of(pending: &Pending) -> String {
    pending.state.clone()
}

async fn callback(state: &AppState, platform: &str, query: CallbackQuery) -> Response {
    if query.error.is_some() {
        return page("Sign-in was cancelled or didn't finish. Try again.");
    }
    let Some(code) = query.code.filter(|code| !code.trim().is_empty()) else {
        return page("Sign-in was cancelled or didn't finish. Try again.");
    };
    let Some(key) = query.state else {
        return page("The sign-in link expired. Try connecting again.");
    };
    let Some(pending) = state.oauth().remove(&key) else {
        return page("The sign-in link expired. Try connecting again.");
    };
    if pending.platform != platform || chrono::Utc::now().timestamp_millis() > pending.expires_ms {
        return page("The sign-in link expired. Try connecting again.");
    }
    let apps = ready_apps(state);
    let tokens = match exchange(platform, &apps, &pending, code.trim().trim_end_matches("#_")).await {
        Ok(tokens) => tokens,
        Err(message) => return page(&message),
    };
    let profile = match fetch_profile(platform, &tokens).await {
        Ok(profile) => profile,
        Err(message) => return page(&message),
    };
    if let Err(error) = store_account(state, platform, &profile, &tokens).await {
        return page(&error.1);
    }
    page("Return to DartClip. This account is connected.")
}

#[derive(Deserialize)]
struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

struct Tokens {
    access: String,
    refresh: Option<String>,
    expires_in: Option<i64>,
    scopes: Vec<String>,
}

struct Profile {
    external_id: String,
    display_name: String,
    avatar_url: Option<String>,
}

async fn exchange(platform: &str, apps: &ReadyApps, pending: &Pending, code: &str) -> Result<Tokens, String> {
    match platform {
        "youtube" => {
            let Some((id, secret)) = &apps.youtube else {
                return Err(NOT_CONFIGURED.into());
            };
            let body = form(&[
                ("code", code),
                ("client_id", id),
                ("client_secret", secret),
                ("redirect_uri", &pending.redirect_uri),
                ("grant_type", "authorization_code"),
                ("code_verifier", &pending.verifier),
            ]);
            token_json("https://oauth2.googleapis.com/token", &body).await
        }
        "tiktok" => {
            let Some((key, secret)) = &apps.tiktok else {
                return Err(NOT_CONFIGURED.into());
            };
            let body = form(&[
                ("client_key", key),
                ("client_secret", secret),
                ("code", code),
                ("grant_type", "authorization_code"),
                ("redirect_uri", &pending.redirect_uri),
                ("code_verifier", &pending.verifier),
            ]);
            token_json("https://open.tiktokapis.com/v2/oauth/token/", &body).await
        }
        "instagram" => {
            let Some((id, secret, _)) = &apps.instagram else {
                return Err(NOT_CONFIGURED.into());
            };
            exchange_facebook(id, secret, code, &pending.redirect_uri).await
        }
        _ => Err(NOT_CONFIGURED.into()),
    }
}

async fn exchange_facebook(id: &str, secret: &str, code: &str, redirect_uri: &str) -> Result<Tokens, String> {
    let mut url = reqwest::Url::parse("https://graph.facebook.com/v27.0/oauth/access_token").unwrap();
    url.query_pairs_mut()
        .append_pair("client_id", id)
        .append_pair("client_secret", secret)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("code", code);
    let first = http().get(url.clone()).send().await.map_err(|_| "We couldn't finish signing in to the platform. Try again.".to_owned())?;
    let response = if first.status().is_success() {
        first
    } else {
        let mut retry = reqwest::Url::parse("https://graph.facebook.com/v27.0/oauth/access_token").unwrap();
        retry.query_pairs_mut()
            .append_pair("client_id", id)
            .append_pair("client_secret", secret)
            .append_pair("code", code);
        http().get(retry).send().await.map_err(|_| "We couldn't finish signing in to the platform. Try again.".to_owned())?
    };
    json_tokens(response).await
}

async fn token_json(url: &str, body: &str) -> Result<Tokens, String> {
    let response = http()
        .post(url)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(body.to_owned())
        .send()
        .await
        .map_err(|_| "We couldn't finish signing in to the platform. Try again.".to_owned())?;
    json_tokens(response).await
}

async fn json_tokens(response: reqwest::Response) -> Result<Tokens, String> {
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    let data = if body.get("access_token").is_some() { &body } else { &body["data"] };
    let Some(access) = data["access_token"].as_str().filter(|token| !token.is_empty()) else {
        let _ = status;
        return Err("We couldn't finish signing in to the platform. Try again.".into());
    };
    let refresh = data["refresh_token"].as_str().filter(|token| !token.is_empty()).map(str::to_owned);
    let expires_in = data["expires_in"].as_i64().filter(|value| *value > 0);
    let scopes = data["scope"]
        .as_str()
        .map(|scope| scope.split([',', ' ']).filter(|item| !item.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default();
    Ok(Tokens { access: access.to_owned(), refresh, expires_in, scopes })
}

async fn fetch_profile(platform: &str, tokens: &Tokens) -> Result<Profile, String> {
    match platform {
        "youtube" => {
            let mut url = reqwest::Url::parse("https://www.googleapis.com/youtube/v3/channels").unwrap();
            url.query_pairs_mut().append_pair("part", "snippet").append_pair("mine", "true");
            let body = authed_json(http().get(url), &tokens.access).await?;
            let channel = &body["items"][0];
            let id = channel["id"].as_str().filter(|id| !id.is_empty());
            let title = channel["snippet"]["title"].as_str().filter(|title| !title.is_empty());
            let (Some(id), Some(title)) = (id, title) else {
                return Err("That account has no channel to publish to. Create one first, then connect again.".into());
            };
            Ok(Profile {
                external_id: id.to_owned(),
                display_name: title.to_owned(),
                avatar_url: channel["snippet"]["thumbnails"]["default"]["url"].as_str().map(str::to_owned),
            })
        }
        "tiktok" => {
            let body = authed_json(
                http().get("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url"),
                &tokens.access,
            )
            .await?;
            let user = &body["data"]["user"];
            let Some(id) = user["open_id"].as_str().filter(|id| !id.is_empty()) else {
                return Err("We signed in but couldn't read your channel. Try again.".into());
            };
            Ok(Profile {
                external_id: id.to_owned(),
                display_name: user["display_name"].as_str().filter(|name| !name.is_empty()).unwrap_or("TikTok").to_owned(),
                avatar_url: user["avatar_url"].as_str().map(str::to_owned),
            })
        }
        "instagram" => {
            let mut url = reqwest::Url::parse("https://graph.facebook.com/v27.0/me/assigned_instagram_accounts").unwrap();
            url.query_pairs_mut().append_pair("fields", "id,username,name,profile_picture_url");
            let body = authed_json(http().get(url), &tokens.access).await?;
            let first = &body["data"][0];
            let Some(id) = first["id"].as_str().filter(|id| !id.is_empty()) else {
                return Err("We signed in but couldn't read your channel. Try again.".into());
            };
            let username = first["username"].as_str().unwrap_or("");
            let name = first["name"].as_str().filter(|name| !name.is_empty()).unwrap_or(username);
            Ok(Profile {
                external_id: id.to_owned(),
                display_name: if name.is_empty() { "Instagram".into() } else { name.to_owned() },
                avatar_url: first["profile_picture_url"].as_str().map(str::to_owned),
            })
        }
        _ => Err(NOT_CONFIGURED.into()),
    }
}

async fn authed_json(request: reqwest::RequestBuilder, token: &str) -> Result<Value, String> {
    let response = request
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|_| "We signed in but couldn't read your channel. Try again.".to_owned())?;
    if !response.status().is_success() {
        return Err("We signed in but couldn't read your channel. Try again.".into());
    }
    response.json().await.map_err(|_| "We signed in but couldn't read your channel. Try again.".into())
}

async fn store_account(state: &AppState, platform: &str, profile: &Profile, tokens: &Tokens) -> ApiResult<()> {
    let key = state.settings().token_key()?;
    let access = encrypt_token(&tokens.access, &key)?;
    let refresh = tokens
        .refresh
        .as_deref()
        .map(|token| encrypt_token(token, &key))
        .transpose()?;
    let expires = tokens.expires_in.and_then(|seconds| {
        chrono::Utc::now().checked_add_signed(chrono::Duration::seconds(seconds)).map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    });
    let scopes = serde_json::to_string(&tokens.scopes).unwrap_or_else(|_| "[]".into());
    let stamp = now();
    state.db().execute(
        "INSERT INTO social_accounts (id, platform, external_id, display_name, avatar_url, access_token_enc, refresh_token_enc, expires_at, scopes_json, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10) ON CONFLICT(platform, external_id) DO UPDATE SET display_name=excluded.display_name, avatar_url=excluded.avatar_url, access_token_enc=excluded.access_token_enc, refresh_token_enc=excluded.refresh_token_enc, expires_at=excluded.expires_at, scopes_json=excluded.scopes_json, updated_at=excluded.updated_at",
        params![id(), platform, profile.external_id, profile.display_name, profile.avatar_url, access, refresh, expires, scopes, stamp],
    )?;
    Ok(())
}

pub(crate) async fn access_token(state: &AppState, account_id: &str) -> ApiResult<String> {
    let account = load_account(state, account_id)?;
    let key = state.settings().token_key()?;
    let current = decrypt_token(&account.access_enc, &key)?;
    let expired = account.expires_at.as_deref().and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok()).is_some_and(|time| time.timestamp() <= chrono::Utc::now().timestamp() + 60);
    if !expired {
        return Ok(current);
    }
    let refresh = account
        .refresh_enc
        .as_deref()
        .map(|value| decrypt_token(value, &key))
        .transpose()?;
    let apps = ready_apps(state);
    let refreshed = refresh_tokens(&account, refresh.as_deref(), &current, &apps).await.map_err(ApiError::bad)?;
    let access = encrypt_token(&refreshed.access, &key)?;
    let refresh = match &refreshed.refresh {
        Some(token) => Some(encrypt_token(token, &key)?),
        None => account.refresh_enc.clone(),
    };
    let expires = refreshed.expires_in.and_then(|seconds| {
        chrono::Utc::now().checked_add_signed(chrono::Duration::seconds(seconds)).map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    });
    state.db().execute(
        "UPDATE social_accounts SET access_token_enc=?, refresh_token_enc=?, expires_at=?, updated_at=? WHERE id=?",
        params![access, refresh, expires, now(), account.id],
    )?;
    Ok(refreshed.access)
}

async fn refresh_tokens(account: &AccountRow, refresh: Option<&str>, access: &str, apps: &ReadyApps) -> Result<Tokens, String> {
    match account.platform.as_str() {
        "youtube" => {
            let Some(refresh) = refresh else {
                return Err("Access expired. Reconnect the account in Settings.".into());
            };
            let Some((id, secret)) = &apps.youtube else {
                return Err(NOT_CONFIGURED.into());
            };
            token_json(
                "https://oauth2.googleapis.com/token",
                &form(&[("refresh_token", refresh), ("client_id", id), ("client_secret", secret), ("grant_type", "refresh_token")]),
            )
            .await
        }
        "tiktok" => {
            let Some(refresh) = refresh else {
                return Err("Access expired. Reconnect the account in Settings.".into());
            };
            let Some((key, secret)) = &apps.tiktok else {
                return Err(NOT_CONFIGURED.into());
            };
            token_json(
                "https://open.tiktokapis.com/v2/oauth/token/",
                &form(&[("client_key", key), ("client_secret", secret), ("grant_type", "refresh_token"), ("refresh_token", refresh)]),
            )
            .await
        }
        "instagram" if access.starts_with("EAA") => {
            let Some((id, secret, _)) = &apps.instagram else {
                return Err(NOT_CONFIGURED.into());
            };
            let mut url = reqwest::Url::parse("https://graph.facebook.com/v27.0/oauth/access_token").unwrap();
            url.query_pairs_mut()
                .append_pair("grant_type", "fb_exchange_token")
                .append_pair("client_id", id)
                .append_pair("client_secret", secret)
                .append_pair("fb_exchange_token", access);
            json_tokens(http().get(url).send().await.map_err(|_| "Could not reach Instagram, retry later".to_owned())?).await
        }
        _ => Err(NOT_CONFIGURED.into()),
    }
}

async fn revoke(platform: &str, token: &str, apps: &ReadyApps) {
    let _ = match platform {
        "youtube" => {
            http()
                .post("https://oauth2.googleapis.com/revoke")
                .header("content-type", "application/x-www-form-urlencoded")
                .body(form(&[("token", token)]))
                .send()
                .await
        }
        "tiktok" => {
            let Some((key, secret)) = &apps.tiktok else { return };
            http()
                .post("https://open.tiktokapis.com/v2/oauth/revoke/")
                .header("content-type", "application/x-www-form-urlencoded")
                .body(form(&[("client_key", key), ("client_secret", secret), ("token", token)]))
                .send()
                .await
        }
        _ => return,
    };
}

pub(crate) async fn tiktok_post(path: &str, token: &str, body: Value) -> Result<Value, String> {
    let response = http()
        .post(format!("https://open.tiktokapis.com{path}"))
        .header("authorization", format!("Bearer {token}"))
        .json(&body)
        .send()
        .await
        .map_err(|_| "Could not reach TikTok, retry later".to_owned())?;
    let status = response.status();
    let json: Value = response.json().await.unwrap_or(Value::Null);
    let code = json["error"]["code"].as_str().unwrap_or("ok");
    if !status.is_success() || (code != "ok" && !code.is_empty()) {
        return Err(if status.as_u16() == 401 { "Reconnect your TikTok account".into() } else { format!("TikTok publishing failed ({code})") });
    }
    Ok(json["data"].clone())
}

pub(crate) fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

struct AccountRow {
    id: String,
    platform: String,
    external_id: String,
    display_name: String,
    access_enc: String,
    refresh_enc: Option<String>,
    expires_at: Option<String>,
}

fn load_account(state: &AppState, id: &str) -> ApiResult<AccountRow> {
    let db = state.db();
    let row = db.query_row(
        "SELECT id, platform, external_id, display_name, access_token_enc, refresh_token_enc, expires_at FROM social_accounts WHERE id=?",
        [id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        },
    )?;
    Ok(AccountRow {
        id: row.0,
        platform: row.1,
        external_id: row.2,
        display_name: row.3,
        access_enc: row.4,
        refresh_enc: row.5,
        expires_at: row.6,
    })
}

pub(crate) fn account_external_id(state: &AppState, id: &str) -> ApiResult<String> {
    Ok(load_account(state, id)?.external_id)
}

fn decrypt_account_token(state: &AppState, stored: &str) -> ApiResult<String> {
    decrypt_token(stored, &state.settings().token_key()?)
}

fn encrypt_token(plain: &str, key: &[u8; 32]) -> ApiResult<String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| ApiError::bad("Could not store the account token."))?;
    let mut iv = [0u8; 12];
    iv.copy_from_slice(&uuid::Uuid::new_v4().into_bytes()[..12]);
    let encrypted = cipher
        .encrypt(Nonce::from_slice(&iv), plain.as_bytes())
        .map_err(|_| ApiError::bad("Could not store the account token."))?;
    Ok(format!("v1:{}:{}", hex_encode(&iv), hex_encode(&encrypted)))
}

fn decrypt_token(stored: &str, key: &[u8; 32]) -> ApiResult<String> {
    let mut parts = stored.split(':');
    if parts.next() != Some("v1") {
        return Err(ApiError::bad("Reconnect the account in Settings."));
    }
    let iv = decode_hex(parts.next().unwrap_or_default()).ok_or_else(|| ApiError::bad("Reconnect the account in Settings."))?;
    let ciphertext = decode_hex(parts.next().unwrap_or_default()).ok_or_else(|| ApiError::bad("Reconnect the account in Settings."))?;
    if iv.len() != 12 {
        return Err(ApiError::bad("Reconnect the account in Settings."));
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| ApiError::bad("Reconnect the account in Settings."))?;
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), ciphertext.as_ref())
        .map_err(|_| ApiError::bad("Reconnect the account in Settings."))?;
    String::from_utf8(plain).map_err(|_| ApiError::bad("Reconnect the account in Settings."))
}

fn decode_hex(value: &str) -> Option<Vec<u8>> {
    if value.len() % 2 != 0 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some(value.as_bytes().chunks(2).filter_map(|pair| u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()).collect())
}

struct Redirects {
    youtube: String,
    instagram: String,
    tiktok: String,
}

fn redirects(headers: &HeaderMap) -> Redirects {
    let host = headers.get(axum::http::header::HOST).and_then(|value| value.to_str().ok()).unwrap_or("127.0.0.1");
    let port = if let Some(rest) = host.strip_prefix('[') {
        rest.split_once("]:").and_then(|(_, port)| port.parse::<u16>().ok())
    } else {
        host.rsplit_once(':').and_then(|(_, port)| port.parse::<u16>().ok())
    };
    let port = port.map(|port| format!(":{port}")).unwrap_or_default();
    Redirects {
        youtube: format!("http://127.0.0.1{port}/api/social/youtube/callback"),
        instagram: format!("http://localhost{port}/api/social/instagram/callback"),
        tiktok: format!("http://127.0.0.1{port}/api/social/tiktok/callback"),
    }
}

fn view(apps: &SocialApps, uris: &Redirects) -> Value {
    let youtube_saved = pair(&apps.youtube_client_id, &apps.youtube_client_secret).is_some();
    let instagram_saved = triple(&apps.instagram_client_id, &apps.instagram_client_secret, &apps.instagram_config_id).is_some();
    let tiktok_saved = pair_key(&apps.tiktok_client_key, &apps.tiktok_client_secret).is_some();
    json!({
        "youtube": provider_view(&apps.youtube_client_id, &apps.youtube_client_secret, youtube_saved, &uris.youtube),
        "instagram": {
            "clientId": apps.instagram_client_id,
            "configId": apps.instagram_config_id,
            "secretConfigured": !apps.instagram_client_secret.is_empty(),
            "secretHint": mask_secret(&apps.instagram_client_secret),
            "saved": instagram_saved,
            "redirectUri": uris.instagram,
        },
        "tiktok": {
            "clientKey": apps.tiktok_client_key,
            "secretConfigured": !apps.tiktok_client_secret.is_empty(),
            "secretHint": mask_secret(&apps.tiktok_client_secret),
            "saved": tiktok_saved,
            "redirectUri": uris.tiktok,
        },
    })
}

fn provider_view(client_id: &str, secret: &str, saved: bool, redirect: &str) -> Value {
    json!({
        "clientId": client_id,
        "secretConfigured": !secret.is_empty(),
        "secretHint": mask_secret(secret),
        "saved": saved,
        "redirectUri": redirect,
    })
}

fn apply_patch(apps: &mut SocialApps, body: &Value) -> ApiResult<()> {
    let Some(record) = body.as_object() else {
        return Err(ApiError::bad("Request body must be an object."));
    };
    if !record.keys().any(|key| matches!(key.as_str(), "youtube" | "instagram" | "tiktok")) {
        return Err(ApiError::bad("Choose a platform to update."));
    }
    for platform in ["youtube", "instagram", "tiktok"] {
        let Some(patch) = record.get(platform) else { continue };
        let Some(fields) = patch.as_object() else {
            return Err(ApiError::bad(format!("{platform} must be an object.")));
        };
        if fields.get("clear").is_some() {
            if fields.get("clear") != Some(&json!(true)) {
                return Err(ApiError::bad(format!("{platform} clear must be true.")));
            }
            clear_platform(apps, platform);
            continue;
        }
        match platform {
            "youtube" => {
                if let Some(value) = fields.get("clientId") {
                    apps.youtube_client_id = field(value, "YouTube client ID")?;
                }
                if let Some(secret) = text(fields.get("clientSecret")) {
                    if !secret.is_empty() {
                        apps.youtube_client_secret = field(&json!(secret), "YouTube client secret")?;
                    }
                }
            }
            "instagram" => {
                if let Some(value) = fields.get("clientId") {
                    apps.instagram_client_id = field(value, "Instagram client ID")?;
                }
                if let Some(value) = fields.get("configId") {
                    apps.instagram_config_id = field(value, "Instagram config ID")?;
                }
                if let Some(secret) = text(fields.get("clientSecret")) {
                    if !secret.is_empty() {
                        apps.instagram_client_secret = field(&json!(secret), "Instagram client secret")?;
                    }
                }
            }
            _ => {
                if let Some(value) = fields.get("clientKey") {
                    apps.tiktok_client_key = field(value, "TikTok client key")?;
                }
                if let Some(secret) = text(fields.get("clientSecret")) {
                    if !secret.is_empty() {
                        apps.tiktok_client_secret = field(&json!(secret), "TikTok client secret")?;
                    }
                }
            }
        }
    }
    Ok(())
}

fn clear_platform(apps: &mut SocialApps, platform: &str) {
    match platform {
        "youtube" => {
            apps.youtube_client_id.clear();
            apps.youtube_client_secret.clear();
        }
        "instagram" => {
            apps.instagram_client_id.clear();
            apps.instagram_client_secret.clear();
            apps.instagram_config_id.clear();
        }
        _ => {
            apps.tiktok_client_key.clear();
            apps.tiktok_client_secret.clear();
        }
    }
}

fn field(value: &Value, label: &str) -> ApiResult<String> {
    let Some(text) = value.as_str() else {
        return Err(ApiError::bad(format!("{label} must be a string.")));
    };
    let trimmed = text.trim();
    if trimmed.chars().count() > 512 {
        return Err(ApiError::bad(format!("{label} is too long.")));
    }
    if trimmed.chars().any(|char| char.is_control()) {
        return Err(ApiError::bad(format!("{label} contains invalid characters.")));
    }
    Ok(trimmed.to_owned())
}

fn text(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(|value| value.trim().to_owned())
}

fn mask_secret(secret: &str) -> Option<String> {
    let value = secret.trim();
    if value.is_empty() {
        return None;
    }
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= 4 {
        return Some("••••".into());
    }
    Some(format!("••••{}", chars[chars.len() - 4..].iter().collect::<String>()))
}

fn pair(id: &str, secret: &str) -> Option<(String, String)> {
    let id = id.trim();
    let secret = secret.trim();
    if id.is_empty() || secret.is_empty() { None } else { Some((id.to_owned(), secret.to_owned())) }
}

fn pair_key(key: &str, secret: &str) -> Option<(String, String)> {
    pair(key, secret)
}

fn triple(id: &str, secret: &str, config: &str) -> Option<(String, String, String)> {
    let config = config.trim();
    pair(id, secret).filter(|_| !config.is_empty()).map(|(id, secret)| (id, secret, config.to_owned()))
}

fn needs_reconnect(expires: Option<&str>, refresh: Option<&str>) -> bool {
    let Some(expires) = expires.and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok()) else {
        return false;
    };
    expires.timestamp() <= chrono::Utc::now().timestamp() && refresh.unwrap_or("").is_empty()
}

fn form(pairs: &[(&str, &str)]) -> String {
    pairs.iter().map(|(key, value)| format!("{}={}", encode(key), encode(value))).collect::<Vec<_>>().join("&")
}

fn encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn pkce_s256(verifier: &str) -> String {
    b64url(&Sha256::digest(verifier.as_bytes()))
}

fn pkce_hex(verifier: &str) -> String {
    hex_encode(&Sha256::digest(verifier.as_bytes()))
}

fn b64url(data: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    let mut index = 0;
    while index + 3 <= data.len() {
        let chunk = ((data[index] as u32) << 16) | ((data[index + 1] as u32) << 8) | data[index + 2] as u32;
        out.push(TABLE[((chunk >> 18) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 12) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 6) & 63) as usize] as char);
        out.push(TABLE[(chunk & 63) as usize] as char);
        index += 3;
    }
    if index < data.len() {
        let mut chunk = (data[index] as u32) << 16;
        if data.len() - index == 2 {
            chunk |= (data[index + 1] as u32) << 8;
        }
        out.push(TABLE[((chunk >> 18) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 12) & 63) as usize] as char);
        if data.len() - index == 2 {
            out.push(TABLE[((chunk >> 6) & 63) as usize] as char);
        }
    }
    out
}

fn random_token(len: usize) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    let mut out = String::new();
    while out.len() < len {
        for byte in uuid::Uuid::new_v4().into_bytes() {
            out.push(ALPHABET[(byte as usize) % ALPHABET.len()] as char);
            if out.len() == len {
                break;
            }
        }
    }
    out
}

fn page(message: &str) -> Response {
    Html(format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>DartClip</title></head><body><p>{}</p></body></html>",
        message.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    ))
    .into_response()
}

impl AppState {
    fn oauth(&self) -> std::sync::MutexGuard<'_, HashMap<String, Pending>> {
        self.0.oauth.lock().unwrap_or_else(|error| error.into_inner())
    }
}
