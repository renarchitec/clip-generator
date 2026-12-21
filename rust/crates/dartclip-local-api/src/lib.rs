//! Loopback HTTP API for the embedded DartClip desktop application.
mod assets;
mod clip_merge;
mod db;
mod editor;
mod editor_nle;
pub mod editor_source;
mod jobs;
mod media;
mod media_assets;
mod settings;
mod source_info;
mod tasks;
mod templates;
mod tools_api;
mod workspaces;

use axum::{
    extract::{Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use dartclip_core::{
    models::{FrameRequest, JobData, PreviewRequest},
    pipeline::{
        CancellationToken, FaceAnalyzer, FacecamBox, Pipeline, PipelineConfig, SpeakerSegment,
    },
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
};
use tokio::sync::{broadcast, mpsc, oneshot, Semaphore};
use tower_http::cors::{AllowOrigin, CorsLayer};

#[derive(Debug, Clone)]
pub struct LocalApiConfig {
    pub data_dir: PathBuf,
    pub clips_dir: PathBuf,
    pub bind_addr: SocketAddr,
    pub fonts_dir: Option<PathBuf>,
    pub auto_install_tools: bool,
}
impl Default for LocalApiConfig {
    fn default() -> Self {
        let data_dir = std::env::var_os("DARTCLIP_DATA_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                std::env::var_os("HOME")
                    .or_else(|| std::env::var_os("USERPROFILE"))
                    .map(PathBuf::from)
                    .unwrap_or_default()
                    .join("DartClip")
            });
        Self {
            clips_dir: data_dir.clone(),
            data_dir,
            bind_addr: ([127, 0, 0, 1], 0).into(),
            fonts_dir: None,
            auto_install_tools: false,
        }
    }
}

pub struct RunningLocalApi {
    pub addr: SocketAddr,
    pub base_url: String,
    /// Sending or dropping this sender stops accepting requests and cancels active work.
    pub shutdown: oneshot::Sender<()>,
}

#[derive(Clone)]
pub struct AppState(Arc<Inner>);
struct Inner {
    config: LocalApiConfig,
    db: Mutex<rusqlite::Connection>,
    settings: Mutex<settings::Store>,
    previews: RwLock<HashMap<String, tasks::Task>>,
    frames: RwLock<HashMap<String, tasks::Task>>,
    merges: RwLock<HashMap<String, clip_merge::MergeTask>>,
    merge_slots: Arc<Semaphore>,
    editor_renders: RwLock<editor::RenderStore>,
    editor_nle: RwLock<editor_nle::NleStore>,
    editor_source: tokio::sync::RwLock<editor_source::Store>,
    editor_source_slots: Arc<Semaphore>,
    caption_prep_slots: Arc<Semaphore>,
    composition_slots: Arc<Semaphore>,
    filmstrip_slots: Arc<Semaphore>,
    job_cancel_tokens: RwLock<HashMap<String, CancellationToken>>,
    job_events_tx: RwLock<HashMap<String, broadcast::Sender<Value>>>,
    queue: mpsc::UnboundedSender<JobData>,
    stop: CancellationToken,
    preview_slots: Arc<Semaphore>,
    frame_slots: Arc<Semaphore>,
    install_lock: tokio::sync::Mutex<()>,
    pub(crate) tools_state: Mutex<tools_api::ToolsRuntimeState>,
}
impl AppState {
    /// Opens the database and starts the single job worker; requires a Tokio runtime.
    pub fn new(mut config: LocalApiConfig) -> anyhow::Result<Self> {
        std::fs::create_dir_all(&config.data_dir)?;
        std::fs::create_dir_all(&config.clips_dir)?;
        config.data_dir = config.data_dir.canonicalize()?;
        config.clips_dir = config.clips_dir.canonicalize()?;
        let db = db::open(&config.data_dir)?;
        let settings = settings::Store::open(&config.data_dir)?;
        let (queue, rx) = mpsc::unbounded_channel();
        let state = Self(Arc::new(Inner {
            config,
            db: Mutex::new(db),
            settings: Mutex::new(settings),
            previews: Default::default(),
            frames: Default::default(),
            merges: Default::default(),
            merge_slots: Arc::new(Semaphore::new(1)),
            editor_renders: Default::default(),
            editor_nle: RwLock::new(editor_nle::NleStore::new()),
            editor_source: Default::default(),
            editor_source_slots: Arc::new(Semaphore::new(4)),
            caption_prep_slots: Arc::new(Semaphore::new(2)),
            composition_slots: Arc::new(Semaphore::new(1)),
            filmstrip_slots: Arc::new(Semaphore::new(1)),
            job_cancel_tokens: Default::default(),
            job_events_tx: Default::default(),
            queue,
            stop: CancellationToken::new(),
            preview_slots: Arc::new(Semaphore::new(2)),
            frame_slots: Arc::new(Semaphore::new(1)),
            install_lock: Default::default(),
            tools_state: Default::default(),
        }));
        jobs::spawn_worker(&state, rx);
        Ok(state)
    }

    fn db(&self) -> std::sync::MutexGuard<'_, rusqlite::Connection> {
        self.0.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn base_pipeline(&self) -> anyhow::Result<Pipeline> {
        let tools = dartclip_core::tools::ToolPaths::resolve(&self.0.config.data_dir)?;
        let mut config = PipelineConfig::new(tools, &self.0.config.clips_dir);
        config.temp_root = Some(self.0.config.data_dir.join("work"));
        config.font_dir = self.0.config.fonts_dir.clone();
        // Desktop has the RAM for FFmpeg's automatic filter threading.
        config.filter_threads = dartclip_core::tools::filter_threads_from_env(None);
        // DartClip's own yt-dlp is always a current release; a user-installed build may not know --js-runtimes.
        config.ytdlp_js_runtimes = tools_api::is_managed(&self.0.config.data_dir, "yt-dlp");
        config.render_source_cache.scope =
            Some(dartclip_core::render_source_cache::RenderSourceCacheScope::DesktopLocal);
        let stt_config = {
            let store = self.settings();
            config.video_encoder = store.encoder().to_owned();
            store.stt_config()
        };
        let mut pipeline = Pipeline::new(config).with_face_analyzer(Arc::new(OnnxFaceAnalyzer));
        if let Some(stt) = stt_config {
            pipeline = pipeline.with_stt(stt);
        }
        Ok(pipeline)
    }

    async fn pipeline(&self) -> anyhow::Result<(Pipeline, Option<settings::PipelineLlm>)> {
        let mut pipeline = self.base_pipeline()?;
        let (providers, image_endpoint) = {
            let store = self.settings();
            (store.providers(), store.image_endpoint())
        };
        let llm = settings::PipelineLlm::new(providers, image_endpoint).await?;
        if let Some(llm) = &llm {
            pipeline = pipeline.with_llm(llm.client.clone());
        }
        Ok((pipeline, llm))
    }

    fn settings(&self) -> std::sync::MutexGuard<'_, settings::Store> {
        self.0.settings.lock().unwrap_or_else(|e| e.into_inner())
    }
}

pub async fn start_local_api(config: LocalApiConfig) -> anyhow::Result<RunningLocalApi> {
    anyhow::ensure!(
        config.bind_addr.ip().is_loopback(),
        "desktop API must bind to a loopback address"
    );
    let listener = tokio::net::TcpListener::bind(config.bind_addr).await?;
    let addr = listener.local_addr()?;
    // Best-effort IPv6 loopback listener on the same port so http://localhost:<port>
    // (required by YouTube embeds instead of raw 127.0.0.1) works on both IPv4 & IPv6.
    let v6_listener = if addr.is_ipv4() {
        tokio::net::TcpListener::bind(SocketAddr::from(([0u16, 0, 0, 0, 0, 0, 0, 1], addr.port())))
            .await
            .ok()
    } else {
        None
    };
    let state = tokio::task::spawn_blocking(move || AppState::new(config)).await??;
    let stop = state.0.stop.clone();
    let (shutdown, rx) = oneshot::channel();
    if state.0.config.auto_install_tools {
        tokio::spawn(tools_api::auto_install_missing(state.clone()));
    }
    let router = build_router(state);
    if let Some(v6) = v6_listener {
        let v6_router = router.clone();
        let v6_stop = stop.clone();
        tokio::spawn(async move {
            let _ = axum::serve(v6, v6_router)
                .with_graceful_shutdown(async move {
                    v6_stop.cancelled().await;
                })
                .await;
        });
    }
    tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
                stop.cancel();
            })
            .await;
    });
    Ok(RunningLocalApi {
        addr,
        base_url: format!("http://{addr}"),
        shutdown,
    })
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/auth/me", get(|| async { Json(json!({"user":{"id":"local-desktop-user","email":"local@dartclip.desktop","name":"Local","role":"user"}})) }))
        .route("/api/auth/config", get(|| async { Json(json!({"registrationOpen":false})) }))
        .route("/api/auth/logout", post(|| async { StatusCode::NO_CONTENT }))
        .route("/api/system/runtime", get(runtime))
        .route("/api/system/llm-status", get(settings::status))
        .route("/api/system/desktop-settings", get(settings::view).patch(settings::patch))
        .route("/api/system/llm-test", post(settings::test))
        .route("/api/system/tools", get(tools_api::status))
        .route("/api/system/tools/{tool}/download", post(tools_api::download))
        .route("/api/system/clips/{id}/local-path", get(media::local_path))
        .route("/api/system/embed/youtube/{id}", get(youtube_embed))
        .route("/api/social/providers", get(empty))
        .route("/api/social/accounts", get(empty))
        .merge(jobs::routes()).merge(media::routes()).merge(media_assets::routes()).merge(templates::routes())
        .merge(workspaces::routes())
        .merge(editor::routes()).merge(tasks::routes()).merge(assets::routes())
        .with_state(state)
        .layer(middleware::from_fn(check_origin))
        .layer(CorsLayer::very_permissive().allow_origin(AllowOrigin::predicate(|origin, _| allowed_origin(origin)))
            .expose_headers([header::ACCEPT_RANGES, header::CONTENT_RANGE, header::CONTENT_LENGTH, header::CONTENT_DISPOSITION]))
}

// CORS alone does not stop cross-origin form submissions or DNS rebinding to loopback.
async fn check_origin(request: Request, next: Next) -> Response {
    if request
        .headers()
        .get(header::ORIGIN)
        .is_some_and(|origin| !allowed_origin(origin))
        || request.headers().get(header::HOST).is_some_and(|host| {
            host.to_str()
                .ok()
                .and_then(|host| host.parse::<axum::http::uri::Authority>().ok())
                .is_none_or(|host| {
                    let host = host.host();
                    !host.eq_ignore_ascii_case("localhost")
                        && !host
                            .trim_matches(['[', ']'])
                            .parse::<std::net::IpAddr>()
                            .is_ok_and(|ip| ip.is_loopback())
                })
        })
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(request).await
}
fn allowed_origin(origin: &HeaderValue) -> bool {
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    if matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    ) {
        return true;
    }
    reqwest::Url::parse(origin).is_ok_and(|url| {
        url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            && url.origin().ascii_serialization() == origin
    })
}
async fn empty() -> Json<Value> {
    Json(json!([]))
}

#[derive(serde::Deserialize)]
struct YoutubeEmbedQuery {
    mode: Option<String>,
    nonce: Option<String>,
}

const REVIEW_EMBED_SCRIPT: &str = r#"(() => {
  const root = document.body;
  const initialVideoId = root.dataset.videoId || '';
  const expectedNonce = root.dataset.nonce || '';
  let port = null;
  let player = null;
  let playerReady = false;
  let disposed = false;
  let currentOp = null;
  let pollTimer = null;
  let pendingError = null;

  function isAllowedParentOrigin(origin) {
    if (
      origin === 'tauri://localhost' ||
      origin === 'http://tauri.localhost' ||
      origin === 'https://tauri.localhost'
    ) {
      return true;
    }
    return (
      /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(origin) ||
      /^https:\/\/localhost(:\d{1,5})?$/.test(origin)
    );
  }

  function emit(payload) {
    if (!port || disposed) return;
    try {
      port.postMessage(payload);
    } catch (_) {}
  }

  function safeCurrentTime() {
    try {
      const t = player && typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : 0;
      return typeof t === 'number' && Number.isFinite(t) ? t : 0;
    } catch (_) {
      return 0;
    }
  }

  function safePlayerState() {
    try {
      const s = player && typeof player.getPlayerState === 'function' ? player.getPlayerState() : -1;
      return typeof s === 'number' && Number.isFinite(s) ? s : -1;
    } catch (_) {
      return -1;
    }
  }

  function stopPoll() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPoll() {
    if (pollTimer !== null || disposed) return;
    pollTimer = setInterval(() => {
      if (disposed || !player || !playerReady) {
        stopPoll();
        return;
      }
      const state = safePlayerState();
      const currentTime = safeCurrentTime();
      if (state !== 1 && state !== 3) {
        stopPoll();
        return;
      }
      emit({ type: 'time', currentTime, state, op: currentOp });
    }, 100);
  }

  function normalizeVideoId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{11}$/.test(value)
      ? value
      : initialVideoId;
  }

  function buildMediaPayload(msg) {
    const payload = { videoId: normalizeVideoId(msg.videoId) };
    if (typeof msg.startSeconds === 'number' && Number.isFinite(msg.startSeconds)) {
      payload.startSeconds = msg.startSeconds;
    }
    if (typeof msg.endSeconds === 'number' && Number.isFinite(msg.endSeconds)) {
      payload.endSeconds = msg.endSeconds;
    }
    return payload;
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;
    stopPoll();
    window.removeEventListener('message', onConnect);
    if (player) {
      try {
        player.destroy();
      } catch (_) {}
      player = null;
    }
    playerReady = false;
    if (port) {
      try {
        port.onmessage = null;
        port.close();
      } catch (_) {}
      port = null;
    }
  }

  function onCommand(event) {
    const msg = event && event.data;
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    if (msg.type === 'dispose') {
      cleanup();
      return;
    }
    if (disposed || !player || !playerReady) return;
    if (Object.prototype.hasOwnProperty.call(msg, 'op')) {
      currentOp = msg.op;
    }
    switch (msg.type) {
      case 'load':
        player.loadVideoById(buildMediaPayload(msg));
        break;
      case 'cue':
        stopPoll();
        player.cueVideoById(buildMediaPayload(msg));
        break;
      case 'play':
        player.playVideo();
        break;
      case 'pause':
        stopPoll();
        player.pauseVideo();
        break;
      case 'seek':
        if (typeof msg.seconds === 'number' && Number.isFinite(msg.seconds)) {
          player.seekTo(msg.seconds, msg.allowSeekAhead !== false);
        }
        break;
      default:
        break;
    }
  }

  function onConnect(event) {
    if (disposed || port) return;
    if (!window.parent || window.parent === window || event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.type !== 'dartclip:yt-connect') return;
    if (!event.ports || !event.ports[0]) return;
    const originAllowed = isAllowedParentOrigin(event.origin);
    if (!originAllowed) {
      if (event.origin !== 'null' || !expectedNonce) return;
    }
    if (expectedNonce && msg.nonce !== expectedNonce) return;

    port = event.ports[0];
    window.removeEventListener('message', onConnect);
    port.onmessage = onCommand;
    port.start();
    emit({ type: 'connected' });
    if (playerReady) {
      emit({ type: 'ready' });
    } else if (pendingError !== null) {
      emit({ type: 'error', code: pendingError, op: currentOp });
    }
  }

  function applyIframeReferrerPolicy(instance) {
    try {
      const iframe =
        (instance && typeof instance.getIframe === 'function' && instance.getIframe()) ||
        document.querySelector('iframe');
      if (iframe) {
        iframe.referrerPolicy = 'strict-origin-when-cross-origin';
        iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      }
    } catch (_) {}
  }

  function reportError(code) {
    if (disposed) return;
    pendingError = code;
    emit({ type: 'error', code, op: currentOp });
  }

  function initPlayer() {
    if (disposed || player || !window.YT || typeof window.YT.Player !== 'function') return;
    try {
      player = new window.YT.Player('player', {
        host: 'https://www.youtube-nocookie.com',
        videoId: initialVideoId,
        width: '100%',
        height: '100%',
        playerVars: {
          enablejsapi: 1,
          origin: window.location.origin,
          playsinline: 1,
          controls: 0,
          disablekb: 1,
          rel: 0,
        },
        events: {
          onReady(e) {
            if (disposed) return;
            applyIframeReferrerPolicy(e && e.target ? e.target : player);
            playerReady = true;
            pendingError = null;
            emit({ type: 'ready' });
          },
          onStateChange(e) {
            if (disposed) return;
            const state = e && typeof e.data === 'number' ? e.data : safePlayerState();
            if (state === 1 || state === 3) {
              startPoll();
            } else {
              stopPoll();
            }
            emit({
              type: 'state',
              state,
              currentTime: safeCurrentTime(),
              op: currentOp,
            });
          },
          onError(e) {
            stopPoll();
            reportError(e && e.data !== undefined ? e.data : 'player_error');
          },
          onAutoplayBlocked() {
            if (disposed) return;
            stopPoll();
            emit({ type: 'autoplayBlocked', op: currentOp });
          },
        },
      });
      applyIframeReferrerPolicy(player);
    } catch (_) {
      reportError('player_init_failed');
    }
  }

  window.addEventListener('message', onConnect);
  window.addEventListener('pagehide', cleanup);

  if (window.YT && typeof window.YT.Player === 'function') {
    initPlayer();
  } else {
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = function () {
      if (typeof prevReady === 'function') {
        try {
          prevReady();
        } catch (_) {}
      }
      initPlayer();
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.onerror = function () {
      reportError('loader_failed');
    };
    document.head.appendChild(script);
  }
})();"#;

fn review_embed_csp() -> &'static str {
    static CSP: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    CSP.get_or_init(|| {
        let hash = sha256_base64(REVIEW_EMBED_SCRIPT.as_bytes());
        format!(
            "default-src 'none'; script-src 'sha256-{hash}' https://www.youtube.com https://www.youtube-nocookie.com https://s.ytimg.com; frame-src https://www.youtube-nocookie.com https://www.youtube.com; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'"
        )
    })
}

fn sha256_base64(input: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity((input.len() + 9 + 63) & !63);
    msg.extend_from_slice(input);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, delta) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(delta);
        }
    }

    let mut digest = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        digest[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(44);
    for chunk in digest.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = *chunk.get(1).unwrap_or(&0) as usize;
        let b2 = *chunk.get(2).unwrap_or(&0) as usize;
        out.push(B64[b0 >> 2] as char);
        out.push(B64[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 {
            B64[((b1 & 0x0f) << 2) | (b2 >> 6)] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[b2 & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

async fn youtube_embed(
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::Query(query): axum::extract::Query<YoutubeEmbedQuery>,
) -> Response {
    if id.len() != 11
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return (StatusCode::BAD_REQUEST, "Invalid YouTube video ID").into_response();
    }
    if query.mode.as_deref() != Some("review") {
        let html = format!(
            r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="strict-origin-when-cross-origin"><style>html,body,iframe{{margin:0;padding:0;width:100%;height:100%;border:0;background:#000;overflow:hidden}}</style></head><body><iframe src="https://www.youtube-nocookie.com/embed/{id}?rel=0" title="YouTube video" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></body></html>"#
        );
        return axum::response::Html(html).into_response();
    }
    let nonce = match query.nonce.as_deref() {
        None => "",
        Some(n)
            if (8..=128).contains(&n.len())
                && n.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') =>
        {
            n
        }
        Some(_) => return (StatusCode::BAD_REQUEST, "Invalid nonce").into_response(),
    };
    let html = format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="strict-origin-when-cross-origin"><style>html,body,#player,iframe{{margin:0;padding:0;width:100%;height:100%;border:0;background:#000;overflow:hidden}}</style></head><body data-video-id="{id}" data-nonce="{nonce}"><div id="player"></div><script>{REVIEW_EMBED_SCRIPT}</script></body></html>"#
    );
    (
        [
            (
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_str(review_embed_csp()).expect("valid CSP header"),
            ),
            (
                header::REFERRER_POLICY,
                HeaderValue::from_static("strict-origin-when-cross-origin"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        axum::response::Html(html),
    )
        .into_response()
}
async fn runtime(State(state): State<AppState>) -> Json<Value> {
    Json(
        json!({"mode":"desktop","isDesktop":true,"publishEnabled":false,"clipsDir":state.0.config.clips_dir,"dataDir":state.0.config.data_dir,"platform":std::env::consts::OS}),
    )
}

#[derive(Debug)]
struct ApiError(StatusCode, String);
type ApiResult<T> = Result<T, ApiError>;
impl ApiError {
    fn bad(message: impl ToString) -> Self {
        Self(StatusCode::BAD_REQUEST, message.to_string())
    }
    fn missing() -> Self {
        Self(StatusCode::NOT_FOUND, "Not found".into())
    }
    fn unavailable(message: impl ToString) -> Self {
        Self(StatusCode::SERVICE_UNAVAILABLE, message.to_string())
    }
    fn unprocessable(message: impl ToString) -> Self {
        Self(StatusCode::UNPROCESSABLE_ENTITY, message.to_string())
    }
    fn coded(status: StatusCode, code: &'static str, message: impl ToString) -> Self {
        Self(status, format!("\0{code}\0{}", message.to_string()))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if let Some(rest) = self.1.strip_prefix('\0') {
            if let Some((code, msg)) = rest.split_once('\0') {
                return (
                    self.0,
                    Json(json!({"statusCode": self.0.as_u16(), "code": code, "message": msg})),
                )
                    .into_response();
            }
        }
        (
            self.0,
            Json(json!({"statusCode": self.0.as_u16(), "message":self.1})),
        )
            .into_response()
    }
}
impl From<anyhow::Error> for ApiError {
    fn from(error: anyhow::Error) -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
    }
}
impl From<rusqlite::Error> for ApiError {
    fn from(error: rusqlite::Error) -> Self {
        if matches!(error, rusqlite::Error::QueryReturnedNoRows) {
            Self::missing()
        } else {
            anyhow::Error::from(error).into()
        }
    }
}
impl From<std::io::Error> for ApiError {
    fn from(error: std::io::Error) -> Self {
        if error.kind() == std::io::ErrorKind::NotFound {
            Self::missing()
        } else {
            anyhow::Error::from(error).into()
        }
    }
}
fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn source_url(raw: &Value) -> ApiResult<String> {
    let url =
        reqwest::Url::parse(raw.as_str().unwrap_or_default().trim()).map_err(ApiError::bad)?;
    let host = url.host_str().unwrap_or_default();
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || !["youtube.com", "youtu.be", "instagram.com", "tiktok.com"]
            .iter()
            .any(|d| {
                host == *d
                    || host
                        .strip_suffix(d)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            })
    {
        return Err(ApiError::bad(
            "Use a YouTube, TikTok, or Instagram HTTP(S) URL",
        ));
    }
    Ok(url.into())
}

/// Adapts the YuNet implementation to the engine's clip-relative segment format.
pub struct OnnxFaceAnalyzer;
impl FaceAnalyzer for OnnxFaceAnalyzer {
    fn track_active_speaker(
        &self,
        path: &Path,
        start: f64,
        end: f64,
    ) -> anyhow::Result<Vec<SpeakerSegment>> {
        let segments = dartclip_face::track_active_speaker(path, start, end);
        Ok(segments
            .iter()
            .enumerate()
            .map(|(i, s)| {
                (
                    s.start,
                    segments.get(i + 1).map_or(end - start, |next| next.start),
                    s.center_x,
                )
            })
            .collect())
    }
    fn detect_two_speakers(
        &self,
        path: &Path,
        start: f64,
        end: f64,
    ) -> anyhow::Result<Option<(f64, f64)>> {
        Ok(dartclip_face::detect_two_speakers(path, start, end))
    }
    fn detect_facecam_box(
        &self,
        path: &Path,
        start: f64,
        end: f64,
        cached: Option<FacecamBox>,
    ) -> anyhow::Result<Option<FacecamBox>> {
        dartclip_face::reframe::try_detect_facecam_box(path, start, end, cached)
    }
    fn detect_cover_face_focus(&self, path: &Path) -> Option<(f32, f32)> {
        dartclip_face::detect_cover_face_focus(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use axum::extract::{Path as AxumPath, Query};

    async fn call_embed(id: &str, mode: Option<&str>, nonce: Option<&str>) -> Response {
        youtube_embed(
            AxumPath(id.to_owned()),
            Query(YoutubeEmbedQuery {
                mode: mode.map(str::to_owned),
                nonce: nonce.map(str::to_owned),
            }),
        )
        .await
    }

    async fn body_text(resp: Response) -> String {
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[test]
    fn sha256_base64_matches_nist_vectors() {
        assert_eq!(
            sha256_base64(b""),
            "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="
        );
        assert_eq!(
            sha256_base64(b"abc"),
            "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0="
        );
    }

    #[tokio::test]
    async fn default_youtube_embed_remains_static() {
        let resp = call_embed("dQw4w9WgXcQ", None, None).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(resp.headers().get(header::CONTENT_SECURITY_POLICY).is_none());
        let html = body_text(resp).await;
        assert!(html.contains(r#"src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0""#));
        assert!(html.contains(r#"referrerpolicy="strict-origin-when-cross-origin""#));
        assert!(!html.contains("<script>"));
    }

    #[tokio::test]
    async fn review_mode_returns_strict_csp_matching_inline_script_hash() {
        let nonce = "AbCd1234-_xyz9876";
        let resp = call_embed("dQw4w9WgXcQ", Some("review"), Some(nonce)).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::REFERRER_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some("strict-origin-when-cross-origin")
        );
        let csp = resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .expect("CSP header present")
            .to_owned();
        let html = body_text(resp).await;

        let script_start = html.find("<script>").expect("inline script start") + "<script>".len();
        let script_end = html[script_start..]
            .find("</script>")
            .expect("inline script end")
            + script_start;
        let script_body = &html[script_start..script_end];
        let expected_hash = format!("'sha256-{}'", sha256_base64(script_body.as_bytes()));

        let script_src = csp
            .split(';')
            .map(str::trim)
            .find(|d| d.starts_with("script-src "))
            .expect("script-src directive");
        assert!(script_src.contains(&expected_hash));
        assert!(!script_src.contains("'unsafe-inline'"));
        assert!(csp.contains("default-src 'none'"));
        assert!(csp.contains("frame-src https://www.youtube-nocookie.com https://www.youtube.com"));
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("form-action 'none'"));
        assert!(csp.contains("object-src 'none'"));
        assert!(csp.contains("base-uri 'none'"));

        assert!(html.contains(r#"data-video-id="dQw4w9WgXcQ""#));
        assert!(html.contains(&format!(r#"data-nonce="{nonce}""#)));
        assert!(!script_body.contains("dQw4w9WgXcQ"));
        assert!(!script_body.contains(nonce));
    }

    #[tokio::test]
    async fn review_mode_allows_omitted_nonce() {
        let resp = call_embed("dQw4w9WgXcQ", Some("review"), None).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let html = body_text(resp).await;
        assert!(html.contains(r#"data-video-id="dQw4w9WgXcQ""#));
        assert!(html.contains(r#"data-nonce="""#));
    }

    #[tokio::test]
    async fn rejects_invalid_video_id_and_nonce() {
        for bad_id in ["short", "too_long_video_id", "bad$char123", "../etc/pass"] {
            assert_eq!(
                call_embed(bad_id, None, None).await.status(),
                StatusCode::BAD_REQUEST
            );
            assert_eq!(
                call_embed(bad_id, Some("review"), Some("valid_nonce_123"))
                    .await
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        let long_nonce = "a".repeat(129);
        for bad_nonce in [
            "",
            "short7",
            long_nonce.as_str(),
            "bad<script>",
            "has space123",
            "quote\"123456",
        ] {
            assert_eq!(
                call_embed("dQw4w9WgXcQ", Some("review"), Some(bad_nonce))
                    .await
                    .status(),
                StatusCode::BAD_REQUEST,
                "expected 400 for nonce {bad_nonce:?}"
            );
        }
    }
}
