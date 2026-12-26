use super::*;
use anyhow::Context;
use dartclip_core::{
    llm::{LlmClient, LlmConfig, LlmEndpoint, LlmStatusTracker, DEFAULT_IMAGE_GEN_MODEL},
    stt::{SttConfig, DEFAULT_STT_FALLBACK_MODEL},
};
use serde::{Deserialize, Serialize};
use std::{io::Write, time::Duration};

const SETTINGS: &str = "desktop-settings.json";
const SECRETS: &str = "desktop-secrets.json";
const COOKIES: &str = "cookies.txt";
const COOKIES_MAX: usize = 2 * 1024 * 1024;
const SERVICE: &str = "site.rencraft.dartclip";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(180);
const TEST_TIMEOUT: Duration = Duration::from_secs(30);
const GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta/openai";

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Preferences {
    nine_router_url: String,
    nine_router_model: String,
    gemini_model: String,
    openai_model: String,
    #[serde(rename = "imageGenModel", default)]
    image_gen_model: Option<String>,
    stt_base_url: String,
    stt_model: String,
    video_encoder: String,
    publish_api_base_url: String,
    #[serde(flatten)]
    extra: serde_json::Map<String, Value>,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            nine_router_url: "http://localhost:20128/v1".into(),
            nine_router_model: String::new(),
            gemini_model: "gemini-2.5-flash".into(),
            openai_model: "gpt-4o-mini".into(),
            image_gen_model: None,
            stt_base_url: "https://api.groq.com/openai/v1".into(),
            stt_model: "whisper-large-v3-turbo".into(),
            video_encoder: "libx264".into(),
            publish_api_base_url: String::new(),
            extra: serde_json::Map::new(),
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Secrets {
    nine_router_api_key: String,
    gemini_api_key: String,
    openai_api_key: String,
    stt_api_key: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Patch {
    nine_router_url: Option<String>,
    nine_router_model: Option<String>,
    gemini_model: Option<String>,
    openai_model: Option<String>,
    #[serde(rename = "imageGenModel", default)]
    image_gen_model: Option<String>,
    video_encoder: Option<String>,
    nine_router_api_key: Option<String>,
    gemini_api_key: Option<String>,
    openai_api_key: Option<String>,
    stt_base_url: Option<String>,
    stt_model: Option<String>,
    stt_api_key: Option<String>,
    clear_stt_api_key: Option<bool>,
    publish_api_base_url: Option<String>,
    ytdlp_cookies: Option<String>,
    #[serde(default)]
    clear_ytdlp_cookies: bool,
    #[serde(default)]
    clear_nine_router_api_key: bool,
    #[serde(default)]
    clear_gemini_api_key: bool,
    #[serde(default)]
    clear_openai_api_key: bool,
}

pub(crate) struct Store {
    dir: PathBuf,
    prefs: Preferences,
    secrets: Secrets,
    entry: Option<keyring::Entry>,
    encrypted: bool,
    pub(crate) tracker: Option<LlmStatusTracker>,
}

fn read_optional<T: serde::de::DeserializeOwned>(path: &Path) -> anyhow::Result<Option<T>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(
            serde_json::from_slice(&bytes)
                .with_context(|| format!("Invalid {}", path.display()))?,
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn persist_private(path: &Path, value: &impl Serialize) -> anyhow::Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    serde_json::to_writer_pretty(&mut file, value)?;
    file.flush()?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

fn http_url<'a>(url: &'a str, label: &str) -> ApiResult<&'a str> {
    let url = url.trim().trim_end_matches('/');
    if !url.is_empty() {
        let parsed =
            reqwest::Url::parse(url).map_err(|_| ApiError::bad(format!("Invalid {label} URL")))?;
        if !matches!(parsed.scheme(), "http" | "https")
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err(ApiError::bad(format!(
                "{label} must be an HTTP(S) base URL without login, query or fragment"
            )));
        }
    }
    Ok(url)
}

pub(crate) fn publish_api_base(url: &str) -> ApiResult<&str> {
    let url = url.trim();
    if !url.is_empty()
        && (url.len() > 512
            || url
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
            || !url.split_once("://").is_some_and(|(scheme, host)| {
                (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
                    && !host.is_empty()
                    && !host.starts_with('/')
            }))
    {
        return Err(ApiError::bad("Invalid Web API URL"));
    }
    let mut base = http_url(url, "Web API")?;
    while let Some(stripped) = base
        .strip_suffix("/api")
        .filter(|part| !part.ends_with(":/"))
    {
        base = stripped.trim_end_matches('/');
    }
    Ok(base)
}

pub(crate) fn image_gen_model(value: &str) -> ApiResult<Option<&str>> {
    let model = value.trim();
    if model.chars().count() > 120 {
        return Err(ApiError::bad("Image model must be 120 characters or fewer"));
    }
    Ok((!model.is_empty()).then_some(model))
}

impl Store {
    pub(crate) fn open(dir: &Path) -> anyhow::Result<Self> {
        let prefs = read_optional(&dir.join(SETTINGS))?.unwrap_or_default();
        let entry = if cfg!(any(
            target_os = "macos",
            target_os = "linux",
            target_os = "windows"
        )) && std::env::var_os("CI").is_none()
        {
            keyring::Entry::new(SERVICE, &dir.to_string_lossy()).ok()
        } else {
            None
        };
        let (secure, mut encrypted) = match entry.as_ref().map(keyring::Entry::get_password) {
            Some(Ok(value)) => (
                Some(serde_json::from_str(&value).context("Invalid Keychain settings")?),
                true,
            ),
            Some(Err(keyring::Error::NoEntry)) => (None, true),
            _ => (None, false),
        };
        // A fallback file overrides older Keychain values, including after a clear in headless mode.
        let fallback = read_optional(&dir.join(SECRETS))?;
        if fallback.is_some() {
            encrypted = false;
        }
        let store = Self {
            dir: dir.into(),
            prefs,
            secrets: fallback.or(secure).unwrap_or_default(),
            entry,
            encrypted,
            tracker: None,
        };
        store.sync_cookies_env();
        Ok(store)
    }
    fn cookies_path(&self) -> PathBuf {
        self.dir.join(COOKIES)
    }
    /// yt-dlp reads `YTDLP_COOKIES_FILE` (see dartclip-core tools::apply_cookies).
    /// ponytail: process-wide env; fine for the single-user desktop, switch to a per-job option if multi-tenant.
    fn sync_cookies_env(&self) {
        let path = self.cookies_path();
        if path.is_file() {
            std::env::set_var("YTDLP_COOKIES_FILE", &path);
        } else if std::env::var_os("YTDLP_COOKIES_FILE").is_some_and(|v| v == path.as_os_str()) {
            std::env::remove_var("YTDLP_COOKIES_FILE");
        }
    }
    pub(crate) fn encoder(&self) -> &str {
        &self.prefs.video_encoder
    }
    pub(crate) fn providers(&self) -> Vec<Provider> {
        [
            (
                "9router",
                self.prefs.nine_router_url.as_str(),
                &self.prefs.nine_router_model,
                &self.secrets.nine_router_api_key,
            ),
            (
                "gemini",
                GEMINI_BASE_URL,
                &self.prefs.gemini_model,
                &self.secrets.gemini_api_key,
            ),
            (
                "openai",
                "https://api.openai.com/v1",
                &self.prefs.openai_model,
                &self.secrets.openai_api_key,
            ),
        ]
        .into_iter()
        .filter(|(_, url, model, key)| !url.is_empty() && !model.is_empty() && !key.is_empty())
        .map(|(name, base_url, model, api_key)| Provider {
            name,
            endpoint: LlmEndpoint {
                base_url: base_url.into(),
                model: model.clone(),
                api_key: api_key.clone(),
            },
        })
        .collect()
    }
    pub(crate) fn image_endpoint(&self) -> Option<LlmEndpoint> {
        [
            (
                self.prefs.nine_router_url.as_str(),
                &self.secrets.nine_router_api_key,
                DEFAULT_IMAGE_GEN_MODEL,
            ),
            (
                "https://api.openai.com/v1",
                &self.secrets.openai_api_key,
                "gpt-image-1",
            ),
            (
                GEMINI_BASE_URL,
                &self.secrets.gemini_api_key,
                "gemini-2.5-flash-image",
            ),
        ]
        .into_iter()
        .find(|(url, key, _)| !url.trim().is_empty() && !key.trim().is_empty())
        .map(|(base_url, api_key, default_model)| LlmEndpoint {
            base_url: base_url.into(),
            api_key: api_key.clone(),
            model: self
                .prefs
                .image_gen_model
                .as_deref()
                .map(str::trim)
                .filter(|model| !model.is_empty())
                .unwrap_or(default_model)
                .into(),
        })
    }
    pub(crate) fn stt_config(&self) -> Option<SttConfig> {
        let prefs = &self.prefs;
        let secrets = &self.secrets;
        if !prefs.stt_base_url.trim().is_empty()
            && !secrets.stt_api_key.trim().is_empty()
            && !prefs.stt_model.trim().is_empty()
        {
            let mut config = SttConfig::new(prefs.stt_base_url.trim(), secrets.stt_api_key.trim());
            config.model = prefs.stt_model.trim().into();
            let (base_url, api_key, model) = [
                (
                    prefs.nine_router_url.trim(),
                    secrets.nine_router_api_key.trim(),
                    DEFAULT_STT_FALLBACK_MODEL,
                ),
                (
                    GEMINI_BASE_URL,
                    secrets.gemini_api_key.trim(),
                    prefs.gemini_model.trim(),
                ),
            ]
            .into_iter()
            .find(|(url, key, model)| !url.is_empty() && !key.is_empty() && !model.is_empty())
            .unwrap_or(("", "", ""));
            return Some(config.with_fallback(base_url, api_key, model));
        }
        if !prefs.nine_router_url.is_empty() && !secrets.nine_router_api_key.is_empty() {
            return Some(SttConfig::new(
                &prefs.nine_router_url,
                &secrets.nine_router_api_key,
            ));
        }

        let openai = !secrets.openai_api_key.is_empty();
        let gemini = !secrets.gemini_api_key.is_empty();
        if !(openai || gemini && !prefs.gemini_model.is_empty()) {
            return None;
        }
        let (base_url, api_key, model) = if openai {
            (
                "https://api.openai.com/v1",
                secrets.openai_api_key.as_str(),
                "whisper-1",
            )
        } else {
            ("", "", "")
        };
        let mut config = SttConfig::new(base_url, api_key);
        config.model = model.into();
        Some(if gemini {
            config.with_fallback(
                GEMINI_BASE_URL,
                &secrets.gemini_api_key,
                &prefs.gemini_model,
            )
        } else {
            config.with_fallback("", "", "")
        })
    }
    pub(crate) fn stt_status(&self) -> (bool, Option<String>) {
        match self.stt_config() {
            Some(cfg) if cfg.is_configured() => {
                let model = if cfg.whisper_configured() {
                    cfg.model
                } else {
                    cfg.fallback_model
                };
                (true, Some(model))
            }
            _ => (false, None),
        }
    }
    fn view(&self, clips: &Path) -> Value {
        fn hint(key: &str) -> Option<String> {
            let chars: Vec<_> = key.chars().collect();
            if chars.is_empty() {
                None
            } else if chars.len() <= 7 {
                Some("…".into())
            } else {
                Some(format!(
                    "{}…{}",
                    if key.starts_with("sk-") { "sk-" } else { "" },
                    chars[chars.len() - 4..].iter().collect::<String>()
                ))
            }
        }
        let mut value = json!({
            "nineRouterUrl": self.prefs.nine_router_url,
            "nineRouterModel": self.prefs.nine_router_model,
            "geminiModel": self.prefs.gemini_model,
            "openaiModel": self.prefs.openai_model,
            "imageGenModel": self.prefs.image_gen_model,
            "sttBaseUrl": self.prefs.stt_base_url,
            "sttModel": self.prefs.stt_model,
            "videoEncoder": self.prefs.video_encoder,
            "publishApiBaseUrl": self.prefs.publish_api_base_url,
        });
        for (label, field, key) in [
            (
                "NineRouter",
                "nineRouter",
                &self.secrets.nine_router_api_key,
            ),
            ("Gemini", "gemini", &self.secrets.gemini_api_key),
            ("Openai", "openai", &self.secrets.openai_api_key),
            ("Stt", "stt", &self.secrets.stt_api_key),
        ] {
            value[format!("has{label}ApiKey")] = json!(!key.is_empty());
            value[format!("{field}ApiKeyHint")] = json!(hint(key));
        }
        value["hasYtdlpCookies"] = json!(self.cookies_path().is_file());
        value["encryptionAvailable"] = json!(self.encrypted);
        value["clipsDir"] = json!(clips);
        value
    }
    fn update(&mut self, patch: Patch) -> ApiResult<()> {
        let mut prefs = self.prefs.clone();
        let mut secrets = self.secrets.clone();
        if let Some(url) = patch.nine_router_url {
            prefs.nine_router_url = http_url(&url, "9Router")?.into();
        }
        if let Some(url) = patch.stt_base_url {
            prefs.stt_base_url = http_url(&url, "STT")?.into();
        }
        if let Some(url) = patch.publish_api_base_url {
            prefs.publish_api_base_url = publish_api_base(&url)?.into();
        }
        if let Some(value) = patch.image_gen_model {
            prefs.image_gen_model = image_gen_model(&value)?.map(str::to_owned);
        }
        for (dst, value) in [
            (&mut prefs.nine_router_model, patch.nine_router_model),
            (&mut prefs.gemini_model, patch.gemini_model),
            (&mut prefs.openai_model, patch.openai_model),
            (&mut prefs.stt_model, patch.stt_model),
        ] {
            if let Some(value) = value {
                *dst = value.trim().to_owned();
            }
        }
        if let Some(value) = patch.video_encoder {
            if !matches!(value.as_str(), "h264_videotoolbox" | "libx264") {
                return Err(ApiError::bad("Unknown video encoder"));
            }
            prefs.video_encoder = value;
        }
        let cookies = self.cookies_path();
        if patch.clear_ytdlp_cookies {
            match std::fs::remove_file(&cookies) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        } else if let Some(text) = patch
            .ytdlp_cookies
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if text.len() > COOKIES_MAX || text.contains('\0') {
                return Err(ApiError::bad("Invalid cookies file"));
            }
            let mut file =
                tempfile::NamedTempFile::new_in(&self.dir).map_err(anyhow::Error::from)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file.as_file()
                    .set_permissions(std::fs::Permissions::from_mode(0o600))
                    .map_err(anyhow::Error::from)?;
            }
            file.write_all(text.as_bytes())
                .map_err(anyhow::Error::from)?;
            file.write_all(b"\n").map_err(anyhow::Error::from)?;
            file.as_file().sync_all().map_err(anyhow::Error::from)?;
            file.persist(&cookies)
                .map_err(|e| anyhow::Error::from(e.error))?;
        }
        self.sync_cookies_env();
        let mut keys_changed = false;
        for (dst, value, clear) in [
            (
                &mut secrets.nine_router_api_key,
                patch.nine_router_api_key,
                patch.clear_nine_router_api_key,
            ),
            (
                &mut secrets.gemini_api_key,
                patch.gemini_api_key,
                patch.clear_gemini_api_key,
            ),
            (
                &mut secrets.openai_api_key,
                patch.openai_api_key,
                patch.clear_openai_api_key,
            ),
            (
                &mut secrets.stt_api_key,
                patch.stt_api_key,
                patch.clear_stt_api_key.unwrap_or(false),
            ),
        ] {
            if clear {
                dst.clear();
                keys_changed = true;
            } else if let Some(value) = value.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if HeaderValue::from_str(value).is_err() || value.len() > 8192 {
                    return Err(ApiError::bad("Invalid API key"));
                }
                *dst = value.into();
                keys_changed = true;
            }
        }
        if keys_changed {
            let serialized = serde_json::to_string(&secrets).map_err(anyhow::Error::from)?;
            let fallback = self.dir.join(SECRETS);
            let empty = secrets.nine_router_api_key.is_empty()
                && secrets.gemini_api_key.is_empty()
                && secrets.openai_api_key.is_empty()
                && secrets.stt_api_key.is_empty();
            let secured = self.entry.as_ref().is_some_and(|entry| {
                if empty {
                    matches!(
                        entry.delete_credential(),
                        Ok(()) | Err(keyring::Error::NoEntry)
                    )
                } else {
                    entry.set_password(&serialized).is_ok()
                }
            });
            if secured {
                match std::fs::remove_file(&fallback) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
                self.encrypted = true;
            } else {
                persist_private(&fallback, &secrets)?;
                self.encrypted = false;
            }
            self.secrets = secrets;
            self.tracker = None;
        }
        persist_private(&self.dir.join(SETTINGS), &prefs)?;
        self.prefs = prefs;
        self.tracker = None;
        Ok(())
    }
}

#[derive(Clone)]
pub(crate) struct Provider {
    name: &'static str,
    endpoint: LlmEndpoint,
}
impl Provider {
    fn client(&self, timeout: Duration) -> anyhow::Result<LlmClient> {
        LlmClient::new(LlmConfig {
            primary: self.endpoint.clone(),
            timeout,
            ..Default::default()
        })
    }
}

pub(crate) async fn view(State(state): State<AppState>) -> Json<Value> {
    Json(state.settings().view(&state.0.config.clips_dir))
}
pub(crate) async fn patch(
    State(state): State<AppState>,
    Json(patch): Json<Patch>,
) -> ApiResult<Json<Value>> {
    tokio::task::spawn_blocking(move || {
        let mut store = state.settings();
        store.update(patch)?;
        Ok(Json(store.view(&state.0.config.clips_dir)))
    })
    .await
    .map_err(anyhow::Error::from)?
}
pub(crate) async fn status(State(state): State<AppState>) -> Json<Value> {
    let store = state.settings();
    let providers = store.providers();
    let last = store
        .tracker
        .as_ref()
        .and_then(|tracker| tracker.snapshot().last_call);
    let (stt_configured, stt_model) = store.stt_status();
    Json(json!({
        "workerOnline": true,
        "configured": !providers.is_empty(),
        "model": providers.first().map(|p| &p.endpoint.model),
        "lastCall": last,
        "updatedAt": now(),
        "sttConfigured": stt_configured,
        "sttModel": stt_model,
    }))
}
pub(crate) async fn test(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let providers = state.settings().providers();
    if providers.is_empty() {
        return Ok(Json(
            json!({"ok":false,"configured":false,"error":"No LLM provider configured"}),
        ));
    }
    let mut last = None;
    for p in providers {
        let client = p.client(TEST_TIMEOUT)?;
        state.settings().tracker = Some(client.status_tracker());
        match client.ping().await {
            Ok(()) => {
                return Ok(Json(
                    json!({"ok":true,"configured":true,"provider":p.name,"model":p.endpoint.model,"baseUrl":p.endpoint.base_url}),
                ))
            }
            Err(e) => last = Some(e.to_string()),
        }
    }
    Ok(Json(json!({"ok":false,"configured":true,"error":last})))
}

/// Try each configured endpoint with the core caption/brief parser.
pub(crate) async fn caption(
    state: &AppState,
    req: &dartclip_core::models::CaptionRequest,
) -> ApiResult<dartclip_core::models::CaptionResult> {
    let providers = state.settings().providers();
    for p in providers {
        let client = p.client(REQUEST_TIMEOUT)?;
        state.settings().tracker = Some(client.status_tracker());
        match client.regenerate_caption(req).await {
            Ok(result) => return Ok(result),
            Err(err) => {
                let key = p.endpoint.api_key.trim();
                let mut reason = err.to_string();
                if !key.is_empty() {
                    reason = reason.replace(key, "[redacted]");
                }
                eprintln!("Caption regeneration failed: {reason:?}");
            }
        }
    }
    Err(ApiError::unavailable("caption_unavailable"))
}
pub(crate) async fn expand(state: &AppState, brief: &str) -> ApiResult<String> {
    let providers = state.settings().providers();
    for p in providers {
        let client = p.client(REQUEST_TIMEOUT)?;
        state.settings().tracker = Some(client.status_tracker());
        if let Ok(result) = client.expand_brief(brief).await {
            return Ok(result);
        }
    }
    Err(ApiError::unavailable("brief_unavailable"))
}

// The engine config supports one fallback. A private per-pipeline adapter preserves
// all three providers without re-running downloads or changing the core crate.
pub(crate) struct PipelineLlm {
    pub(crate) client: LlmClient,
    relay: Option<tokio::task::JoinHandle<()>>,
}
impl Drop for PipelineLlm {
    fn drop(&mut self) {
        if let Some(relay) = &self.relay {
            relay.abort();
        }
    }
}
impl PipelineLlm {
    pub(crate) async fn new(
        providers: Vec<Provider>,
        image: Option<LlmEndpoint>,
    ) -> anyhow::Result<Option<Self>> {
        if providers.is_empty() && image.is_none() {
            return Ok(None);
        }
        let mut config = LlmConfig {
            primary: providers
                .first()
                .map(|provider| provider.endpoint.clone())
                .unwrap_or_default(),
            timeout: REQUEST_TIMEOUT,
            ..Default::default()
        };
        if let Some(image) = image {
            config.image_base_url = image.base_url;
            config.image_api_key = image.api_key;
            config.image_model = image.model;
        }
        if providers.len() <= 2 {
            config.fallback = providers.get(1).map(|p| p.endpoint.clone());
            return Ok(Some(Self {
                client: LlmClient::new(config)?,
                relay: None,
            }));
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let token = id();
        config.primary.base_url = format!("http://{}", listener.local_addr()?);
        config.primary.api_key = token.clone();
        config.timeout = REQUEST_TIMEOUT * providers.len() as u32 + Duration::from_secs(5);
        let client = LlmClient::new(config)?;
        let http = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let router = Router::new().route(
            "/chat/completions",
            post(
                move |headers: axum::http::HeaderMap, Json(mut body): Json<Value>| {
                    let providers = providers.clone();
                    let http = http.clone();
                    let auth = format!("Bearer {token}");
                    async move {
                        if headers
                            .get(header::AUTHORIZATION)
                            .and_then(|h| h.to_str().ok())
                            != Some(auth.as_str())
                        {
                            return StatusCode::UNAUTHORIZED.into_response();
                        }
                        for p in providers {
                            let base = p.endpoint.base_url.trim_end_matches('/');
                            let url = if base.ends_with("/chat/completions") {
                                base.to_owned()
                            } else {
                                format!("{base}/chat/completions")
                            };
                            body["model"] = json!(p.endpoint.model);
                            let Ok(response) = http
                                .post(url)
                                .bearer_auth(p.endpoint.api_key)
                                .header(reqwest::header::ACCEPT, "application/json")
                                .header("x-9router-token-saver", "off")
                                .json(&body)
                                .send()
                                .await
                            else {
                                continue;
                            };
                            if !response.status().is_success() {
                                continue;
                            }
                            let Ok(body) = response.text().await else {
                                continue;
                            };
                            if let Some(content) = dartclip_core::llm::extract_chat_content(&body) {
                                return Json(json!({"choices":[{"message":{"content":content}}]}))
                                    .into_response();
                            }
                        }
                        StatusCode::BAD_GATEWAY.into_response()
                    }
                },
            ),
        );
        let relay = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Ok(Some(Self {
            client,
            relay: Some(relay),
        }))
    }
}
