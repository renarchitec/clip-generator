<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.png">
    <img src="docs/assets/banner-light.png" alt="DartClip" width="100%" />
  </picture>
</p>
<div align="center">

### Long Videos to Short Clips · Web & Local Desktop

**English** · [Bahasa Indonesia](README.id.md)

---

[Install](#install) · [Features](#features) · [Self-Hosting](#self-hosting) · [MCP & Bot](#ai-agents-mcp--telegram-bot) · [Development](#development--tests) · [FAQ](#faq)

[![Rust](https://img.shields.io/badge/Rust-media%20engine-000000?style=flat-square&logo=rust)](rust/Cargo.toml) [![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8D8?style=flat-square&logo=tauri)](apps/desktop-tauri/src-tauri/Cargo.toml) [![TanStack Start](https://img.shields.io/badge/TanStack-Start-FF4154?style=flat-square)](apps/web/package.json) [![NestJS](https://img.shields.io/badge/NestJS-API-E0234E?style=flat-square&logo=nestjs)](apps/api/package.json) [![FFmpeg](https://img.shields.io/badge/FFmpeg-auto--setup-007808?style=flat-square&logo=ffmpeg)](#desktop-app) [![Desktop release](https://img.shields.io/github/v/release/renarchitec/clip-generator?style=flat-square&label=desktop)](https://github.com/renarchitec/clip-generator/releases/latest) [![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

</div>

---

**DartClip** is an open-source video clipper for YouTube VODs and live streams with DVR, TikTok, Instagram, and local video files. Make `9:16`, `1:1`, and `16:9` clips with word-level karaoke captions, live hook overlays, YuNet ONNX face tracking, and Split Screen layouts. Publish directly to YouTube, Instagram, and TikTok through the web app. Run DartClip locally on macOS or Windows with Rust and bundled SQLite, with no database setup, or self-host TanStack Start, NestJS, and a Rust worker.

<p align="center">
  <img src="docs/assets/screenshots/dartclip-workspace.png" alt="DartClip workspace with Review Moments, a vertical frame and hook preview, and Tools and Settings" width="100%" />
</p>

<details>
<summary><strong>Click here to see more previews</strong></summary>

### Clip Editor

Trim or split a clip on the timeline while previewing its crop, hook, and captions.

<p align="center">
  <img src="docs/assets/screenshots/dartclip-editor.png" alt="Clip Editor with a vertical preview, word-level captions, timeline, and Hook and Text controls" width="100%" />
</p>

### Clips Library & Workspaces

Search clips, switch workspaces, and check publish status from the grid.

<p align="center">
  <img src="docs/assets/screenshots/dartclip-clips.png" alt="Clips Library grid with a workspace switcher, search, viral scores, and platform badges" width="100%" />
</p>

### Multi-Platform Publishing

Select connected accounts, draft captions, and publish now or schedule a post.

<p align="center">
  <img src="docs/assets/screenshots/dartclip-publish.png" alt="Publish dialog with YouTube, Instagram, and TikTok accounts, caption goals, and scheduling" width="100%" />
</p>

</details>

## Install

<a name="desktop-app"></a>

### Desktop App (Recommended)

Download the installer for your system from [GitHub Releases](https://github.com/renarchitec/clip-generator/releases/latest).

| System | Installer |
| --- | --- |
| macOS (Apple Silicon) | `DartClip_<version>_aarch64.dmg` |
| macOS (Intel) | `DartClip_<version>_x64.dmg` |
| Windows (64-bit) | `DartClip_<version>_x64-setup.exe` |

On first launch, DartClip downloads FFmpeg and yt-dlp to `~/DartClip/bin` (`%USERPROFILE%\DartClip\bin` on Windows). Set `DARTCLIP_DATA_DIR` to change the data directory. The built-in updater checks the release's `latest.json` and verifies update signatures.

If your OS flags the unsigned beta installer, use the steps below after confirming you downloaded it from the official release.

| You see | What to do |
| --- | --- |
| macOS Gatekeeper warning | Move DartClip to Applications, try opening it, then choose **System Settings > Privacy & Security > Open Anyway**. From Terminal, you can run `xattr -cr /Applications/DartClip.app`. |
| Windows SmartScreen warning | Select **More info > Run anyway**. |

### Build Desktop from Source

Clone the repository and check out a `desktop-v*` release tag. Install Node.js 22, `pnpm@10.8.0`, and stable Rust. On macOS, install Xcode Command Line Tools with `xcode-select --install`. On Windows, use the Rust MSVC toolchain, Visual Studio Build Tools with **Desktop development with C++** and a Windows SDK, and Microsoft Edge WebView2 Runtime.

From the repository root, install dependencies and build the frontend.

```sh
pnpm install --frozen-lockfile
pnpm --filter web build:desktop
```

**macOS.** Build the app and DMG with updater artifacts disabled. Copy `DartClip.app` from the printed `bundle/macos` path to Applications.

```sh
cd apps/desktop-tauri/src-tauri
pnpm dlx @tauri-apps/cli@2 build --bundles app,dmg --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

**Windows x64 (PowerShell).** From the root, build the NSIS installer and run the `*-setup.exe` from the printed `bundle/nsis` path.

```powershell
cd apps/desktop-tauri/src-tauri
pnpm dlx @tauri-apps/cli@2 build --bundles nsis --no-sign
```

## Self-Hosting

Run PostgreSQL, Redis, `apps/api`, `apps/web`, and the Rust worker on a private network. Mount the same persistent volume at `CLIPS_DIR` in the API and worker containers. The worker needs write access as UID/GID `10001:10001`. Add `apps/telegram-bot` if you want Telegram access.

The repo ships Dockerfiles. Supply your own deployment configuration because there is no committed `docker-compose.yml`. Build or pull the images from the repository root.

```sh
docker build -f apps/web/Dockerfile -t dartclip-web .
docker build -f apps/api/Dockerfile -t dartclip-api .
docker pull ghcr.io/renarchitec/dartclip-worker-rust:latest
```

To build the worker from your checkout or build the optional bot, use the corresponding Dockerfile.

```sh
docker build -f worker-rust/Dockerfile -t dartclip-worker-rust .
docker build -f apps/telegram-bot/Dockerfile -t dartclip-telegram-bot .
```

Use the [environment template](.env.example) to configure each service.

| Service or feature | Variables | Purpose |
| --- | --- | --- |
| API and worker | `DATABASE_URL` (API), `REDIS_URL`, `CLIPS_DIR`, `PORT` (API) | Point to private Postgres and Redis. Use the same Redis and clips volume on both services. The default clips path is `/data/clips`. |
| Web | `API_INTERNAL_URL`, `PORT` | Point the web server at the API's private origin, e.g. `http://dartclip-api:3000`. The web server proxies `/api/*`. |
| Registration and login | `ALLOW_REGISTRATION`, `REGISTRATION_DEFAULT_ROLE`, `GOOGLE_AUTH_CLIENT_ID`, `GOOGLE_AUTH_CLIENT_SECRET` | Control signups and optional Google sign-in. |
| Publishing and cookies | `PUBLIC_WEB_URL`, `SOCIAL_TOKEN_KEY` | Set the public origin and encryption key on the API. Share the key with the worker for YouTube cookies. |
| Social OAuth | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INSTAGRAM_CLIENT_ID`, `INSTAGRAM_CLIENT_SECRET`, `INSTAGRAM_CONFIG_ID`, `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | Set server defaults for YouTube, Instagram, and TikTok. Users can also configure their own app credentials in web Settings. |
| Model and media providers | `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `STT_*`, `IMAGE_GEN_*`, `SEARXNG_BASE_URL`, `SERPER_API_KEY`, `YTDLP_COOKIES_FILE` | Configure the LLM where used and set up transcription, optional image generation and search, or a worker-wide cookies file. |
| Telegram bot | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS`, `DARTCLIP_MCP_URL`, `DARTCLIP_API_TOKEN`, `BOT_LANGUAGE`, `LLM_*` | Set bot access, endpoint, language, and the model for free-text requests. |

Once PostgreSQL and Redis are up, start the API, web app, and worker. The API applies database migrations at startup. Register the first user in the web app, then render and download a short clip to verify the shared volume.

## Features

| Feature | Requirements | What it does |
| --- | --- | --- |
| Video Sources & Live DVR | FFmpeg and yt-dlp. Cookies for login-gated YouTube videos. | Import YouTube VOD or live DVR, TikTok, Instagram, or a local MP4, MOV, or WebM. For live DVR, mark a manual range of up to 30 minutes or take the last 30, 60, or 90 seconds. |
| Clipping Modes & Goal-Aware AI | LLM for Auto and Review Moments. | Let Auto choose and render moments, approve scored candidates in Review Moments, or mark time ranges in Manual. Guide selection with a brief and a goal for reach, comments, shares and saves, or follows. |
| Transcripts & STT | YouTube subtitles or a Whisper STT endpoint. | Use existing subtitles, fall back to speech-to-text, or use live chat replay spikes with STT for YouTube VODs. Word timestamps drive karaoke highlighting. |
| Reframing & Split Screen | Local media engine or Rust server worker. | Render `9:16`, `1:1`, or `16:9` with center crop, face tracking, blur, black bars, or free crop. Vertical layouts include Two Speakers, Streamer/Facecam, and Split Screen with B-roll or three panels. |
| Clip Editor & Overlays | Local media engine or Rust server worker. | Trim or cut on a timeline, adjust panel framing, and preview animated hooks, karaoke subtitles, and the TikTok safe zone. Add watermarks and outros, then overwrite the clip or save a copy. |
| Workspaces & Clips Library | DartClip workspace. | Reuse workspace templates, search and filter clips, move or delete clips in bulk, and track job progress and publication status. |
| Publishing & Desktop Sync | Web API and connected social accounts. LLM for generated captions. | Publish or schedule to YouTube, Instagram, and TikTok, including TikTok inbox drafts. Desktop syncs a clip to the server in chunks when first publishing or scheduling it. |
| Local-First Desktop App | macOS or Windows. Internet for the first tool download. | Render on your machine with a loopback Rust API, bundled SQLite, and the OS keyring for secrets. |
| Interface & Localization | Desktop or web. | Switch between English and Bahasa Indonesia, choose light, dark, or system theme, and use the web workspace on mobile. |

Manual clipping, editing, and reframing need no LLM key. Auto, Review Moments, and generated post captions use an OpenAI-compatible LLM. For on-video subtitles, use source captions where available or configure a Whisper STT endpoint for transcription.

## AI Agents (MCP) & Telegram Bot

The web API serves stateless Streamable HTTP at `POST /api/mcp`. Create a personal API token in **Settings > API Tokens** (up to 20 active tokens per user). Send the `dc_...` token as a Bearer credential. Replace the domain and token in your client's config.

```json
{
  "mcpServers": {
    "dartclip": {
      "type": "http",
      "url": "https://<your-domain>/api/mcp",
      "headers": {
        "Authorization": "Bearer dc_..."
      }
    }
  }
}
```

<details>
<summary><strong>16 MCP tools</strong></summary>

| Workflow | Tools |
| --- | --- |
| Accounts and templates | `list_social_accounts`, `list_templates` |
| Jobs | `create_job`, `list_jobs`, `get_job`, `cancel_job`, `retry_job` |
| Clips | `list_clips`, `get_clip`, `regenerate_caption` |
| Publishing | `publish_clip`, `schedule_job_publish`, `list_publications`, `cancel_publication`, `retry_publication`, `refresh_metrics` |

</details>

### Telegram Bot

`apps/telegram-bot` is a grammY client that calls `/api/mcp` using `DARTCLIP_API_TOKEN`. Set `TELEGRAM_ALLOWED_USER_IDS` to restrict access. Use `/clip`, `/templates`, `/jobs`, `/clips`, `/accounts`, or `/cancel`, or configure an LLM to call tools from free-text messages. For free-text requests, the bot asks for inline confirmation before publishing, scheduling, cancelling a job or publication, or retrying a publication. Finished clips carry **Publish**, **Caption**, and **Jadwalkan** (Schedule) buttons.

## Development & Tests

```text
apps/
├── api/                   NestJS API, Prisma, BullMQ, and MCP
├── web/                   TanStack Start web app and desktop frontend
├── desktop-tauri/         Tauri v2 desktop shell
├── telegram-bot/          grammY client for DartClip MCP
└── landing/               Public landing page
packages/shared/           Shared TypeScript contracts
rust/crates/
├── dartclip-core/         Media pipeline, LLM, and STT
├── dartclip-face/         YuNet ONNX face tracking
├── dartclip-local-api/    Desktop Axum API and SQLite
└── dartclip-worker/       Rust worker executable
worker-rust/               Active server worker and BullMQ bridge
worker/                    Legacy Python worker and bundled OFL fonts
```

The Rust worker image uses the [OFL fonts](worker/fonts/OFL.txt) in `worker/fonts/`. For local API and web development, run PostgreSQL and Redis and use Node.js 22 and `pnpm@10.8.0`.

```sh
pnpm install --frozen-lockfile
cp .env.example apps/api/.env
```

In `apps/api/.env`, set `DATABASE_URL`, `REDIS_URL`, an absolute writable `CLIPS_DIR`, `PORT=3001`, and `PUBLIC_WEB_URL=http://localhost:3000`. From the repo root, prepare the database and start the API.

```sh
pnpm --filter api exec prisma migrate deploy
pnpm --filter api prisma:generate
pnpm --filter api dev
```

Start web in a separate terminal and open [http://localhost:3000](http://localhost:3000). For local rendering, run the [Rust worker](worker-rust/README.md) with the same Redis and clips directory.

```sh
API_INTERNAL_URL=http://localhost:3001 pnpm --filter web dev
```

Run the workspace checks from the repo root.

```sh
cargo check --workspace --manifest-path rust/Cargo.toml
pnpm lint
pnpm test
pnpm build
```

## Production & Security

- The first registered user becomes admin. Further registration closes unless `ALLOW_REGISTRATION=true`.
- The API hashes passwords with `scrypt`. It stores SHA-256 hashes of session tokens and `dc_` API tokens. The session cookie is HttpOnly.
- Set `SOCIAL_TOKEN_KEY` to the same 32-byte key on the API and `worker-rust`. The API encrypts social credentials and per-user YouTube cookies. The worker uses the key to decrypt those cookies.
- Run the worker as its default non-root UID/GID `10001:10001` and grant it write access to the clips volume. Expose only `apps/web` over HTTPS.
- Use your own cookies for permitted downloads and follow platform terms and content rights.

## FAQ

**Desktop app or self-hosted server?**

Desktop stores and renders clips locally without PostgreSQL or Redis. Self-hosting runs the pipeline on a server and provides browser access, web accounts, publishing, and MCP.

**Do I need API keys to cut clips?**

Manual cuts, editing, and reframing work without a model API key. Configure an LLM for automatic selection or generated post captions, and STT when you need to transcribe audio.

**Which LLM, STT, and image providers are supported?**

Use an OpenAI-compatible LLM, a Whisper endpoint such as Groq or OpenAI, and an optional Gemini audio fallback. Image generation supports OpenAI-compatible endpoints and models such as `gpt-image-1`, with a Gemini image fallback on desktop. Image search supports SearXNG, Serper, and Wikimedia.

**How does publishing work from the desktop app?**

Save your web API URL in Settings, sign in once, and connect the social accounts on the web app. DartClip uploads the clip in chunks on first publish or schedule. The web API handles posting and returns the status to desktop.

**Where are desktop files and binaries stored?**

DartClip uses `~/DartClip` on macOS and `%USERPROFILE%\DartClip` on Windows. FFmpeg and yt-dlp live in its `bin` subdirectory. Use `DARTCLIP_DATA_DIR` to point to a different location.

**What about cookies and copyright?**

For login-gated YouTube downloads, import your own Netscape-format cookies in Settings. Keep cookie files private and download, edit, and publish only material you have permission to use.

## Maintainer

<div align="center">
  <table align="center">
    <tr>
      <td align="center">
        <a href="https://github.com/renarchitec">
          <img src="https://avatars.githubusercontent.com/u/209021788?v=4&s=128" width="64" height="64" alt="renarchitec" /><br />
          <sub><b>Rizky Alfiansyah</b></sub>
        </a><br />
        <sub><code>@renarchitec</code></sub>
      </td>
    </tr>
  </table>
</div>

Report bugs or suggest changes in the [issue tracker](https://github.com/renarchitec/clip-generator/issues).

## License

[MIT License](LICENSE). Copyright (c) 2026 Rizky Alfiansyah (renarchitec).
