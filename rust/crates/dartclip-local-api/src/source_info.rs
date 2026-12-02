//! Source channel detection for live source-watermark previews.
//!
//! Pure URL parsing first (no network), then best-effort oEmbed for allow-listed
//! hosts only (YouTube, TikTok) so arbitrary user URLs never trigger a fetch (SSRF).
use super::*;
use axum::extract::Query;
use dartclip_core::models::{
    SourceWatermark, SourceWatermarkFormat, SourceWatermarkIcon, SourceWatermarkPlatform,
};
use serde::Serialize;
use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};

const FETCH_TIMEOUT: Duration = Duration::from_millis(2500);
const CACHE_TTL: Duration = Duration::from_secs(3600);
const CACHE_MAX_ENTRIES: usize = 200;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceChannelInfo {
    pub channel_name: Option<String>,
    pub channel_url: Option<String>,
    pub display_url: Option<String>,
    pub platform: Option<String>,
    pub title: Option<String>,
}

static CACHE: OnceLock<Mutex<HashMap<String, (Instant, SourceChannelInfo)>>> = OnceLock::new();

fn cache() -> std::sync::MutexGuard<'static, HashMap<String, (Instant, SourceChannelInfo)>> {
    CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}
fn cache_get(key: &str) -> Option<SourceChannelInfo> {
    let mut map = cache();
    match map.get(key) {
        Some((at, info)) if at.elapsed() < CACHE_TTL => Some(info.clone()),
        Some(_) => {
            map.remove(key);
            None
        }
        None => None,
    }
}
fn cache_set(key: &str, info: &SourceChannelInfo) {
    let mut map = cache();
    map.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
    if map.len() >= CACHE_MAX_ENTRIES {
        if let Some(oldest) = map
            .iter()
            .min_by_key(|(_, (at, _))| *at)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest);
        }
    }
    map.insert(key.into(), (Instant::now(), info.clone()));
}

fn clean_text(raw: &str, max: usize) -> Option<String> {
    let spaced: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let joined = spaced.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = joined.chars().take(max).collect();
    let cut = cut.trim_end().to_owned();
    (!cut.is_empty()).then_some(cut)
}

fn host_of(url: &reqwest::Url) -> String {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    host.strip_prefix("www.")
        .or_else(|| host.strip_prefix("m."))
        .map(str::to_owned)
        .unwrap_or(host)
}
fn http_url(raw: &str) -> Option<reqwest::Url> {
    reqwest::Url::parse(raw.trim())
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https"))
}
fn is_youtube_host(host: &str) -> bool {
    matches!(
        host,
        "youtube.com" | "youtu.be" | "music.youtube.com" | "youtube-nocookie.com"
    )
}
fn is_tiktok_host(host: &str) -> bool {
    matches!(host, "tiktok.com" | "vm.tiktok.com" | "vt.tiktok.com")
}

pub(crate) fn format_clean_channel_url(raw: &str) -> Option<String> {
    let url = http_url(raw)?;
    let host = host_of(&url);
    let path = url.path().trim_end_matches('/');
    let combined = if path.is_empty() {
        host
    } else {
        format!("{host}{path}")
    };
    clean_text(&combined, 120)
}

fn is_video_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(crate) fn canonical_youtube_watch_url(raw: &str) -> Option<String> {
    let url = http_url(raw)?;
    let host = host_of(&url);
    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    let id = if host == "youtu.be" {
        segments.first().copied().map(str::to_owned)
    } else if matches!(
        host.as_str(),
        "youtube.com" | "music.youtube.com" | "youtube-nocookie.com"
    ) {
        if url.path() == "/watch" {
            url.query_pairs()
                .find(|(k, _)| k == "v")
                .map(|(_, v)| v.into_owned())
        } else if matches!(segments.first(), Some(&("shorts" | "embed" | "live"))) {
            segments.get(1).map(|s| s.to_string())
        } else {
            None
        }
    } else {
        None
    }?;
    is_video_id(&id).then(|| format!("https://www.youtube.com/watch?v={id}"))
}

fn channel(platform: &str, name: Option<String>, url: String) -> SourceChannelInfo {
    SourceChannelInfo {
        channel_name: name.and_then(|n| clean_text(&n, 120)),
        display_url: format_clean_channel_url(&url),
        channel_url: Some(url),
        platform: Some(platform.into()),
        title: None,
    }
}
fn platform_only(platform: &str) -> SourceChannelInfo {
    SourceChannelInfo {
        platform: Some(platform.into()),
        ..Default::default()
    }
}

/// URL-only detection; never touches the network.
pub(crate) fn parse_source_info_from_url(raw: &str) -> SourceChannelInfo {
    let Some(url) = http_url(raw) else {
        return SourceChannelInfo::default();
    };
    let host = host_of(&url);
    let segments: Vec<&str> = url
        .path_segments()
        .map(|s| s.filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    let first = segments.first().copied();
    // First path segment usable as a profile name (not a reserved route).
    let profile =
        |reserved: &[&str]| first.filter(|f| !reserved.contains(&f.to_ascii_lowercase().as_str()));

    if is_youtube_host(&host) {
        if let Some(handle) = first.filter(|f| f.starts_with('@')) {
            return channel(
                "youtube",
                Some(handle.into()),
                format!("https://www.youtube.com/{handle}"),
            );
        }
        if let (Some(kind @ ("channel" | "c" | "user")), Some(id)) = (first, segments.get(1)) {
            let name = (kind != "channel").then(|| id.to_string());
            return channel(
                "youtube",
                name,
                format!("https://www.youtube.com/{kind}/{id}"),
            );
        }
        return platform_only("youtube");
    }
    if is_tiktok_host(&host) {
        return match first.filter(|f| f.starts_with('@')) {
            Some(handle) => channel(
                "tiktok",
                Some(handle.into()),
                format!("https://www.tiktok.com/{handle}"),
            ),
            None => platform_only("tiktok"),
        };
    }
    match host.as_str() {
        "instagram.com" => match profile(&[
            "p", "reel", "reels", "tv", "stories", "explore", "accounts", "share",
        ]) {
            Some(p) => channel(
                "instagram",
                Some(format!("@{p}")),
                format!("https://www.instagram.com/{p}"),
            ),
            None => platform_only("instagram"),
        },
        "twitch.tv" => match profile(&[
            "videos",
            "directory",
            "downloads",
            "settings",
            "clip",
            "clips",
        ]) {
            Some(p) => channel(
                "twitch",
                Some(p.into()),
                format!("https://www.twitch.tv/{p}"),
            ),
            None => platform_only("twitch"),
        },
        "kick.com" => match profile(&["video", "categories", "browse"]) {
            Some(p) => channel("kick", Some(p.into()), format!("https://kick.com/{p}")),
            None => platform_only("kick"),
        },
        "x.com" | "twitter.com" => {
            match profile(&[
                "i", "home", "explore", "search", "share", "intent", "hashtag",
            ]) {
                Some(p) => channel("x", Some(format!("@{p}")), format!("https://x.com/{p}")),
                None => platform_only("x"),
            }
        }
        "facebook.com" => match profile(&[
            "watch",
            "reel",
            "reels",
            "share",
            "videos",
            "video.php",
            "story.php",
        ]) {
            Some(p) => channel(
                "facebook",
                Some(p.into()),
                format!("https://www.facebook.com/{p}"),
            ),
            None => platform_only("facebook"),
        },
        "fb.watch" => platform_only("facebook"),
        _ => platform_only(&host),
    }
}

/// Merge an oEmbed-style body (`author_name`, `author_url`, `title`) over the URL-parsed fallback.
fn merge_oembed(body: &Value, fallback: &SourceChannelInfo, platform: &str) -> SourceChannelInfo {
    let field = |key: &str, max| body[key].as_str().and_then(|s| clean_text(s, max));
    let channel_name = field("author_name", 120).or_else(|| fallback.channel_name.clone());
    let channel_url = field("author_url", 240).or_else(|| fallback.channel_url.clone());
    let display_url = channel_url
        .as_deref()
        .and_then(format_clean_channel_url)
        .or_else(|| fallback.display_url.clone());
    SourceChannelInfo {
        channel_name,
        channel_url,
        display_url,
        platform: Some(platform.into()),
        title: field("title", 200),
    }
}

async fn fetch_json(endpoint: &str) -> Option<Value> {
    let client = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .build()
        .ok()?;
    let response = client
        .get(endpoint)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let body: Value = response.json().await.ok()?;
    body.is_object().then_some(body)
}

fn encode(raw: &str) -> String {
    reqwest::Url::parse_with_params("https://x.invalid/", [("u", raw)])
        .ok()
        .and_then(|u| u.query().map(|q| q.trim_start_matches("u=").to_owned()))
        .unwrap_or_default()
}

pub(crate) async fn fetch_source_channel_info(raw: &str) -> SourceChannelInfo {
    let trimmed = raw.trim();
    if http_url(trimmed).is_none() {
        return SourceChannelInfo::default();
    }
    if let Some(hit) = cache_get(trimmed) {
        return hit;
    }
    let fallback = parse_source_info_from_url(trimmed);
    let mut resolved = fallback.clone();
    if let Some(watch) = canonical_youtube_watch_url(trimmed) {
        let encoded = encode(&watch);
        let mut body = fetch_json(&format!(
            "https://www.youtube.com/oembed?url={encoded}&format=json"
        ))
        .await;
        if body.is_none() {
            body = fetch_json(&format!("https://noembed.com/embed?url={encoded}")).await;
        }
        if let Some(body) = body {
            resolved = merge_oembed(&body, &fallback, "youtube");
        }
    } else if http_url(trimmed).is_some_and(|u| is_tiktok_host(&host_of(&u))) {
        if let Some(body) = fetch_json(&format!(
            "https://www.tiktok.com/oembed?url={}",
            encode(trimmed)
        ))
        .await
        {
            resolved = merge_oembed(&body, &fallback, "tiktok");
        }
    }
    // Only cache useful results so a transient oEmbed failure recovers quickly.
    if resolved.channel_name.is_some() || resolved.display_url.is_some() {
        cache_set(trimmed, &resolved);
    }
    resolved
}

/// Normalize a client source watermark and fill `resolvedText`/`resolvedPlatform` server-side.
/// Client-supplied resolved values are always discarded.
pub(crate) async fn resolve_source_watermark(raw: &Value, url: &str, primary_kind: &str) -> Value {
    let Some(mut sw) = SourceWatermark::from_value(&json!({
        "format": raw["format"], "icon": raw["icon"], "style": raw["style"], "prefix": raw["prefix"],
        "text": raw["text"], "x": raw["x"], "y": raw["y"], "fontSize": raw["fontSize"], "opacity": raw["opacity"],
    }))
    .filter(|_| raw.is_object()) else {
        return Value::Null;
    };
    sw.resolved_text = None;
    sw.resolved_platform = None;
    let has_http_url = primary_kind == "url" && http_url(url).is_some();
    if sw.format == SourceWatermarkFormat::Custom {
        if has_http_url && sw.icon == SourceWatermarkIcon::Auto {
            sw.resolved_platform = parse_source_info_from_url(url)
                .platform
                .as_deref()
                .and_then(SourceWatermarkPlatform::from_str_opt);
        }
    } else if has_http_url {
        let info = fetch_source_channel_info(url).await;
        let text = if sw.format == SourceWatermarkFormat::ChannelName {
            info.channel_name.or(info.display_url)
        } else {
            info.display_url.or(info.channel_name)
        };
        sw.resolved_text = text.and_then(|t| clean_text(&t, 120));
        sw.resolved_platform = info
            .platform
            .as_deref()
            .and_then(SourceWatermarkPlatform::from_str_opt);
    }
    serde_json::to_value(sw).unwrap_or(Value::Null)
}

#[derive(Serialize)]
pub(crate) struct SourceInfoResponse {
    #[serde(flatten)]
    channel: SourceChannelInfo,
    #[serde(flatten)]
    live: Option<dartclip_core::live::LiveSourceInfo>,
}

pub(crate) async fn handler(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<SourceInfoResponse>> {
    let url = query.get("url").map(|u| u.trim()).unwrap_or_default();
    if http_url(url).is_none() {
        return Err(ApiError::bad("url must be a valid http(s) URL"));
    }
    let live = async {
        if query.get("live").is_none_or(|flag| flag != "1")
            || !http_url(url).is_some_and(|url| is_youtube_host(&host_of(&url)))
        {
            return None;
        }
        let tools = dartclip_core::tools::ToolPaths::resolve(&state.0.config.data_dir).ok()?;
        dartclip_core::live::probe(&tools, url, &state.0.stop)
            .await
            .ok()
    };
    let (channel, live) = tokio::join!(fetch_source_channel_info(url), live);
    Ok(Json(SourceInfoResponse { channel, live }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_url_and_text() {
        assert_eq!(
            format_clean_channel_url("https://www.youtube.com/@Foo/").as_deref(),
            Some("youtube.com/@Foo")
        );
        assert_eq!(
            format_clean_channel_url("https://m.tiktok.com/").as_deref(),
            Some("tiktok.com")
        );
        assert_eq!(format_clean_channel_url("ftp://x.com/a"), None);
        assert_eq!(clean_text("  a\u{1}b \n c ", 120).as_deref(), Some("a b c"));
        assert_eq!(clean_text("   ", 5), None);
        assert_eq!(clean_text("abcdefgh", 3).as_deref(), Some("abc"));
    }

    #[test]
    fn canonical_youtube_urls() {
        let want = Some("https://www.youtube.com/watch?v=dQw4w9WgXcQ".to_owned());
        for url in [
            "https://youtu.be/dQw4w9WgXcQ?t=3",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x",
            "https://youtube.com/shorts/dQw4w9WgXcQ",
            "https://m.youtube.com/live/dQw4w9WgXcQ",
        ] {
            assert_eq!(canonical_youtube_watch_url(url), want, "{url}");
        }
        assert_eq!(
            canonical_youtube_watch_url("https://youtube.com/watch?v=short"),
            None
        );
        assert_eq!(
            canonical_youtube_watch_url("https://example.com/watch?v=dQw4w9WgXcQ"),
            None
        );
    }

    #[test]
    fn parses_channels_per_platform() {
        let yt = parse_source_info_from_url("https://www.youtube.com/@Foo/videos");
        assert_eq!(yt.channel_name.as_deref(), Some("@Foo"));
        assert_eq!(
            yt.channel_url.as_deref(),
            Some("https://www.youtube.com/@Foo")
        );
        assert_eq!(yt.display_url.as_deref(), Some("youtube.com/@Foo"));
        let chan = parse_source_info_from_url("https://youtube.com/channel/UC123");
        assert_eq!(
            (chan.channel_name, chan.platform.as_deref()),
            (None, Some("youtube"))
        );
        let ig = parse_source_info_from_url("https://instagram.com/someone/");
        assert_eq!(ig.channel_name.as_deref(), Some("@someone"));
        assert_eq!(
            parse_source_info_from_url("https://instagram.com/reel/abc").channel_name,
            None
        );
        let x = parse_source_info_from_url("https://twitter.com/jack");
        assert_eq!(
            (x.platform.as_deref(), x.channel_url.as_deref()),
            (Some("x"), Some("https://x.com/jack"))
        );
        assert_eq!(
            parse_source_info_from_url("https://example.org/a")
                .platform
                .as_deref(),
            Some("example.org")
        );
        assert_eq!(
            parse_source_info_from_url("not a url"),
            SourceChannelInfo::default()
        );
    }

    #[test]
    fn oembed_merges_over_fallback() {
        let fallback = parse_source_info_from_url("https://youtu.be/dQw4w9WgXcQ");
        let merged = merge_oembed(
            &json!({"author_name":" Rick ","author_url":"https://www.youtube.com/@rick","title":"Song"}),
            &fallback,
            "youtube",
        );
        assert_eq!(merged.channel_name.as_deref(), Some("Rick"));
        assert_eq!(merged.display_url.as_deref(), Some("youtube.com/@rick"));
        assert_eq!(merged.title.as_deref(), Some("Song"));
        let empty = merge_oembed(&json!({}), &fallback, "youtube");
        assert_eq!(empty.channel_name, None);
    }

    #[test]
    fn cache_returns_stored_value() {
        let info = SourceChannelInfo {
            channel_name: Some("cached".into()),
            ..Default::default()
        };
        cache_set("https://cache.test/a", &info);
        assert_eq!(cache_get("https://cache.test/a"), Some(info));
        assert_eq!(cache_get("https://cache.test/missing"), None);
    }

    #[tokio::test]
    async fn source_watermark_resolution_without_network() {
        // Custom + auto icon on a plain URL: platform detected from the URL only.
        let value = resolve_source_watermark(
            &json!({"format":"custom","text":"Credit","icon":"auto","resolvedText":"spoof","resolvedPlatform":"kick"}),
            "https://www.instagram.com/someone/",
            "url",
        )
        .await;
        assert_eq!(value["format"], "custom");
        assert_eq!(value["text"], "Credit");
        assert_eq!(value["resolvedPlatform"], "instagram");
        assert!(value.get("resolvedText").is_none());
        // Local sources never resolve channel info, and spoofed values are dropped.
        let local = resolve_source_watermark(
            &json!({"format":"channel_name","resolvedText":"spoof"}),
            "media://abc",
            "upload",
        )
        .await;
        assert!(local.get("resolvedText").is_none());
        assert_eq!(
            resolve_source_watermark(&Value::Null, "https://x.com/a", "url").await,
            Value::Null
        );
    }
}
