use crate::tools::{self, ToolPaths};
use anyhow::{anyhow, bail, Context, Result};
use reqwest::{Client, StatusCode, Url};
use serde::Serialize;
use serde_json::Value;
use std::{fs::File, io::Write, path::Path, time::Duration};
use tokio::{process::Command, task::JoinSet};
use tokio_util::sync::CancellationToken;

pub const LIVE_AUTO_ERROR: &str =
    "Moment detection is unavailable while the stream is live. Choose a manual range instead.";
pub const UPCOMING_ERROR: &str = "This stream hasn't started yet. Try again when it goes live.";
pub const ENDED_ERROR: &str =
    "The live broadcast ended or changed before capture. Try again when the replay is available.";
const NO_DVR: &str = "This stream has no accessible YouTube DVR. Choose a stream with DVR enabled.";
const RANGE_UNAVAILABLE: &str =
    "This range is outside the available DVR window. Refresh the window and choose another range.";
const CAPTURE_FAILED: &str =
    "YouTube interrupted the DVR capture. Refresh the window and try again.";
pub(crate) const MAX_RANGE_SEC: f64 = 1800.;
const DVR_RETENTION_SEC: u64 = 120 * 3600;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveStatus {
    NotLive,
    IsLive,
    IsUpcoming,
    PostLive,
    WasLive,
}

impl LiveStatus {
    fn from_metadata(meta: &Value) -> Self {
        match meta["live_status"].as_str() {
            Some("is_live") => Self::IsLive,
            Some("is_upcoming") => Self::IsUpcoming,
            Some("post_live") => Self::PostLive,
            Some("was_live") => Self::WasLive,
            Some("not_live") => Self::NotLive,
            _ if meta["is_live"] == true => Self::IsLive,
            _ => Self::NotLive,
        }
    }

    pub(crate) fn require_recording(self) -> Result<()> {
        match self {
            Self::IsLive => bail!(LIVE_AUTO_ERROR),
            Self::IsUpcoming => bail!(UPCOMING_ERROR),
            Self::PostLive => bail!(ENDED_ERROR),
            _ => Ok(()),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DvrWindow {
    id: String,
    start_sec: u64,
    end_sec: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSourceInfo {
    pub live_status: Option<LiveStatus>,
    pub dvr_window: Option<DvrWindow>,
    pub live_error: Option<String>,
}

fn video_id(s: &str) -> bool {
    s.len() == 11
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn youtube_url(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "https" | "http") {
        return None;
    }
    let host = url.host_str()?;
    let host = host
        .strip_prefix("www.")
        .or_else(|| host.strip_prefix("m."))
        .unwrap_or(host);
    let mut parts = url.path_segments()?.filter(|p| !p.is_empty());
    let first = parts.next()?;
    let id = match (host, first) {
        ("youtu.be", id) => id.to_owned(),
        ("youtube.com" | "music.youtube.com" | "youtube-nocookie.com", "watch") => url
            .query_pairs()
            .find(|(key, _)| key == "v")?
            .1
            .into_owned(),
        ("youtube.com" | "youtube-nocookie.com", "live" | "shorts" | "embed") => {
            parts.next()?.to_owned()
        }
        ("youtube.com", handle) if handle.starts_with('@') && parts.next() == Some("live") => {
            return Some(format!("https://www.youtube.com/{handle}/live"));
        }
        ("youtube.com", kind @ ("channel" | "c" | "user")) => {
            let channel = parts.next()?;
            return (parts.next() == Some("live"))
                .then(|| format!("https://www.youtube.com/{kind}/{channel}/live"));
        }
        _ => return None,
    };
    video_id(&id).then(|| format!("https://www.youtube.com/watch?v={id}"))
}

pub fn supports_url(url: &str) -> bool {
    youtube_url(url).is_some()
}

async fn metadata(
    tools: &ToolPaths,
    url: &str,
    from_start: bool,
    cancel: &CancellationToken,
) -> Result<Value> {
    let mut cmd = Command::new(&tools.ytdlp);
    tools::apply_cookies(&mut cmd);
    cmd.arg("--ffmpeg-location").arg(&tools.ffmpeg);
    if from_start {
        cmd.arg("--live-from-start");
    }
    cmd.args([
        "--no-playlist",
        "--ignore-no-formats-error",
        "--skip-download",
        "--no-warnings",
        "--socket-timeout",
        "8",
        "--extractor-retries",
        "1",
        "--print",
        if from_start {
            "%(.{id,live_status,is_live,formats})j"
        } else {
            "%(.{id,live_status,is_live,duration})j"
        },
        "--",
        url,
    ]);
    let output = tools::run_ytdlp(cmd, Duration::from_secs(25), cancel).await?;
    let meta: Value = serde_json::from_slice(&output.stdout)?;
    if !meta["id"].as_str().is_some_and(video_id) {
        bail!("YouTube did not return video metadata");
    }
    Ok(meta)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct LiveStatusProbe {
    pub(crate) status: LiveStatus,
    pub(crate) recording_duration_sec: Option<f64>,
}

fn recording_duration_from_metadata(meta: &Value, status: LiveStatus) -> Option<f64> {
    if status.require_recording().is_err() {
        return None;
    }
    match &meta["duration"] {
        Value::Number(num) => num.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|seconds| seconds.is_finite() && *seconds > 0.)
}

pub(crate) async fn status_with_duration(
    tools: &ToolPaths,
    url: &str,
    cancel: &CancellationToken,
) -> Result<LiveStatusProbe> {
    let Some(url) = youtube_url(url) else {
        return Ok(LiveStatusProbe {
            status: LiveStatus::NotLive,
            recording_duration_sec: None,
        });
    };
    let meta = metadata(tools, &url, false, cancel).await?;
    let status = LiveStatus::from_metadata(&meta);
    let recording_duration_sec = recording_duration_from_metadata(&meta, status);
    Ok(LiveStatusProbe {
        status,
        recording_duration_sec,
    })
}

pub(crate) async fn status(
    tools: &ToolPaths,
    url: &str,
    cancel: &CancellationToken,
) -> Result<LiveStatus> {
    Ok(status_with_duration(tools, url, cancel).await?.status)
}

pub async fn probe(
    tools: &ToolPaths,
    url: &str,
    cancel: &CancellationToken,
) -> Result<LiveSourceInfo> {
    let Some(url) = youtube_url(url) else {
        return Ok(LiveSourceInfo::default());
    };
    let meta = metadata(tools, &url, false, cancel).await?;
    let status = LiveStatus::from_metadata(&meta);
    let mut info = LiveSourceInfo {
        live_status: Some(status),
        ..Default::default()
    };
    if status == LiveStatus::IsLive {
        let url = format!(
            "https://www.youtube.com/watch?v={}",
            meta["id"].as_str().unwrap()
        );
        match Dvr::open(tools, &url, cancel).await {
            Ok(dvr) => match dvr.window(cancel).await {
                Ok(window) => info.dvr_window = Some(window),
                Err(err) => info.live_error = Some(err.to_string()),
            },
            Err(err) => info.live_error = Some(err.to_string()),
        }
    }
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    Ok(info)
}

fn googlevideo(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .host_str()
            .is_some_and(|h| h.ends_with(".googlevideo.com"))
}

fn broadcast(url: &Url) -> Option<String> {
    let id = url.query_pairs().find(|(k, _)| k == "id")?.1;
    valid_broadcast(&id).then(|| id.into_owned())
}

pub(crate) fn valid_broadcast(id: &str) -> bool {
    id.split_once('.').is_some_and(|(id, generation)| {
        video_id(id)
            && !generation.is_empty()
            && generation.len() <= 12
            && generation.bytes().all(|b| b.is_ascii_digit())
    })
}

fn media_url(format: &Value, id: &str) -> Option<Url> {
    let url = Url::parse(format["url"].as_str()?).ok()?;
    (googlevideo(&url) && broadcast(&url).is_some_and(|b| b.split_once('.').unwrap().0 == id))
        .then_some(url)
}

fn sequence_url(base: &Url, sequence: u64) -> Url {
    let mut url = base.clone();
    url.query_pairs_mut()
        .append_pair("sq", &sequence.to_string());
    url
}

fn sequence_header(headers: &reqwest::header::HeaderMap, name: &str) -> Option<u64> {
    headers.get(name)?.to_str().ok()?.parse().ok()
}

pub(crate) struct Dvr {
    client: Client,
    id: String,
    video: Url,
    audio: Url,
    segment_sec: u64,
    edge: u64,
}

impl Dvr {
    pub(crate) async fn open(
        tools: &ToolPaths,
        url: &str,
        cancel: &CancellationToken,
    ) -> Result<Self> {
        let url = youtube_url(url).context(NO_DVR)?;
        let meta = metadata(tools, &url, true, cancel)
            .await
            .map_err(|_| anyhow!(CAPTURE_FAILED))?;
        match LiveStatus::from_metadata(&meta) {
            LiveStatus::IsLive => {}
            LiveStatus::IsUpcoming => bail!(UPCOMING_ERROR),
            _ => bail!(ENDED_ERROR),
        }
        let id = meta["id"].as_str().unwrap();
        let formats = meta["formats"].as_array().context(NO_DVR)?;
        let eligible = |f: &&Value| {
            f["is_from_start"] == true
                && f["protocol"] == "http_dash_segments_generator"
                && f["target_duration"]
                    .as_u64()
                    .is_some_and(|n| (1..=15).contains(&n))
        };
        // yt-dlp orders formats by preference, with the best last.
        let (video, audio, segment_sec) = formats
            .iter()
            .rev()
            .filter(eligible)
            .filter(|f| {
                f["height"].as_u64().is_some_and(|h| h <= 1080)
                    && f["vcodec"].as_str().is_some_and(|c| c.starts_with("avc1"))
            })
            .find_map(|v| {
                let video = media_url(v, id)?;
                let audio = formats
                    .iter()
                    .rev()
                    .filter(eligible)
                    .filter(|a| {
                        a["acodec"].as_str().is_some_and(|c| c.starts_with("mp4a"))
                            && a["vcodec"] == "none"
                            && a["target_duration"] == v["target_duration"]
                    })
                    .filter_map(|a| media_url(a, id))
                    .find(|a| broadcast(a) == broadcast(&video))?;
                Some((video, audio, v["target_duration"].as_u64()?))
            })
            .context(NO_DVR)?;
        let client = Client::builder()
            .timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() < 4 && googlevideo(attempt.url()) {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            }))
            .build()?;
        let head = |url: &Url| client.head(url.clone()).send();
        let (v, a) = tokio::select! {
            biased;
            _ = cancel.cancelled() => bail!("job cancelled"),
            pair = async { tokio::join!(head(&video), head(&audio)) } => pair,
        };
        let seq = |out: reqwest::Result<reqwest::Response>| -> Result<u64> {
            sequence_header(
                out.map_err(|_| anyhow!(CAPTURE_FAILED))?.headers(),
                "x-head-seqnum",
            )
            .filter(|n| *n <= u32::MAX as u64)
            .context(NO_DVR)
        };
        // Start of the newest common segment is the exclusive edge. The prior segment has finished publishing.
        let edge = seq(v)?.min(seq(a)?);
        Ok(Self {
            client,
            id: broadcast(&video).unwrap(),
            video,
            audio,
            segment_sec,
            edge,
        })
    }

    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn validate_range(&self, range: (f64, f64)) -> Result<()> {
        self.fragments(range).map(|_| ())
    }

    pub(crate) fn preview_end(&self, start: f64) -> f64 {
        (start + 3.).min((self.edge * self.segment_sec) as f64)
    }

    async fn window(&self, cancel: &CancellationToken) -> Result<DvrWindow> {
        let latest = self
            .edge
            .checked_sub(1)
            .context("The stream hasn't published enough DVR footage yet.")?;
        let floor = self
            .edge
            .saturating_sub(DVR_RETENTION_SEC / self.segment_sec);
        let mut probes = JoinSet::new();
        // Sample the trailing window in parallel. A CDN can retain less than YouTube's maximum.
        let mut sequences: Vec<_> = [
            0,
            30,
            60,
            90,
            300,
            1800,
            7200,
            21600,
            43200,
            86400,
            172800,
            259200,
            345600,
            DVR_RETENTION_SEC,
        ]
        .into_iter()
        .map(|sec| {
            self.edge
                .saturating_sub(sec / self.segment_sec)
                .clamp(floor, latest)
        })
        .collect();
        sequences.dedup();
        for sequence in sequences {
            let client = self.client.clone();
            let (video, audio) = (
                sequence_url(&self.video, sequence),
                sequence_url(&self.audio, sequence),
            );
            probes.spawn(async move {
                let check = |url| async {
                    let response = client
                        .get(url)
                        .header(reqwest::header::RANGE, "bytes=0-0")
                        .send()
                        .await;
                    response.is_ok_and(|r| {
                        r.status().is_success()
                            && sequence_header(r.headers(), "x-sequence-num") == Some(sequence)
                    })
                };
                let (v, a) = tokio::join!(check(video), check(audio));
                (sequence, v && a)
            });
        }
        let mut oldest = None;
        let mut has_latest = false;
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => bail!("job cancelled"),
                result = probes.join_next() => match result {
                    Some(Ok((seq, available))) => {
                        has_latest |= available && seq == latest;
                        if available { oldest = Some(oldest.map_or(seq, |n: u64| n.min(seq))); }
                    }
                    Some(Err(err)) => return Err(err.into()),
                    None => break,
                }
            }
        }
        let start = oldest
            .filter(|n| has_latest && *n < latest)
            .context(NO_DVR)?;
        Ok(DvrWindow {
            id: self.id.clone(),
            start_sec: start * self.segment_sec,
            end_sec: self.edge * self.segment_sec,
        })
    }

    fn fragments(&self, (start, end): (f64, f64)) -> Result<(u64, u64)> {
        let segment = self.segment_sec as f64;
        let floor = self
            .edge
            .saturating_sub(DVR_RETENTION_SEC / self.segment_sec);
        if !start.is_finite()
            || !end.is_finite()
            || end <= start
            || start < (floor * self.segment_sec) as f64
            || end > (self.edge * self.segment_sec) as f64
        {
            bail!(RANGE_UNAVAILABLE);
        }
        if end - start > MAX_RANGE_SEC {
            bail!("A live clip can be up to 30 minutes long.");
        }
        Ok((
            (start / segment).floor() as u64,
            (end / segment).ceil() as u64,
        ))
    }

    pub(crate) async fn capture(
        &self,
        tools: &ToolPaths,
        dir: &Path,
        prefix: &str,
        range: (f64, f64),
        cancel: &CancellationToken,
    ) -> Result<std::path::PathBuf> {
        let (first, end) = self.fragments(range)?;
        let video_path = dir.join(format!("{prefix}-video.mp4"));
        let audio_path = dir.join(format!("{prefix}-audio.mp4"));
        let output = dir.join(format!("{prefix}.mp4"));
        let download = async {
            let mut video = File::create(&video_path)?;
            let mut audio = File::create(&audio_path)?;
            for start in (first..end).step_by(6) {
                let mut batch = JoinSet::new();
                for seq in start..(start + 6).min(end) {
                    let client = self.client.clone();
                    let (v, a) = (
                        sequence_url(&self.video, seq),
                        sequence_url(&self.audio, seq),
                    );
                    batch.spawn(async move {
                        let (v, a) =
                            tokio::try_join!(fragment(&client, v, seq), fragment(&client, a, seq))?;
                        Ok::<_, anyhow::Error>((seq, v, a))
                    });
                }
                let mut fragments = Vec::new();
                while let Some(item) = batch.join_next().await {
                    fragments.push(item??);
                }
                fragments.sort_by_key(|(seq, _, _)| *seq);
                for (_, v, a) in fragments {
                    video.write_all(&v)?;
                    audio.write_all(&a)?;
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => bail!("job cancelled"),
            result = tokio::time::timeout(Duration::from_secs(180), download) => {
                result.map_err(|_| anyhow!(CAPTURE_FAILED))??;
            }
        }
        let offset = format!("{:.3}", range.0 - (first * self.segment_sec) as f64);
        let length = range.1 - range.0;
        let mut cmd = tools::ffmpeg(&tools.ffmpeg);
        cmd.args(["-xerror", "-ss", &offset, "-i"])
            .arg(&video_path)
            .args(["-ss", &offset, "-i"])
            .arg(&audio_path)
            .args([
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-t",
                &format!("{length:.3}"),
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
            ])
            .arg(&output);
        tools::run(&mut cmd, Duration::from_secs(180), cancel)
            .await
            .map_err(|_| anyhow!(CAPTURE_FAILED))?;
        let info = tools::probe_media_cancel(&tools.ffprobe, &output, cancel)
            .await
            .map_err(|_| anyhow!(CAPTURE_FAILED))?;
        if !info.has_audio || (length - info.duration).abs() > 0.25 {
            bail!(CAPTURE_FAILED);
        }
        std::fs::remove_file(video_path)?;
        std::fs::remove_file(audio_path)?;
        Ok(output)
    }
}

async fn fragment(client: &Client, url: Url, sequence: u64) -> Result<Vec<u8>> {
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| anyhow!(CAPTURE_FAILED))?;
    if matches!(response.status(), StatusCode::NOT_FOUND | StatusCode::GONE) {
        bail!(RANGE_UNAVAILABLE);
    }
    if !response.status().is_success()
        || sequence_header(response.headers(), "x-sequence-num") != Some(sequence)
    {
        bail!(CAPTURE_FAILED);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow!(CAPTURE_FAILED))?
    {
        if bytes.len() + chunk.len() > 16 * 1024 * 1024 {
            bail!(CAPTURE_FAILED);
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        bail!(CAPTURE_FAILED);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn status_handles_running_upcoming_processing_and_replays() {
        for (metadata, expected, error) in [
            (
                json!({"is_live": true}),
                LiveStatus::IsLive,
                Some(LIVE_AUTO_ERROR),
            ),
            (
                json!({"live_status": "is_live"}),
                LiveStatus::IsLive,
                Some(LIVE_AUTO_ERROR),
            ),
            (
                json!({"live_status": "is_upcoming"}),
                LiveStatus::IsUpcoming,
                Some(UPCOMING_ERROR),
            ),
            (
                json!({"live_status": "post_live"}),
                LiveStatus::PostLive,
                Some(ENDED_ERROR),
            ),
            (
                json!({"live_status": "was_live"}),
                LiveStatus::WasLive,
                None,
            ),
            (
                json!({"live_status": "not_live"}),
                LiveStatus::NotLive,
                None,
            ),
        ] {
            let status = LiveStatus::from_metadata(&metadata);
            assert_eq!(status, expected);
            assert_eq!(
                status
                    .require_recording()
                    .err()
                    .map(|e| e.to_string())
                    .as_deref(),
                error
            );
        }
        assert_eq!(
            recording_duration_from_metadata(
                &json!({"live_status": "not_live", "duration": 312.5}),
                LiveStatus::NotLive
            ),
            Some(312.5)
        );
        assert_eq!(
            recording_duration_from_metadata(
                &json!({"live_status": "was_live", "duration": "1840"}),
                LiveStatus::WasLive
            ),
            Some(1840.0)
        );
        for non_vod in [
            (
                json!({"live_status": "is_live", "duration": 300.0}),
                LiveStatus::IsLive,
            ),
            (
                json!({"live_status": "post_live", "duration": 300.0}),
                LiveStatus::PostLive,
            ),
            (
                json!({"live_status": "not_live", "duration": 0}),
                LiveStatus::NotLive,
            ),
            (json!({"live_status": "not_live"}), LiveStatus::NotLive),
        ] {
            assert_eq!(
                recording_duration_from_metadata(&non_vod.0, non_vod.1),
                None
            );
        }
    }

    #[test]
    fn a_saved_dvr_range_selects_the_same_fragments_as_the_live_edge_moves() {
        let mut dvr = Dvr {
            client: Client::new(),
            id: "12345678901.1".into(),
            video: Url::parse("https://cdn.googlevideo.com/videoplayback").unwrap(),
            audio: Url::parse("https://cdn.googlevideo.com/videoplayback").unwrap(),
            segment_sec: 5,
            edge: 100,
        };
        let range = (470., 500.);
        assert_eq!(dvr.fragments(range).unwrap(), (94, 100));
        assert_eq!(dvr.fragments((470.5, 496.)).unwrap(), (94, 100));
        assert!(dvr.fragments((470., 500.1)).is_err());
        dvr.edge += 5;
        assert_eq!(dvr.fragments(range).unwrap(), (94, 100));
        dvr.edge += DVR_RETENTION_SEC / 5;
        assert!(dvr.fragments(range).is_err());
    }

    #[test]
    fn probe_canonicalizes_supported_youtube_urls() {
        for url in [
            "https://www.youtube.com/watch?v=12345678901&list=playlist",
            "https://youtu.be/12345678901",
            "https://www.youtube.com/live/12345678901",
        ] {
            assert_eq!(
                youtube_url(url).as_deref(),
                Some("https://www.youtube.com/watch?v=12345678901")
            );
        }
        assert!(supports_url("https://www.youtube.com/@NASA/live"));
        assert!(!supports_url(
            "https://youtube.com.example.org/live/12345678901"
        ));
        assert!(!supports_url(
            "https://youtube.com/redirect?q=https://example.org"
        ));
    }
}
