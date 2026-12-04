# DartClip

[English](#english) · [Bahasa Indonesia](#bahasa-indonesia)

[MIT License](LICENSE) · Copyright (c) 2026 Rizky Alfiansyah (renarchitec)

## English

DartClip turns long videos into short, captioned clips for vertical feeds. Use the macOS or Windows desktop app to process video on your computer, or self-host the web app to process video on a server and work from your browser.

### Features

- **Video sources.** Use a YouTube VOD URL or upload a local video. For a live YouTube stream with DVR, pick a manual range or clip the last 30, 60, or 90 seconds. Add Netscape-format cookies for login-gated YouTube downloads in desktop Settings or in your own web account settings.
- **Moment detection and transcripts.** Use Auto to pick and render moments, Review to choose candidates before rendering, or Manual to mark time ranges. Choose YouTube subtitles, Auto, or Live Chat + STT, which uses chat spikes to find moments in VODs and Whisper to transcribe audio. Guide selection with a clip brief, refine it with AI Enhance, and reuse briefs from history. Set the caption language and custom hashtags per job.
- **Reframing and Clip Editor.** Choose `center_crop` (default), `face_tracking`, `blurred_fill`, `black_bars`, or Free crop to pan and zoom the output frame. Trim on the editor timeline and adjust panel framing by hand. Position custom watermarks by dragging them in the frame preview, add an outro, and check the safe zone for TikTok's collapsed caption.
- **Hooks and covers.** Choose a hook template and edit each clip's hook text before rendering. Entrance and exit motion animate the headline and its accent rule where the template has one. For supported publishing targets, the cover defaults to the frame at 450 ms when the hook has an entrance animation.
- **Publishing and integrations.** Publish to YouTube and Instagram or send a draft to TikTok. Desktop signs in once to the web API address saved in Settings, syncs clips on first publish or schedule with chunked uploads, and shows publication status on clip cards. Set or change the password in web Settings, including after signing up with Google. Save reusable workspace templates. Create a per-user API token to connect a generic MCP client or the Telegram bot to the web API at `/api/mcp`.

### Install with an AI assistant

Paste this prompt into an AI assistant. The manual steps are below.

```text
Help me install DartClip from https://github.com/renarchitec/clip-generator. Ask whether I want macOS desktop, Windows x64 desktop, or self-hosted web. Check my OS, CPU architecture, shell, and which prerequisites are installed.

For desktop, find the newest desktop-v* tag at https://github.com/renarchitec/clip-generator/releases (for example desktop-v0.1.18). Clone that tag into a new folder. Check the commands below against the tagged files, including apps/desktop-tauri/build-macos.sh on macOS. Use the platform's local bundle command and show me where it puts the app or installer.

For self-hosting, ask for the intended web URL. Check the root .env.example and the API, web, and worker-rust Dockerfiles on main. Use the Rust worker image or build worker-rust/Dockerfile from the repo root. Set up private PostgreSQL and Redis services and a persistent clips volume shared by the API and worker. Tell me which settings to fill in locally and keep credentials out of chat.

Show commands with their working directories. Ask before using administrator privileges or exposing services publicly. Keep OS protections enabled. After setup, help me render and play one short clip using a video I choose.
```

### Build Desktop from source

Pick the newest `desktop-v*` tag. The commands use `desktop-v0.1.18`. [GitHub Releases](https://github.com/renarchitec/clip-generator/releases)

Install Git, Node.js 22, pnpm 10.8.0, and stable Rust. On macOS, install Xcode Command Line Tools with `xcode-select --install`. On Windows x64, use the Rust MSVC toolchain, Visual Studio Build Tools with **Desktop development with C++** and a Windows SDK, and Microsoft Edge WebView2 Runtime.

```sh
git clone --branch desktop-v0.1.18 --depth 1 https://github.com/renarchitec/clip-generator.git
cd clip-generator
pnpm install --frozen-lockfile
pnpm --filter web build:desktop
```

**macOS.** Use the Tauri build from the [macOS build script](apps/desktop-tauri/build-macos.sh) with updater artifacts disabled for a local build.

```sh
cd apps/desktop-tauri/src-tauri
pnpm dlx @tauri-apps/cli@2 build --bundles app,dmg --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

Copy `DartClip.app` from the printed `bundle/macos` path to Applications.

**Windows x64 (PowerShell).** From the repository root, build the NSIS installer and run the resulting `*-setup.exe` from the printed `bundle/nsis` path.

```powershell
cd apps/desktop-tauri/src-tauri
pnpm dlx @tauri-apps/cli@2 build --bundles nsis --no-sign
```

DartClip downloads FFmpeg and yt-dlp on first launch. Configure your model and transcription providers in desktop Settings for the workflows that use them.

### Self-host the web app

1. Set up Docker with PostgreSQL and Redis on a private network and give both data volumes. Clone `main` and build the web and API images from the repository root.

   ```sh
   git clone --branch main --depth 1 https://github.com/renarchitec/clip-generator.git
   cd clip-generator
   docker build -f apps/web/Dockerfile -t dartclip-web .
   docker build -f apps/api/Dockerfile -t dartclip-api .
   docker pull ghcr.io/renarchitec/dartclip-worker-rust:latest
   ```

   To build the worker from the same checkout, run `docker build -f worker-rust/Dockerfile -t dartclip-worker-rust .`.
2. Use the [environment template](.env.example) to configure each service. Set `DATABASE_URL` on the API and the same `REDIS_URL` on the API and worker using internal service addresses. Mount the same writable clips volume at `CLIPS_DIR` in both containers (default `/data/clips`). If using a bind mount, grant the Rust worker's UID/GID `10001:10001` write access.
3. Set the API's `PUBLIC_WEB_URL` to the browser-facing URL. Point the web container at the API's internal origin, such as `http://dartclip-api:3000`, using the upstream setting in the [web app README](apps/web/README.md). Expose the web service over HTTPS. Its server proxies `/api/*` to the API.
4. Set the worker's `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` for model-backed workflows, and the `STT_*` settings in the template for your transcription provider. For social publishing or per-user YouTube cookies, set `SOCIAL_TOKEN_KEY` on the API. Give the Rust worker the same key to decrypt per-user cookies.
5. Start one API, web, and Rust worker container using your Docker deployment setup. The API applies migrations on startup. Register the first account to become admin, then submit a short video, render a clip, and download it to check the shared volume.

### Repository and local development

| Path | Contents |
| --- | --- |
| `apps/api` | NestJS API, Prisma and PostgreSQL, and BullMQ queues |
| `apps/web` | TanStack Start web app and the desktop frontend |
| `apps/desktop-tauri` | Tauri shell for macOS and Windows |
| `apps/telegram-bot` | grammY bot that uses the DartClip MCP server |
| `packages/shared` | Shared TypeScript job and clip contracts |
| `rust/` | Media engine, face tracking, local Axum API, and worker binary |
| `worker-rust/` | BullMQ bridge and Rust worker container |
| `worker/` | Legacy Python worker and fonts shared by the Rust image |
| `apps/landing` | Public landing page |

For API and web development, start PostgreSQL and Redis locally. Use Node.js 22 and pnpm 10.8.0. From the root of a fresh checkout, install dependencies and create the local API configuration.

```sh
pnpm install --frozen-lockfile
cp .env.example apps/api/.env
```

In `apps/api/.env`, set `DATABASE_URL`, `REDIS_URL`, an absolute writable `CLIPS_DIR`, `PORT=3001`, and `PUBLIC_WEB_URL=http://localhost:3000`. Then run the API and web app in separate terminals from the repository root.

```sh
pnpm --filter api exec prisma migrate deploy
pnpm --filter api prisma:generate
pnpm --filter api dev
```

```sh
API_INTERNAL_URL=http://localhost:3001 pnpm --filter web dev
```

Open `http://localhost:3000`. For rendering, run the Rust worker with access to the same Redis and clips directory. To check the Rust workspace locally with stable Rust, run `cargo check --workspace --manifest-path rust/Cargo.toml`.

## Bahasa Indonesia

DartClip mengubah video panjang menjadi klip pendek bertakarir untuk feed vertikal. Gunakan aplikasi desktop macOS atau Windows untuk memproses video di komputer sendiri, atau jalankan aplikasi web di server sendiri dan akses lewat browser.

### Fitur

- **Sumber video.** Gunakan URL VOD YouTube atau unggah video lokal. Untuk siaran YouTube yang masih live dan memiliki DVR, pilih rentang manual atau potong 30, 60, atau 90 detik terakhir. Tambahkan cookie berformat Netscape untuk unduhan YouTube yang memerlukan login di Pengaturan desktop atau di pengaturan akun web masing-masing.
- **Deteksi momen dan transkrip.** Pakai Otomatis untuk memilih dan merender momen, Tinjau Momen untuk memilih kandidat sebelum render, atau Manual untuk menandai rentang waktu. Pilih subtitle YouTube, Otomatis, atau Live Chat + STT, yang mencari lonjakan chat di VOD dan memakai Whisper untuk mentranskripsi audio. Arahkan pemilihan momen lewat brief klip, rapikan dengan tombol Perjelas yang memakai AI, dan gunakan kembali brief dari riwayat. Atur bahasa takarir dan tagar kustom per job.
- **Pembingkaian dan Editor Klip.** Pilih `center_crop` (bawaan), `face_tracking`, `blurred_fill`, `black_bars`, atau Potong bebas (Free crop) untuk menggeser dan memperbesar bingkai. Pangkas durasi di timeline editor dan atur bingkai panel secara manual. Seret watermark kustom di pratinjau frame, tambahkan outro, dan periksa zona aman untuk tampilan caption TikTok yang ringkas.
- **Hook dan sampul.** Pilih template hook dan edit teks hook tiap klip sebelum render. Animasi masuk dan keluar menggerakkan judul dan garis aksen pada template yang memilikinya. Untuk tujuan publikasi yang mendukung sampul, frame pada 450 ms menjadi pilihan bawaan saat animasi masuk hook aktif.
- **Publikasi dan integrasi.** Publikasikan ke YouTube dan Instagram atau kirim draf ke TikTok. Masuk sekali ke API web yang alamatnya tersimpan di Pengaturan desktop. Desktop menyinkronkan klip saat pertama kali dipublikasikan atau dijadwalkan dengan unggahan per bagian dan menampilkan status publikasi di kartu klip. Buat atau ubah kata sandi di Pengaturan web, termasuk setelah mendaftar lewat Google. Simpan template workspace untuk dipakai lagi. Buat token API per pengguna untuk menghubungkan klien MCP umum atau bot Telegram ke API web di `/api/mcp`.

### Instalasi dengan bantuan AI

Salin prompt ini ke asisten AI. Langkah manual ada di bawah.

```text
Bantu saya memasang DartClip dari https://github.com/renarchitec/clip-generator. Tanyakan apakah saya ingin desktop macOS, desktop Windows x64, atau web di server sendiri. Periksa OS, arsitektur prosesor, shell, dan prasyarat yang sudah terpasang.

Untuk desktop, cari tag desktop-v* terbaru di https://github.com/renarchitec/clip-generator/releases (contohnya desktop-v0.1.18). Clone tag itu ke folder baru. Cocokkan perintah di bawah dengan file pada tag tersebut, termasuk apps/desktop-tauri/build-macos.sh untuk macOS. Pakai perintah build lokal sesuai platform dan tunjukkan lokasi aplikasi atau installer.

Untuk self-host, tanyakan URL web yang akan dipakai. Periksa .env.example di root serta Dockerfile API, web, dan worker-rust pada branch main. Pakai image worker Rust atau build worker-rust/Dockerfile dari root repo. Siapkan PostgreSQL dan Redis di jaringan privat serta volume klip persisten yang dipakai bersama oleh API dan worker. Jelaskan pengaturan yang perlu saya isi secara lokal dan jaga agar kredensial tidak masuk ke chat.

Sertakan folder kerja untuk tiap perintah. Minta persetujuan sebelum memakai hak administrator atau membuka layanan ke publik. Biarkan proteksi OS tetap aktif. Setelah instalasi, bantu saya merender dan memutar satu klip pendek dari video pilihan saya.
```

### Build Desktop dari kode sumber

Pilih tag `desktop-v*` terbaru. Contoh perintah ini memakai `desktop-v0.1.18`. [GitHub Releases](https://github.com/renarchitec/clip-generator/releases)

Siapkan Git, Node.js 22, pnpm 10.8.0, dan Rust stable. Di macOS, pasang Xcode Command Line Tools dengan `xcode-select --install`. Di Windows x64, pakai toolchain Rust MSVC, Visual Studio Build Tools dengan **Desktop development with C++** dan Windows SDK, serta Microsoft Edge WebView2 Runtime.

```sh
git clone --branch desktop-v0.1.18 --depth 1 https://github.com/renarchitec/clip-generator.git
cd clip-generator
pnpm install --frozen-lockfile
pnpm --filter web build:desktop
```

**macOS.** Jalankan langkah build Tauri dari [skrip build macOS](apps/desktop-tauri/build-macos.sh) dengan artefak updater dinonaktifkan untuk build lokal.

```sh
cd apps/desktop-tauri/src-tauri
pnpm dlx @tauri-apps/cli@2 build --bundles app,dmg --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

Salin `DartClip.app` dari lokasi `bundle/macos` yang ditampilkan ke Applications.

**Windows x64 (PowerShell).** Dari root repo, build installer NSIS, lalu jalankan `*-setup.exe` dari lokasi `bundle/nsis` yang ditampilkan.

```powershell
cd apps/desktop-tauri/src-tauri
pnpm dlx @tauri-apps/cli@2 build --bundles nsis --no-sign
```

DartClip mengunduh FFmpeg dan yt-dlp saat pertama dibuka. Atur penyedia model dan transkripsi di Pengaturan desktop untuk alur kerja yang memakainya.

### Self-host aplikasi web

1. Siapkan Docker dengan PostgreSQL dan Redis di jaringan privat serta volume data untuk keduanya. Clone branch `main` dan build image web dan API dari root repo.

   ```sh
   git clone --branch main --depth 1 https://github.com/renarchitec/clip-generator.git
   cd clip-generator
   docker build -f apps/web/Dockerfile -t dartclip-web .
   docker build -f apps/api/Dockerfile -t dartclip-api .
   docker pull ghcr.io/renarchitec/dartclip-worker-rust:latest
   ```

   Untuk membuat image worker dari checkout yang sama, jalankan `docker build -f worker-rust/Dockerfile -t dartclip-worker-rust .`.
2. Gunakan [template konfigurasi](.env.example) untuk mengatur tiap layanan. Isi `DATABASE_URL` pada API dan `REDIS_URL` yang sama pada API dan worker dengan alamat layanan internal. Pasang volume klip yang bisa ditulis pada `CLIPS_DIR` di kedua container (bawaan `/data/clips`). Jika memakai bind mount, beri akses tulis ke UID/GID worker Rust `10001:10001`.
3. Isi `PUBLIC_WEB_URL` pada API dengan URL yang dibuka di browser. Arahkan container web ke alamat internal API, misalnya `http://dartclip-api:3000`, lewat pengaturan upstream di [README aplikasi web](apps/web/README.md). Sajikan aplikasi web lewat HTTPS. Server web meneruskan `/api/*` ke API.
4. Isi `LLM_BASE_URL`, `LLM_API_KEY`, dan `LLM_MODEL` pada worker untuk fitur yang memakai model, serta pengaturan `STT_*` di template untuk penyedia transkripsi. Untuk publikasi sosial atau cookie YouTube per pengguna, isi `SOCIAL_TOKEN_KEY` pada API. Berikan kunci yang sama ke worker Rust agar bisa mendekripsi cookie per pengguna.
5. Jalankan satu container API, web, dan worker Rust lewat pengaturan deployment Docker Anda. API menerapkan migrasi saat mulai. Daftarkan akun pertama untuk menjadi admin, lalu kirim satu video pendek, render satu klip, dan unduh untuk memeriksa volume bersama.

### Struktur repo dan pengembangan lokal

| Path | Isi |
| --- | --- |
| `apps/api` | API NestJS, Prisma dan PostgreSQL, serta antrean BullMQ |
| `apps/web` | Aplikasi web TanStack Start dan frontend desktop |
| `apps/desktop-tauri` | Shell Tauri untuk macOS dan Windows |
| `apps/telegram-bot` | Bot grammY yang memakai server MCP DartClip |
| `packages/shared` | Kontrak job dan klip dalam TypeScript |
| `rust/` | Mesin media, pelacakan wajah, API lokal Axum, dan biner worker |
| `worker-rust/` | Penghubung BullMQ dan container worker Rust |
| `worker/` | Worker Python lama dan font yang dipakai oleh image Rust |
| `apps/landing` | Halaman publik DartClip |

Untuk pengembangan API dan web, jalankan PostgreSQL dan Redis secara lokal. Gunakan Node.js 22 dan pnpm 10.8.0. Dari root repo yang baru di-clone, pasang dependensi dan buat konfigurasi API lokal.

```sh
pnpm install --frozen-lockfile
cp .env.example apps/api/.env
```

Di `apps/api/.env`, isi `DATABASE_URL`, `REDIS_URL`, path absolut `CLIPS_DIR` yang bisa ditulis, `PORT=3001`, dan `PUBLIC_WEB_URL=http://localhost:3000`. Jalankan API dan web di terminal terpisah dari root repo.

```sh
pnpm --filter api exec prisma migrate deploy
pnpm --filter api prisma:generate
pnpm --filter api dev
```

```sh
API_INTERNAL_URL=http://localhost:3001 pnpm --filter web dev
```

Buka `http://localhost:3000`. Untuk merender, jalankan worker Rust dengan akses ke Redis dan direktori klip yang sama. Untuk memeriksa workspace Rust secara lokal dengan Rust stable, jalankan `cargo check --workspace --manifest-path rust/Cargo.toml`.
