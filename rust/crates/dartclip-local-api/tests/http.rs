use dartclip_local_api::{start_local_api, LocalApiConfig, RunningLocalApi};
use reqwest::{
    multipart::{Form, Part},
    Client, RequestBuilder, StatusCode,
};
use serde_json::{json, Value};
use std::{io::Cursor, path::Path, time::Duration};
use tempfile::TempDir;

const SOURCE: &str = "https://www.youtube.com/watch?v=12345678901";

fn editor_without_source(mut value: Value) -> Value {
    if let Some(obj) = value.as_object_mut() {
        obj.remove("sourcePrep");
        obj.remove("sourceUrl");
        obj.remove("sourceTimelineOffset");
        obj.remove("filmstrip");
    }
    value
}

struct Server {
    running: RunningLocalApi,
    client: Client,
}
impl Server {
    async fn new(dir: &TempDir) -> Self {
        let running = start_local_api(LocalApiConfig {
            data_dir: dir.path().join("data"),
            clips_dir: dir.path().join("clips"),
            ..LocalApiConfig::default()
        })
        .await
        .unwrap();
        assert_eq!(running.addr.ip().to_string(), "127.0.0.1");
        assert_ne!(running.addr.port(), 0);
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        Self { running, client }
    }
    fn request(&self, method: reqwest::Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}/api{path}", self.running.base_url))
    }
    fn get(&self, path: &str) -> RequestBuilder {
        self.request(reqwest::Method::GET, path)
    }
    fn post(&self, path: &str) -> RequestBuilder {
        self.request(reqwest::Method::POST, path)
    }
    fn patch(&self, path: &str) -> RequestBuilder {
        self.request(reqwest::Method::PATCH, path)
    }
    fn put(&self, path: &str) -> RequestBuilder {
        self.request(reqwest::Method::PUT, path)
    }
    fn delete(&self, path: &str) -> RequestBuilder {
        self.request(reqwest::Method::DELETE, path)
    }
    fn stop(self) {
        let _ = self.running.shutdown.send(());
    }
}
async fn response(req: RequestBuilder, status: StatusCode) -> reqwest::Response {
    let res = req.send().await.unwrap();
    if res.status() != status {
        panic!(
            "Expected {status}, got {}: {}",
            res.status(),
            res.text().await.unwrap_or_default()
        );
    }
    res
}
async fn data(req: RequestBuilder, status: StatusCode) -> Value {
    response(req, status).await.json().await.unwrap()
}
async fn ok(req: RequestBuilder) -> Value {
    data(req, StatusCode::OK).await
}
async fn created(req: RequestBuilder) -> Value {
    data(req, StatusCode::CREATED).await
}
async fn accepted(req: RequestBuilder) -> Value {
    data(req, StatusCode::ACCEPTED).await
}
async fn poll_editor_render(api: &Server, clip_id: &str, render_id: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let status = ok(api.get(&format!("/clips/{clip_id}/editor/renders/{render_id}"))).await;
            if status["status"].as_str() != Some("rendering") {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn split_speaker_focus_reframes_frame_and_finished_job() {
    use image::GenericImageView;
    use std::process::Command;

    let dir = tempfile::tempdir().unwrap();
    let Ok(tools) = dartclip_core::tools::ToolPaths::resolve(dir.path()) else {
        return;
    };
    let api = Server::new(&dir).await;
    let portrait =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../dartclip-face/tests/fixtures/astronaut.png");
    let primary = dir.path().join("primary.mp4");
    let secondary = dir.path().join("secondary.mp4");
    let render = |filter: &str, path: &Path| {
        let mut command = Command::new(&tools.ffmpeg);
        command.args(["-v", "error", "-f", "lavfi", "-i", filter]);
        if path == primary {
            command.args(["-i"]).arg(&portrait).args([
                "-filter_complex",
                "[1:v]scale=240:240[face];[0:v][face]overlay=0:40",
            ]);
        }
        assert!(command
            .args(["-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .arg(path)
            .status()
            .unwrap()
            .success());
    };
    render("color=lime:s=1280x360:r=30", &primary);
    render("color=blue:s=320x180:r=30", &secondary);
    let mut assets = Vec::new();
    for path in [&primary, &secondary] {
        assets.push(
            created(
                api.post("/media").multipart(
                    Form::new().part(
                        "file",
                        Part::bytes(std::fs::read(path).unwrap())
                            .file_name(path.file_name().unwrap().to_str().unwrap().to_owned())
                            .mime_str("video/mp4")
                            .unwrap(),
                    ),
                ),
            )
            .await,
        );
    }
    let mut payload = json!({
        "primarySource": {"kind":"upload", "mediaId":assets[0]["id"]},
        "splitScreen": {"enabled":true, "ratio":"40:60", "swap":true, "matchMode":"sequential",
            "primaryFit":"cover", "secondaryFit":"cover", "secondaryVolume":0,
            "clips":[{"id":"b", "kind":"upload", "mediaId":assets[1]["id"]}]},
        "aspectRatio":"9:16", "reframe":"face_tracking", "captions":false, "atSec":0.2,
        "mode":"manual", "ranges":[{"start":0, "end":2}], "clipCount":1,
        "normalizeAudio":false, "hookBanner":false
    });
    let assert_panels = |image: image::DynamicImage, tracked: bool| {
        assert_eq!(image.dimensions(), (1080, 1920));
        let [r, g, b, _] = image.get_pixel(540, 384).0;
        assert!(
            r < 30 && g < 30 && b > 220,
            "secondary panel: {r}, {g}, {b}"
        );
        let [r, g, b, _] = image.get_pixel(240, 1250).0;
        assert_eq!(
            r < 30 && g > 220 && b < 30,
            !tracked,
            "primary panel: {r}, {g}, {b}"
        );
    };
    for (reframe, tracked) in [("center_crop", false), ("face_tracking", true)] {
        payload["reframe"] = json!(reframe);
        let frame = created(api.post("/frames").json(&payload)).await;
        let id = frame["id"].as_str().unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let frame = ok(api.get(&format!("/frames/{id}"))).await;
                if frame["status"] == "done" {
                    break;
                }
                assert_ne!(frame["status"], "failed", "{frame}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        let jpeg = response(api.get(&format!("/frames/{id}/image")), StatusCode::OK)
            .await
            .bytes()
            .await
            .unwrap();
        assert_panels(image::load_from_memory(&jpeg).unwrap(), tracked);
    }
    let job = created(api.post("/jobs").json(&payload)).await;
    let id = job["id"].as_str().unwrap();
    let job = tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let job = ok(api.get(&format!("/jobs/{id}"))).await;
            if job["status"] == "done" {
                break job;
            }
            assert_ne!(job["status"], "failed", "{job}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let clip_id = job["clips"][0]["id"].as_str().unwrap();
    let clip = response(api.get(&format!("/clips/{clip_id}/stream")), StatusCode::OK)
        .await
        .bytes()
        .await
        .unwrap();
    let output = dir.path().join("result.mp4");
    std::fs::write(&output, clip).unwrap();
    let sample = dir.path().join("sample.png");
    assert!(Command::new(&tools.ffmpeg)
        .args(["-v", "error", "-ss", "0.2", "-i"])
        .arg(output)
        .args(["-frames:v", "1", "-update", "1"])
        .arg(&sample)
        .status()
        .unwrap()
        .success());
    assert_panels(image::open(sample).unwrap(), true);
    api.stop();
}

#[tokio::test]
async fn auth_runtime_tool_status_and_cors() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    assert_eq!(
        ok(api.get("/auth/me")).await,
        json!({"user":{"id":"local-desktop-user","email":"local@dartclip.desktop","name":"Local","role":"user"}})
    );
    assert_eq!(
        ok(api.get("/auth/config")).await,
        json!({"registrationOpen":false})
    );
    response(api.post("/auth/logout"), StatusCode::NO_CONTENT).await;
    let runtime = ok(api.get("/system/runtime")).await;
    assert_eq!(
        runtime,
        json!({"mode":"desktop","isDesktop":true,"publishEnabled":false,"clipsDir":dir.path().join("clips").canonicalize().unwrap(),"dataDir":dir.path().join("data").canonicalize().unwrap(),"platform":std::env::consts::OS})
    );
    let tools = ok(api.get("/system/tools")).await;
    for tool in ["ffmpeg", "yt-dlp", "deno"] {
        let fields = tools[tool].as_object().unwrap();
        let detected = fields["detected"].as_bool().unwrap();
        let source = &fields["source"];
        let version = &fields["version"];
        if detected {
            assert!(matches!(
                source.as_str(),
                Some("managed" | "system" | "env")
            ));
            assert!(version.is_null() || version.as_str().is_some_and(|s| !s.is_empty()));
        } else {
            assert!(source.is_null());
            assert!(version.is_null());
        }
        assert_eq!(fields["downloading"], false);
        assert!(fields["progress"].is_null());
        assert!(fields["error"].is_null());
    }
    response(
        api.post("/system/tools/invalid/download"),
        StatusCode::NOT_FOUND,
    )
    .await;
    for path in ["/social/providers", "/social/accounts"] {
        assert_eq!(ok(api.get(path)).await, json!([]));
    }
    let saved = ok(api
        .patch("/system/desktop-settings")
        .json(&json!({"publishApiBaseUrl":"https://studio.dartclip.app/api/"})))
    .await;
    assert_eq!(saved["publishApiBaseUrl"], "https://studio.dartclip.app");
    assert_eq!(
        ok(api.get("/system/runtime")).await["publishEnabled"],
        false
    );
    response(api.get("/reference-jobs"), StatusCode::NOT_FOUND).await;
    for origin in [
        "tauri://localhost",
        "http://tauri.localhost",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ] {
        let res = response(
            api.request(reqwest::Method::OPTIONS, "/clips/id/stream")
                .header("origin", origin)
                .header("access-control-request-method", "GET")
                .header("access-control-request-headers", "range"),
            StatusCode::OK,
        )
        .await;
        assert_eq!(res.headers()["access-control-allow-origin"], origin);
        assert_eq!(res.headers()["access-control-allow-headers"], "range");
    }
    response(
        api.post("/auth/logout")
            .header("origin", "https://example.com"),
        StatusCode::FORBIDDEN,
    )
    .await;
    api.stop();
}

#[tokio::test]
async fn llm_status_reports_stt_configuration_and_provider_priority() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    for (patch, model) in [
        (None, None),
        (
            Some(json!({"geminiApiKey":"test-gemini-key","geminiModel":"gemini-test-model"})),
            Some("gemini-test-model"),
        ),
        (
            Some(json!({"openaiApiKey":"test-openai-key"})),
            Some("whisper-1"),
        ),
        (
            Some(json!({"nineRouterApiKey":"test-router-key"})),
            Some(dartclip_core::stt::DEFAULT_STT_MODEL),
        ),
        (
            Some(json!({"nineRouterUrl":"","clearGeminiApiKey":true})),
            Some("whisper-1"),
        ),
        (
            Some(
                json!({"clearOpenaiApiKey":true,"geminiApiKey":"test-gemini-key","geminiModel":""}),
            ),
            None,
        ),
    ] {
        if let Some(patch) = patch {
            ok(api.patch("/system/desktop-settings").json(&patch)).await;
        }
        let status = ok(api.get("/system/llm-status")).await;
        assert_eq!(status["sttConfigured"], model.is_some());
        assert_eq!(status.get("sttModel"), Some(&json!(model)));
    }
    api.stop();
}

#[tokio::test]
async fn settings_masks_keys_persists_preferences_and_clears_keys() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    const NINE: &str = "sk-example-long-abcd";
    const GEMINI: &str = "example-gemini-1234";
    let initial = ok(api.get("/system/desktop-settings")).await;
    assert!(initial["encryptionAvailable"].is_boolean());
    assert_eq!(initial["hasNineRouterApiKey"], false);
    assert_eq!(initial["nineRouterApiKeyHint"], Value::Null);
    let view = ok(api.patch("/system/desktop-settings").json(&json!({"nineRouterUrl":"http://127.0.0.1:20128/v1/","nineRouterModel":"model-for-tests","nineRouterApiKey":NINE,"geminiApiKey":GEMINI,"openaiApiKey":"tiny","videoEncoder":"libx264"}))).await;
    assert_eq!(view["nineRouterUrl"], "http://127.0.0.1:20128/v1");
    assert_eq!(view["hasNineRouterApiKey"], true);
    assert_eq!(view["nineRouterApiKeyHint"], "sk-…abcd");
    assert_eq!(view["geminiApiKeyHint"], "…1234");
    assert_eq!(view["hasOpenaiApiKey"], true);
    assert_eq!(view["openaiApiKeyHint"], "…");
    assert!(!view.to_string().contains(NINE));
    assert!(!view.to_string().contains(GEMINI));
    assert_eq!(view, ok(api.get("/system/desktop-settings")).await);
    let file = dir.path().join("data/desktop-settings.json");
    assert!(!std::fs::read_to_string(&file).unwrap().contains(NINE));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        let fallback = dir.path().join("data/desktop-secrets.json");
        if view["encryptionAvailable"] == false {
            assert_eq!(
                fallback.metadata().unwrap().permissions().mode() & 0o777,
                0o600
            );
        } else {
            assert!(!fallback.exists());
        }
    }
    let status = ok(api.get("/system/llm-status")).await;
    assert_eq!(status["configured"], true);
    assert_eq!(status["model"], "model-for-tests");
    api.stop();
    let api = Server::new(&dir).await;
    assert_eq!(view, ok(api.get("/system/desktop-settings")).await);
    let cleared = ok(api.patch("/system/desktop-settings").json(
        &json!({"clearNineRouterApiKey":true,"clearGeminiApiKey":true,"clearOpenaiApiKey":true}),
    ))
    .await;
    assert_eq!(cleared["hasNineRouterApiKey"], false);
    assert_eq!(cleared["hasGeminiApiKey"], false);
    assert_eq!(cleared["hasOpenaiApiKey"], false);
    assert_eq!(cleared["nineRouterApiKeyHint"], Value::Null);
    assert_eq!(cleared["nineRouterModel"], "model-for-tests");
    assert_eq!(cleared["videoEncoder"], "libx264");
    assert_eq!(ok(api.post("/system/llm-test")).await["configured"], false);
    api.stop();
    let api = Server::new(&dir).await;
    assert_eq!(cleared, ok(api.get("/system/desktop-settings")).await);
    api.stop();
}

#[tokio::test]
async fn direct_stt_settings_persist_and_clearing_restores_provider_priority() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    const KEY: &str = "gsk-test-whisper-abcd";
    const DEFAULT_URL: &str = "https://api.groq.com/openai/v1";
    const MODEL: &str = "whisper-large-v3-turbo";

    let initial = ok(api.get("/system/desktop-settings")).await;
    assert_eq!(initial["sttBaseUrl"], DEFAULT_URL);
    assert_eq!(initial["sttModel"], MODEL);
    assert_eq!(initial["hasSttApiKey"], false);
    assert_eq!(initial["sttApiKeyHint"], Value::Null);
    response(
        api.patch("/system/desktop-settings")
            .json(&json!({"sttBaseUrl":"ftp://stt.example/v1"})),
        StatusCode::BAD_REQUEST,
    )
    .await;

    let saved = ok(api.patch("/system/desktop-settings").json(&json!({
        "sttBaseUrl": " https://stt.example/openai/v1/ ",
        "sttModel": " whisper-large-v3-turbo ",
        "sttApiKey": KEY,
    })))
    .await;
    assert_eq!(saved["sttBaseUrl"], "https://stt.example/openai/v1");
    assert_eq!(saved["sttModel"], MODEL);
    assert_eq!(saved["hasSttApiKey"], true);
    assert_eq!(saved["sttApiKeyHint"], "…abcd");
    assert!(!saved.to_string().contains(KEY));
    let prefs = std::fs::read_to_string(dir.path().join("data/desktop-settings.json")).unwrap();
    assert!(!prefs.contains(KEY));
    api.stop();

    let api = Server::new(&dir).await;
    assert_eq!(ok(api.get("/system/desktop-settings")).await, saved);
    ok(api
        .patch("/system/desktop-settings")
        .json(&json!({"nineRouterApiKey":"test-router-key"})))
    .await;
    let status = ok(api.get("/system/llm-status")).await;
    assert_eq!(status["sttConfigured"], true);
    assert_eq!(status["sttModel"], MODEL);

    let cleared = ok(api
        .patch("/system/desktop-settings")
        .json(&json!({"clearSttApiKey":true})))
    .await;
    assert_eq!(cleared["hasSttApiKey"], false);
    assert_eq!(cleared["sttApiKeyHint"], Value::Null);
    let status = ok(api.get("/system/llm-status")).await;
    assert_eq!(status["sttConfigured"], true);
    assert_eq!(status["sttModel"], dartclip_core::stt::DEFAULT_STT_MODEL);

    let cleared = ok(api.patch("/system/desktop-settings").json(&json!({
        "sttBaseUrl": " ",
        "clearNineRouterApiKey": true,
    })))
    .await;
    assert_eq!(cleared["sttBaseUrl"], "");
    let status = ok(api.get("/system/llm-status")).await;
    assert_eq!(status["sttConfigured"], false);
    assert_eq!(status["sttModel"], Value::Null);
    api.stop();
}

fn png() -> Vec<u8> {
    let mut png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(16, 8)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    png.into_inner()
}
async fn upload_png(api: &Server, name: &str, bytes: &[u8]) -> Value {
    created(api.post("/watermarks").multipart(png_form(name, bytes))).await
}

fn png_form(name: &str, bytes: &[u8]) -> Form {
    Form::new()
        .part(
            "file",
            Part::bytes(bytes.to_vec())
                .file_name("logo.png")
                .mime_str("image/png")
                .unwrap(),
        )
        .text("name", name.to_owned())
}

#[tokio::test]
async fn media_templates_and_source_info_match_the_web_contract() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    let bytes = png();
    let media = created(
        api.post("/media").multipart(
            Form::new()
                .part(
                    "file",
                    Part::bytes(bytes.clone())
                        .file_name("panel.png")
                        .mime_str("image/png")
                        .unwrap(),
                )
                .text("name", "Panel image"),
        ),
    )
    .await;
    let media_id = media["id"].as_str().unwrap();
    assert_eq!(media["mediaType"], "image");
    assert_eq!(media["mimeType"], "image/png");
    assert_eq!(media["width"], 16);
    assert_eq!(media["height"], 8);
    assert_eq!(ok(api.get("/media")).await, json!([media]));

    let streamed = response(
        api.get(&format!("/media/{media_id}/file"))
            .header("range", "bytes=0-7"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(streamed.headers()["content-type"], "image/png");
    assert_eq!(
        streamed.bytes().await.unwrap().as_ref(),
        &b"\x89PNG\r\n\x1a\n"[..]
    );

    let text_asset = created(
        api.post("/watermarks").multipart(png_form("Title", &png()).text("kind", "text")),
    )
    .await;
    let text = json!({"content":"Title","font":"Anton","size":0.06,"color":"#fff","bg":null,"stroke":"#000","strokeWidth":0.004,"align":"center"});
    let layer = json!({"watermarkId":text_asset["id"],"x":0.5,"y":0.3,"scale":0.6,"opacity":1,"text":text});
    let mut layers = vec![layer; 11];
    layers[0]["text"]["filePath"] = json!("ignored");
    let template = created(api.post("/templates").json(&json!({
        "name": "  Three   panel  ",
        "isDefault": true,
        "settings": {
            "splitScreen": {
                "enabled": false,
                "clips": [
                    {"id":"panel-top","kind":"upload","mediaId":media_id,"filePath":"/ignored"},
                    {"id":"missing","kind":"upload","mediaId":"missing"}
                ]
            },
            "sourceWatermark":{"format":"custom","resolvedText":"ignored"},
            "watermarks":layers
        }
    })))
    .await;
    let template_id = template["id"].as_str().unwrap();
    assert_eq!(template["name"], "Three panel");
    assert_eq!(template["isDefault"], true);
    assert_eq!(
        template["settings"]["splitScreen"]["clips"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(template["settings"]["splitScreen"]["clips"][0]
        .get("filePath")
        .is_none());
    assert!(template["settings"]["sourceWatermark"]
        .get("resolvedText")
        .is_none());
    let saved_layers = template["settings"]["watermarks"].as_array().unwrap();
    assert_eq!(saved_layers.len(), 10);
    assert!(saved_layers[0].get("text").is_none());
    assert_eq!(saved_layers[9]["text"], text);

    let updated = ok(api
        .patch(&format!("/templates/{template_id}"))
        .json(&json!({"name":"Renamed","isDefault":false})))
    .await;
    assert_eq!(updated["name"], "Renamed");
    assert_eq!(updated["isDefault"], false);
    assert_eq!(
        updated["settings"]["watermarks"],
        template["settings"]["watermarks"]
    );
    assert_eq!(
        ok(api.get("/templates")).await[0]["settings"]["watermarks"],
        template["settings"]["watermarks"]
    );

    let source = ok(api.get("/jobs/source-info?url=https%3A%2F%2Finstagram.com%2Fcreator")).await;
    assert_eq!(source["channelName"], "@creator");
    assert_eq!(source["platform"], "instagram");

    response(
        api.post("/media/import-image")
            .json(&json!({"url":"http://127.0.0.1/image.png"})),
        StatusCode::BAD_REQUEST,
    )
    .await;
    response(
        api.post("/media/generate-image").json(&json!({})),
        StatusCode::BAD_REQUEST,
    )
    .await;
    response(
        api.post("/media/capture-frame")
            .json(&json!({"kind":"upload","mediaId":media_id,"atSec":0})),
        StatusCode::BAD_REQUEST,
    )
    .await;

    response(
        api.delete(&format!("/media/{media_id}")),
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(
        ok(api.get("/templates")).await[0]["settings"]["splitScreen"]["clips"],
        json!([])
    );
    response(
        api.delete(&format!("/templates/{template_id}")),
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(ok(api.get("/templates")).await, json!([]));
    api.stop();
}

#[tokio::test]
async fn watermark_range_and_multi_layer_default_pruning() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    let bytes = png();
    let first = upload_png(&api, "First", &bytes).await;
    let second = upload_png(&api, "Second", &bytes).await;
    let first_id = first["id"].as_str().unwrap();
    let second_id = second["id"].as_str().unwrap();
    assert_eq!(first["kind"], "image");
    assert_eq!(first["mimeType"], "image/png");
    assert_eq!(first["width"], 16);
    assert_eq!(first["height"], 8);
    assert_eq!(first["url"], format!("/api/watermarks/{first_id}/file"));
    assert_eq!(ok(api.get("/watermarks")).await, json!([second, first]));
    let path = format!("/watermarks/{first_id}/file");
    let res = response(
        api.get(&path)
            .header("origin", "tauri://localhost")
            .header("range", "bytes=0-15"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(
        res.headers()["content-range"],
        format!("bytes 0-15/{}", bytes.len())
    );
    assert_eq!(res.headers()["accept-ranges"], "bytes");
    assert_eq!(res.headers()["content-length"], "16");
    assert_eq!(res.headers()["content-type"], "image/png");
    assert!(res.headers()["access-control-expose-headers"]
        .to_str()
        .unwrap()
        .contains("content-range"));
    assert_eq!(res.bytes().await.unwrap().as_ref(), &bytes[..16]);
    let a = json!({"watermarkId":first_id,"x":0.25,"y":0.1,"scale":0.4,"opacity":0.8});
    let b = json!({"watermarkId":second_id,"x":0.75,"y":0.9,"scale":0.3,"opacity":1.0});
    let layers = json!([a, b]);
    let saved = ok(api.put("/watermarks/default").json(&layers)).await;
    assert_eq!(saved, json!({"default":layers,"defaults":layers}));
    assert_eq!(saved, ok(api.get("/watermarks/default")).await);
    response(
        api.delete(&format!("/watermarks/{first_id}")),
        StatusCode::NO_CONTENT,
    )
    .await;
    response(api.get(&path), StatusCode::NOT_FOUND).await;
    assert_eq!(
        ok(api.get("/watermarks/default")).await,
        json!({"default":b,"defaults":[b]})
    );
    assert_eq!(
        ok(api.put("/watermarks/default").json(&Value::Null)).await,
        json!({"default":null,"defaults":[]})
    );
    assert!(dir
        .path()
        .join(format!("clips/watermarks/{second_id}.png"))
        .is_file());
    assert!(!dir
        .path()
        .join(format!("clips/watermarks/{first_id}.png"))
        .exists());
    let upload_kind = |kind: &'static str| {
        api.post("/watermarks")
            .multipart(png_form("Layer", &bytes).text("kind", kind))
    };
    response(upload_kind("video"), StatusCode::BAD_REQUEST).await;
    let text = created(upload_kind("text")).await;
    assert_eq!(text["kind"], "text");
    assert_eq!(ok(api.get("/watermarks")).await, json!([second]));
    let text_path = format!("/watermarks/{}/file", text["id"].as_str().unwrap());
    assert_eq!(
        response(api.get(&text_path), StatusCode::OK)
            .await
            .bytes()
            .await
            .unwrap(),
        bytes
    );
    for _ in 1..20 {
        created(upload_kind("image")).await;
    }
    response(upload_kind("image"), StatusCode::BAD_REQUEST).await;
    created(upload_kind("text")).await;
    assert_eq!(
        ok(api.get("/watermarks")).await.as_array().unwrap().len(),
        20
    );
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 198)
         INSERT INTO watermarks (id,name,file_path,mime_type,width,height,created_at,kind)
         SELECT 'text-'||i,'Text','watermarks/text-'||i||'.png','image/png',16,8,'1970-01-01','text' FROM n;
         INSERT INTO jobs (id,url,status,created_at,updated_at,watermark_json)
         SELECT id,'https://example.com','done','2026-01-01','2026-01-01',json_object('watermarkId',id)
         FROM watermarks WHERE kind = 'text';",
    ).unwrap();
    db.execute(
        "DELETE FROM jobs WHERE id = ?1",
        [text["id"].as_str().unwrap()],
    )
    .unwrap();
    response(upload_kind("text"), StatusCode::BAD_REQUEST).await;
    response(api.get(&text_path), StatusCode::OK).await;
    db.execute("DELETE FROM jobs WHERE id IN ('text-1', 'text-2', 'text-3')", []).unwrap();
    created(api.post("/templates").json(&json!({
        "name": "Title", "settings": {"watermarks": [{"watermarkId":"text-1"}]}
    }))).await;
    let saved = dir.path().join("clips/watermarks/text-1.png");
    let oldest_unused = dir.path().join("clips/watermarks/text-2.png");
    let later_unused = dir.path().join("clips/watermarks/text-3.png");
    for path in [&saved, &oldest_unused, &later_unused] {
        std::fs::write(path, &bytes).unwrap();
    }
    let replacement = created(upload_kind("text")).await;
    assert_eq!(replacement["kind"], "text");
    assert!(saved.is_file() && later_unused.is_file());
    assert!(!oldest_unused.exists());
    response(api.get(&text_path), StatusCode::OK).await;
    response(api.get("/watermarks/text-2/file"), StatusCode::NOT_FOUND).await;
    assert_eq!(
        db.query_row("SELECT count(*) FROM watermarks WHERE kind = 'text'", [], |r| r.get::<_, u32>(0)).unwrap(),
        200
    );
    api.stop();
}

#[tokio::test]
async fn brief_history_crud() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    assert_eq!(ok(api.get("/briefs/history")).await, json!([]));
    let first = created(
        api.post("/briefs/history")
            .json(&json!({"text":" Find the best moments "})),
    )
    .await;
    assert_eq!(first["text"], "Find the best moments");
    assert_eq!(first["useCount"], 1);
    assert!(first["lastUsedAt"].is_string());
    let again = created(
        api.post("/briefs/history")
            .json(&json!({"text":"Find the best moments"})),
    )
    .await;
    assert_eq!(again["id"], first["id"]);
    assert_eq!(again["useCount"], 2);
    assert_eq!(ok(api.get("/briefs/history")).await, json!([again]));
    let path = format!("/briefs/history/{}", again["id"].as_str().unwrap());
    response(api.delete(&path), StatusCode::NO_CONTENT).await;
    assert_eq!(ok(api.get("/briefs/history")).await, json!([]));
    response(api.delete(&path), StatusCode::NOT_FOUND).await;
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn tool_status_detects_a_managed_deno() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("data/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let deno = bin.join("deno");
    std::fs::write(
        &deno,
        "#!/bin/sh\necho 'deno 2.9.9 (stable, release, x86_64-unknown-linux-gnu)'\n",
    )
    .unwrap();
    std::fs::set_permissions(&deno, std::fs::Permissions::from_mode(0o755)).unwrap();
    let api = Server::new(&dir).await;
    let tools = ok(api.get("/system/tools")).await;
    assert_eq!(tools["deno"]["detected"], true);
    assert_eq!(tools["deno"]["source"], "managed");
    assert_eq!(tools["deno"]["version"], "deno 2.9.9");
    response(api.post("/system/tools/deno/download"), StatusCode::NO_CONTENT).await;
    api.stop();
}

#[cfg(unix)]
fn fake_tools(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let bin = dir.join("data/bin");
    std::fs::create_dir_all(&bin).unwrap();
    for (name, script) in [
        ("ffmpeg", "#!/bin/sh\nexit 0\n"),
        ("ffprobe", "#!/bin/sh\nexit 0\n"),
        ("yt-dlp", "#!/bin/sh\nexec sleep 60\n"),
    ] {
        let path = bin.join(name);
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[cfg(unix)]
fn fake_editor_source_tools(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    fake_tools(dir);
    let bin = dir.join("data/bin");
    std::fs::write(
        bin.join("yt-dlp"),
        r#"#!/bin/sh
print_dur=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --print) print_dur=1; shift 2;;
    -o) output="$2"; break;;
    *) shift;;
  esac
done
if [ -n "$print_dur" ]; then
  printf '4\n'
  exit 0
fi
[ -n "$output" ] || exit 0
prefix=${output%.*}
printf 'test-video' > "$prefix.mp4"
"#,
    )
    .unwrap();
    std::fs::write(
        bin.join("ffprobe"),
        r#"#!/bin/sh
printf '%s' '{"streams":[{"codec_type":"video","width":640,"height":360,"avg_frame_rate":"30/1","duration":"4"}],"format":{"duration":"4"}}'
"#,
    )
    .unwrap();
    std::fs::write(
        bin.join("ffmpeg"),
        r#"#!/bin/sh
for last do :; done
printf '\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isomfixture' > "$last"
"#,
    )
    .unwrap();
    for name in ["yt-dlp", "ffprobe", "ffmpeg"] {
        std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

async fn sse_frame(res: &mut reqwest::Response, buffer: &mut String) -> Value {
    loop {
        if let Some(end) = buffer.find("\n\n") {
            let event: String = buffer.drain(..end + 2).collect();
            if let Some(data) = event.strip_prefix("data: ") {
                return serde_json::from_str(data.trim()).unwrap();
            }
        } else {
            let chunk = res
                .chunk()
                .await
                .unwrap()
                .expect("expected SSE frame before close");
            buffer.push_str(std::str::from_utf8(&chunk).unwrap());
        }
    }
}
#[cfg(unix)]
#[tokio::test]
async fn transcript_source_is_validated_and_preserved() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    let api = Server::new(&dir).await;

    for endpoint in ["/jobs", "/previews"] {
        let error = data(
            api.post(endpoint)
                .json(&json!({"url":SOURCE,"transcriptSource":"invalid"})),
            StatusCode::BAD_REQUEST,
        )
        .await;
        assert!(error.to_string().contains("transcriptSource"));
    }

    let badge = json!({"presetId":"follow","enabled":false,"text":"More from {{handle}}"});
    let workspace = created(api.post("/workspaces").json(&json!({
        "name": "Series",
        "youtubeCategoryId":"17", "microPrompt":badge, "preset": {"channelHandle":"@taktik"}
    })))
    .await;
    assert_eq!(workspace["microPrompt"], badge);
    assert_eq!(workspace["hookOverlayDuration"], 3.2);
    assert_eq!(workspace["captionContext"]["channelHandle"], "@taktik");
    assert!(workspace["preset"].is_null());
    let preview = created(
        api.post("/previews")
            .json(&json!({"url":SOURCE,"transcriptSource":"auto","workspaceId":workspace["id"],"clipGoal":"follow_series","hookOverlayDuration":"full_clip","niche":"futsal","brandVoice":"dry"})),
    )
    .await;
    let preview_path = format!("/previews/{}", preview["id"].as_str().unwrap());
    let preview = ok(api.get(&preview_path)).await;
    assert_eq!(preview["transcriptSource"], "auto");
    assert_eq!(preview["clipGoal"], "follow_series");
    assert_eq!(preview["hookDisplayMode"], "live_overlay");
    assert_eq!(preview["hookOverlayDuration"], "full_clip");
    assert_eq!(preview["youtubeCategoryId"], "17");
    assert_eq!(preview["microPrompt"], badge);
    assert_eq!(
        preview["workspaceContext"],
        json!({"niche":"futsal","brandVoice":"dry","channelHandle":"@taktik"})
    );

    let invalid_position = data(
        api.post("/jobs")
            .json(&json!({"url":SOURCE,"hookOverlayPosition":"left"})),
        StatusCode::BAD_REQUEST,
    )
    .await;
    assert!(invalid_position.to_string().contains("hookOverlayPosition"));
    let job = created(
        api.post("/jobs")
            .json(&json!({"url":SOURCE,"transcriptSource":"live_chat_stt","workspaceId":workspace["id"],"clipGoal":"debate_comment","hookOverlayDuration":2.5,"hookOverlayPosition":"bottom"})),
    )
    .await;
    let id = job["id"].as_str().unwrap();
    let path = format!("/jobs/{id}");
    assert_eq!(job["transcriptSource"], "live_chat_stt");
    assert_eq!(job["clipGoal"], "debate_comment");
    assert_eq!(job["hookDisplayMode"], "live_overlay");
    assert_eq!(job["hookOverlayDuration"], 2.5);
    assert_eq!(job["hookOverlayPosition"], "bottom");
    assert_eq!(job["youtubeCategoryId"], "17");
    assert_eq!(job["microPrompt"], badge);
    assert_eq!(
        ok(api.get(&path)).await["transcriptSource"],
        "live_chat_stt"
    );
    assert_eq!(
        ok(api.get("/jobs")).await[0]["transcriptSource"],
        "live_chat_stt"
    );
    let mut sse = response(api.get(&format!("{path}/events")), StatusCode::OK).await;
    let snapshot = sse_frame(&mut sse, &mut String::new()).await;
    assert_eq!(snapshot["transcriptSource"], "live_chat_stt");

    created(api.post(&format!("{path}/cancel"))).await;
    let retry = created(api.post(&format!("{path}/retry"))).await;
    assert_ne!(retry["id"], job["id"]);
    assert_eq!(retry["transcriptSource"], "live_chat_stt");
    for key in [
        "clipGoal",
        "hookDisplayMode",
        "hookOverlayDuration",
        "hookOverlayPosition",
        "microPrompt",
        "youtubeCategoryId",
    ] {
        assert_eq!(retry[key], job[key]);
    }
    let retry_path = format!("/jobs/{}", retry["id"].as_str().unwrap());
    assert_eq!(
        ok(api.get(&retry_path)).await["transcriptSource"],
        "live_chat_stt"
    );
    api.stop();
}

#[tokio::test]
async fn existing_local_database_migrates_transcript_source_and_backfills_clip_workspace_once() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    // When a Prisma database is present, the local API uses dartclip-local.db.
    rusqlite::Connection::open(data_dir.join("dartclip.db"))
        .unwrap()
        .execute_batch("CREATE TABLE clips (jobId TEXT);")
        .unwrap();
    let db = rusqlite::Connection::open(data_dir.join("dartclip-local.db")).unwrap();
    let schema_without_clip_workspace = include_str!("../src/schema.sql").replace(
        "job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,\n  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,",
        "job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,",
    );
    let legacy_schema = [
        "  social_account_ids_json TEXT NOT NULL DEFAULT '[]',\n",
        "  transcript_source TEXT NOT NULL DEFAULT 'youtube',\n",
        "  primary_source_json TEXT,\n",
        "  split_screen_json TEXT,\n",
        "  source_watermark_json TEXT,\n",
        "  hook_template TEXT,\n",
        "  hook_motion_entrance TEXT NOT NULL DEFAULT 'none',\n",
        "  hook_motion_exit TEXT NOT NULL DEFAULT 'none',\n",
        "  run_seq INTEGER NOT NULL DEFAULT 1,\n",
        "  remote_clip_id TEXT,\n",
        "  remote_api_base_url TEXT,\n",
        "  editor_revision INTEGER NOT NULL DEFAULT 0,\n",
        "  kind TEXT NOT NULL DEFAULT 'image',\n",
    ]
    .into_iter()
    .fold(schema_without_clip_workspace, |schema, column| {
        schema.replace(column, "")
    });
    db.execute_batch(&legacy_schema).unwrap();
    db.execute("INSERT INTO workspaces (id,name,created_at,updated_at) VALUES ('legacy','Legacy','2026-01-01','2026-01-01')", []).unwrap();
    db.execute(
        "INSERT INTO jobs (id,workspace_id,url,status,created_at,updated_at) VALUES ('old','legacy',?1,'done','2026-01-01','2026-01-01')",
        [SOURCE],
    )
    .unwrap();
    assert!(db.prepare("SELECT transcript_source FROM jobs").is_err());
    assert!(db.prepare("SELECT workspace_id FROM clips").is_err());
    assert!(db.prepare("SELECT editor_revision FROM clips").is_err());
    db.execute("INSERT INTO watermarks (id,name,file_path,mime_type,width,height,created_at) VALUES ('old-logo','Logo','watermarks/logo.png','image/png',16,8,'2026-01-01')", []).unwrap();
    db.execute("INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('clip','old','Legacy',0,1,'clip.mp4','2026-01-01')", []).unwrap();
    drop(db);

    let api = Server::new(&dir).await;
    assert_eq!(ok(api.get("/watermarks")).await[0]["kind"], "image");
    let old = ok(api.get("/jobs/old")).await;
    assert_eq!(old["status"], "done");
    assert_eq!(old["transcriptSource"], "youtube");
    assert_eq!(old["primarySource"], Value::Null);
    assert_eq!(old["splitScreen"], Value::Null);
    assert_eq!(old["sourceWatermark"], Value::Null);
    assert_eq!(old["hookTemplate"], Value::Null);
    assert_eq!(
        old["hookMotion"],
        json!({"entrance": "none", "exit": "none"})
    );
    assert_eq!(old["runSeq"], 1);
    assert_eq!(old["clips"][0]["editorRevision"], 0);
    assert_eq!(old["clips"][0]["remoteClipId"], Value::Null);
    assert_eq!(old["clips"][0]["remoteApiBaseUrl"], Value::Null);
    assert_eq!(old["clips"][0]["workspaceId"], "legacy");
    assert_eq!(
        ok(api.get("/workspaces")).await[0]["socialAccountIds"],
        json!([])
    );
    assert_eq!(
        ok(api
            .patch("/clips/bulk-workspace")
            .json(&json!({"clipIds":["clip"],"workspaceId":null})))
        .await,
        json!({"updatedCount":1,"clipIds":["clip"],"workspaceId":null})
    );
    api.stop();

    let api = Server::new(&dir).await;
    let old = ok(api.get("/jobs/old")).await;
    assert_eq!(old["workspaceId"], "legacy");
    assert_eq!(old["clips"][0]["workspaceId"], Value::Null);
    api.stop();
}

#[tokio::test]
async fn local_workspace_assignments_are_exclusive_and_persist_across_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    let first = created(api.post("/workspaces").json(&json!({
        "name": "First", "socialAccountIds": ["youtube", "instagram", "youtube"]
    })))
    .await;
    assert_eq!(first["socialAccountIds"], json!(["youtube", "instagram"]));
    let second = created(api.post("/workspaces").json(&json!({
        "name": "Second", "socialAccountIds": ["youtube"]
    })))
    .await;
    assert_eq!(second["socialAccountIds"], json!(["youtube"]));

    let first_path = format!("/workspaces/{}", first["id"].as_str().unwrap());
    let second_path = format!("/workspaces/{}", second["id"].as_str().unwrap());
    let first = ok(api.patch(&first_path).json(&json!({"name": "Renamed"}))).await;
    assert_eq!(first["socialAccountIds"], json!(["instagram"]));
    let second = ok(api.patch(&second_path).json(&json!({
        "socialAccountIds": ["tiktok", "instagram", "tiktok"]
    })))
    .await;
    assert_eq!(second["socialAccountIds"], json!(["tiktok", "instagram"]));
    response(
        api.patch(&first_path)
            .json(&json!({"socialAccountIds": [123]})),
        StatusCode::BAD_REQUEST,
    )
    .await;
    api.stop();

    let api = Server::new(&dir).await;
    let workspaces = ok(api.get("/workspaces")).await;
    let workspaces = workspaces.as_array().unwrap();
    let ids = |name| {
        &workspaces
            .iter()
            .find(|workspace| workspace["name"] == name)
            .unwrap()["socialAccountIds"]
    };
    assert_eq!(ids("Renamed"), &json!([]));
    assert_eq!(ids("Second"), &json!(["tiktok", "instagram"]));
    let second = ok(api
        .patch(&second_path)
        .json(&json!({"socialAccountIds": []})))
    .await;
    assert_eq!(second["socialAccountIds"], json!([]));
    api.stop();
}

#[tokio::test]
async fn local_job_and_media_clips_merge_editor_hook_settings() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    {
        let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        db.execute(
            "INSERT INTO jobs (id,url,status,hook_banner,hook_motion_entrance,engagement_json,created_at,updated_at)
             VALUES ('job',?1,'done',1,'fade',?2,'2026-01-01','2026-01-01')",
            [SOURCE, r#"{"hookDisplayMode":"live_overlay","hookOverlayDuration":2.5}"#],
        ).unwrap();
        for id in ["inherits", "edited", "reset"] {
            db.execute(
                "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,hook_text,created_at)
                 VALUES (?1,'job',?1,0,10,?1,'Hook','2026-01-01')",
                [id],
            ).unwrap();
        }
        db.execute(
            "INSERT INTO editor_clips (clip_id, settings) VALUES ('edited', ?1)",
            [r#"{"hookBanner":false,"hookMotion":{"entrance":"zoom","exit":"none"},"hookOverlayDuration":"full_clip"}"#],
        ).unwrap();
        db.execute(
            "INSERT INTO editor_clips (clip_id, settings) VALUES ('reset', ?1)",
            [r#"{"hookDisplayMode":null,"hookOverlayDuration":null}"#],
        )
        .unwrap();
    }

    let job = ok(api.get("/jobs/job")).await;
    let list = ok(api.get("/clips")).await;
    let recent = ok(api.get("/clips/recent")).await;
    for clips in [&job["clips"], &list["items"], &recent] {
        let clips = clips.as_array().unwrap();
        let inherited = clips.iter().find(|clip| clip["id"] == "inherits").unwrap();
        assert_eq!(inherited["hookBanner"], true);
        assert_eq!(
            inherited["hookMotion"],
            json!({"entrance":"fade","exit":"none"})
        );
        assert_eq!(inherited["hookDisplayMode"], "live_overlay");
        assert_eq!(inherited["hookOverlayDuration"], 2.5);
        let edited = clips.iter().find(|clip| clip["id"] == "edited").unwrap();
        assert_eq!(edited["hookBanner"], false);
        assert_eq!(
            edited["hookMotion"],
            json!({"entrance":"zoom","exit":"none"})
        );
        assert_eq!(edited["hookDisplayMode"], "live_overlay");
        assert_eq!(edited["hookOverlayDuration"], "full_clip");
        assert!(edited.get("clip_editor_settings").is_none());
        let reset = clips.iter().find(|clip| clip["id"] == "reset").unwrap();
        assert_eq!(reset["hookDisplayMode"], "intro_card");
        assert_eq!(reset["hookOverlayDuration"], 3.2);
    }
    api.stop();
}

#[tokio::test]
async fn clip_remote_link_persists_and_can_be_cleared() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    {
        let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        db.execute("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job',?1,'done','2026-01-01','2026-01-01')", [SOURCE]).unwrap();
        db.execute("INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('clip','job','Clip',0,1,'clip.mp4','2026-01-01')", []).unwrap();
    }
    let path = "/clips/clip/remote-link";
    let linked = ok(api.patch(path).json(&json!({
        "remoteClipId": " remote-clip_1 ",
        "remoteApiBaseUrl": " https://example.com/proxy/api/ ",
    })))
    .await;
    assert_eq!(
        linked,
        json!({
            "id": "clip", "remoteClipId": "remote-clip_1", "remoteApiBaseUrl": "https://example.com/proxy",
        })
    );
    let job = ok(api.get("/jobs/job")).await;
    assert_eq!(job["clips"][0]["remoteClipId"], linked["remoteClipId"]);
    let list = ok(api.get("/clips")).await;
    assert_eq!(list["items"][0]["publications"], json!([]));
    assert_eq!(
        list["items"][0]["remoteApiBaseUrl"],
        linked["remoteApiBaseUrl"]
    );
    for invalid in [
        json!({"remoteClipId":"partial"}),
        json!({"remoteClipId":123,"remoteApiBaseUrl":"https://example.com"}),
        json!({"remoteClipId":"a/b","remoteApiBaseUrl":"https://example.com"}),
        json!({"remoteClipId":"clip","remoteApiBaseUrl":"ftp://example.com"}),
        json!({"remoteClipId":"clip","remoteApiBaseUrl":"https:example.com"}),
        json!({"remoteClipId":"clip","remoteApiBaseUrl":"///"}),
    ] {
        response(api.patch(path).json(&invalid), StatusCode::BAD_REQUEST).await;
    }
    let cleared = ok(api
        .patch(path)
        .json(&json!({"remoteClipId": null, "remoteApiBaseUrl": ""})))
    .await;
    assert_eq!(
        cleared,
        json!({"id": "clip", "remoteClipId": null, "remoteApiBaseUrl": null})
    );
    assert_eq!(
        ok(api.get("/clips/recent")).await[0]["remoteClipId"],
        Value::Null
    );
    response(
        api.patch("/clips/missing/remote-link").json(&cleared),
        StatusCode::NOT_FOUND,
    )
    .await;
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn job_creation_sse_cancellation_retry_and_delete() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    let api = Server::new(&dir).await;
    let logo = created(
        api.post("/watermarks")
            .multipart(png_form("Layer", &png()).text("kind", "text")),
    )
    .await;
    let text = json!({"content":"Hello","font":"Anton","size":0.06,"color":"#fff","bg":"#000000aa","stroke":null,"strokeWidth":0.004,"align":"center"});
    let layer = json!({"watermarkId":logo["id"],"filePath":"ignored","text":text});
    let mut body = json!({"url":SOURCE,"mode":"auto","description":"Game highlights","clipCount":2,"targetDurationSec":30,"customHashtags":"#Goal #GOAL #Cup","hookMotion":{"entrance":"fade","exit":"slide"},"watermark":layer});
    body["watermark"]["text"]["font"] = json!("System");
    response(api.post("/jobs").json(&body), StatusCode::BAD_REQUEST).await;
    body["watermark"] = json!(vec![layer.clone(); 11]);
    response(api.post("/jobs").json(&body), StatusCode::BAD_REQUEST).await;
    body["watermark"] = json!(vec![layer; 10]);
    let job = created(api.post("/jobs").json(&body)).await;
    let id = job["id"].as_str().unwrap();
    let path = format!("/jobs/{id}");
    assert_eq!(job["status"], "queued");
    assert_eq!(job["reframe"], "center_crop");
    assert_eq!(job["transcriptSource"], "youtube");
    assert_eq!(job["clips"], json!([]));
    assert_eq!(job["clipCount"], 2);
    assert_eq!(job["customHashtags"], json!(["Goal", "Cup"]));
    assert_eq!(
        job["hookMotion"],
        json!({"entrance": "fade", "exit": "slide"})
    );
    assert_eq!(job["watermark"].as_array().unwrap().len(), 10);
    assert_eq!(job["watermark"][0]["watermarkId"], logo["id"]);
    assert_eq!(job["watermark"][0]["text"], text);
    assert_eq!(
        job["watermark"][0]["filePath"],
        format!("watermarks/{}.png", logo["id"].as_str().unwrap())
    );
    assert_eq!(ok(api.get(&path)).await["watermark"], job["watermark"]);
    body["watermark"][0]["text"]["content"] = json!("Updated");
    let updated = ok(api.patch(&path).json(&body)).await;
    assert_eq!(updated["watermark"][0]["text"]["content"], "Updated");
    assert_eq!(updated["watermark"][1]["text"], text);
    assert_eq!(ok(api.get(&path)).await["watermark"], updated["watermark"]);
    assert_eq!(
        ok(api.get("/briefs/history")).await[0]["text"],
        "Game highlights"
    );
    assert_eq!(ok(api.get("/jobs")).await[0]["id"], id);
    let mut sse = response(api.get(&format!("{path}/events")), StatusCode::OK).await;
    assert_eq!(sse.headers()["content-type"], "text/event-stream");
    let mut buffer = String::new();
    let initial = sse_frame(&mut sse, &mut buffer).await;
    assert_eq!(initial["id"], id);
    assert!(matches!(
        initial["status"].as_str(),
        Some("queued" | "running")
    ));
    assert_eq!(initial["clips"], json!([]));
    let cancelled = created(api.post(&format!("{path}/cancel"))).await;
    assert_eq!(cancelled["status"], "cancelled");
    loop {
        if sse_frame(&mut sse, &mut buffer).await["status"] == "cancelled" {
            break;
        }
    }
    assert!(sse.chunk().await.unwrap().is_none());
    let retry = created(api.post(&format!("{path}/retry"))).await;
    assert_ne!(retry["id"], id);
    assert_eq!(retry["description"], job["description"]);
    assert_eq!(retry["hookMotion"], job["hookMotion"]);
    assert_eq!(retry["watermark"], updated["watermark"]);
    let retry_path = format!("/jobs/{}", retry["id"].as_str().unwrap());
    assert_eq!(
        ok(api.get(&retry_path)).await["watermark"],
        updated["watermark"]
    );
    response(
        api.delete(&format!("/jobs/{}", retry["id"].as_str().unwrap())),
        StatusCode::NO_CONTENT,
    )
    .await;
    response(
        api.delete(&format!("/watermarks/{}", logo["id"].as_str().unwrap())),
        StatusCode::NO_CONTENT,
    )
    .await;
    let missing_asset = response(api.post(&format!("{path}/retry")), StatusCode::BAD_REQUEST).await;
    assert_eq!(
        missing_asset.json::<Value>().await.unwrap()["message"],
        "The saved watermark is no longer available"
    );
    response(api.delete(&path), StatusCode::NO_CONTENT).await;
    response(api.get(&path), StatusCode::NOT_FOUND).await;
    assert_eq!(ok(api.get("/jobs")).await, json!([]));
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn youtube_live_source_probe_and_job_persistence() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    std::fs::write(
        dir.path().join("data/bin/yt-dlp"),
        "#!/bin/sh\nprintf '%s\\n' '{\"id\":\"12345678901\",\"live_status\":\"is_live\",\"formats\":[]}'\n",
    ).unwrap();
    let api = Server::new(&dir).await;
    // A channel live link exercises the Rust probe without the unrelated oEmbed request.
    let url = "https://www.youtube.com/@example/live";
    let source = ok(api
        .get("/jobs/source-info")
        .query(&[("url", url), ("live", "1")]))
    .await;
    assert_eq!(source["liveStatus"], "is_live");
    assert!(source["dvrWindow"].is_null());
    assert!(source["liveError"]
        .as_str()
        .unwrap()
        .contains("no accessible YouTube DVR"));

    let payload = json!({"url":url,"mode":"manual","liveStreamId":"12345678901.1","ranges":[{"start":15,"end":45}],"captions":false});
    let job = created(api.post("/jobs").json(&payload)).await;
    let job_path = format!("/jobs/{}", job["id"].as_str().unwrap());
    assert_eq!(job["liveStreamId"], payload["liveStreamId"]);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let job = ok(api.get(&job_path)).await;
            if job["status"] == "failed" {
                assert!(job["error"]
                    .as_str()
                    .unwrap()
                    .contains("no accessible YouTube DVR"));
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    let retry = created(api.post(&format!("{job_path}/retry"))).await;
    assert_eq!(retry["liveStreamId"], payload["liveStreamId"]);
    assert_eq!(retry["ranges"], job["ranges"]);
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn desktop_live_auto_review_and_unavailable_streams_fail_before_download() {
    use dartclip_core::live::{ENDED_ERROR, LIVE_AUTO_ERROR, UPCOMING_ERROR};

    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    std::fs::write(
        dir.path().join("data/bin/yt-dlp"),
        r#"#!/bin/sh
for arg; do url="$arg"; done
case "$url" in
  */@upcoming/live) status=is_upcoming ;;
  */@ended/live) status=post_live ;;
  *) status=is_live ;;
esac
printf '{"id":"12345678901","live_status":"%s","formats":[]}\n' "$status"
"#,
    )
    .unwrap();
    let api = Server::new(&dir).await;

    for (resource, payload, expected) in [
        (
            "jobs",
            json!({"url":"https://www.youtube.com/@running/live","mode":"auto"}),
            LIVE_AUTO_ERROR,
        ),
        (
            "previews",
            json!({"url":"https://www.youtube.com/@running/live"}),
            LIVE_AUTO_ERROR,
        ),
        (
            "jobs",
            json!({"url":"https://www.youtube.com/@upcoming/live","mode":"manual","ranges":[{"start":15,"end":45}]}),
            UPCOMING_ERROR,
        ),
        (
            "jobs",
            json!({"url":"https://www.youtube.com/@ended/live","mode":"manual","liveStreamId":"12345678901.1","ranges":[{"start":15,"end":45}]}),
            ENDED_ERROR,
        ),
    ] {
        let value = created(api.post(&format!("/{resource}")).json(&payload)).await;
        let path = format!("/{resource}/{}", value["id"].as_str().unwrap());
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let result = ok(api.get(&path)).await;
                if result["status"] == "failed" {
                    assert_eq!(result["error"], expected);
                    break;
                }
                assert_ne!(result["status"], "done");
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .unwrap();
    }
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn pipeline_persists_and_streams_incremental_clip_outputs() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    let bin = dir.path().join("data/bin");
    std::fs::write(bin.join("yt-dlp"), r#"#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = '--print' ]; then
    printf '%s\n' '{"id":"12345678901","live_status":"not_live"}'
    exit 0
  fi
  if [ "$1" = '-o' ]; then
    output="$2"
    break
  fi
  shift
 done
[ -n "$output" ] || exit 0
printf '%s\n' "$output" >> "${0%/*}/downloads"
case "$output" in
  */source.*) printf 'WEBVTT\n\n00:00:00.000 --> 00:00:08.000\nA fixture subtitle.\n' > "${output%.*}.en.vtt" ;;
  *) prefix=${output%.*}; printf 'test-video' > "$prefix.mp4" ;;
esac
"#).unwrap();
    std::fs::write(bin.join("ffprobe"), r#"#!/bin/sh
for last do :; done
case "$last" in
  */.editor-source/cache/.seed-*/source.mp4)
    printf '%s' '{"streams":[{"codec_type":"video","width":640,"height":360,"avg_frame_rate":"30/1","duration":"5"}],"format":{"duration":"5"}}'
    exit 0;;
esac
printf '%s' '{"streams":[{"codec_type":"video","width":1920,"height":1080,"avg_frame_rate":"30/1","duration":"10"}],"format":{"duration":"10"}}'
"#).unwrap();
    std::fs::write(
        bin.join("ffmpeg"),
        r#"#!/bin/sh
for last do :; done
printf 'finished clip bytes' > "$last"
"#,
    )
    .unwrap();
    let api = Server::new(&dir).await;
    let warm_url = "https://www.youtube.com/watch?v=cachewarm00";
    seed_editor_source_cache(&dir.path().join("clips"), warm_url, 0., 3., b"warm preview");
    let warm = ok(api.post("/editor/preview-source").json(&json!({
        "primarySource":{"kind":"url","url":warm_url},"start":0,"end":3
    })))
    .await;
    assert_eq!(warm["sourcePrep"]["status"], "ready");
    let workspace = created(api.post("/workspaces").json(&json!({"name":"Source"}))).await;
    let badge = json!({"presetId":"sides","enabled":false});
    let scores = json!({"hookStrength":88,"debatePotential":92,"shareSavePotential":40,"followWorthiness":70});
    let job = created(api.post("/jobs").json(&json!({"url":SOURCE,"workspaceId":workspace["id"],"mode":"manual","ranges":[{"start":0,"end":5,"title":"Fixture clip","microPromptBadge":badge,"scores":scores,"primaryGoalFit":"debate_comment","selectionReason":"A disputed call.","hookVariants":[{"archetype":"hot_take","text":"That tackle was clean"}]}],"reframe":"black_bars","captions":false,"normalizeAudio":false}))).await;
    let id = job["id"].as_str().unwrap();
    let mut events = response(api.get(&format!("/jobs/{id}/events")), StatusCode::OK).await;
    let mut buffer = String::new();
    let mut clip_id = None;
    loop {
        let snapshot = sse_frame(&mut events, &mut buffer).await;
        assert_ne!(snapshot["status"], "failed", "{snapshot}");
        if let Some(clip) = snapshot["clips"][0]["id"].as_str() {
            let established = clip_id.get_or_insert_with(|| clip.to_owned());
            assert_eq!(established, clip);
            assert_eq!(snapshot["clips"][0]["workspaceId"], workspace["id"]);
            assert_eq!(snapshot["clips"][0]["scores"], scores);
            assert_eq!(snapshot["clips"][0]["microPrompt"], badge);
        }
        if snapshot["status"] == "done" {
            assert_eq!(snapshot["clipsCount"], 1);
            assert_eq!(snapshot["progress"], 100.0);
            break;
        }
    }
    let downloads = std::fs::read_to_string(bin.join("downloads")).unwrap();
    let source = ok(api.post("/editor/preview-source").json(&json!({
        "primarySource":{"kind":"url","url":SOURCE},"start":1,"end":4
    })))
    .await;
    assert_eq!(source["sourcePrep"]["status"], "ready");
    assert_eq!(source["sourceTimelineOffset"], 0.);
    assert_eq!(source["sourcePrep"]["coveredEndSec"], 5.);
    assert_eq!(
        std::fs::read_to_string(bin.join("downloads")).unwrap(),
        downloads
    );
    let clip = clip_id.unwrap();
    assert_eq!(
        response(api.get(&format!("/clips/{clip}/stream")), StatusCode::OK)
            .await
            .text()
            .await
            .unwrap(),
        "finished clip bytes"
    );
    let path = dir.path().join("clips").join(id).join("clip-01.mp4");
    assert!(path.is_file());
    let edits = created(api.post("/workspaces").json(&json!({"name":"Edits"}))).await;
    ok(api
        .patch("/clips/bulk-workspace")
        .json(&json!({"clipIds":[clip],"workspaceId":edits["id"]})))
    .await;
    let editor = format!("/clips/{clip}/editor");
    let initial = ok(api.get(&editor)).await;
    assert_eq!(initial["activeRender"], Value::Null);
    assert_eq!(
        ok(api.get("/clips/editor/renders/active")).await,
        json!({"clipIds": [], "active": [], "finished": []})
    );
    response(
        api.get(&format!("/clips/{clip}/editor/renders/missing-render")),
        StatusCode::NOT_FOUND,
    )
    .await;
    let mut settings = initial["settings"].clone();
    assert_eq!(settings["microPrompt"], badge);
    settings["start"] = json!(1.0);
    settings["hookText"] = json!("Edited hook");
    settings["hookOverlayDuration"] = json!("full_clip");
    let mut bad_template = settings.clone();
    bad_template["hookTemplate"] = json!("unknown_hook_template");
    response(
        api.post(&editor)
            .json(&json!({"settings":bad_template,"mode":"new"})),
        StatusCode::BAD_REQUEST,
    )
    .await;
    settings["hookTemplate"] = json!("drop_sticker");
    let copy_started = accepted(
        api.post(&editor)
            .json(&json!({"settings":settings,"mode":"new"})),
    )
    .await;
    assert_eq!(copy_started["status"], "rendering");
    let copy_render_id = copy_started["renderId"].as_str().unwrap();
    let copy = poll_editor_render(&api, &clip, copy_render_id).await;
    assert_eq!(copy["status"], "done");
    let copy_id = copy["clipId"].as_str().unwrap();
    assert_ne!(copy_id, clip);
    assert_eq!(
        editor_without_source(ok(api.get(&editor)).await),
        editor_without_source(initial)
    );
    assert_eq!(
        ok(api.get(&format!("/clips/{copy_id}/editor"))).await["settings"],
        settings
    );
    ok(api
        .patch(&format!("/clips/{clip}/remote-link"))
        .json(&json!({"remoteClipId":"linked","remoteApiBaseUrl":"https://example.com"})))
    .await;
    let save_started = accepted(
        api.post(&editor)
            .json(&json!({"settings":settings,"mode":"overwrite"})),
    )
    .await;
    assert_eq!(save_started["status"], "rendering");
    let saved = poll_editor_render(&api, &clip, save_started["renderId"].as_str().unwrap()).await;
    assert_eq!(saved["status"], "done");
    assert_eq!(saved["clipId"], clip);
    assert_eq!(ok(api.get(&editor)).await["settings"], settings);
    let snapshot = ok(api.get(&format!("/jobs/{id}"))).await;
    assert_eq!(snapshot["workspaceId"], workspace["id"]);
    let clips = snapshot["clips"].as_array().unwrap();
    let copied = clips.iter().find(|item| item["id"] == copy_id).unwrap();
    assert_eq!(copied["workspaceId"], edits["id"]);
    assert_eq!(copied["scores"], scores);
    assert_eq!(copied["hookVariants"][0]["text"], "That tackle was clean");
    let overwritten = clips.iter().find(|item| item["id"] == clip).unwrap();
    assert_eq!(overwritten["workspaceId"], edits["id"]);
    assert_eq!(overwritten["remoteClipId"], Value::Null);
    assert_eq!(overwritten["remoteApiBaseUrl"], Value::Null);
    assert!(!path.exists());

    let frame = created(api.post("/frames").json(&json!({"url":SOURCE,"atSec":15,"aspectRatio":"9:16","reframe":"black_bars","captions":false}))).await;
    let frame_id = frame["id"].as_str().unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let frame = ok(api.get(&format!("/frames/{frame_id}"))).await;
            match frame["status"].as_str() {
                Some("done") => break frame,
                Some("failed") => panic!("{frame}"),
                _ => tokio::time::sleep(Duration::from_millis(20)).await,
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(result["atSec"], 15.0);
    assert_eq!(result["imageUrl"], format!("/api/frames/{frame_id}/image"));
    let image = response(
        api.get(&format!("/frames/{frame_id}/image"))
            .header("range", "bytes=0-7"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(image.headers()["content-type"], "image/jpeg");
    assert_eq!(image.text().await.unwrap(), "finished");

    let mp4 = b"\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isomfixture";
    let outro = created(
        api.post("/outros").multipart(
            Form::new()
                .part("file", Part::bytes(mp4.to_vec()).file_name("ending.mp4"))
                .text("name", "End"),
        ),
    )
    .await;
    let outro_id = outro["id"].as_str().unwrap();
    assert_eq!(outro["width"], 1920);
    assert_eq!(outro["durationSec"], 10.0);
    assert_eq!(outro["sizeBytes"], mp4.len());
    assert_eq!(
        ok(api
            .put("/outros/default")
            .json(&json!({"outroId":outro_id})))
        .await,
        json!({"default":{"outroId":outro_id}})
    );
    let contents = response(
        api.get(&format!("/outros/{outro_id}/file"))
            .header("range", "bytes=0-15"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(contents.headers()["content-type"], "video/mp4");
    assert_eq!(contents.bytes().await.unwrap().as_ref(), &mp4[..16]);
    response(
        api.delete(&format!("/outros/{outro_id}")),
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(
        ok(api.get("/outros/default")).await,
        json!({"default":null})
    );
    std::fs::write(bin.join("ffmpeg"), "#!/bin/sh\nsleep 0.4\nexit 1\n").unwrap();
    let previous = ok(api.get(&editor)).await;
    let failed_started = accepted(
        api.post(&editor)
            .json(&json!({"mode":"overwrite","settings":{"start":2,"end":5}})),
    )
    .await;
    let failed_render_id = failed_started["renderId"].as_str().unwrap();
    let while_busy = ok(api.get(&editor)).await;
    let active = &while_busy["activeRender"];
    assert_eq!(active["renderId"], failed_render_id);
    assert_eq!(active["status"], "rendering");
    assert_eq!(active["mode"], "overwrite");
    assert_eq!(active["pendingSettings"]["start"], 2);
    let visible = ok(api.get("/clips/editor/renders/active")).await;
    assert_eq!(visible["clipIds"], json!([clip]));
    assert_eq!(visible["active"][0]["renderId"], failed_render_id);
    let conflict = data(
        api.post(&editor)
            .json(&json!({"mode":"overwrite","settings":{"start":2,"end":5}})),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(conflict["renderId"], failed_render_id);
    let failed_result = poll_editor_render(&api, &clip, failed_render_id).await;
    assert_eq!(failed_result["status"], "failed");
    assert!(failed_result["error"]
        .as_str()
        .is_some_and(|e| !e.is_empty()));
    let visible = ok(api.get("/clips/editor/renders/active")).await;
    assert_eq!(visible["clipIds"], json!([]));
    assert_eq!(visible["active"], json!([]));
    assert!(visible["finished"]
        .as_array()
        .unwrap()
        .iter()
        .any(|render| render["renderId"] == failed_render_id && render["status"] == "failed"));
    let reopened = ok(api.get(&editor)).await;
    assert_eq!(reopened["clip"], previous["clip"]);
    assert_eq!(reopened["settings"], previous["settings"]);
    assert_eq!(reopened["lastRender"]["renderId"], failed_render_id);
    assert_eq!(
        reopened["lastRender"]["pendingSettings"],
        failed_result["pendingSettings"]
    );
    assert_eq!(
        response(api.get(&format!("/clips/{clip}/stream")), StatusCode::OK)
            .await
            .text()
            .await
            .unwrap(),
        "finished clip bytes"
    );
    let job_url = ok(api.get(&format!("/jobs/{id}"))).await["url"]
        .as_str()
        .unwrap()
        .to_owned();
    let fp = dartclip_local_api::editor_source::source_fingerprint(&job_url, 1.0, 5.0);
    let root = dir.path().join("clips");
    std::fs::create_dir_all(root.join(".editor-source/cache").join(&fp)).unwrap();
    std::fs::write(
        root.join(".editor-source/cache")
            .join(&fp)
            .join("source.mp4"),
        b"\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isomfixture",
    )
    .unwrap();
    let primed = ok(api.get(&format!("/clips/{clip}/editor?sourceStart=1&sourceEnd=5"))).await;
    assert_eq!(primed["sourcePrep"]["status"], "ready");
    assert_eq!(primed["sourcePrep"]["rangeKey"], "1:5");
    assert!(primed["sourceUrl"]
        .as_str()
        .is_some_and(|u| u.contains(&fp)));
    let cached = primed["sourceUrl"]
        .as_str()
        .unwrap()
        .strip_prefix("/api")
        .unwrap();
    response(
        api.get(cached).header("range", "bytes=0-7"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    std::fs::create_dir_all(root.join("media")).unwrap();
    std::fs::write(root.join("media/fixture.webm"), b"source bytes").unwrap();
    let conn = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    conn.execute("UPDATE editor_jobs SET snapshot=json_set(snapshot,'$.primarySource',json(?1)) WHERE job_id=?2",rusqlite::params![json!({"kind":"upload","mediaId":"source","filePath":"media/fixture.webm"}).to_string(),id]).unwrap();
    let local = ok(api.get(&editor)).await;
    assert!(local["clip"]["primarySource"].get("filePath").is_none());
    let source = local["sourceUrl"]
        .as_str()
        .unwrap()
        .strip_prefix("/api")
        .unwrap();
    assert_eq!(
        response(
            api.get(source).header("range", "bytes=0-5"),
            StatusCode::PARTIAL_CONTENT
        )
        .await
        .text()
        .await
        .unwrap(),
        "source"
    );
    response(api.delete(&format!("/jobs/{id}")), StatusCode::NO_CONTENT).await;
    assert!(!path.exists());
    assert_eq!(ok(api.get("/clips/recent")).await, json!([]));
    api.stop();
}

#[tokio::test]
async fn llm_ping_brief_and_clip_caption_use_saved_endpoint() {
    use axum::{routing::post, Json, Router};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let relay = tokio::spawn(async move {
        let router = Router::new().route(
            "/v1/chat/completions",
            post(
                |headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers["authorization"], "Bearer sk-example-key");
                    assert_eq!(body["model"], "fixture-model");
                    let prompt = body["messages"][1]["content"].as_str().unwrap();
                    let content = if prompt.starts_with("Balas hanya JSON") {
                        json!({"ok":true})
                    } else if prompt.contains("<brief>") {
                        json!({"brief":"Start before the key play and end after the payoff."})
                    } else if prompt.contains("@editlab") {
                        assert!(
                            prompt.contains("share_save (save)") && prompt.contains("Practical")
                        );
                        json!([{
                            "caption": "Cut on the beat.",
                            "platforms": {"youtube":{
                                "title":"Timing your cuts",
                                "caption":"Cut on the beat.",
                                "ctaLine":"Save this to practice the timing.",
                                "pinnedComment":"The beat sets the pace. Early cut or on-beat cut?",
                                "tags":["video editing","timing cuts"],
                            }}
                        }])
                    } else {
                        json!([{"caption":"Fixture caption.","hashtags":["clip"]}])
                    };
                    Json(json!({"choices":[{"message":{"content":content.to_string()}}]}))
                },
            ),
        );
        axum::serve(listener, router).await.unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    ok(api.patch("/system/desktop-settings").json(&json!({"nineRouterUrl":base,"nineRouterModel":"fixture-model","nineRouterApiKey":"sk-example-key"}))).await;
    assert_eq!(
        ok(api.post("/system/llm-test")).await,
        json!({"ok":true,"configured":true,"provider":"9router","model":"fixture-model","baseUrl":base})
    );
    assert_eq!(
        ok(api.get("/system/llm-status")).await["lastCall"]["ok"],
        true
    );
    assert_eq!(
        ok(api
            .post("/briefs/expand")
            .json(&json!({"brief":"Find the key play"})))
        .await["brief"],
        "Start before the key play and end after the payoff."
    );
    {
        let connection = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        connection.execute("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job',?1,'done','2026-01-01','2026-01-01')",[SOURCE]).unwrap();
        connection.execute("INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('clip','job','Test Clip',2,8,'test.mp4','2026-01-01')",[]).unwrap();
    }
    let caption = ok(api
        .post("/clips/clip/caption")
        .json(&json!({"language":"en"})))
    .await;
    assert_eq!(caption["caption"], "Fixture caption.");
    assert_eq!(caption["hashtags"], json!(["clip"]));
    assert_eq!(
        ok(api.get("/jobs/job")).await["clips"][0]["caption"],
        caption["caption"]
    );
    let workspace = created(api.post("/workspaces").json(&json!({
        "name":"Edit lab",
        "preset":{
            "niche": "Video editing",
            "channelHandle": " @editlab ",
            "brandVoice": "Practical",
            "defaultClipGoal": "follow_series",
            "captionCreditTemplate": "Clip by {channelHandle}"
        }
    })))
    .await;
    assert!(workspace["preset"].is_null());
    assert_eq!(workspace["captionContext"]["channelHandle"], "@editlab");
    let workspace_id = workspace["id"].as_str().unwrap();
    let path = format!("/workspaces/{workspace_id}");
    let with_render_preset = ok(api
        .patch(&path)
        .json(&json!({"preset":{"mode":"manual","watermarks":[]}})))
    .await;
    assert_eq!(
        with_render_preset["preset"]["defaultClipGoal"],
        "follow_series"
    );
    for invalid in [
        json!({"language":"fr"}),
        json!({"clipGoal":"clickbait"}),
        json!({"clipGoal":null}),
        json!({"shareSaveAction":"bookmark"}),
        json!({"workspaceId":null}),
    ] {
        response(
            api.post("/clips/clip/caption").json(&invalid),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    response(
        api.post("/clips/clip/caption").json(&json!({
            "workspaceId":"00000000-0000-4000-8000-000000000000"
        })),
        StatusCode::NOT_FOUND,
    )
    .await;
    let caption = ok(api.post("/clips/clip/caption").json(&json!({
        "language":"en", "clipGoal":"share_save", "shareSaveAction":"save", "workspaceId":workspace_id,
    }))).await;
    let youtube = &caption["platformCaptions"]["youtube"];
    assert_eq!(youtube["caption"], "Cut on the beat.\n\nClip by @editlab");
    assert_eq!(youtube["ctaGoal"], "share_save");
    assert_eq!(
        youtube["pinnedComment"],
        "The beat sets the pace. Early cut or on-beat cut?"
    );
    assert_eq!(youtube["tags"], json!(["video editing", "timing cuts"]));
    assert_eq!(
        ok(api.get("/jobs/job")).await["clips"][0]["platformCaptions"],
        caption["platformCaptions"]
    );
    ok(api
        .patch("/system/desktop-settings")
        .json(&json!({"clearNineRouterApiKey":true})))
    .await;
    api.stop();
    relay.abort();
}

#[tokio::test]
async fn clip_thumbnail_serves_saved_png_or_falls_back_and_cleans_up() {
    let dir = tempfile::tempdir().unwrap();
    let mut png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(16, 8)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips").canonicalize().unwrap();
    let clip1 = "clip-1.mp4";
    let clip2 = root.join("clip_2.mp4");
    std::fs::write(root.join(clip1), b"fixture video").unwrap();
    std::fs::write(&clip2, b"fixture video").unwrap();
    {
        let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        db.execute("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job',?1,'done','2026-01-01','2026-01-01')", [SOURCE]).unwrap();
        for (id, path) in [("clip-1", clip1), ("clip_2", clip2.to_str().unwrap())] {
            db.execute("INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES (?1,'job','Test Clip',2,8,?2,'2026-01-01')", rusqlite::params![id, path]).unwrap();
        }
    }

    let route = "/clips/clip-1/thumbnail";
    let poster = root.join("clip-1.mp4.hook.png");
    let legacy = root.join(".thumbs/clip-1.jpg");
    std::fs::create_dir(legacy.parent().unwrap()).unwrap();
    std::fs::write(&legacy, b"old preview cache").unwrap();
    response(api.get(route), StatusCode::NOT_FOUND).await;
    std::fs::write(&poster, b"not png").unwrap();
    response(api.get(route), StatusCode::NOT_FOUND).await;
    #[cfg(unix)]
    {
        std::fs::remove_file(&poster).unwrap();
        let outside = dir.path().join("outside.png");
        std::fs::write(&outside, png.get_ref()).unwrap();
        std::os::unix::fs::symlink(outside, &poster).unwrap();
        response(api.get(route), StatusCode::NOT_FOUND).await;
        std::fs::remove_file(&poster).unwrap();
    }
    let res = response(api.get("/clips/clip-1/stream"), StatusCode::OK).await;
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"fixture video");

    std::fs::write(&poster, png.get_ref()).unwrap();
    let res = response(api.get(route), StatusCode::OK).await;
    assert_eq!(res.headers()["content-type"], "image/png");
    assert_eq!(res.headers()["cache-control"], "private, no-cache");
    assert_eq!(res.bytes().await.unwrap().as_ref(), png.get_ref());
    response(api.delete("/clips/clip-1"), StatusCode::NO_CONTENT).await;
    assert!(!poster.exists());
    assert!(!legacy.exists());
    response(api.get(route), StatusCode::NOT_FOUND).await;

    let job_poster = root.join("clip_2.mp4.hook.png");
    std::fs::write(&job_poster, png.get_ref()).unwrap();
    response(api.get("/clips/clip_2/thumbnail"), StatusCode::OK).await;
    response(api.delete("/jobs/job"), StatusCode::NO_CONTENT).await;
    assert!(!job_poster.exists());
    api.stop();
}

#[tokio::test]
async fn bulk_clip_actions_move_filter_publish_and_delete() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips");
    std::fs::create_dir(root.join(".thumbs")).unwrap();
    for file in [
        "one.mp4",
        "one.mp4.hook.png",
        ".thumbs/one.jpg",
        "two.mp4.hook.png",
        "keep.mp4",
    ] {
        std::fs::write(root.join(file), b"fixture").unwrap();
    }
    {
        let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        db.execute_batch("INSERT INTO workspaces (id,name,created_at,updated_at) VALUES ('original','Original','2026-01-01','2026-01-01'), ('target','Target','2026-01-01','2026-01-01');
            INSERT INTO jobs (id,workspace_id,url,status,created_at,updated_at) VALUES ('job','original','source','done','2026-01-01','2026-01-01'), ('active',NULL,'source','running','2026-01-01','2026-01-01');
            INSERT INTO clips (id,job_id,workspace_id,title,start_sec,end_sec,file_path,created_at) VALUES ('one','job','original','One',0,1,'one.mp4','2026-01-01'), ('two','job','original','Two',1,2,'two.mp4','2026-01-01'), ('keep','job','original','Keep',2,3,'keep.mp4','2026-01-01'), ('live','active',NULL,'Live',0,1,'live.mp4','2026-01-01');
            INSERT INTO editor_clips (clip_id,settings) VALUES ('one','{}');").unwrap();
    }
    let move_path = "/clips/bulk-workspace";
    let delete_path = "/clips/bulk-delete";
    for clip_ids in [
        json!([]),
        json!([1]),
        json!(["  "]),
        json!(vec!["one"; 101]),
    ] {
        response(
            api.patch(move_path)
                .json(&json!({"clipIds":clip_ids,"workspaceId":null})),
            StatusCode::BAD_REQUEST,
        )
        .await;
        response(
            api.post(delete_path).json(&json!({"clipIds":clip_ids})),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    for invalid in [
        json!({"clipIds":["one"]}),
        json!({"clipIds":["one"],"workspaceId":1}),
        json!({"clipIds":["one"],"workspaceId":""}),
    ] {
        response(api.patch(move_path).json(&invalid), StatusCode::BAD_REQUEST).await;
    }
    response(
        api.patch(move_path)
            .json(&json!({"clipIds":["one"],"workspaceId":"missing"})),
        StatusCode::NOT_FOUND,
    )
    .await;

    let mut events = response(api.get("/jobs/active/events"), StatusCode::OK).await;
    let mut buffer = String::new();
    assert_eq!(
        sse_frame(&mut events, &mut buffer).await["clips"][0]["workspaceId"],
        Value::Null
    );
    let moved = ok(api
        .patch(move_path)
        .json(&json!({"clipIds":[" two ","live","unknown","one","two"],"workspaceId":"target"})))
    .await;
    assert_eq!(
        moved,
        json!({"updatedCount":3,"clipIds":["two","live","one"],"workspaceId":"target"})
    );
    assert_eq!(
        sse_frame(&mut events, &mut buffer).await["clips"][0]["workspaceId"],
        "target"
    );
    let source = ok(api.get("/clips?workspaceId=original")).await;
    assert_eq!(source["total"], 1);
    assert_eq!(source["items"][0]["id"], "keep");
    let target = ok(api.get("/clips/recent?workspaceId=target")).await;
    let target = target.as_array().unwrap();
    assert_eq!(target.len(), 2);
    for clip in target {
        assert_eq!(clip["workspaceId"], "target");
        assert_eq!(clip["job"]["workspaceId"], "original");
    }

    let updated = ok(api
        .patch("/jobs/job/workspace")
        .json(&json!({"workspaceId":"target"})))
    .await;
    assert_eq!(updated["workspaceId"], "target");
    assert!(updated["clips"]
        .as_array()
        .unwrap()
        .iter()
        .all(|clip| clip["workspaceId"] == "target"));

    let delete = json!({"clipIds":["two","live","one","live","unknown"]});
    assert_eq!(
        ok(api.post(delete_path).json(&delete)).await,
        json!({"deletedCount":3,"clipIds":["two","live","one"]})
    );
    assert_eq!(
        sse_frame(&mut events, &mut buffer).await["clips"],
        json!([])
    );
    drop(events);
    assert_eq!(
        ok(api.post(delete_path).json(&delete)).await,
        json!({"deletedCount":0,"clipIds":[]})
    );
    for file in [
        "one.mp4",
        "one.mp4.hook.png",
        ".thumbs/one.jpg",
        "two.mp4.hook.png",
    ] {
        assert!(!root.join(file).exists());
    }
    assert!(root.join("keep.mp4").is_file());
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM editor_clips", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );

    std::fs::create_dir(root.join(".merged-masters")).unwrap();
    for file in [
        "old.mp4",
        "old.mp4.hook.png",
        ".merged-masters/failed.mp4",
        ".merged-masters/active.mp4",
    ] {
        std::fs::write(root.join(file), b"fixture").unwrap();
    }
    db.execute_batch("INSERT INTO jobs (id,workspace_id,url,status,created_at,updated_at) VALUES ('failed',NULL,'source','failed','2026-01-02','2026-01-02'), ('queued',NULL,'source','queued','2026-01-03','2026-01-03');
        INSERT INTO clips (id,job_id,workspace_id,title,start_sec,end_sec,file_path,created_at) VALUES ('old','failed',NULL,'Old',0,1,'old.mp4','2026-01-02');
        INSERT INTO editor_clips (clip_id,settings) VALUES ('old','{}');").unwrap();
    let listed = ok(api.get("/jobs")).await;
    let preview = |id: &str| {
        listed
            .as_array()
            .unwrap()
            .iter()
            .find(|job| job["id"] == id)
            .unwrap()["previewClip"]
            .clone()
    };
    assert_eq!(preview("job"), json!({"id":"keep","editorRevision":0}));
    assert_eq!(preview("failed"), json!({"id":"old","editorRevision":0}));
    assert_eq!(preview("queued"), Value::Null);

    let jobs_delete = "/jobs/bulk-delete";
    for job_ids in [
        json!([]),
        json!([1]),
        json!(["  "]),
        json!(["\u{0085}"]),
        json!(["abc\0def"]),
        json!(["job", "abc\0def"]),
        json!(null),
        json!(vec!["job"; 101]),
    ] {
        response(
            api.post(jobs_delete).json(&json!({"jobIds":job_ids})),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    assert!(root.join("keep.mp4").is_file(), "bad bulk request must not delete files");
    // Forced SQLite delete error on second job must roll back DB and leave all MP4 files intact.
    db.execute_batch(
        "CREATE TRIGGER fail_second_job_delete BEFORE DELETE ON jobs
         WHEN OLD.id = 'failed'
         BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END;",
    )
    .unwrap();
    response(
        api.post(jobs_delete).json(&json!({"jobIds":["job","failed"]})),
        StatusCode::INTERNAL_SERVER_ERROR,
    )
    .await;
    db.execute_batch("DROP TRIGGER fail_second_job_delete;").unwrap();
    assert!(root.join("keep.mp4").is_file(), "rollback must preserve keep.mp4");
    assert!(root.join("old.mp4").is_file(), "rollback must preserve old.mp4");
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM jobs WHERE id IN ('job','failed')", [], |r| r.get::<_, i64>(0)).unwrap(),
        2
    );
    // Unwritable clip directory must return 500, preserve DB rows and MP4, and succeed on retry after restoring perms.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let locked_dir = root.join("locked-bulk");
        std::fs::create_dir_all(&locked_dir).unwrap();
        let locked_mp4 = locked_dir.join("locked.mp4");
        std::fs::write(&locked_mp4, b"locked-fixture").unwrap();
        db.execute_batch(
            "INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('locked-job','source','done','2026-01-01','2026-01-01');
             INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('locked-clip','locked-job','Locked',1,2,'locked-bulk/locked.mp4','2026-01-01');",
        )
        .unwrap();
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let res = api
            .post(jobs_delete)
            .json(&json!({"jobIds":["job","locked-job"]}))
            .send()
            .await
            .unwrap();
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(root.join("keep.mp4").is_file(), "failed batch must restore earlier staged MP4");
        assert!(locked_mp4.is_file(), "unwritable dir must preserve locked.mp4");
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM jobs WHERE id IN ('job','locked-job')", [], |r| r.get::<_, i64>(0)).unwrap(),
            2
        );
        assert_eq!(
            ok(api.post(jobs_delete).json(&json!({"jobIds":["locked-job"]}))).await,
            json!({"deletedCount":1,"jobIds":["locked-job"]})
        );
        assert!(!locked_mp4.exists(), "retry after restoring perms must remove locked.mp4");

        // Post-staging recovery: journal cleans committed staged MP4 once writable, restores aborted MP4, and drops unused pre-rename intent.
        let real_locked_dir = locked_dir.canonicalize().unwrap();
        let committed_staged = real_locked_dir.join("committed.mp4.deleting.test");
        std::fs::write(&committed_staged, b"committed-staged").unwrap();
        let aborted_orig = real_locked_dir.join("aborted.mp4");
        let aborted_staged = real_locked_dir.join("aborted.mp4.deleting.test");
        std::fs::write(&aborted_staged, b"aborted-staged").unwrap();
        let intent_orig = real_locked_dir.join("intent-only.mp4");
        std::fs::write(&intent_orig, b"intent-only").unwrap();
        let journal = root.join(".bulk-delete-pending.json");
        std::fs::write(
            &journal,
            json!([
                {
                    "jobId": "already-deleted-job",
                    "origPath": real_locked_dir.join("committed.mp4"),
                    "stagedPath": committed_staged,
                },
                {
                    "jobId": "job",
                    "origPath": aborted_orig,
                    "stagedPath": aborted_staged,
                },
                {
                    "jobId": "job",
                    "origPath": intent_orig,
                    "stagedPath": real_locked_dir.join("intent-only.mp4.deleting.never-renamed"),
                }
            ])
            .to_string(),
        )
        .unwrap();
        // Temporarily inaccessible dir (chmod 0o000): lookup PermissionDenied must preserve journal entries.
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        let _ = ok(api.post(jobs_delete).json(&json!({"jobIds":["missing"]}))).await;
        assert!(journal.is_file(), "inaccessible dir lookup must preserve journal");
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let _ = ok(api.post(jobs_delete).json(&json!({"jobIds":["missing"]}))).await;
        assert!(committed_staged.is_file(), "unwritable dir keeps staged file in journal");
        assert!(journal.is_file(), "journal stays while cleanup cannot finish");
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = ok(api.post(jobs_delete).json(&json!({"jobIds":["missing"]}))).await;
        assert!(!committed_staged.exists(), "reconcile removes committed staged MP4 once writable");
        assert!(aborted_orig.is_file(), "reconcile restores aborted job MP4 to original path");
        assert!(intent_orig.is_file(), "unused pre-rename intent must not remove original MP4");
        assert!(!aborted_staged.exists());
        assert!(!journal.exists(), "journal removed once empty");

        // Unreadable journal file (chmod 0o000) must fail closed with 500 without clobbering pending state.
        let preserved_staged = real_locked_dir.join("preserved.mp4.deleting.old");
        std::fs::write(&preserved_staged, b"preserved-staged").unwrap();
        std::fs::write(
            &journal,
            json!([{
                "jobId": "already-deleted-job",
                "origPath": real_locked_dir.join("preserved.mp4"),
                "stagedPath": preserved_staged,
            }])
            .to_string(),
        )
        .unwrap();
        db.execute(
            "INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('unrelated-job','source','done','2026-01-01','2026-01-01')",
            [],
        )
        .unwrap();
        std::fs::set_permissions(&journal, std::fs::Permissions::from_mode(0o000)).unwrap();
        let unreadable_res = api
            .post(jobs_delete)
            .json(&json!({"jobIds":["unrelated-job"]}))
            .send()
            .await
            .unwrap();
        std::fs::set_permissions(&journal, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(unreadable_res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM jobs WHERE id='unrelated-job'", [], |r| r.get::<_, i64>(0)).unwrap(),
            1,
            "unrelated delete must not commit when journal is unreadable"
        );
        assert_eq!(
            ok(api.post(jobs_delete).json(&json!({"jobIds":["unrelated-job"]}))).await,
            json!({"deletedCount":1,"jobIds":["unrelated-job"]})
        );
        assert!(!preserved_staged.exists(), "restoring journal perms reconciles preserved staged MP4");
        assert!(!journal.exists());
    }
    response(
        api.post(jobs_delete)
            .header("content-type", "application/json")
            .body("{"),
        StatusCode::BAD_REQUEST,
    )
    .await;
    assert_eq!(
        ok(api
            .post(jobs_delete)
            .json(&json!({"jobIds":vec!["missing"; 100]})))
        .await,
        json!({"deletedCount":0,"jobIds":[]})
    );
    let bulk = json!({"jobIds":["job"," failed ","active","queued","missing","job"]});
    assert_eq!(
        ok(api.post(jobs_delete).json(&bulk)).await,
        json!({"deletedCount":2,"jobIds":["job","failed"]})
    );
    assert_eq!(
        ok(api.post(jobs_delete).json(&bulk)).await,
        json!({"deletedCount":0,"jobIds":[]})
    );
    for file in [
        "keep.mp4",
        "old.mp4",
        "old.mp4.hook.png",
        ".merged-masters/failed.mp4",
    ] {
        assert!(!root.join(file).exists(), "{file}");
    }
    assert!(root.join(".merged-masters/active.mp4").is_file());
    assert_eq!(
        db.query_row(
            "SELECT (SELECT COUNT(*) FROM jobs), (SELECT COUNT(*) FROM clips), (SELECT COUNT(*) FROM editor_clips)",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))
        )
        .unwrap(),
        (2, 0, 0)
    );
    response(api.delete("/jobs/job"), StatusCode::NOT_FOUND).await;
    response(api.delete("/jobs/queued"), StatusCode::NO_CONTENT).await;
    response(api.get("/jobs/queued"), StatusCode::NOT_FOUND).await;
    db.execute_batch("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job','source','done','2026-01-01','2026-01-01');
        INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('keep','job','Keep',2,3,'keep.mp4','2026-01-01');").unwrap();
    std::fs::write(root.join("keep.mp4"), b"fixture").unwrap();

    response(api.delete("/workspaces/target"), StatusCode::NO_CONTENT).await;
    let uncategorized = ok(api.get("/clips?workspaceId=uncategorized")).await;
    assert_eq!(uncategorized["items"][0]["id"], "keep");
    assert_eq!(uncategorized["items"][0]["workspaceId"], Value::Null);
    assert_eq!(uncategorized["items"][0]["job"]["workspaceId"], Value::Null);
    api.stop();
}

#[tokio::test]
async fn clip_range_download_local_path_and_deletion() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips").canonicalize().unwrap();
    let path = root.join("test.mp4");
    let bytes: Vec<u8> = (0..64).collect();
    std::fs::write(&path, &bytes).unwrap();
    {
        let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        assert_eq!(
            db.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "wal"
        );
        db.execute("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job',?1,'done','2026-01-01','2026-01-01')",[SOURCE]).unwrap();
        db.execute("INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('clip','job','Test Clip',2,8,'test.mp4','2026-01-01')",[]).unwrap();
    }
    let recent = ok(api.get("/clips/recent?limit=24")).await;
    assert_eq!(
        recent[0]["job"],
        json!({"id":"job","url":SOURCE,"aspectRatio":"9:16","workspaceId":null})
    );
    assert_eq!(recent[0]["startSec"], 2.0);
    assert_eq!(
        ok(api.get("/system/clips/clip/local-path")).await,
        json!({"path":path})
    );
    let stream = "/clips/clip/stream";
    for (input, expected, start, end) in [
        ("bytes=0-15", "bytes 0-15/64", 0, 16),
        ("bytes=60-", "bytes 60-63/64", 60, 64),
        ("bytes=-5", "bytes 59-63/64", 59, 64),
    ] {
        let res = response(
            api.get(stream).header("range", input),
            StatusCode::PARTIAL_CONTENT,
        )
        .await;
        assert_eq!(res.headers()["accept-ranges"], "bytes");
        assert_eq!(res.headers()["cache-control"], "private, no-cache");
        assert_eq!(res.headers()["content-range"], expected);
        assert_eq!(res.headers()["content-length"], (end - start).to_string());
        assert_eq!(res.headers()["content-type"], "video/mp4");
        assert_eq!(res.bytes().await.unwrap().as_ref(), &bytes[start..end]);
    }
    let bad = response(
        api.get(stream).header("range", "bytes=64-"),
        StatusCode::RANGE_NOT_SATISFIABLE,
    )
    .await;
    assert_eq!(bad.headers()["content-range"], "bytes */64");
    let download = response(api.get("/clips/clip/download"), StatusCode::OK).await;
    assert_eq!(
        download.headers()["content-disposition"],
        "attachment; filename=\"Test_Clip.mp4\""
    );
    assert_eq!(download.bytes().await.unwrap().as_ref(), bytes.as_slice());
    assert!(ok(api.get("/jobs/job")).await["clips"][0]["downloadedAt"].is_string());
    response(api.delete("/clips/clip"), StatusCode::NO_CONTENT).await;
    assert!(!path.exists());
    response(api.get(stream), StatusCode::NOT_FOUND).await;
    api.stop();
}

#[tokio::test]
async fn clips_list_supports_pagination_clamping_and_search() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    {
        let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        db.execute("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job-1','https://youtube.com/watch?v=alpha','done','2026-01-01','2026-01-01')", []).unwrap();
        db.execute("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job-2','https://youtube.com/watch?v=beta','done','2026-01-02','2026-01-02')", []).unwrap();
        db.execute("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job-3','https://youtube.com/watch?v=pending','running','2026-01-03','2026-01-03')", []).unwrap();
        for i in 1..=5 {
            let job_id = if i <= 3 { "job-1" } else { "job-2" };
            let title = if i == 2 { "Clutch Ace" } else { "Clip Moment" };
            db.execute(
                "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES (?1,?2,?3,0,10,?4,?5)",
                rusqlite::params![
                    format!("clip-{i}"),
                    job_id,
                    format!("{title} {i}"),
                    format!("clip-{i}.mp4"),
                    format!("2026-01-0{i}T00:00:00Z"),
                ],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('clip-running','job-3','Ignored',0,10,'clip-r.mp4','2026-01-09T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    let p1 = ok(api.get("/clips?page=1&limit=2")).await;
    assert_eq!(p1["total"], 5);
    assert_eq!(p1["page"], 1);
    assert_eq!(p1["limit"], 2);
    assert_eq!(p1["totalPages"], 3);
    assert_eq!(p1["items"].as_array().unwrap().len(), 2);
    assert_eq!(p1["items"][0]["id"], "clip-5");
    assert_eq!(p1["items"][1]["id"], "clip-4");

    let p2 = ok(api.get("/clips?page=2&limit=2")).await;
    assert_eq!(p2["page"], 2);
    assert_eq!(p2["items"][0]["id"], "clip-3");
    assert_eq!(p2["items"][1]["id"], "clip-2");

    let clamped = ok(api.get("/clips?page=99&limit=2")).await;
    assert_eq!(clamped["page"], 3);
    assert_eq!(clamped["items"].as_array().unwrap().len(), 1);
    assert_eq!(clamped["items"][0]["id"], "clip-1");

    let searched_title = ok(api.get("/clips?search=clutch")).await;
    assert_eq!(searched_title["total"], 1);
    assert_eq!(searched_title["items"][0]["id"], "clip-2");

    let searched_url = ok(api.get("/clips?search=beta")).await;
    assert_eq!(searched_url["total"], 2);
    assert_eq!(searched_url["items"][0]["id"], "clip-5");

    api.stop();
}

async fn poll_editor_source_prep(
    api: &Server,
    clip_id: &str,
    start: f64,
    end: f64,
    status: &str,
) -> Value {
    for _ in 0..200 {
        let view = ok(api.get(&format!(
            "/clips/{clip_id}/editor?sourceStart={start}&sourceEnd={end}"
        )))
        .await;
        if view["sourcePrep"]["status"] == status {
            return view;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("editor source prep did not reach {status}");
}

fn seed_editor_source_cache(root: &Path, url: &str, start: f64, end: f64, body: &[u8]) -> String {
    let fp = dartclip_local_api::editor_source::source_fingerprint(url, start, end);
    let dir = root.join(".editor-source").join("cache").join(&fp);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("source.mp4"), body).unwrap();
    fp
}

#[cfg(unix)]
#[tokio::test]
async fn split_editor_prepares_secondary_and_saves_sync_with_new_upload() {
    let dir = tempfile::tempdir().unwrap();
    fake_editor_source_tools(dir.path());
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips");
    std::fs::create_dir_all(root.join("media")).unwrap();
    for path in [
        "media/primary.mp4",
        "media/secondary.mp4",
        "clip.mp4",
        "other.mp4",
        "other.mkv",
    ] {
        std::fs::write(root.join(path), b"fixture").unwrap();
    }
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    db.execute_batch("INSERT INTO media_assets (id,name,file_path,mime_type,duration_sec,width,height,size_bytes,created_at)
         VALUES ('new-upload','New upload','media/secondary.mp4','video/mp4',4,640,360,7,'2026-01-01');").unwrap();
    let config = json!({
        "enabled":true,"ratio":"50:50","primaryFit":"cover","secondaryFit":"cover",
        "swap":false,"matchMode":"sequential","secondaryVolume":0,"syncOffsetSec":1.25,
        "clips":[
            {"id":"b1","kind":"url","url":SOURCE,"startSec":1,"endSec":5,"label":"URL"},
            {"id":"b2","kind":"clip","clipId":"other","startSec":1,"label":"Clip"}
        ]
    });
    let timeline = json!([{"atStart":0,"atEnd":3,"clipId":"b1","sourceStartSec":2}]);
    db.execute(
        "INSERT INTO jobs (id,url,status,mode,captions,normalize_audio,primary_source_json,split_screen_json,ranges_json,created_at,updated_at)
         VALUES ('job','media://primary','done','manual',0,0,?1,?2,?3,'2026-01-01','2026-01-01')",
        rusqlite::params![
            json!({"kind":"upload","mediaId":"primary","filePath":"media/primary.mp4"}).to_string(),
            config.to_string(), json!([{"start":0,"end":3,"splitTimeline":timeline}]).to_string(),
        ],
    ).unwrap();
    db.execute_batch("INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at)
         VALUES ('clip','job','Src',0,3,'clip.mp4','2026-01-01'), ('other','job','Other',0,4,'other.mp4','2026-01-01');").unwrap();

    let editor = "/clips/clip/editor";
    let retry = accepted(
        api.post("/clips/clip/editor/source/retry")
            .json(&json!({"secondaryClipId":"b1"})),
    )
    .await;
    assert_eq!(retry["rangeKey"], "1:5");
    let view = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let view = ok(api.get(editor)).await;
            if view["secondarySources"]["b1"]["prep"]["status"] == "ready" {
                break view;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(view["settings"]["splitScreen"]["syncOffsetSec"], 1.25);
    assert_eq!(view["splitTimeline"], timeline);
    assert_eq!(view["settings"]["splitTimeline"], timeline);
    assert_eq!(view["secondarySources"]["b1"]["timelineOffset"], 1.0);
    assert_eq!(
        view["secondarySources"]["b2"],
        json!({"url":"/api/clips/other/stream","timelineOffset":1.0,"prep":null})
    );
    let remote_url = view["secondarySources"]["b1"]["url"]
        .as_str()
        .unwrap()
        .strip_prefix("/api")
        .unwrap();
    response(
        api.get(remote_url).header("range", "bytes=0-7"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    response(
        api.post("/clips/clip/editor/source/retry")
            .json(&json!({"secondaryClipId":"b2"})),
        StatusCode::NOT_FOUND,
    )
    .await;
    let explicit =
        ok(api.get("/clips/clip/editor?secondaryClipId=b1&secondaryStart=2&secondaryEnd=4")).await;
    assert_eq!(
        explicit["secondarySources"]["b1"]["url"],
        view["secondarySources"]["b1"]["url"]
    );
    assert_eq!(
        explicit["secondarySources"]["b1"]["prep"]["rangeKey"],
        "2:4"
    );
    assert_eq!(explicit["secondarySources"]["b1"]["timelineOffset"], 1.);
    let retried = ok(api
        .post("/clips/clip/editor/source/retry")
        .json(&json!({"secondaryClipId":"b1","start":2,"end":4})))
    .await;
    assert_eq!(retried["rangeKey"], "2:4");
    let clamped =
        ok(api.get("/clips/clip/editor?secondaryClipId=b1&secondaryStart=0&secondaryEnd=50")).await;
    assert_eq!(clamped["secondarySources"]["b1"]["prep"]["rangeKey"], "1:5");
    let retried = ok(api
        .post("/clips/clip/editor/source/retry")
        .json(&json!({"secondaryClipId":"b1","start":0,"end":50})))
    .await;
    assert_eq!(retried["rangeKey"], "1:5");
    response(
        api.get("/clips/clip/editor?secondaryClipId=b1&secondaryStart=6&secondaryEnd=50"),
        StatusCode::BAD_REQUEST,
    )
    .await;
    response(
        api.post("/clips/clip/editor/source/retry")
            .json(&json!({"secondaryClipId":"b1","start":2})),
        StatusCode::BAD_REQUEST,
    )
    .await;
    response(
        api.get("/clips/clip/editor?secondaryClipId=b1&secondaryStart=2"),
        StatusCode::BAD_REQUEST,
    )
    .await;
    response(
        api.get("/clips/clip/editor?secondaryClipId=b2&secondaryStart=2&secondaryEnd=4"),
        StatusCode::NOT_FOUND,
    )
    .await;

    db.execute_batch("UPDATE clips SET file_path='other.mkv' WHERE id='other';
        UPDATE jobs SET split_screen_json=json_remove(split_screen_json, '$.clips[0].endSec') WHERE id='job';").unwrap();
    let with_headroom = ok(api.get(editor)).await;
    assert!(with_headroom["secondarySources"]["b2"]["url"].is_null());
    assert_eq!(
        with_headroom["secondarySources"]["b1"]["prep"]["rangeKey"],
        "1:22.25"
    );
    let retry = api
        .post("/clips/clip/editor/source/retry")
        .json(&json!({"secondaryClipId":"b1"}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(retry["rangeKey"], "1:22.25");
    let bounded =
        ok(api.get("/clips/clip/editor?secondaryClipId=b1&secondaryStart=2&secondaryEnd=3000"))
            .await;
    assert_eq!(
        bounded["secondarySources"]["b1"]["prep"]["rangeKey"],
        "2:902"
    );
    let retried = api
        .post("/clips/clip/editor/source/retry")
        .json(&json!({"secondaryClipId":"b1","start":2,"end":3000}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(retried["rangeKey"], "2:902");

    let mut split = config;
    split["clips"] = json!([{"id":"b1","kind":"upload","mediaId":"new-upload","startSec":1}]);
    split["syncOffsetSec"] = json!(-300.001);
    response(
        api.post(editor)
            .json(&json!({"mode":"overwrite","settings":{"start":0,"end":3,"splitScreen":split}})),
        StatusCode::BAD_REQUEST,
    )
    .await;
    split["syncOffsetSec"] = json!(-0.9876);
    let render = accepted(
        api.post(editor)
            .json(&json!({"mode":"overwrite","settings":{
                "start":0,"end":3,"splitScreen":split,
            }})),
    )
    .await;
    let result = poll_editor_render(&api, "clip", render["renderId"].as_str().unwrap()).await;
    assert_eq!(result["status"], "done", "{result}");
    assert_eq!(result["mode"], "overwrite");
    assert_eq!(result["clipId"], "clip");
    assert_eq!(
        result["pendingSettings"]["splitScreen"]["syncOffsetSec"],
        -0.988
    );
    assert!(!result["pendingSettings"].to_string().contains("filePath"));
    let renders = ok(api.get("/clips/editor/renders/active")).await;
    assert_eq!(
        renders,
        json!({"clipIds":[],"active":[],"finished":[{
            "renderId":render["renderId"],"clipId":"clip","sourceClipId":"clip",
            "jobId":"job","mode":"overwrite","status":"done"
        }]})
    );
    let saved = ok(api.get(editor)).await;
    assert_eq!(saved["clip"]["editorRevision"], 1);
    assert_eq!(saved["settings"]["splitScreen"]["syncOffsetSec"], -0.988);
    assert_eq!(
        saved["secondarySources"]["b1"],
        json!({"url":"/api/media/new-upload/file","timelineOffset":1.0,"prep":null})
    );
    assert!(saved["settings"]["splitScreen"]["clips"][0]
        .get("filePath")
        .is_none());
    let persisted: String = db
        .query_row(
            "SELECT settings FROM editor_clips WHERE clip_id='clip'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let persisted: Value = serde_json::from_str(&persisted).unwrap();
    assert_eq!(persisted["editorRange"]["splitTimeline"], timeline);
    assert!(saved["settings"].get("editorRange").is_none());

    let primary = json!([{"startSec":0.2,"endSec":1},{"startSec":2,"endSec":3.1}]);
    let secondary = json!([
        {"atStart":0,"atEnd":0.25,"clipId":"b1","sourceStartSec":0.4,"sourceEndSec":0.6},
        {"atStart":0.25,"atEnd":1.9,"clipId":"b1","sourceStartSec":1.1,"sourceEndSec":1.6}
    ]);
    for invalid in [
        json!({"primarySegments":[{"startSec":1,"endSec":1.1}]}),
        json!({"primarySegments":[{"startSec":1,"endSec":2},{"startSec":1.9,"endSec":3}]}),
        json!({"splitTimeline":[{"atStart":0,"atEnd":1,"clipId":"missing"}]}),
        json!({"splitTimeline":[{"atStart":0,"atEnd":0.1,"clipId":"b1"}]}),
        json!({"splitTimeline":[{"atStart":0,"atEnd":1,"clipId":"b1","sourceStartSec":1,"sourceEndSec":1.04}]}),
    ] {
        let mut settings = json!({"start":0,"end":3});
        settings
            .as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        response(
            api.post(editor)
                .json(&json!({"mode":"overwrite","settings":settings})),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    let render = accepted(
        api.post(editor)
            .json(&json!({"mode":"overwrite","settings":{
                "start":0,"end":3,"primarySegments":primary,"splitTimeline":secondary
            }})),
    )
    .await;
    let result = poll_editor_render(&api, "clip", render["renderId"].as_str().unwrap()).await;
    assert_eq!(result["status"], "done", "{result}");
    let saved = ok(api.get(editor)).await;
    assert_eq!(saved["settings"]["start"], 0.2);
    assert_eq!(saved["settings"]["end"], 3.1);
    assert_eq!(saved["settings"]["primarySegments"], primary);
    assert_eq!(saved["settings"]["splitTimeline"], secondary);
    assert_eq!(saved["splitTimeline"], secondary);

    let render = accepted(
        api.post(editor)
            .json(&json!({"mode":"overwrite","settings":{
                "start":0.2,"end":3.1,"splitTimeline":null
            }})),
    )
    .await;
    let result = poll_editor_render(&api, "clip", render["renderId"].as_str().unwrap()).await;
    assert_eq!(result["status"], "done", "{result}");
    let saved = ok(api.get(editor)).await;
    assert_eq!(saved["settings"]["primarySegments"], primary);
    assert!(saved["settings"]["splitTimeline"].is_null());
    assert!(saved.get("splitTimeline").is_none());
    let render = accepted(api.post(editor).json(&json!({
        "mode":"new","settings":{"start":0.2,"end":3.1,"splitTimeline":secondary}
    })))
    .await;
    let result = poll_editor_render(&api, "clip", render["renderId"].as_str().unwrap()).await;
    assert_eq!(result["status"], "done", "{result}");
    assert_eq!(result["mode"], "new");
    let copy = result["clipId"].as_str().unwrap();
    assert_ne!(copy, "clip");
    let copy_view = ok(api.get(&format!("/clips/{copy}/editor"))).await;
    assert_eq!(copy_view["clip"]["editorRevision"], 0);
    assert_eq!(copy_view["settings"]["splitTimeline"], secondary);
    let source_after_copy = ok(api.get(editor)).await;
    assert_eq!(source_after_copy["clip"]["editorRevision"], 3);
    assert!(source_after_copy["settings"]["splitTimeline"].is_null());
    assert!(source_after_copy["activeRender"].is_null());
    assert!(source_after_copy["lastRender"].is_null());

    // Overwrite & Save as new retain unchanged explicit B coordinates (including > primary duration)
    // and signed offset across outer primary trim changes, and Desktop composition preserves the plan
    // even when local upload B has zero proxy-origin shifts.
    let late_b = json!([
        {"atStart":0,"atEnd":4,"clipId":"b1","sourceStartSec":0},
        {"atStart":4,"atEnd":10,"clipId":"b1","sourceStartSec":1}
    ]);
    let mut split_neg = split.clone();
    split_neg["syncOffsetSec"] = json!(-2.0);
    let render = accepted(api.post(editor).json(&json!({
        "mode":"overwrite",
        "settings":{
            "start":0.4,"end":2.6,
            "primarySegments":[{"startSec":0.4,"endSec":1.2},{"startSec":1.8,"endSec":2.6}],
            "splitScreen":split_neg,
            "splitTimeline":late_b
        }
    })))
    .await;
    let result = poll_editor_render(&api, "clip", render["renderId"].as_str().unwrap()).await;
    assert_eq!(result["status"], "done", "{result}");
    let after_late = ok(api.get(editor)).await;
    assert_eq!(after_late["settings"]["start"], 0.4);
    assert_eq!(after_late["settings"]["end"], 2.6);
    assert_eq!(after_late["settings"]["splitScreen"]["syncOffsetSec"], -2.0);
    assert_eq!(after_late["settings"]["splitTimeline"], late_b);

    let render_copy = accepted(api.post(editor).json(&json!({
        "mode":"new",
        "settings":{
            "start":0.5,"end":2.5,
            "splitScreen":split_neg,
            "splitTimeline":late_b
        }
    })))
    .await;
    let result_copy =
        poll_editor_render(&api, "clip", render_copy["renderId"].as_str().unwrap()).await;
    assert_eq!(result_copy["status"], "done", "{result_copy}");
    let late_copy_id = result_copy["clipId"].as_str().unwrap();
    let late_copy_view = ok(api.get(&format!("/clips/{late_copy_id}/editor"))).await;
    assert_eq!(late_copy_view["settings"]["splitTimeline"], late_b);
    assert_eq!(
        late_copy_view["settings"]["splitScreen"]["syncOffsetSec"],
        -2.0
    );

    // Composition preview with local upload B (zero sec_offsets) must still populate ranges[0].splitTimeline.
    let comp_req = api
        .post("/clips/clip/editor/composition-preview")
        .json(&json!({
            "baseRevision": 4,
            "settings": {
                "start": 0.4,
                "end": 2.6,
                "primarySegments": [{"startSec": 0.4, "endSec": 1.2}, {"startSec": 1.8, "endSec": 2.6}],
                "splitScreen": split_neg,
                "splitTimeline": late_b
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(comp_req.status(), StatusCode::ACCEPTED);
    let comp_json: Value = comp_req.json().await.unwrap();
    let comp_key = comp_json["key"].as_str().unwrap();
    assert!(comp_key.starts_with("comp_"));
    let mut events = response(api.get("/jobs/job/events"), StatusCode::OK).await;
    let snapshot = sse_frame(&mut events, &mut String::new()).await;
    assert_eq!(
        snapshot["clips"]
            .as_array()
            .unwrap()
            .iter()
            .find(|clip| clip["id"] == "clip")
            .unwrap()["editorRevision"],
        4
    );
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn editor_restores_cuts_for_stitched_and_legacy_clip_end_times() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    let primary_segments = json!([{"startSec":10,"endSec":12},{"startSec":40,"endSec":43}]);
    let ranges = json!([
        {"start":10,"end":16,"title":"Clip title"},
        {"start":10,"end":43,"primarySegments":primary_segments},
    ]);
    let primary = json!({"kind":"upload","filePath":"media/source.mp4","mediaId":"source"});
    std::fs::create_dir_all(dir.path().join("clips/media")).unwrap();
    std::fs::write(dir.path().join("clips/media/source.mp4"), "fixture").unwrap();
    db.execute(
        "INSERT INTO jobs (id,url,mode,status,ranges_json,primary_source_json,created_at,updated_at)
         VALUES ('job','media://source','manual','done',?1,?2,'2026-01-01','2026-01-01')",
        [ranges.to_string(), primary.to_string()],
    ).unwrap();
    db.execute_batch(
        "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at)
        VALUES ('clip','job','Clip title',10,15,'clip.mp4','2026-01-01');",
    )
    .unwrap();
    for end in [15., 43.] {
        db.execute("UPDATE clips SET end_sec=?1 WHERE id='clip'", [end])
            .unwrap();
        let view = ok(api.get("/clips/clip/editor")).await;
        assert_eq!(view["settings"]["primarySegments"], primary_segments);
        assert_eq!(view["settings"]["start"], 10);
        assert_eq!(view["settings"]["end"], 43);
    }
    api.stop();
}

#[tokio::test]
async fn editor_source_uncached_retry_prepares_success() {
    let dir = tempfile::tempdir().unwrap();
    fake_editor_source_tools(dir.path());
    let api = Server::new(&dir).await;
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    db.execute(
        "INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job','bad://invalid','done','2026-01-01','2026-01-01')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('clip','job','Src',0,10,'clip.mp4','2026-01-01')",
        [],
    )
    .unwrap();

    let _failed = poll_editor_source_prep(&api, "clip", 1.0, 5.0, "failed").await;
    db.execute(
        "UPDATE jobs SET url='https://youtube.com/watch?v=prepok' WHERE id='job'",
        [],
    )
    .unwrap();
    let retry = accepted(
        api.post("/clips/clip/editor/source/retry")
            .json(&json!({"start":1,"end":5})),
    )
    .await;
    assert_eq!(retry["status"], "preparing");
    let ready = poll_editor_source_prep(&api, "clip", 1.0, 5.0, "ready").await;
    let stream = ready["sourceUrl"]
        .as_str()
        .unwrap()
        .strip_prefix("/api")
        .unwrap();
    response(
        api.get(stream).header("range", "bytes=0-7"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn editor_source_reprimes_to_ready_after_cache_deleted() {
    let dir = tempfile::tempdir().unwrap();
    fake_editor_source_tools(dir.path());
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips");
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    db.execute(
        "INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job','https://youtube.com/watch?v=prepok','done','2026-01-01','2026-01-01')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES ('clip','job','Src',0,10,'clip.mp4','2026-01-01')",
        [],
    )
    .unwrap();
    let url = "https://youtube.com/watch?v=prepok";
    seed_editor_source_cache(
        &root,
        url,
        0.,
        10.,
        b"\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isomfixture",
    );
    let retry = ok(api.post("/clips/clip/editor/source/retry")).await;
    assert_eq!(
        retry,
        json!({
            "status":"ready","rangeKey":"0:10","coveredStartSec":0.,"coveredEndSec":10.,
        })
    );
    let ready = poll_editor_source_prep(&api, "clip", 0.0, 5.0, "ready").await;
    assert!(ready["sourceUrl"].as_str().is_some());
    let fp = dartclip_local_api::editor_source::source_fingerprint(url, 0.0, 20.0);
    assert_eq!(ready["sourceTimelineOffset"], 0.);
    assert_eq!(ready["sourcePrep"]["coveredEndSec"], 4.);
    assert_eq!(ready["sourcePrep"]["reachedEof"], true);
    assert!(root.join(".editor-source/cache").join(&fp).is_dir());

    std::fs::remove_dir_all(root.join(".editor-source/cache").join(&fp)).unwrap();
    let _ = poll_editor_source_prep(&api, "clip", 0.0, 5.0, "preparing").await;
    let ready_again = poll_editor_source_prep(&api, "clip", 0.0, 5.0, "ready").await;
    response(
        api.get(
            ready_again["sourceUrl"]
                .as_str()
                .unwrap()
                .strip_prefix("/api")
                .unwrap(),
        )
        .header("range", "bytes=0-7"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn active_editor_render_is_visible_and_cancellable_from_http() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    std::fs::write(
        dir.path().join("data/bin/yt-dlp"),
        r#"#!/bin/sh
for arg do
  if [ "$arg" = "--print" ]; then
    printf "%s\n" "{\"id\":\"12345678901\",\"live_status\":\"not_live\"}"
    exit 0
  fi
done
exec sleep 60
"#,
    )
    .unwrap();
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips");
    std::fs::write(root.join("clip.mp4"), b"original").unwrap();
    seed_editor_source_cache(&root, SOURCE, 0., 10., b"preview");
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    db.execute(
        "INSERT INTO jobs(id,url,status,captions,created_at,updated_at) VALUES('job',?1,'done',0,'2026-01-01','2026-01-01')",
        [SOURCE],
    ).unwrap();
    db.execute(
        "INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,hook_text,created_at)
         VALUES('clip','job','Original',0,10,'clip.mp4','Saved','2026-01-01')",
        [],
    )
    .unwrap();
    let editor = "/clips/clip/editor";
    let attempt = accepted(api.post(editor).json(&json!({
        "mode":"new","settings":{"start":1,"end":5,"hookText":"Pending"}
    })))
    .await;
    let render_id = attempt["renderId"].as_str().unwrap();
    let status_path = format!("{editor}/renders/{render_id}");
    let status = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let status = ok(api.get(&status_path)).await;
            if status["progress"].is_object() {
                break status;
            }
            assert_eq!(status["status"], "rendering", "{status}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(status["mode"], "new");
    assert!(status["progress"]["stage"]
        .as_str()
        .is_some_and(|stage| !stage.is_empty()));
    assert!(status["progress"]["elapsedSec"].is_number());
    assert_eq!(status["pendingSettings"]["hookText"], "Pending");
    assert!(!status["pendingSettings"].to_string().contains("filePath"));

    let editor_view = ok(api.get(editor)).await;
    assert_eq!(editor_view["settings"]["hookText"], "Saved");
    assert_eq!(
        editor_view["activeRender"]["pendingSettings"],
        status["pendingSettings"]
    );
    assert_eq!(editor_view["activeRender"]["mode"], "new");
    assert!(editor_view["lastRender"].is_null());

    let renders = ok(api.get("/clips/editor/renders/active")).await;
    assert_eq!(renders["clipIds"], json!(["clip"]));
    assert_eq!(renders["finished"], json!([]));
    let active = &renders["active"][0];
    assert_eq!(active["renderId"], render_id);
    assert_eq!(active["status"], "rendering");
    assert_eq!(active["clipId"], "clip");
    assert_eq!(active["jobId"], "job");
    assert_eq!(active["workspaceId"], Value::Null);
    assert_eq!(active["title"], "Original");
    assert_eq!(active["mode"], "new");
    assert!(active.get("pendingSettings").is_none());
    for clip in [
        &ok(api.get("/clips")).await["items"][0],
        &ok(api.get("/clips/recent")).await[0],
        &ok(api.get("/jobs")).await[0]["clips"][0],
        &ok(api.get("/jobs/job")).await["clips"][0],
    ] {
        assert_eq!(clip["editorRevision"], 0);
        assert_eq!(clip["activeRender"]["renderId"], render_id);
    }
    let mut events = response(api.get("/jobs/job/events"), StatusCode::OK).await;
    let snapshot = sse_frame(&mut events, &mut String::new()).await;
    assert_eq!(snapshot["clips"][0]["activeRender"]["renderId"], render_id);

    response(
        api.post(&format!("/clips/other/editor/renders/{render_id}/cancel")),
        StatusCode::NOT_FOUND,
    )
    .await;
    let cancelled = ok(api.post(&format!("{status_path}/cancel"))).await;
    assert_eq!(cancelled["status"], "failed");
    assert_eq!(cancelled["mode"], "new");
    assert_eq!(cancelled["error"], "Render cancelled.");
    assert_eq!(cancelled["pendingSettings"], status["pendingSettings"]);
    assert_eq!(ok(api.get(&status_path)).await, cancelled);
    let renders = ok(api.get("/clips/editor/renders/active")).await;
    assert_eq!(renders, json!({"clipIds":[],"active":[],"finished":[]}));
    let view = ok(api.get(editor)).await;
    assert!(view["activeRender"].is_null());
    assert!(view["lastRender"].is_null());
    assert_eq!(std::fs::read(root.join("clip.mp4")).unwrap(), b"original");
    assert_eq!(
        ok(api.get("/jobs/job")).await["clips"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let persisted: String = db
        .query_row(
            "SELECT status FROM editor_renders WHERE render_id=?1",
            [render_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(persisted, "failed");
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn conflict_during_post_cancel_teardown_omits_cancelled_render_id() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    // Ignore SIGTERM so terminate_process waits ~500ms before SIGKILL, holding the clip lock during teardown.
    std::fs::write(
        dir.path().join("data/bin/yt-dlp"),
        r#"#!/bin/sh
for arg do
  if [ "$arg" = "--print" ]; then
    printf "%s\n" "{\"id\":\"12345678901\",\"live_status\":\"not_live\"}"
    exit 0
  fi
done
trap '' TERM
sleep 5
"#,
    )
    .unwrap();
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips");
    std::fs::write(root.join("clip.mp4"), b"original").unwrap();
    seed_editor_source_cache(&root, SOURCE, 0., 10., b"preview");
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    let ws = created(api.post("/workspaces").json(&json!({"name":"Gaming"}))).await;
    let ws_id = ws["id"].as_str().unwrap();
    db.execute(
        "INSERT INTO jobs(id,url,status,captions,workspace_id,created_at,updated_at)
         VALUES('job',?1,'done',0,?2,'2026-01-01','2026-01-01')",
        rusqlite::params![SOURCE, ws_id],
    )
    .unwrap();
    db.execute(
        "INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,workspace_id,created_at)
         VALUES('clip','job','Original',0,10,'clip.mp4',?1,'2026-01-01')",
        [ws_id],
    )
    .unwrap();

    let editor = "/clips/clip/editor";
    let body = json!({"mode":"new","settings":{"start":1,"end":5,"hookText":"Teardown"}});
    let first = accepted(api.post(editor).json(&body)).await;
    let render_id = first["renderId"].as_str().unwrap();

    // Verify workspaceId is exposed on active render summary.
    let active = ok(api.get("/clips/editor/renders/active")).await;
    assert_eq!(active["active"][0]["workspaceId"], ws_id);

    // Wait until the worker enters the download stage and installs its SIGTERM trap.
    let status_path = format!("{editor}/renders/{render_id}");
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let status = ok(api.get(&status_path)).await;
            if status["progress"].is_object() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let cancelled = ok(api.post(&format!("{status_path}/cancel"))).await;
    assert_eq!(cancelled["status"], "failed");

    // Re-saving during teardown returns 409 WITHOUT the cancelled renderId.
    let conflict = data(api.post(editor).json(&body), StatusCode::CONFLICT).await;
    assert!(
        conflict.get("renderId").is_none(),
        "cancelled renderId must not be returned on 409 teardown conflict: {conflict}"
    );

    // Once SIGKILL completes teardown, a fresh save succeeds with a new renderId.
    let retry = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let res = api.post(editor).json(&body).send().await.unwrap();
            if res.status() == StatusCode::ACCEPTED {
                break res.json::<Value>().await.unwrap();
            }
            assert_eq!(res.status(), StatusCode::CONFLICT);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let retry_id = retry["renderId"].as_str().unwrap();
    assert_ne!(retry_id, render_id);
    ok(api.post(&format!("{editor}/renders/{retry_id}/cancel"))).await;
    api.stop();
}

#[tokio::test]
async fn desktop_recovery_restores_failed_editor_settings_and_prunes_expired_renders() {
    let dir = tempfile::tempdir().unwrap();
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips");
    seed_editor_source_cache(&root, SOURCE, 0., 10., b"preview");
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    db.execute(
        "INSERT INTO jobs(id,url,status,created_at,updated_at) VALUES('job',?1,'done','2026-01-01','2026-01-01')",
        [SOURCE],
    ).unwrap();
    db.execute(
        "INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,created_at)
        VALUES('clip','job','Original',0,10,'clip.mp4','2026-01-01')",
        [],
    )
    .unwrap();
    db.execute("INSERT INTO editor_renders VALUES('interrupted','clip','job','Original','overwrite','rendering',NULL,NULL,?1,
        strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        [json!({"start":1,"end":8,"hookText":"Restored","splitScreen":{"clips":[{"id":"second","filePath":"secret.mp4"}]}}).to_string()]
    ).unwrap();
    db.execute("INSERT INTO editor_renders VALUES('expired','clip','job','Original','new','failed',NULL,'Expired','{}',
        strftime('%Y-%m-%dT%H:%M:%fZ','now','-25 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-25 hours'))", []).unwrap();
    api.stop();

    let api = Server::new(&dir).await;
    let view = ok(api.get("/clips/clip/editor")).await;
    let last = &view["lastRender"];
    assert!(view["activeRender"].is_null());
    assert_eq!(last["renderId"], "interrupted");
    assert_eq!(last["mode"], "overwrite");
    assert_eq!(last["status"], "failed");
    assert_eq!(
        last["error"],
        "The desktop app closed before this render finished"
    );
    assert_eq!(last["pendingSettings"]["hookText"], "Restored");
    assert!(!last["pendingSettings"].to_string().contains("filePath"));
    let status = ok(api.get("/clips/clip/editor/renders/interrupted")).await;
    assert_eq!(status["pendingSettings"], last["pendingSettings"]);
    assert_eq!(status["error"], last["error"]);
    response(
        api.get("/clips/clip/editor/renders/expired"),
        StatusCode::NOT_FOUND,
    )
    .await;
    let renders = ok(api.get("/clips/editor/renders/active")).await;
    assert_eq!(
        renders["finished"],
        json!([{
            "renderId":"interrupted","clipId":"clip","sourceClipId":"clip","jobId":"job",
            "mode":"overwrite","status":"failed","error":last["error"]
        }])
    );
    let remaining: i64 = db
        .query_row("SELECT count(*) FROM editor_renders", [], |row| row.get(0))
        .unwrap();
    assert_eq!(remaining, 1);
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn workspace_preview_uses_cache_and_validates_sources_before_preparing() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    let api = Server::new(&dir).await;
    let root = dir.path().join("clips");
    let fp = seed_editor_source_cache(&root, SOURCE, 20., 90., b"workspace-preview");
    std::fs::write(
        root.join(".editor-source/cache")
            .join(&fp)
            .join("meta.json"),
        json!({"url":SOURCE,"startSec":20.,"endSec":90.,"durationSec":70.,"reachedEof":false})
            .to_string(),
    )
    .unwrap();
    let stream = format!("/editor/preview-source/{fp}");
    response(api.get(&stream), StatusCode::NOT_FOUND).await;

    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    db.execute_batch("INSERT INTO jobs(id,url,status,created_at,updated_at) VALUES('job','clip://clip','done','2026-01-01','2026-01-01');
        INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES('clip','job','Local',0,10,'clip.mp4','2026-01-01');
        INSERT INTO media_assets(id,name,file_path,mime_type,duration_sec,width,height,size_bytes,created_at)
        VALUES('asset','Video','media/asset.mp4','video/mp4',40,640,360,5,'2026-01-01');
    ").unwrap();
    std::fs::create_dir_all(root.join("media")).unwrap();
    std::fs::write(root.join("media/asset.mp4"), b"asset").unwrap();
    std::fs::write(root.join("clip.mp4"), b"clip").unwrap();

    let endpoint = "/editor/preview-source";
    let ready = ok(api.post(endpoint).json(&json!({
        "primarySource":{"kind":"url","url":SOURCE},"start":25,"end":50,
        "secondaryClips":[{"id":"secondary","kind":"clip","clipId":"clip","startSec":2}]
    })))
    .await;
    assert_eq!(ready["sourceUrl"], format!("/api{stream}"));
    assert_eq!(ready["sourceTimelineOffset"], 20.);
    assert_eq!(ready["sourcePrep"]["status"], "ready");
    assert_eq!(
        ready["secondarySources"]["secondary"],
        json!({"url":"/api/clips/clip/stream","timelineOffset":2.,"prep":null})
    );
    let range = response(
        api.get(&stream).header("range", "bytes=0-8"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(range.headers()["accept-ranges"], "bytes");
    assert_eq!(range.headers()["cache-control"], "private, no-cache");
    assert_eq!(range.headers()["content-type"], "video/mp4");
    assert_eq!(range.bytes().await.unwrap().as_ref(), b"workspace");
    let direct = ok(api.post(endpoint).json(&json!({
        "primarySource":{"kind":"upload","mediaId":"asset","filePath":"/untrusted.mp4"},"start":0,"end":5
    }))).await;
    assert_eq!(
        direct,
        json!({"sourceUrl":"/api/media/asset/file","sourceTimelineOffset":0.,"sourcePrep":null})
    );
    response(
        api.post(endpoint).json(&json!({
            "primarySource":{"kind":"upload","mediaId":"missing"},"start":0,"end":5
        })),
        StatusCode::NOT_FOUND,
    )
    .await;
    response(
        api.post(endpoint).json(&json!({
            "primarySource":{"kind":"url","url":"https://example.org/video"},"start":0,"end":5
        })),
        StatusCode::BAD_REQUEST,
    )
    .await;
    response(
        api.post(endpoint).json(&json!({
            "primarySource":{"kind":"url","url":SOURCE},"start":6,"end":5
        })),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let bounded = ok(api.post(endpoint).json(&json!({
        "primarySource":{"kind":"url","url":SOURCE},"start":25,"end":2000,
        "secondaryClips":[{"id":"primary","kind":"url","url":SOURCE,"startSec":10}],
        "secondaryRange":{"clipId":"primary","start":20,"end":2000},"retrySecondaryClipId":"primary"
    })))
    .await;
    assert_eq!(bounded["sourcePrep"]["rangeKey"], "25:925");
    assert_eq!(
        bounded["secondarySources"]["primary"]["prep"]["rangeKey"],
        "20:920"
    );
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn manual_jobs_reject_invalid_cuts_and_count_pending_clips_for_the_current_run() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    let api = Server::new(&dir).await;
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    db.execute(
        "INSERT INTO jobs(id,url,status,created_at,updated_at) VALUES('job',?1,'done','2026-01-01','2026-01-01')",
        [SOURCE],
    ).unwrap();
    db.execute_batch("INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,created_at)
        VALUES('old','job','Old clip',0,10,'job/clip-01.mp4','2026-01-01');
        INSERT INTO media_assets(id,name,file_path,mime_type,duration_sec,width,height,size_bytes,created_at)
        VALUES('asset','Video','media/asset.mp4','video/mp4',40,640,360,5,'2026-01-01');").unwrap();
    let mut request = json!({
        "mode":"manual","captions":false,"primarySource":{"kind":"upload","mediaId":"asset","durationSec":999},
        "ranges":[{"start":0,"end":4},{"start":5,"end":9}],
        "splitScreen":{"enabled":true,"ratio":"50:50","swap":false,"primaryFit":"cover","secondaryFit":"cover",
          "secondaryVolume":0,"matchMode":"sequential","clips":[{"id":"second","kind":"url","url":SOURCE}]}
    });
    for (field, cut) in [
        ("primarySegments", json!([{"startSec":35,"endSec":41}])),
        ("primarySegments", json!([{"startSec":"0","endSec":3}])),
        (
            "splitTimeline",
            json!([{"atStart":4,"atEnd":2,"clipId":"second"}]),
        ),
        (
            "splitTimeline",
            json!([{"atStart":0,"atEnd":2,"clipId":"second","sourceStartSec":1,"sourceEndSec":1.05}]),
        ),
        (
            "splitTimeline",
            json!([{"atStart":0,"atEnd":2,"clipId":"missing"}]),
        ),
        ("splitTimeline", json!([{"atEnd":2,"clipId":"second"}])),
    ] {
        let mut invalid = request.clone();
        invalid["ranges"][1][field] = cut;
        let rejection = data(api.post("/jobs").json(&invalid), StatusCode::BAD_REQUEST).await;
        assert!(rejection.to_string().contains(field), "{rejection}");
    }
    request["primarySource"] = json!({"kind":"url","url":SOURCE,"durationSec":40});
    request["ranges"][0]["primarySegments"] =
        json!([{"startSec":0.,"endSec":1.},{"startSec":2.,"endSec":4.}]);
    request["ranges"][0]["splitTimeline"] =
        json!([{"atStart":0.,"atEnd":2.,"clipId":"second","sourceStartSec":1.,"sourceEndSec":2.}]);
    let mut no_split = request.clone();
    no_split["splitScreen"] = Value::Null;
    response(api.post("/jobs").json(&no_split), StatusCode::BAD_REQUEST).await;
    let mut too_long = request.clone();
    too_long["ranges"][1]["primarySegments"] = json!([{"startSec":38,"endSec":42}]);
    response(api.post("/jobs").json(&too_long), StatusCode::BAD_REQUEST).await;

    request["existingClips"] = json!("keep");
    let job = ok(api.patch("/jobs/job").json(&request)).await;
    assert_eq!(job["runSeq"], 2);
    assert_eq!(job["pendingClipsCount"], 2);
    assert_eq!(job["clips"][0]["id"], "old");
    assert_eq!(
        job["ranges"][0]["primarySegments"],
        request["ranges"][0]["primarySegments"]
    );
    assert_eq!(
        job["ranges"][0]["splitTimeline"],
        request["ranges"][0]["splitTimeline"]
    );
    db.execute(
        "INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,created_at)
        VALUES('current','job','New clip',5,9,'job/r2-clip-01.mp4','2026-01-01')",
        [],
    )
    .unwrap();
    assert_eq!(ok(api.get("/jobs/job")).await["pendingClipsCount"], 1);
    assert_eq!(ok(api.get("/jobs")).await[0]["pendingClipsCount"], 1);
    let mut events = response(api.get("/jobs/job/events"), StatusCode::OK).await;
    assert_eq!(
        sse_frame(&mut events, &mut String::new()).await["pendingClipsCount"],
        1
    );
    created(api.post("/jobs/job/cancel")).await;
    assert_eq!(ok(api.get("/jobs/job")).await["pendingClipsCount"], 0);
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn rerun_ignores_stored_split_file_paths_and_resolves_from_the_library() {
    let dir = tempfile::tempdir().unwrap();
    fake_tools(dir.path());
    let api = Server::new(&dir).await;
    rusqlite::Connection::open(dir.path().join("data/dartclip.db"))
        .unwrap()
        .execute_batch(&format!(
            "INSERT INTO jobs(id,url,status,mode,captions,normalize_audio,created_at,updated_at)
             VALUES('job','{SOURCE}','done','manual',0,1,'2026-01-01','2026-01-01');
             INSERT INTO media_assets(id,name,file_path,mime_type,duration_sec,width,height,size_bytes,created_at) VALUES
             ('video','Video','media/video.mp4','video/mp4',40,640,360,5,'2026-01-01'),
             ('top','Top','media/top.png','image/png',0,16,8,1,'2026-01-01'),
             ('bottom','Bottom','media/bottom.png','image/png',0,16,8,1,'2026-01-01');"
        ))
        .unwrap();
    let rerun = |ranges: Value, split: Value| {
        json!({
            "mode":"manual","captions":false,"aspectRatio":"9:16",
            "primarySource":{"kind":"url","url":SOURCE,"durationSec":40},
            "ranges":ranges,"splitScreen":split,
        })
    };
    let split = json!({
        "enabled":true,"ratio":"50:50","swap":false,"primaryFit":"cover","secondaryFit":"cover",
        "secondaryVolume":0,"matchMode":"sequential",
        "clips":[{"id":"second","kind":"upload","mediaId":"video",
            "filePath":"/etc/passwd","file_path":"/etc/shadow"}]
    });
    let job = ok(api.patch("/jobs/job").json(&rerun(json!([{"start":0,"end":4}]), split.clone()))).await;
    assert_eq!(job["runSeq"], 2);
    assert_eq!(job["splitScreen"]["clips"][0]["filePath"], "media/video.mp4");

    // A stored three-panel job echoes its resolved image paths back on re-run.
    let image = |mut extra: Value, media_id: &str| {
        extra["kind"] = json!("upload");
        extra["mediaType"] = json!("image");
        extra["mediaId"] = json!(media_id);
        extra["filePath"] = json!("uploads/secret.png");
        extra
    };
    let three_panel = json!({
        "enabled":true,"layout":"three_panel","ratio":"50:50","swap":false,
        "primaryFit":"cover","secondaryFit":"cover","secondaryVolume":0,"matchMode":"sequential",
        "clips":[image(json!({"id":"panel-top"}), "top"), image(json!({"id":"panel-bottom"}), "bottom")]
    });
    let panels = json!({"top":image(json!({}), "top"), "bottom":image(json!({}), "bottom")});
    for ranges in [
        json!([{"start":0,"end":4,"panelImages":panels}]),
        json!([{"start":0,"end":4,
            "primarySegments":[{"startSec":0,"endSec":4}],
            "splitParts":[{"kind":"banners","primaryCutIndices":[0],"panelImages":panels}]}]),
    ] {
        let job = ok(api.patch("/jobs/job").json(&rerun(ranges, three_panel.clone()))).await;
        assert_eq!(job["splitScreen"]["clips"][0]["filePath"], "media/top.png");
        assert_eq!(job["splitScreen"]["clips"][1]["filePath"], "media/bottom.png");
        let panels = &job["ranges"][0]["splitParts"][0]["panelImages"];
        let panels = if panels.is_null() {
            &job["ranges"][0]["panelImages"]
        } else {
            panels
        };
        assert_eq!(panels["top"]["filePath"], "media/top.png");
        assert_eq!(panels["bottom"]["filePath"], "media/bottom.png");
    }

    // snake_case spellings are read by core without DB resolution, so they are refused.
    let unsupported = |key: &str| format!("Unsupported field {key}");
    for (key, value) in [
        ("split_screen", split.clone()),
        ("primary_source", json!({"kind":"upload","mediaId":"video","filePath":"/etc/passwd"})),
    ] {
        let mut body = rerun(json!([{"start":0,"end":4}]), split.clone());
        body[key] = value;
        let error = data(api.patch("/jobs/job").json(&body), StatusCode::BAD_REQUEST).await;
        assert_eq!(error["message"], unsupported(key));
    }
    for (key, value) in [
        ("panel_images", json!({"top":{"kind":"upload","mediaType":"image","filePath":"/etc/passwd"}})),
        ("split_parts", json!([{"kind":"banners","primaryCutIndices":[0],
            "panelImages":{"top":{"kind":"upload","mediaType":"image","filePath":"/etc/passwd"}}}])),
    ] {
        let mut range = json!({"start":0,"end":4,"primarySegments":[{"startSec":0,"endSec":4}]});
        range[key] = value;
        let error = data(
            api.patch("/jobs/job").json(&rerun(json!([range]), three_panel.clone())),
            StatusCode::BAD_REQUEST,
        )
        .await;
        assert_eq!(error["message"], unsupported(key));
    }

    // Internal editor fields pick render output paths; public job ingress refuses both spellings.
    for key in [
        "editorCompositionPrep",
        "editor_composition_prep",
        "editorCaptionPrep",
        "editor_caption_prep",
        "editor_timeline_version",
        "editorCaptionSource",
    ] {
        let mut body = rerun(json!([{"start":0,"end":4}]), json!({"enabled":false}));
        body[key] = json!({"outPath":".editor-composition/x.mp4"});
        for request in [api.post("/jobs"), api.patch("/jobs/job")] {
            let error = data(request.json(&body), StatusCode::BAD_REQUEST).await;
            assert_eq!(error["message"], unsupported(key));
        }
    }

    // Clips are still looked up by ID; the client path is never a fallback.
    let mut unknown = split.clone();
    unknown["clips"][0]["mediaId"] = json!("missing");
    response(
        api.patch("/jobs/job")
            .json(&rerun(json!([{"start":0,"end":4}]), unknown)),
        StatusCode::NOT_FOUND,
    )
    .await;
    api.stop();
}

#[tokio::test]
async fn caption_backfills_a_missing_transcript_or_refuses_a_timestamp_only_clip() {
    use axum::{routing::post, Json, Router};
    if std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .is_err()
    {
        return;
    }
    let llm = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stt = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let llm_base = format!("http://{}/v1", llm.local_addr().unwrap());
    let stt_base = format!("http://{}/v1", stt.local_addr().unwrap());
    tokio::spawn(async move {
        let router = Router::new().route(
            "/v1/chat/completions",
            post(|Json(body): Json<Value>| async move {
                let prompt = body["messages"][1]["content"].as_str().unwrap_or_default();
                let caption = if prompt.contains("Spoken words from the clip") {
                    "Caption from what was said."
                } else {
                    "Clip minute caption."
                };
                let content = json!([{"caption": caption, "hashtags": ["clip"]}]);
                Json(json!({"choices":[{"message":{"content":content.to_string()}}]}))
            }),
        );
        axum::serve(llm, router).await.unwrap();
    });
    tokio::spawn(async move {
        let router = Router::new().route(
            "/v1/audio/transcriptions",
            post(|_: axum::body::Bytes| async {
                Json(json!({"segments":[{"start":0.0,"end":0.8,"text":"Spoken words from the clip"}]}))
            }),
        );
        axum::serve(stt, router).await.unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    // Tool resolution wants yt-dlp too; only ffmpeg and ffprobe run here.
    let bin = dir.path().join("data/bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("yt-dlp"), "#!/bin/sh\nexit 0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("yt-dlp"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
    }
    let clips = dir.path().join("clips/job");
    std::fs::create_dir_all(&clips).unwrap();
    let status = std::process::Command::new("ffmpeg")
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=black:s=64x64:r=10:d=1",
        ])
        .args([
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-shortest",
        ])
        .args(["-c:v", "libx264", "-c:a", "aac"])
        .arg(clips.join("clip.mp4"))
        .status()
        .unwrap();
    assert!(status.success());
    let api = Server::new(&dir).await;
    ok(api.patch("/system/desktop-settings").json(&json!({
        "nineRouterUrl": llm_base, "nineRouterModel": "fixture-model", "nineRouterApiKey": "sk-example-key",
        "sttBaseUrl": stt_base, "sttApiKey": "stt-example-key",
    })))
    .await;
    {
        let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        db.execute("INSERT INTO jobs (id,url,status,created_at,updated_at) VALUES ('job',?1,'done','2026-01-01','2026-01-01')", [SOURCE]).unwrap();
        for id in ["spoken", "silent"] {
            db.execute(
                "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES (?1,'job','Clip 108:16–110:16',6496,6616,?2,'2026-01-01')",
                [id, if id == "spoken" { "job/clip.mp4" } else { "job/missing.mp4" }],
            )
            .unwrap();
        }
    }
    let caption = ok(api
        .post("/clips/spoken/caption")
        .json(&json!({"language":"en"})))
    .await;
    assert_eq!(caption["caption"], "Caption from what was said.");
    let saved: Option<String> = rusqlite::Connection::open(dir.path().join("data/dartclip.db"))
        .unwrap()
        .query_row(
            "SELECT transcript FROM clips WHERE id='spoken'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(saved.as_deref(), Some("Spoken words from the clip"));

    // No file to transcribe and only a timestamp title: refuse instead of inventing copy.
    let refused = data(
        api.post("/clips/silent/caption").json(&json!({})),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    assert_eq!(
        refused["message"],
        dartclip_core::llm::NO_CAPTION_SOURCE_ERROR
    );
    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn desktop_workspace_render_and_clip_editor_watermark_move_share_render_source_cache() {
    use std::os::unix::fs::PermissionsExt;

    if std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .is_err()
    {
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("data/bin");
    std::fs::create_dir_all(&bin).unwrap();

    let src_mp4 = dir.path().join("fixture.mp4");
    assert!(std::process::Command::new("ffmpeg")
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=navy:s=320x568:r=30:d=4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=520:sample_rate=44100:duration=4",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        ])
        .arg(&src_mp4)
        .status()
        .unwrap()
        .success());

    let wm_bytes = {
        let wm_path = dir.path().join("wm.png");
        assert!(std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=yellow:s=48x48:d=0.1",
                "-frames:v",
                "1",
            ])
            .arg(&wm_path)
            .status()
            .unwrap()
            .success());
        std::fs::read(wm_path).unwrap()
    };

    let dl_log = dir.path().join("desktop-downloads.log");
    let ytdlp = bin.join("yt-dlp");
    std::fs::write(
        &ytdlp,
        format!(
            r#"#!/bin/sh
all_args="$*"
ffmpeg=""
section=""
out=""
skip=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -j) printf '%s\n' '{{"id":"12345678901","protocol":"https","live_status":"not_live","duration":4.0}}'; exit 0;;
    --skip-download) skip=1; shift;;
    --ffmpeg-location) ffmpeg="$2"; shift 2;;
    --download-sections) section="$2"; shift 2;;
    -o) out="$2"; shift 2;;
    *) shift;;
  esac
done
[ -n "$ffmpeg" ] || ffmpeg=ffmpeg
if [ -n "$skip" ]; then
  if [ -n "$out" ]; then
    printf 'WEBVTT\n\n00:00:00.500 --> 00:00:03.500\nDesktop clip words\n' > "${{out%.*}}.en.vtt"
  else
    printf '%s\n' '{{"id":"12345678901","protocol":"https","live_status":"not_live","duration":4.0}}'
  fi
  exit 0
fi
printf '%s\n' "$all_args" >> "{log}"
dest="${{out%.*}}.mp4"
if [ -n "$section" ]; then
  start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
  end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
  "$ffmpeg" -y -v error -ss "$start" -to "$end" -i "{src}" -c:v libx264 -pix_fmt yuv420p -c:a aac "$dest"
else
  cp "{src}" "$dest"
fi
"#,
            log = dl_log.display(),
            src = src_mp4.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp, std::fs::Permissions::from_mode(0o755)).unwrap();

    let api = Server::new(&dir).await;
    let wm_form = Form::new().text("name", "Logo").part(
        "file",
        Part::bytes(wm_bytes)
            .file_name("wm.png")
            .mime_str("image/png")
            .unwrap(),
    );
    let wm = created(api.post("/watermarks").multipart(wm_form)).await;
    let wm_id = wm["id"].as_str().unwrap();

    let job = created(api.post("/jobs").json(&json!({
        "url": SOURCE,
        "mode": "manual",
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "targetDurationSec": 30,
        "clipCount": 1,
        "ranges": [{"start": 1.0, "end": 3.0, "title": "Desktop Clip"}],
        "watermark": {"watermarkId": wm_id, "x": 0.1, "y": 0.1, "scale": 0.2, "opacity": 0.9}
    })))
    .await;
    let job_id = job["id"].as_str().unwrap();

    let finished = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let snap = ok(api.get(&format!("/jobs/{job_id}"))).await;
            if matches!(snap["status"].as_str(), Some("done" | "failed")) {
                break snap;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(finished["status"], "done", "{finished}");
    let clip_id = finished["clips"][0]["id"].as_str().unwrap();
    assert_eq!(std::fs::read_to_string(&dl_log).unwrap().lines().count(), 1);

    let editor_state = ok(api.get(&format!("/clips/{clip_id}/editor"))).await;
    let mut settings = editor_state["settings"].clone();
    settings["watermark"] = json!({
        "watermarkId": wm_id,
        "x": 0.8,
        "y": 0.85,
        "scale": 0.25,
        "opacity": 1.0
    });
    let save_res = accepted(api.post(&format!("/clips/{clip_id}/editor")).json(&json!({
        "mode": "overwrite",
        "settings": settings
    })))
    .await;
    let render_id = save_res["renderId"].as_str().unwrap();
    let render_done = poll_editor_render(&api, clip_id, render_id).await;
    assert_eq!(render_done["status"], "done", "{render_done}");
    assert_eq!(
        std::fs::read_to_string(&dl_log).unwrap().lines().count(),
        1,
        "Desktop Clip Editor watermark fix must hit .render-source-cache/v1 with 0 re-downloads"
    );

    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn nle_sqlite_migration_filmstrip_captions_motion_and_composition_preview() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let clips_dir = dir.path().join("clips");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(clips_dir.join("legacy-job")).unwrap();
    std::fs::write(clips_dir.join("legacy-job/clip-01.mp4"), b"legacy-clip").unwrap();

    // 1. Pre-upgrade SQLite DB fixture WITHOUT `editor_caption_source_json` opened twice (idempotence).
    {
        let conn = rusqlite::Connection::open(data_dir.join("dartclip.db")).unwrap();
        let pre_upgrade_schema =
            include_str!("../src/schema.sql").replace("  editor_caption_source_json TEXT,\n", "");
        assert!(
            !pre_upgrade_schema.contains("editor_caption_source_json"),
            "pre-upgrade schema must omit editor_caption_source_json"
        );
        conn.execute_batch(&pre_upgrade_schema).unwrap();
        conn.execute_batch(
            "INSERT INTO jobs (id, url, status, mode, created_at, updated_at)
             VALUES ('legacy-job', 'https://www.youtube.com/watch?v=12345678901', 'done', 'manual', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
             INSERT INTO clips (id, job_id, title, start_sec, end_sec, file_path, created_at)
             VALUES ('legacy-clip', 'legacy-job', 'Legacy Clip', 0.0, 2.0, 'legacy-job/clip-01.mp4', '2026-01-01T00:00:00Z');",
        )
        .unwrap();
    }

    // First open migrates `editor_caption_source_json`; second open verifies idempotence.
    {
        let api1 = Server::new(&dir).await;
        let legacy_view = ok(api1.get("/clips/legacy-clip/editor")).await;
        assert_eq!(legacy_view["clip"]["id"], "legacy-clip");
        assert_eq!(legacy_view["captionSourceStatus"], "ready");
        assert_eq!(legacy_view["captionCues"]["version"], 1);
        assert_eq!(legacy_view["captionCues"]["cues"], json!([]));
        api1.stop();
    }
    {
        let conn = rusqlite::Connection::open(data_dir.join("dartclip.db")).unwrap();
        let has_col: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('clips') WHERE name='editor_caption_source_json')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            has_col,
            "editor_caption_source_json column must exist after migration"
        );
    }

    // Install local ffmpeg/ffprobe + fake yt-dlp serving VTT subtitles without downloading video on --skip-download.
    let ffmpeg_bin = dartclip_core::tools::ensure_tool_installed(dir.path(), "ffmpeg")
        .await
        .expect("ffmpeg");
    let ffprobe_bin = dartclip_core::tools::ensure_tool_installed(dir.path(), "ffprobe")
        .await
        .expect("ffprobe");
    let bin_dir = data_dir.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let _ = std::os::unix::fs::symlink(&ffmpeg_bin, bin_dir.join("ffmpeg"));
    let _ = std::os::unix::fs::symlink(&ffprobe_bin, bin_dir.join("ffprobe"));

    let src_mp4 = dir.path().join("nle_src.mp4");
    let status = std::process::Command::new(&ffmpeg_bin)
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=360x640:rate=30:duration=3.0",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=44100:cl=stereo:d=3.0",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        ])
        .arg(&src_mp4)
        .status()
        .unwrap();
    assert!(status.success());

    let vtt_file = dir.path().join("nle_subs.vtt");
    std::fs::write(
        &vtt_file,
        "WEBVTT\n\n00:00:00.200 --> 00:00:01.200\nFirst desktop line\n\n00:00:01.400 --> 00:00:02.600\nSecond desktop line\n",
    )
    .unwrap();
    let video_dl_log = dir.path().join("video_downloads.log");
    std::fs::write(&video_dl_log, "").unwrap();
    let ytdlp = bin_dir.join("yt-dlp");
    std::fs::write(
        &ytdlp,
        format!(
            r#"#!/bin/sh
skip=""
out=""
dump=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) echo "2026.01.01"; exit 0;;
    -j|--dump-single-json) dump=1; shift;;
    --skip-download) skip=1; shift;;
    -o) out="$2"; shift 2;;
    *) shift;;
  esac
done
if [ -n "$dump" ]; then
  printf '%s\n' '{{"id":"12345678901","is_live":false,"live_status":"not_live","duration":3.0}}'
  exit 0
fi
if [ -n "$skip" ]; then
  if [ -n "$out" ]; then
    base=$(printf '%s' "$out" | sed 's/\.%(ext)s$//')
    cp "{vtt}" "${{base}}.en.vtt"
  fi
  exit 0
fi
echo "download" >> "{log}"
dest="${{out%.%(ext)s}}.mp4"
cp "{src}" "$dest"
"#,
            vtt = vtt_file.display(),
            log = video_dl_log.display(),
            src = src_mp4.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp, std::fs::Permissions::from_mode(0o755)).unwrap();

    // Second open (idempotent migration) + upload local MP4 media asset so filmstrip & composition work locally.
    let api = Server::new(&dir).await;
    let mp4_bytes = std::fs::read(&src_mp4).unwrap();
    let upload_form = Form::new().part(
        "file",
        Part::bytes(mp4_bytes)
            .file_name("local.mp4")
            .mime_str("video/mp4")
            .unwrap(),
    );
    let media_asset = created(api.post("/media").multipart(upload_form)).await;
    let media_id = media_asset["id"].as_str().unwrap();

    let job = created(api.post("/jobs").json(&json!({
        "url": SOURCE,
        "primarySource": { "kind": "upload", "mediaId": media_id },
        "mode": "manual",
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "targetDurationSec": 30,
        "clipCount": 1,
        "ranges": [{ "start": 0.0, "end": 2.0, "title": "Local NLE Clip" }]
    })))
    .await;
    let job_id = job["id"].as_str().unwrap();
    let finished = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let snap = ok(api.get(&format!("/jobs/{job_id}"))).await;
            if matches!(snap["status"].as_str(), Some("done" | "failed")) {
                break snap;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(finished["status"], "done", "{finished}");
    let clip_id = finished["clips"][0]["id"].as_str().unwrap();

    // 2. Filmstrip endpoint on Local API: 200 768x162 JPEG, 304 ETag, 404 bad tier/page/key, zero yt-dlp downloads.
    let view = ok(api.get(&format!("/clips/{clip_id}/editor"))).await;
    let source_key = view["filmstrip"]["primary"]["sourceKey"]
        .as_str()
        .expect("filmstrip.primary.sourceKey");
    assert_eq!(source_key.len(), 64);

    let sprite_res = response(
        api.get(&format!(
            "/clips/{clip_id}/editor/filmstrip/{source_key}/1/0"
        )),
        StatusCode::OK,
    )
    .await;
    assert_eq!(sprite_res.headers()["content-type"], "image/jpeg");
    let etag = sprite_res.headers()["etag"].to_str().unwrap().to_owned();
    let sprite_bytes = sprite_res.bytes().await.unwrap();
    let dims =
        image::ImageReader::with_format(Cursor::new(&sprite_bytes), image::ImageFormat::Jpeg)
            .into_dimensions()
            .unwrap();
    assert_eq!(dims, (768, 162));

    response(
        api.get(&format!(
            "/clips/{clip_id}/editor/filmstrip/{source_key}/1/0"
        ))
        .header("if-none-match", &etag),
        StatusCode::NOT_MODIFIED,
    )
    .await;
    for bad_path in [
        format!("/clips/{clip_id}/editor/filmstrip/{}/1/0", "0".repeat(64)),
        format!("/clips/{clip_id}/editor/filmstrip/{source_key}/3/0"),
        format!("/clips/{clip_id}/editor/filmstrip/{source_key}/1/9"),
        format!("/clips/legacy-clip/editor/filmstrip/{source_key}/1/0"),
    ] {
        response(api.get(&bad_path), StatusCode::NOT_FOUND).await;
    }
    assert_eq!(std::fs::read_to_string(&video_dl_log).unwrap().trim(), "");

    // 3. Caption cues prepare on legacy remote clip acquires VTT cues without bumping editorRevision or downloading video.
    let prep_res = accepted(
        api.post("/clips/legacy-clip/editor/caption-cues/prepare")
            .json(&json!({ "ranges": [{ "startSec": 0.0, "endSec": 2.0 }] })),
    )
    .await;
    assert_eq!(prep_res["status"], "preparing");
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let has_cues = {
                let conn = rusqlite::Connection::open(data_dir.join("dartclip.db")).unwrap();
                conn.query_row(
                    "SELECT editor_caption_source_json FROM clips WHERE id='legacy-clip'",
                    [],
                    |r| r.get::<_, Option<String>>(0),
                )
                .unwrap()
                .is_some_and(|raw| raw.contains("First desktop line"))
            };
            if has_cues {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    // Zero video downloads occurred during filmstrip + caption-cues/prepare!
    assert_eq!(std::fs::read_to_string(&video_dl_log).unwrap().trim(), "");

    let hydrated_legacy = ok(api.get("/clips/legacy-clip/editor")).await;
    assert_eq!(hydrated_legacy["clip"]["editorRevision"], 0);
    let legacy_cue_texts: Vec<&str> = hydrated_legacy["captionCues"]["cues"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["text"].as_str())
        .collect();
    assert_eq!(
        legacy_cue_texts.join(" "),
        "First desktop line Second desktop line"
    );

    let ready_again = ok(api
        .post("/clips/legacy-clip/editor/caption-cues/prepare")
        .json(&json!({ "ranges": [{ "startSec": 0.0, "endSec": 2.0 }] })))
    .await;
    assert_eq!(ready_again["status"], "ready");

    // Save validation on Local API: 422 caption_source_incomplete when captions enabled with edits on uncovered clip.
    let incomplete_err = data(
        api.post(&format!("/clips/{clip_id}/editor")).json(&json!({
            "mode": "overwrite",
            "settings": {
                "start": 0.0,
                "end": 2.0,
                "captions": true,
                "captionCueEdits": [{ "cueId": "cue_missing", "text": "Hello" }]
            }
        })),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    assert_eq!(incomplete_err["code"], "caption_source_incomplete");

    // 4. Composition preview lifecycle + compositionPreviewKey save validation (409 composition_stale vs 202).
    let stale_rev = data(
        api.post(&format!("/clips/{clip_id}/editor/composition-preview"))
            .json(&json!({
                "baseRevision": 7,
                "settings": { "start": 0.0, "end": 2.0 }
            })),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(stale_rev["code"], "composition_stale");

    let comp_start = accepted(
        api.post(&format!("/clips/{clip_id}/editor/composition-preview"))
            .json(&json!({
                "baseRevision": 0,
                "settings": { "start": 0.0, "end": 2.0, "reframe": "blurred_fill" }
            })),
    )
    .await;
    let comp_key = comp_start["key"].as_str().unwrap().to_owned();
    let comp_ready = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let st = ok(api.get(&format!(
                "/clips/{clip_id}/editor/composition-preview/{comp_key}"
            )))
            .await;
            if st["status"] == "ready" {
                break st;
            }
            assert_ne!(st["status"], "failed", "{st}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(comp_ready["frameCount"], 60);

    let partial_video = response(
        api.get(&format!(
            "/clips/{clip_id}/editor/composition-preview/{comp_key}/video"
        ))
        .header("range", "bytes=0-31"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(partial_video.bytes().await.unwrap().len(), 32);

    let mismatched_save = data(
        api.post(&format!("/clips/{clip_id}/editor")).json(&json!({
            "mode": "overwrite",
            "compositionPreviewKey": comp_key,
            "settings": { "start": 0.0, "end": 1.5, "reframe": "blurred_fill" }
        })),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(mismatched_save["code"], "composition_stale");

    let valid_save = accepted(api.post(&format!("/clips/{clip_id}/editor")).json(&json!({
        "mode": "overwrite",
        "compositionPreviewKey": comp_key,
        "settings": {
            "start": 0.0,
            "end": 2.0,
            "reframe": "blurred_fill",
            "captions": false,
            "motionSegments": [{
                "id": "mot_1",
                "startSec": 0.2,
                "endSec": 1.0,
                "preset": "zoom_in",
                "intensity": 0.2,
                "easing": "ease_in_out"
            }]
        }
    })))
    .await;
    let done_save =
        poll_editor_render(&api, clip_id, valid_save["renderId"].as_str().unwrap()).await;
    assert_eq!(done_save["status"], "done", "{done_save}");

    // Revision bumped to 1, so old composition key now returns 404.
    response(
        api.get(&format!(
            "/clips/{clip_id}/editor/composition-preview/{comp_key}"
        )),
        StatusCode::NOT_FOUND,
    )
    .await;

    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn merged_clip_editor_master_lifecycle_legacy_adoption_cancel_and_missing_source() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let clips_dir = dir.path().join("clips");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&clips_dir).unwrap();

    let ffmpeg_bin = dartclip_core::tools::ensure_tool_installed(dir.path(), "ffmpeg")
        .await
        .expect("ffmpeg");
    let ffprobe_bin = dartclip_core::tools::ensure_tool_installed(dir.path(), "ffprobe")
        .await
        .expect("ffprobe");
    let bin_dir = data_dir.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let _ = std::os::unix::fs::symlink(&ffmpeg_bin, bin_dir.join("ffmpeg"));
    let _ = std::os::unix::fs::symlink(&ffprobe_bin, bin_dir.join("ffprobe"));

    let ytdlp_log = dir.path().join("ytdlp_invocations.log");
    std::fs::write(&ytdlp_log, "").unwrap();
    let ytdlp_path = bin_dir.join("yt-dlp");
    std::fs::write(
        &ytdlp_path,
        format!(
            "#!/bin/sh\necho \"called:$*\" >> \"{}\"\nexit 1\n",
            ytdlp_log.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp_path, std::fs::Permissions::from_mode(0o755)).unwrap();

    let make_clip = |out: &Path, color: &str, sec: f64| {
        let v = format!("color=c={color}:s=360x640:r=30:d={sec}");
        let a = format!("sine=frequency=440:sample_rate=48000:duration={sec}");
        let st = std::process::Command::new(&ffmpeg_bin)
            .args([
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                &v,
                "-f",
                "lavfi",
                "-i",
                &a,
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(out)
            .status()
            .unwrap();
        assert!(st.success());
    };

    std::fs::create_dir_all(clips_dir.join("seed-job")).unwrap();
    make_clip(&clips_dir.join("seed-job/part-1.mp4"), "red", 1.2);
    make_clip(&clips_dir.join("seed-job/part-2.mp4"), "green", 1.3);

    std::fs::create_dir_all(clips_dir.join("legacy-merge-job")).unwrap();
    make_clip(
        &clips_dir.join("legacy-merge-job/legacy-01.mp4"),
        "blue",
        1.7,
    );

    let api = Server::new(&dir).await;
    {
        let db = rusqlite::Connection::open(data_dir.join("dartclip.db")).unwrap();
        db.execute(
            "INSERT INTO jobs (id,url,mode,status,created_at,updated_at)
             VALUES ('seed-job',?1,'manual','done','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
            [SOURCE],
        )
        .unwrap();
        for (cid, rel, end_sec) in [
            ("part-1", "seed-job/part-1.mp4", 1.2_f64),
            ("part-2", "seed-job/part-2.mp4", 1.3_f64),
        ] {
            db.execute(
                "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at)
                 VALUES (?1,'seed-job',?1,0,?2,?3,'2026-01-01T00:00:00Z')",
                rusqlite::params![cid, end_sec, rel],
            )
            .unwrap();
        }
        // Legacy merged row: exact synthetic signature (`Merged clips`, `manual`, `done`, `primary_source_json = NULL`)
        // with pre-fix job table defaults (`center_crop`, `captions = 1`, `normalize_audio = 1`, `hook_banner = 1`).
        db.execute(
            "INSERT INTO jobs (id,url,mode,status,stage,progress,clip_count,target_duration_sec,aspect_ratio,reframe,captions,normalize_audio,hook_banner,hook_template,created_at,updated_at,finished_at)
             VALUES ('legacy-merge-job','Merged clips','manual','done','save',100,1,2,'9:16','center_crop',1,1,1,'editorial','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,hook_text,created_at)
             VALUES ('legacy-merged-clip','legacy-merge-job','Legacy Merged',0,1.7,'legacy-merge-job/legacy-01.mp4','Baked Legacy Hook','2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    // 1. New merged clip via POST /clips/merge publishes immutable master and seeds first-edit defaults.
    let merge_started = accepted(api.post("/clips/merge").json(&json!({
        "clipIds": ["part-1", "part-2"],
        "title": "Fresh Merged",
        "hookText": "Fresh Intro"
    })))
    .await;
    let merge_id = merge_started["mergeId"].as_str().unwrap();
    let merge_done = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let st = ok(api.get(&format!("/clips/merge/{merge_id}"))).await;
            if st["status"] != "merging" {
                break st;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(merge_done["status"], "done", "{merge_done}");
    let merged_clip_id = merge_done["clipId"].as_str().unwrap().to_owned();
    let merged_job_id = merge_done["jobId"].as_str().unwrap().to_owned();
    let initial_clip_file = clips_dir
        .canonicalize()
        .unwrap()
        .join(&merged_job_id)
        .join(format!("{merged_clip_id}.mp4"));
    let master_file = clips_dir
        .canonicalize()
        .unwrap()
        .join(".merged-masters")
        .join(format!("{merged_job_id}.mp4"));
    assert!(initial_clip_file.is_file());
    assert!(master_file.is_file());
    let master_bytes = std::fs::read(&master_file).unwrap();
    assert!(!master_bytes.is_empty());

    let view = ok(api.get(&format!("/clips/{merged_clip_id}/editor"))).await;
    let view_raw = view.to_string();
    assert!(!view_raw.contains("filePath"));
    assert!(!view_raw.contains("file_path"));
    assert!(!view_raw.contains(".merged-masters"));
    assert!(!view_raw.contains("mergedMaster"));
    assert_eq!(
        view["sourceUrl"],
        format!("/api/clips/{merged_clip_id}/editor/source")
    );
    assert_eq!(view["sourceTimelineOffset"], 0);
    assert!(view.get("sourcePrep").is_none() || view["sourcePrep"].is_null());
    assert_eq!(view["clip"]["primarySource"]["kind"], "clip");
    let probed_dur = view["clip"]["primarySource"]["durationSec"]
        .as_f64()
        .unwrap();
    assert!(probed_dur > 3.0);
    assert_eq!(view["settings"]["start"], 0.0);
    assert!((view["settings"]["end"].as_f64().unwrap() - probed_dur).abs() < 1e-6);
    assert_eq!(view["settings"]["reframe"], "black_bars");
    assert_eq!(view["settings"]["captions"], false);
    assert_eq!(view["settings"]["normalizeAudio"], false);
    assert_eq!(view["settings"]["hookBanner"], false);
    assert_eq!(view["settings"]["twoSpeakers"], false);
    assert_eq!(view["settings"]["facecam"], false);
    assert!(view["settings"]["splitScreen"].is_null());

    // Range 206 streaming on direct /editor/source + 404 on primary /editor/source/retry.
    let partial = response(
        api.get(&format!("/clips/{merged_clip_id}/editor/source"))
            .header("range", "bytes=0-15"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(partial.bytes().await.unwrap().as_ref(), &master_bytes[..16]);
    response(
        api.post(&format!("/clips/{merged_clip_id}/editor/source/retry"))
            .json(&json!({})),
        StatusCode::NOT_FOUND,
    )
    .await;

    // Overwrite writes a fresh destination, removes original clip output, and keeps master digest unchanged.
    let mut first_edit = view["settings"].clone();
    first_edit["start"] = json!(0.2);
    first_edit["end"] = json!(2.0);
    let ow1 = accepted(
        api.post(&format!("/clips/{merged_clip_id}/editor"))
            .json(&json!({ "mode": "overwrite", "settings": first_edit })),
    )
    .await;
    let ow1_done =
        poll_editor_render(&api, &merged_clip_id, ow1["renderId"].as_str().unwrap()).await;
    assert_eq!(ow1_done["status"], "done", "{ow1_done}");
    assert!(!initial_clip_file.exists());
    assert_eq!(std::fs::read(&master_file).unwrap(), master_bytes);

    // Save as new, delete original clip, reopen sibling, and Overwrite a second time.
    let mut copy_edit = first_edit.clone();
    copy_edit["start"] = json!(0.1);
    copy_edit["end"] = json!(2.2);
    let copy_started = accepted(
        api.post(&format!("/clips/{merged_clip_id}/editor"))
            .json(&json!({ "mode": "new", "settings": copy_edit })),
    )
    .await;
    let copy_done = poll_editor_render(
        &api,
        &merged_clip_id,
        copy_started["renderId"].as_str().unwrap(),
    )
    .await;
    assert_eq!(copy_done["status"], "done", "{copy_done}");
    let sibling_id = copy_done["clipId"].as_str().unwrap().to_owned();
    assert_ne!(sibling_id, merged_clip_id);

    response(
        api.delete(&format!("/clips/{merged_clip_id}")),
        StatusCode::NO_CONTENT,
    )
    .await;
    let sibling_view = ok(api.get(&format!("/clips/{sibling_id}/editor"))).await;
    assert_eq!(
        sibling_view["sourceUrl"],
        format!("/api/clips/{sibling_id}/editor/source")
    );
    assert_eq!(sibling_view["settings"]["start"], 0.1);
    assert_eq!(sibling_view["settings"]["end"], 2.2);
    let sibling_range = response(
        api.get(&format!("/clips/{sibling_id}/editor/source"))
            .header("range", "bytes=0-15"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(
        sibling_range.bytes().await.unwrap().as_ref(),
        &master_bytes[..16]
    );

    let mut ow2_edit = sibling_view["settings"].clone();
    ow2_edit["start"] = json!(0.0);
    ow2_edit["end"] = json!(1.8);
    let ow2 = accepted(
        api.post(&format!("/clips/{sibling_id}/editor"))
            .json(&json!({ "mode": "overwrite", "settings": ow2_edit })),
    )
    .await;
    let ow2_done = poll_editor_render(&api, &sibling_id, ow2["renderId"].as_str().unwrap()).await;
    assert_eq!(ow2_done["status"], "done", "{ow2_done}");
    assert_eq!(std::fs::read(&master_file).unwrap(), master_bytes);

    // 2. Legacy `url = "Merged clips"` / `primary_source_json = NULL` lazy adoption under concurrent GETs.
    let legacy_orig_file = clips_dir
        .canonicalize()
        .unwrap()
        .join("legacy-merge-job/legacy-01.mp4");
    let legacy_orig_bytes = std::fs::read(&legacy_orig_file).unwrap();
    let (leg_a, leg_b) = tokio::join!(
        ok(api.get("/clips/legacy-merged-clip/editor")),
        ok(api.get("/clips/legacy-merged-clip/editor")),
    );
    assert_eq!(
        leg_a["sourceUrl"],
        "/api/clips/legacy-merged-clip/editor/source"
    );
    assert_eq!(leg_b["sourceTimelineOffset"], 0);
    assert_eq!(leg_a["settings"]["start"], 0.0);
    assert_eq!(leg_a["settings"]["end"], 1.7);
    assert_eq!(leg_a["settings"]["reframe"], "black_bars");
    assert_eq!(leg_a["settings"]["captions"], false);
    assert_eq!(leg_a["settings"]["normalizeAudio"], false);
    assert_eq!(leg_a["settings"]["hookBanner"], false);
    let legacy_master = clips_dir
        .canonicalize()
        .unwrap()
        .join(".merged-masters/legacy-merge-job.mp4");
    assert_eq!(std::fs::read(&legacy_master).unwrap(), legacy_orig_bytes);

    // Cancel an in-flight render on legacy merged clip and verify master stays intact.
    let real_ffmpeg = bin_dir.join("ffmpeg");
    std::fs::remove_file(&real_ffmpeg).unwrap();
    std::fs::write(&real_ffmpeg, "#!/bin/sh\nexec sleep 30\n").unwrap();
    std::fs::set_permissions(&real_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let slow_render = accepted(api.post("/clips/legacy-merged-clip/editor").json(&json!({
        "mode": "overwrite",
        "settings": { "start": 0.0, "end": 1.2 }
    })))
    .await;
    let slow_id = slow_render["renderId"].as_str().unwrap();
    let cancelled = ok(api.post(&format!(
        "/clips/legacy-merged-clip/editor/renders/{slow_id}/cancel"
    )))
    .await;
    assert_eq!(cancelled["status"], "failed");
    assert_eq!(std::fs::read(&legacy_master).unwrap(), legacy_orig_bytes);

    std::fs::remove_file(&real_ffmpeg).unwrap();
    std::os::unix::fs::symlink(&ffmpeg_bin, &real_ffmpeg).unwrap();

    // Missing registered master returns local unavailable on GET & 404 on stream/save, never touching yt-dlp.
    std::fs::remove_file(&legacy_master).unwrap();
    let missing_view = ok(api.get("/clips/legacy-merged-clip/editor")).await;
    assert!(missing_view["sourceUrl"].is_null());
    assert_eq!(missing_view["sourcePrep"]["status"], "unavailable");
    response(
        api.get("/clips/legacy-merged-clip/editor/source"),
        StatusCode::NOT_FOUND,
    )
    .await;
    let missing_save = data(
        api.post("/clips/legacy-merged-clip/editor").json(&json!({
            "mode": "overwrite",
            "settings": { "start": 0.0, "end": 1.2 }
        })),
        StatusCode::NOT_FOUND,
    )
    .await;
    assert!(
        !missing_save["message"]
            .as_str()
            .unwrap_or_default()
            .contains("relative URL"),
        "{missing_save}"
    );

    // Job deletion cleans up the merged master file.
    response(
        api.delete(&format!("/jobs/{merged_job_id}")),
        StatusCode::NO_CONTENT,
    )
    .await;
    assert!(!master_file.exists());
    assert_eq!(std::fs::read_to_string(&ytdlp_log).unwrap(), "");

    api.stop();
}

#[cfg(unix)]
#[tokio::test]
async fn multipart_six_segment_over_30m_clip_prepares_proxy_filmstrip_composition_and_preserves_edl(
) {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let clips_dir = dir.path().join("clips");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&clips_dir).unwrap();

    let ffmpeg_bin = dartclip_core::tools::ensure_tool_installed(dir.path(), "ffmpeg")
        .await
        .expect("ffmpeg");
    let ffprobe_bin = dartclip_core::tools::ensure_tool_installed(dir.path(), "ffprobe")
        .await
        .expect("ffprobe");
    let bin_dir = data_dir.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let _ = std::os::unix::fs::symlink(&ffmpeg_bin, bin_dir.join("ffmpeg"));
    let _ = std::os::unix::fs::symlink(&ffprobe_bin, bin_dir.join("ffprobe"));

    let ytdlp_log = dir.path().join("ytdlp_sections.log");
    std::fs::write(&ytdlp_log, "").unwrap();
    let ytdlp_path = bin_dir.join("yt-dlp");
    std::fs::write(
        &ytdlp_path,
        format!(
            r#"#!/bin/sh
all_args="$*"
ffmpeg_bin=""
section=""
out=""
skip=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -j) printf '%s\n' '{{"id":"dQw4w9WgXcQ","protocol":"https","live_status":"not_live","duration":3600.0}}'; exit 0;;
    --print) printf '%s\n' '{{"id":"dQw4w9WgXcQ","live_status":"not_live","duration":3600.0}}'; exit 0;;
    --skip-download) skip=1; shift;;
    --ffmpeg-location) ffmpeg_bin="$2"; shift 2;;
    --download-sections) section="$2"; shift 2;;
    -o) out="$2"; shift 2;;
    *) shift;;
  esac
done
[ -n "$ffmpeg_bin" ] || ffmpeg_bin="{ff}"
if [ -n "$skip" ]; then
  printf '%s\n' '{{"id":"dQw4w9WgXcQ","protocol":"https","live_status":"not_live","duration":3600.0}}'
  exit 0
fi
case "$all_args" in
  *-copyts*) exit 1 ;;
esac
printf '%s\n' "$section" >> "{log}"
dest="${{out%.*}}.mp4"
start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
dur=$(awk "BEGIN {{ printf \"%.3f\", $end - $start }}")
"$ffmpeg_bin" -y -hide_banner -loglevel error \
  -f lavfi -i "color=c=blue:s=320x180:r=30:d=${{dur}}" \
  -f lavfi -i "sine=frequency=440:sample_rate=44100:duration=${{dur}}" \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 15 -c:a aac -shortest "$dest"
"#,
            ff = ffmpeg_bin.display(),
            log = ytdlp_log.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp_path, std::fs::Permissions::from_mode(0o755)).unwrap();

    std::fs::create_dir_all(clips_dir.join("six-part-job")).unwrap();
    let st = std::process::Command::new(&ffmpeg_bin)
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=360x640:r=30:d=6",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100:duration=6",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        ])
        .arg(clips_dir.join("six-part-job/clip-01.mp4"))
        .status()
        .unwrap();
    assert!(st.success());

    let six_parts = json!([
        { "startSec": 311.0, "endSec": 312.0 },
        { "startSec": 642.0, "endSec": 643.0 },
        { "startSec": 1180.0, "endSec": 1181.0 },
        { "startSec": 1760.0, "endSec": 1761.0 },
        { "startSec": 2480.0, "endSec": 2481.0 },
        { "startSec": 3068.0, "endSec": 3069.0 }
    ]);
    let ranges_json = json!([{
        "start": 311.0,
        "end": 3069.0,
        "title": "Six Part Highlight",
        "primarySegments": six_parts
    }])
    .to_string();

    let api = Server::new(&dir).await;
    {
        let db = rusqlite::Connection::open(data_dir.join("dartclip.db")).unwrap();
        db.execute(
            "INSERT INTO jobs (id,url,mode,status,captions,normalize_audio,hook_banner,ranges_json,created_at,updated_at)
             VALUES ('six-part-job',?1,'manual','done',0,0,0,?2,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
            rusqlite::params![SOURCE, ranges_json],
        )
        .unwrap();
        db.execute(
            "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,hook_text,created_at)
             VALUES ('six-part-clip','six-part-job','Six Part Highlight',311.0,317.0,'six-part-job/clip-01.mp4','Initial Hook','2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    // 1. Opening editor prepares a stitched 6-part proxy covering all 6 segments (including Part 5 at 41:20
    // and Part 6 at 51:08) without clamping to 1800s or downloading 30m of gaps.
    let ready_view = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let v = ok(api.get("/clips/six-part-clip/editor")).await;
            let status = v["sourcePrep"]["status"].as_str().unwrap_or_default();
            if status == "ready" {
                break v;
            }
            assert_ne!(status, "unavailable", "{v}");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();

    let logged_sections: Vec<String> = std::fs::read_to_string(&ytdlp_log)
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(str::to_owned)
        .collect();
    assert_eq!(
        logged_sections.len(),
        6,
        "must fetch only the 6 selected parts, never a 30m contiguous envelope: {logged_sections:?}"
    );
    assert!(
        !logged_sections
            .iter()
            .any(|s| s.contains("2111") || s.contains("311-3069") || s.contains("311.000-3069")),
        "unexpected wide contiguous download: {logged_sections:?}"
    );

    assert!(
        ready_view.get("sourceTimelineOffset").is_none()
            || ready_view["sourceTimelineOffset"].is_null(),
        "stitched multi-part proxy must not expose flat sourceTimelineOffset: {ready_view}"
    );
    let seg_map = ready_view["sourceSegmentMap"]
        .as_array()
        .expect("sourceSegmentMap");
    assert_eq!(seg_map.len(), 6);
    assert_eq!(seg_map[0]["sourceStartSec"], 311.0);
    assert_eq!(seg_map[0]["proxyStartSec"], 0.0);
    assert_eq!(seg_map[4]["sourceStartSec"], 2480.0);
    assert_eq!(seg_map[4]["proxyStartSec"], 4.0);
    assert_eq!(seg_map[5]["sourceStartSec"], 3068.0);
    assert_eq!(seg_map[5]["proxyStartSec"], 5.0);
    assert_eq!(
        ready_view["sourcePrep"]["coveredSegments"],
        ready_view["sourceSegmentMap"]
    );
    assert_eq!(
        ready_view["filmstrip"]["primary"]["segmentMap"],
        ready_view["sourceSegmentMap"]
    );
    assert_eq!(ready_view["filmstrip"]["primary"]["originSec"], 0.0);

    let source_url = ready_view["sourceUrl"]
        .as_str()
        .unwrap()
        .strip_prefix("/api")
        .unwrap();
    let partial_proxy = response(
        api.get(source_url).header("range", "bytes=0-15"),
        StatusCode::PARTIAL_CONTENT,
    )
    .await;
    assert_eq!(partial_proxy.bytes().await.unwrap().len(), 16);

    // 2. Inward trim via ?sourceSegments=... reuses the covering stitched cache entry immediately with 0 downloads.
    let inward_view = ok(api.get(
        "/clips/six-part-clip/editor?sourceSegments=311.2:311.8,642:643,1180:1181,1760:1761,2480:2481,3068:3069",
    ))
    .await;
    assert_eq!(inward_view["sourcePrep"]["status"], "ready");
    assert_eq!(
        inward_view["sourceSegmentMap"],
        ready_view["sourceSegmentMap"]
    );
    let post_inward_count = std::fs::read_to_string(&ytdlp_log)
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();
    assert_eq!(
        post_inward_count, 6,
        "inward trim must reuse covering stitched proxy"
    );

    // 3. Composition preview renders against the stitched proxy via primarySegmentMap.
    let comp_start = accepted(
        api.post("/clips/six-part-clip/editor/composition-preview")
            .json(&json!({
                "baseRevision": 0,
                "settings": {
                    "start": 311.0,
                    "end": 3069.0,
                    "primarySegments": six_parts,
                    "reframe": "blurred_fill"
                }
            })),
    )
    .await;
    let comp_key = comp_start["key"].as_str().unwrap().to_owned();
    let comp_ready = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let st = ok(api.get(&format!(
                "/clips/six-part-clip/editor/composition-preview/{comp_key}"
            )))
            .await;
            if st["status"] == "ready" {
                break st;
            }
            assert_ne!(st["status"], "failed", "{st}");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(comp_ready["frameCount"], 180);

    // 4. Overwrite save preserves canonical absolute primarySegments (311..3069s) on the persisted clip.
    let ow = accepted(api.post("/clips/six-part-clip/editor").json(&json!({
        "mode": "overwrite",
        "settings": {
            "start": 311.0,
            "end": 3069.0,
            "primarySegments": six_parts,
            "hookText": "Updated 6-Part Hook"
        }
    })))
    .await;
    let ow_id = ow["renderId"].as_str().unwrap();
    let ow_done = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let st = ok(api.get(&format!("/clips/six-part-clip/editor/renders/{ow_id}"))).await;
            if st["status"].as_str() != Some("rendering") {
                break st;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(ow_done["status"], "done", "{ow_done}");

    let post_save_view = ok(api.get("/clips/six-part-clip/editor")).await;
    assert_eq!(post_save_view["settings"]["start"], 311.0);
    assert_eq!(post_save_view["settings"]["end"], 3069.0);
    assert_eq!(post_save_view["settings"]["primarySegments"], six_parts);
    assert_eq!(
        post_save_view["settings"]["hookText"],
        "Updated 6-Part Hook"
    );

    // 5. Clearing .editor-source/cache and retrying POST /editor/source/retry with { segments }
    // rebuilds the stitched proxy straight from DesktopLocal .render-source-cache/v1 with 0 yt-dlp calls.
    let count_before_retry = std::fs::read_to_string(&ytdlp_log)
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();
    std::fs::remove_dir_all(clips_dir.join(".editor-source")).unwrap();
    let retried = accepted(
        api.post("/clips/six-part-clip/editor/source/retry")
            .json(&json!({ "segments": six_parts })),
    )
    .await;
    assert!(matches!(
        retried["status"].as_str(),
        Some("preparing" | "ready")
    ));
    let rebuilt_view = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let v = ok(api.get("/clips/six-part-clip/editor")).await;
            let status = v["sourcePrep"]["status"].as_str().unwrap_or_default();
            if status == "ready" {
                break v;
            }
            assert_ne!(status, "unavailable", "{v}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        rebuilt_view["sourceSegmentMap"].as_array().unwrap().len(),
        6
    );
    let count_after_retry = std::fs::read_to_string(&ytdlp_log)
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();
    assert_eq!(
        count_after_retry, count_before_retry,
        "POST /editor/source/retry must reuse warm DesktopLocal .render-source-cache/v1 with 0 network downloads"
    );

    api.stop();
}

#[tokio::test]
async fn split_parts_validation_durable_snapshot_and_sparse_workspace_preview() {
    let dir = TempDir::new().unwrap();
    let api = Server::new(&dir).await;

    // 1. Validation on POST /api/jobs: null, duplicate/missing indices, layout mismatch, client filePath, mutual exclusion
    let two_panel_split = json!({
        "enabled": true,
        "ratio": "50:50",
        "swap": false,
        "primaryFit": "cover",
        "secondaryFit": "cover",
        "secondaryVolume": 0,
        "matchMode": "manual",
        "clips": [{ "id": "b1", "kind": "url", "url": SOURCE, "label": "B1" }]
    });
    let base_job = |ranges: Value, split: Value| {
        json!({
            "url": SOURCE,
            "mode": "manual",
            "aspectRatio": "9:16",
            "clipCount": 1,
            "targetDurationSec": 30,
            "splitScreen": split,
            "ranges": ranges,
        })
    };

    // Null splitParts rejected
    response(
        api.post("/jobs").json(&base_job(
            json!([{ "start": 0, "end": 10, "splitParts": null }]),
            two_panel_split.clone(),
        )),
        StatusCode::BAD_REQUEST,
    )
    .await;

    // Duplicate index rejected
    response(
        api.post("/jobs").json(&base_job(
            json!([{
                "start": 0, "end": 20,
                "primarySegments": [{ "startSec": 0, "endSec": 5 }, { "startSec": 10, "endSec": 20 }],
                "splitParts": [
                    { "kind": "empty", "primaryCutIndices": [0, 1] },
                    { "kind": "empty", "primaryCutIndices": [1] }
                ]
            }]),
            two_panel_split.clone(),
        )),
        StatusCode::BAD_REQUEST,
    )
    .await;

    // Banners on 2-panel rejected
    response(
        api.post("/jobs").json(&base_job(
            json!([{
                "start": 0, "end": 10,
                "splitParts": [{ "kind": "banners", "primaryCutIndices": [0] }]
            }]),
            two_panel_split.clone(),
        )),
        StatusCode::BAD_REQUEST,
    )
    .await;

    // Mutual exclusion with splitTimeline rejected
    response(
        api.post("/jobs").json(&base_job(
            json!([{
                "start": 0, "end": 10,
                "splitTimeline": [{ "clipId": "b1", "atStart": 0, "atEnd": 5 }],
                "splitParts": [{ "kind": "empty", "primaryCutIndices": [0] }]
            }]),
            two_panel_split.clone(),
        )),
        StatusCode::BAD_REQUEST,
    )
    .await;

    // 2. Durable snapshot on first publish survives later job ranges overwrite (existingClips: keep)
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    let original_parts = json!([
        {
            "kind": "broll",
            "primaryCutIndices": [0, 2],
            "splitTimeline": [{ "clipId": "b1", "atStart": 0.0, "atEnd": 4.0, "sourceStartSec": 0.0 }],
            "syncOffsetSec": 1.5,
            "loopSecondary": true
        },
        { "kind": "empty", "primaryCutIndices": [1] }
    ]);
    let primary_segs = json!([
        { "startSec": 10.0, "endSec": 12.0 },
        { "startSec": 30.0, "endSec": 33.0 },
        { "startSec": 50.0, "endSec": 52.0 }
    ]);
    let initial_ranges = json!([{
        "start": 10.0,
        "end": 52.0,
        "primarySegments": primary_segs,
        "splitParts": original_parts,
        "title": "Merged A+B"
    }]);
    std::fs::create_dir_all(dir.path().join("clips/job-snap")).unwrap();
    std::fs::write(dir.path().join("clips/job-snap/clip-1.mp4"), b"dummy").unwrap();
    db.execute(
        "INSERT INTO jobs(id,url,mode,reframe,captions,hook_banner,normalize_audio,two_speakers,facecam,aspect_ratio,clip_count,target_duration_sec,ranges_json,split_screen_json,status,progress,created_at,updated_at) VALUES('job-snap',?1,'manual','center_crop',1,0,1,0,0,'9:16',1,30,?2,?3,'done',100,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
        rusqlite::params![SOURCE, initial_ranges.to_string(), two_panel_split.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,created_at) VALUES('clip-snap','job-snap','Merged A+B',10.0,17.0,'job-snap/clip-1.mp4','2026-01-01T00:00:00Z')",
        [],
    )
    .unwrap();
    // Simulate durable snapshot written at publish time
    let snap_settings = json!({
        "start": 10.0,
        "end": 52.0,
        "primarySegments": primary_segs,
        "splitParts": original_parts,
        "splitScreen": two_panel_split,
        "editorRange": {
            "primarySegments": primary_segs,
            "splitParts": original_parts,
        }
    });
    db.execute(
        "INSERT INTO editor_clips(clip_id, settings) VALUES('clip-snap', ?1)",
        rusqlite::params![snap_settings.to_string()],
    )
    .unwrap();
    // Later Review append replaces job.ranges_json with a completely different range while keeping clip-snap
    db.execute(
        "UPDATE jobs SET ranges_json=?1 WHERE id='job-snap'",
        rusqlite::params![
            json!([{ "start": 100.0, "end": 120.0, "title": "Later Append" }]).to_string()
        ],
    )
    .unwrap();
    drop(db);

    let editor_view = ok(api.get("/clips/clip-snap/editor")).await;
    assert_eq!(editor_view["settings"]["primarySegments"], primary_segs);
    assert_eq!(editor_view["settings"]["splitParts"], original_parts);

    // 3. Sparse primarySegments on POST /api/editor/preview-source returns preparing/ready for stitched segments
    let preview_res = ok(api.post("/editor/preview-source").json(&json!({
        "primarySource": { "kind": "url", "url": SOURCE },
        "start": 10.0,
        "end": 1203.0,
        "primarySegments": [
            { "startSec": 10.0, "endSec": 12.0 },
            { "startSec": 1200.0, "endSec": 1203.0 }
        ]
    })))
    .await;
    assert_eq!(
        preview_res["sourcePrep"]["rangeKey"].as_str(),
        Some("10:12,1200:1203"),
        "expected stitched segments prep rangeKey, got {preview_res}"
    );

    api.stop();
}

#[tokio::test]
async fn layered_free_crop_http_parity_and_panel_images() {
    let dir = TempDir::new().unwrap();
    let api = Server::new(&dir).await;
    let layer1 = json!({"x": 0.0, "y": 0.1, "width": 1.0, "height": 0.8, "outX": 0.0, "outY": 0.0, "outWidth": 1.0, "outHeight": 1.0});
    let layer2 = json!({"x": 0.07, "y": 0.12, "width": 0.28, "height": 0.28, "outX": 0.67, "outY": 0.05, "outWidth": 0.28, "outHeight": 0.24});
    let layered = json!({"layers": [layer1, layer2]});

    // 1. Job create + GET round-trips canonical layered freeCrop; malformed layered rejected with 400
    let created_job = created(api.post("/jobs").json(&json!({
        "url": SOURCE,
        "mode": "auto",
        "reframe": "free_crop",
        "freeCrop": layered,
    })))
    .await;
    let job_id = created_job["id"].as_str().unwrap();
    let fetched = ok(api.get(&format!("/jobs/{job_id}"))).await;
    assert_eq!(fetched["freeCrop"], layered);

    for bad in [
        json!({"layers": []}),
        json!({"layers": [layer1, layer2, layer1, layer2, layer1]}),
        json!({"layers": [{"x": 0.8, "y": 0.0, "width": 0.5, "height": 1.0, "outX": 0.0, "outY": 0.0, "outWidth": 1.0, "outHeight": 1.0}]}),
    ] {
        let r = api
            .post("/jobs")
            .json(&json!({"url": SOURCE, "mode": "auto", "reframe": "free_crop", "freeCrop": bad}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status(),
            StatusCode::BAD_REQUEST,
            "expected 400 for bad job freeCrop {bad}"
        );

        let rf = api
            .post("/frames")
            .json(&json!({"url": SOURCE, "atSec": 1.0, "aspectRatio": "9:16", "reframe": "free_crop", "freeCrop": bad}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            rf.status(),
            StatusCode::BAD_REQUEST,
            "expected 400 for bad frame freeCrop {bad}"
        );
    }

    // 2. Template and workspace preset preserve layered freeCrop
    let tpl = created(api.post("/templates").json(&json!({
        "name": "Layered Preset",
        "settings": { "reframe": "free_crop", "freeCrop": layered }
    })))
    .await;
    assert_eq!(tpl["settings"]["freeCrop"], layered);

    let ws = created(api.post("/workspaces").json(&json!({
        "name": "Layered WS",
        "preset": { "reframe": "free_crop", "freeCrop": layered }
    })))
    .await;
    assert_eq!(ws["preset"]["freeCrop"], layered);

    // Malformed layered writes rejected on templates & workspaces; non-free_crop omits freeCrop
    let bad_tpl = api
        .post("/templates")
        .json(&json!({ "name": "Bad Tpl", "settings": { "reframe": "free_crop", "freeCrop": { "layers": [] } } }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_tpl.status(), StatusCode::BAD_REQUEST);

    let bad_ws = api
        .post("/workspaces")
        .json(&json!({ "name": "Bad WS", "preset": { "reframe": "free_crop", "freeCrop": { "layers": [] } } }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_ws.status(), StatusCode::BAD_REQUEST);

    let center_tpl = created(api.post("/templates").json(&json!({
        "name": "Center Tpl",
        "settings": { "reframe": "center_crop", "freeCrop": layered }
    })))
    .await;
    assert!(center_tpl["settings"].get("freeCrop").is_none());

    // Stored corrupt workspace preset stays readable on GET and name-only PATCH, while malformed caller preset returns 400
    {
        let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
        let now_str = "2026-01-01T00:00:00Z";
        db.execute(
            "INSERT INTO workspaces (id,name,color,icon,preset_json,social_account_ids_json,created_at,updated_at) VALUES ('ws-corrupt','Corrupt Preset',NULL,NULL,?1,'[]',?2,?2)",
            rusqlite::params![json!({"reframe": "free_crop", "freeCrop": {"layers": []}}).to_string(), now_str],
        )
        .unwrap();
    }
    let listed = ok(api.get("/workspaces")).await;
    assert!(listed.as_array().unwrap().iter().any(|w| w["id"] == "ws-corrupt"));
    let renamed = ok(api.patch("/workspaces/ws-corrupt").json(&json!({ "name": "Renamed WS" }))).await;
    assert_eq!(renamed["name"], "Renamed WS");
    let bad_patch = api
        .patch("/workspaces/ws-corrupt")
        .json(&json!({ "preset": { "reframe": "free_crop", "freeCrop": { "layers": [] } } }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_patch.status(), StatusCode::BAD_REQUEST);

    // 3. Clip editor exposes read-only panelImages without filePath and rejects malformed layered freeCrop
    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    let now_str = "2026-01-01T00:00:00Z";
    db.execute(
        "INSERT INTO jobs (id,url,mode,reframe,captions,two_speakers,facecam,aspect_ratio,caption_language,custom_hashtags_json,clip_count,target_duration_sec,ranges_json,watermark_json,outro_json,hook_banner,normalize_audio,created_at,updated_at,status,free_crop_json,split_screen_json) VALUES (?1,?2,'manual','free_crop',1,0,0,'9:16','auto','[]',1,10,?3,'null','null',0,1,?4,?4,'done',?5,?6)",
        rusqlite::params![
            "job-tp-lc",
            SOURCE,
            json!([{
                "start": 0.0,
                "end": 10.0,
                "panelImages": {
                    "top": {"kind": "upload", "mediaType": "image", "mediaId": "m-top", "filePath": "uploads/secret-top.png", "label": "Top"},
                    "bottom": {"kind": "upload", "mediaType": "image", "mediaId": "m-bot", "filePath": "uploads/secret-bot.png", "label": "Bot"}
                }
            }]).to_string(),
            now_str,
            layered.to_string(),
            json!({
                "enabled": true,
                "layout": "three_panel",
                "topPct": 25,
                "bottomPct": 25,
                "clips": []
            }).to_string(),
        ],
    )
    .unwrap();
    let clip_path = dir.path().join("clips/job-tp-lc/clip_01.mp4");
    std::fs::create_dir_all(clip_path.parent().unwrap()).unwrap();
    std::fs::write(&clip_path, b"fake").unwrap();
    db.execute(
        "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at,editor_revision) VALUES ('clip-tp-lc','job-tp-lc','Three Panel',0.0,10.0,'job-tp-lc/clip_01.mp4',?1,0)",
        [now_str],
    )
    .unwrap();
    drop(db);

    let editor = ok(api.get("/clips/clip-tp-lc/editor")).await;
    assert_eq!(editor["settings"]["freeCrop"], layered);
    assert_eq!(editor["panelImages"]["top"]["mediaId"], "m-top");
    assert_eq!(editor["panelImages"]["bottom"]["mediaId"], "m-bot");
    assert!(editor["panelImages"]["top"].get("filePath").is_none());
    assert!(editor["panelImages"]["bottom"].get("filePath").is_none());

    // Malformed layered freeCrop rejected on editor save
    let bad_save = api
        .post("/clips/clip-tp-lc/editor")
        .json(&json!({
            "mode": "overwrite",
            "settings": { "start": 0.0, "end": 10.0, "reframe": "free_crop", "freeCrop": { "layers": [] } }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_save.status(), StatusCode::BAD_REQUEST);

    api.stop();
}

#[tokio::test]
async fn editor_exposes_resolved_split_timeline_supports_secondary_only_preview_and_rejects_client_filepath() {
    let dir = TempDir::new().unwrap();
    let api = Server::new(&dir).await;

    let db = rusqlite::Connection::open(dir.path().join("data/dartclip.db")).unwrap();
    let now_str = "2026-01-01T00:00:00Z";
    let split = json!({
        "enabled": true,
        "ratio": "50_50",
        "swap": false,
        "primaryFit": "cover",
        "secondaryFit": "cover",
        "secondaryVolume": 0.0,
        "matchMode": "auto",
        "clips": [{
            "id": "b1",
            "kind": "url",
            "url": "https://www.youtube.com/watch?v=broll000001",
            "label": "B1"
        }]
    });
    let resolved_plan = json!([{
        "clipId": "b1",
        "atStart": 0.0,
        "atEnd": 10.0,
        "sourceStartSec": 102.5,
        "sourceEndSec": 112.5
    }]);
    db.execute(
        "INSERT INTO jobs (id,url,mode,reframe,captions,two_speakers,facecam,aspect_ratio,caption_language,custom_hashtags_json,clip_count,target_duration_sec,ranges_json,watermark_json,outro_json,hook_banner,normalize_audio,created_at,updated_at,status,split_screen_json) VALUES (?1,?2,'manual','center',1,0,0,'9:16','auto','[]',1,10,?3,'null','null',0,1,?4,?4,'done',?5)",
        rusqlite::params![
            "job-res-1",
            SOURCE,
            json!([{"start": 0.0, "end": 10.0}]).to_string(),
            now_str,
            split.to_string(),
        ],
    )
    .unwrap();
    let clip_path = dir.path().join("clips/job-res-1/clip_01.mp4");
    std::fs::create_dir_all(clip_path.parent().unwrap()).unwrap();
    std::fs::write(&clip_path, b"fake").unwrap();
    db.execute(
        "INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,created_at,editor_revision) VALUES ('clip-res-1','job-res-1','Resolved',0.0,10.0,'job-res-1/clip_01.mp4',?1,0)",
        [now_str],
    )
    .unwrap();
    db.execute(
        "INSERT INTO editor_clips (clip_id, settings) VALUES ('clip-res-1', ?1)",
        [json!({
            "start": 0.0,
            "end": 10.0,
            "reframe": "center",
            "captions": true,
            "hookBanner": false,
            "hookTemplate": "editorial",
            "hookMotion": {"entrance": "none", "exit": "none"},
            "hookText": null,
            "normalizeAudio": true,
            "twoSpeakers": false,
            "facecam": false,
            "facecamLayout": null,
            "aspectRatio": "9:16",
            "captionLanguage": "auto",
            "transcriptSource": "auto",
            "customHashtags": [],
            "captionStyle": null,
            "watermark": null,
            "sourceWatermark": null,
            "outro": null,
            "splitScreen": split,
            "resolvedSplitTimeline": resolved_plan,
            "editorRange": {
                "resolvedSplitTimeline": resolved_plan
            }
        })
        .to_string()],
    )
    .unwrap();
    drop(db);

    let editor = ok(api.get("/clips/clip-res-1/editor")).await;
    assert_eq!(editor["resolvedSplitTimeline"], resolved_plan);
    assert!(editor.get("splitTimeline").is_none());
    let range_key = editor["secondarySources"]["b1"]["prep"]["rangeKey"]
        .as_str()
        .unwrap_or_default();
    let end_sec: f64 = range_key
        .split(':')
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.0);
    assert!(
        end_sec >= 127.5,
        "secondary prep range should cover resolvedSplitTimeline deep offset: {range_key}"
    );

    // Secondary-only POST /editor/preview-source works without primarySource.
    let draft_preview = ok(api.post("/editor/preview-source").json(&json!({
        "secondaryClips": [{
            "id": "b1",
            "kind": "url",
            "url": "https://www.youtube.com/watch?v=broll000002"
        }]
    })))
    .await;
    assert!(draft_preview["sourceUrl"].is_null());
    assert!(draft_preview["secondarySources"]["b1"]["prep"]["status"].is_string());

    // Client-supplied filePath in splitScreen.clips must be rejected on save.
    let bad_filepath = api
        .post("/clips/clip-res-1/editor")
        .json(&json!({
            "mode": "overwrite",
            "settings": {
                "start": 0.0,
                "end": 10.0,
                "splitScreen": {
                    "enabled": true,
                    "ratio": "50_50",
                    "swap": false,
                    "primaryFit": "cover",
                    "secondaryFit": "cover",
                    "secondaryVolume": 0.0,
                    "matchMode": "auto",
                    "clips": [{
                        "id": "b1",
                        "kind": "upload",
                        "mediaId": "m-1",
                        "filePath": "/etc/passwd"
                    }]
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_filepath.status(), StatusCode::BAD_REQUEST);

    api.stop();
}
