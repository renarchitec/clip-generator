<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.png">
    <img src="docs/assets/banner-light.png" alt="DartClip" width="100%" />
  </picture>
</p>
<div align="center">

### Ubah Video Panjang Jadi Klip Pendek · Web & Desktop Lokal

[English](README.md) · **Bahasa Indonesia**

---

[Instalasi](#instalasi) · [Fitur](#fitur) · [Self-Hosting](#self-hosting) · [MCP & Bot](#agen-ai-mcp--bot-telegram) · [Pengembangan](#pengembangan--pengujian) · [FAQ](#faq)

[![Rust](https://img.shields.io/badge/Rust-mesin%20media-000000?style=flat-square&logo=rust)](rust/Cargo.toml) [![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8D8?style=flat-square&logo=tauri)](apps/desktop-tauri/src-tauri/Cargo.toml) [![TanStack Start](https://img.shields.io/badge/TanStack-Start-FF4154?style=flat-square)](apps/web/package.json) [![NestJS](https://img.shields.io/badge/NestJS-API-E0234E?style=flat-square&logo=nestjs)](apps/api/package.json) [![FFmpeg](https://img.shields.io/badge/FFmpeg-instalasi%20otomatis-007808?style=flat-square&logo=ffmpeg)](#desktop-app) [![Rilis desktop](https://img.shields.io/github/v/release/renarchitec/clip-generator?style=flat-square&label=desktop)](https://github.com/renarchitec/clip-generator/releases/latest) [![Lisensi MIT](https://img.shields.io/badge/lisensi-MIT-blue?style=flat-square)](LICENSE)

</div>

---

**DartClip** adalah aplikasi sumber terbuka untuk memotong video dari VOD YouTube dan siaran langsung dengan DVR, TikTok, Instagram, atau berkas lokal. Buat klip `9:16`, `1:1`, dan `16:9` dengan takarir karaoke per kata, overlay hook, pelacakan wajah YuNet ONNX, dan tata letak Split Screen. Publikasikan langsung ke YouTube, Instagram, dan TikTok lewat aplikasi web. Jalankan DartClip secara lokal di macOS atau Windows dengan Rust dan SQLite bawaan tanpa perlu menyiapkan basis data, atau jalankan TanStack Start, NestJS, dan worker Rust di server sendiri.

<p align="center">
  <img src="docs/assets/screenshots/dartclip-workspace.png" alt="Ruang kerja DartClip dengan Tinjau Momen, pratinjau bingkai vertikal dan hook, serta alat dan pengaturan" width="100%" />
</p>

<details>
<summary><strong>Klik di sini untuk melihat pratinjau lainnya</strong></summary>

### Editor Klip

Pangkas atau bagi klip di timeline sambil melihat bingkai, hook, dan takarirnya.

<p align="center">
  <img src="docs/assets/screenshots/dartclip-editor.png" alt="Editor Klip dengan pratinjau vertikal, takarir per kata, timeline, dan pengaturan Hook dan Teks" width="100%" />
</p>

### Pustaka Klip & Ruang Kerja

Cari klip, pindah ruang kerja, dan cek status publikasi dari galeri.

<p align="center">
  <img src="docs/assets/screenshots/dartclip-clips.png" alt="Galeri klip dengan pemilih ruang kerja, pencarian, skor viral, dan penanda platform" width="100%" />
</p>

### Publikasi ke Beberapa Platform

Pilih akun yang terhubung, siapkan caption, lalu publikasikan sekarang atau jadwalkan.

<p align="center">
  <img src="docs/assets/screenshots/dartclip-publish.png" alt="Dialog publikasi dengan akun YouTube, Instagram, dan TikTok, tujuan caption, serta penjadwalan" width="100%" />
</p>

</details>

## Instalasi

<a name="desktop-app"></a>

### Aplikasi Desktop (Disarankan)

Unduh installer yang sesuai dengan perangkat Anda dari [GitHub Releases](https://github.com/renarchitec/clip-generator/releases/latest).

| Sistem | Installer |
| --- | --- |
| macOS (Apple Silicon) | `DartClip_<version>_aarch64.dmg` |
| macOS (Intel) | `DartClip_<version>_x64.dmg` |
| Windows (64-bit) | `DartClip_<version>_x64-setup.exe` |

Saat pertama dibuka, DartClip mengunduh FFmpeg dan yt-dlp ke `~/DartClip/bin` (`%USERPROFILE%\DartClip\bin` di Windows). Atur `DARTCLIP_DATA_DIR` untuk mengganti direktori data. Updater bawaan memeriksa `latest.json` dari rilis dan memverifikasi tanda tangan pembaruan.

Jika sistem operasi menampilkan peringatan karena installer beta belum ditandatangani, pastikan Anda mengunduhnya dari rilis resmi sebelum mengikuti langkah berikut.

| Peringatan | Cara mengatasinya |
| --- | --- |
| Gatekeeper di macOS | Pindahkan DartClip ke Applications, coba buka, lalu pilih **System Settings > Privacy & Security > Open Anyway**. Anda juga bisa menjalankan `xattr -cr /Applications/DartClip.app` dari Terminal. |
| SmartScreen di Windows | Pilih **More info > Run anyway**. |

### Build Desktop dari Kode Sumber

Clone repositori dan checkout tag rilis `desktop-v*`. Pasang Node.js 22, `pnpm@10.8.0`, dan Rust versi stabil. Di macOS, pasang Xcode Command Line Tools dengan `xcode-select --install`. Di Windows, gunakan toolchain Rust MSVC, Visual Studio Build Tools dengan **Desktop development with C++** dan Windows SDK, serta Microsoft Edge WebView2 Runtime.

Dari direktori utama repositori, pasang dependensi dan build frontend.

```sh
pnpm install --frozen-lockfile
pnpm --filter web build:desktop
```

**macOS.** Build aplikasi dan DMG dengan artefak updater dinonaktifkan. Salin `DartClip.app` dari lokasi `bundle/macos` yang ditampilkan ke Applications.

```sh
cd apps/desktop-tauri/src-tauri
pnpm dlx @tauri-apps/cli@2 build --bundles app,dmg --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

**Windows x64 (PowerShell).** Dari direktori utama repositori, build installer NSIS dan jalankan `*-setup.exe` dari lokasi `bundle/nsis` yang ditampilkan.

```powershell
cd apps/desktop-tauri/src-tauri
pnpm dlx @tauri-apps/cli@2 build --bundles nsis --no-sign
```

## Self-Hosting

Jalankan PostgreSQL, Redis, `apps/api`, `apps/web`, dan worker Rust di jaringan privat. Pasang volume persisten yang sama pada `CLIPS_DIR` di container API dan worker. Berikan izin tulis kepada UID/GID worker `10001:10001`. Tambahkan `apps/telegram-bot` jika ingin mengakses DartClip dari Telegram.

Repositori menyediakan Dockerfile. Siapkan konfigurasi deployment sendiri karena repositori tidak menyertakan `docker-compose.yml`. Build atau unduh image dari direktori utama repositori.

```sh
docker build -f apps/web/Dockerfile -t dartclip-web .
docker build -f apps/api/Dockerfile -t dartclip-api .
docker pull ghcr.io/renarchitec/dartclip-worker-rust:latest
```

Untuk membuat image worker dari checkout yang sama atau menambahkan bot, gunakan Dockerfile masing-masing.

```sh
docker build -f worker-rust/Dockerfile -t dartclip-worker-rust .
docker build -f apps/telegram-bot/Dockerfile -t dartclip-telegram-bot .
```

Gunakan [template konfigurasi](.env.example) untuk mengatur tiap layanan.

| Layanan atau fitur | Variabel | Kegunaan |
| --- | --- | --- |
| API dan worker | `DATABASE_URL` (API), `REDIS_URL`, `CLIPS_DIR`, `PORT` (API) | Gunakan alamat privat PostgreSQL dan Redis. Arahkan kedua layanan ke Redis dan volume klip yang sama. Path klip bawaannya `/data/clips`. |
| Web | `API_INTERNAL_URL`, `PORT` | Arahkan server web ke alamat privat API, misalnya `http://dartclip-api:3000`. Server web meneruskan `/api/*`. |
| Pendaftaran dan login | `ALLOW_REGISTRATION`, `REGISTRATION_DEFAULT_ROLE`, `GOOGLE_AUTH_CLIENT_ID`, `GOOGLE_AUTH_CLIENT_SECRET` | Atur pendaftaran dan opsi masuk dengan Google. |
| Publikasi dan cookie | `PUBLIC_WEB_URL`, `SOCIAL_TOKEN_KEY` | Isi alamat publik dan kunci enkripsi pada API. Berikan kunci yang sama ke worker untuk cookie YouTube. |
| OAuth media sosial | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INSTAGRAM_CLIENT_ID`, `INSTAGRAM_CLIENT_SECRET`, `INSTAGRAM_CONFIG_ID`, `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | Atur kredensial bawaan server untuk YouTube, Instagram, dan TikTok. Pengguna juga bisa mengatur kredensial aplikasi sendiri di Pengaturan web. |
| Penyedia model dan media | `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `STT_*`, `IMAGE_GEN_*`, `SEARXNG_BASE_URL`, `SERPER_API_KEY`, `YTDLP_COOKIES_FILE` | Atur LLM dan transkripsi sesuai kebutuhan. Siapkan penyedia pembuatan atau pencarian gambar, atau berkas cookie global untuk worker, jika diperlukan. |
| Bot Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS`, `DARTCLIP_MCP_URL`, `DARTCLIP_API_TOKEN`, `BOT_LANGUAGE`, `LLM_*` | Atur akses bot, endpoint, bahasa, dan model untuk permintaan teks bebas. |

Setelah PostgreSQL dan Redis berjalan, mulai API, aplikasi web, dan worker. API menerapkan migrasi basis data saat mulai. Daftarkan pengguna pertama di aplikasi web, lalu render dan unduh klip pendek untuk memeriksa volume bersama.

## Fitur

| Fitur | Persyaratan | Kegunaan |
| --- | --- | --- |
| Sumber Video & DVR | FFmpeg dan yt-dlp. Cookie untuk video YouTube yang memerlukan login. | Impor VOD atau siaran YouTube dengan DVR, video TikTok atau Instagram, atau MP4, MOV, dan WebM lokal. Untuk DVR, pilih rentang manual hingga 30 menit atau ambil 30, 60, atau 90 detik terakhir. |
| Mode Klip & Pemilihan Momen | LLM untuk mode Otomatis dan Tinjau Momen. | Mode Otomatis memilih dan merender momen, Tinjau Momen menampilkan kandidat beserta skornya untuk dipilih, dan Manual memakai rentang waktu yang Anda tentukan. Arahkan pilihan momen lewat brief dan tujuan klip, seperti jangkauan, komentar, bagikan dan simpan, atau pengikut. |
| Transkrip & STT | Subtitle YouTube atau endpoint Whisper STT. | Pakai subtitle sumber, transkripsikan audio, atau gabungkan lonjakan chat replay VOD YouTube dengan STT. Cap waktu per kata menyinkronkan sorotan karaoke. |
| Pembingkaian & Split Screen | Mesin media lokal atau worker Rust di server. | Render `9:16`, `1:1`, atau `16:9` dengan crop tengah, pelacakan wajah, isian blur, bilah hitam, atau crop bebas. Tata letak vertikal mencakup dua pembicara, Streamer/Facecam, dan Split Screen dengan B-roll atau tiga panel. |
| Editor Klip & Overlay | Mesin media lokal atau worker Rust di server. | Pangkas klip di timeline, atur bingkai panel, dan cek pratinjau hook animasi, takarir karaoke, serta zona aman TikTok. Tambahkan watermark dan outro, lalu timpa klip atau simpan salinan. |
| Ruang Kerja & Pustaka Klip | Ruang kerja DartClip. | Pakai ulang template ruang kerja, cari dan filter klip, pindahkan atau hapus beberapa klip sekaligus, serta pantau progres job dan status publikasi. |
| Publikasi & Sinkronisasi Desktop | API web dan akun sosial yang terhubung. LLM untuk pembuatan caption. | Publikasikan atau jadwalkan klip ke YouTube, Instagram, dan TikTok, termasuk draf kotak masuk TikTok. Desktop mengunggah klip secara bertahap saat klip pertama kali dipublikasikan atau dijadwalkan. |
| Aplikasi Desktop Lokal | macOS atau Windows. Internet untuk unduhan alat saat pertama dibuka. | Render di komputer sendiri dengan API Rust yang berjalan di loopback, SQLite bawaan, dan penyimpanan rahasia dari sistem operasi. |
| Antarmuka & Bahasa | Desktop atau web. | Pilih Bahasa Indonesia atau Inggris dan tema terang, gelap, atau sistem. Ruang kerja web juga bisa diakses dari perangkat seluler. |

Pemotongan manual, pengeditan, dan pembingkaian tidak perlu kunci LLM. Mode Otomatis, Tinjau Momen, dan pembuatan caption untuk unggahan memakai LLM yang kompatibel dengan OpenAI. Untuk takarir di video, gunakan subtitle sumber jika tersedia atau siapkan endpoint Whisper STT untuk transkripsi.

## Agen AI (MCP) & Bot Telegram

API web menyediakan Streamable HTTP tanpa sesi di `POST /api/mcp`. Buat token API pribadi lewat **Pengaturan > Token API** (maksimal 20 token aktif per pengguna). Kirim token `dc_...` sebagai kredensial Bearer. Ganti domain dan token di konfigurasi klien berikut.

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
<summary><strong>16 alat MCP</strong></summary>

| Alur kerja | Alat |
| --- | --- |
| Akun dan template | `list_social_accounts`, `list_templates` |
| Job | `create_job`, `list_jobs`, `get_job`, `cancel_job`, `retry_job` |
| Klip | `list_clips`, `get_clip`, `regenerate_caption` |
| Publikasi | `publish_clip`, `schedule_job_publish`, `list_publications`, `cancel_publication`, `retry_publication`, `refresh_metrics` |

</details>

### Bot Telegram

`apps/telegram-bot` adalah klien grammY yang mengakses `/api/mcp` dengan `DARTCLIP_API_TOKEN`. Atur `TELEGRAM_ALLOWED_USER_IDS` untuk membatasi akses. Gunakan `/clip`, `/templates`, `/jobs`, `/clips`, `/accounts`, atau `/cancel`. Anda juga bisa mengatur LLM agar bot dapat memanggil alat dari pesan teks bebas. Sebelum menjalankan permintaan teks untuk menerbitkan, menjadwalkan, membatalkan job atau publikasi, atau mencoba ulang publikasi, bot meminta konfirmasi lewat tombol. Klip yang sudah jadi dilengkapi tombol **Publish**, **Caption**, dan **Jadwalkan**.

## Pengembangan & Pengujian

```text
apps/
├── api/                   API NestJS, Prisma, BullMQ, dan MCP
├── web/                   Aplikasi web TanStack Start dan frontend desktop
├── desktop-tauri/         Shell desktop Tauri v2
├── telegram-bot/          Klien grammY untuk MCP DartClip
└── landing/               Halaman publik DartClip
packages/shared/           Kontrak TypeScript bersama
rust/crates/
├── dartclip-core/         Pipeline media, LLM, dan STT
├── dartclip-face/         Pelacakan wajah YuNet ONNX
├── dartclip-local-api/    API desktop Axum dan SQLite
└── dartclip-worker/       Biner worker Rust
worker-rust/               Worker server aktif dan penghubung BullMQ
worker/                    Worker Python lama dan font OFL bawaan
```

Image worker Rust menggunakan [font OFL](worker/fonts/OFL.txt) dari `worker/fonts/`. Untuk pengembangan API dan web lokal, jalankan PostgreSQL dan Redis. Gunakan Node.js 22 dan `pnpm@10.8.0`.

```sh
pnpm install --frozen-lockfile
cp .env.example apps/api/.env
```

Di `apps/api/.env`, isi `DATABASE_URL`, `REDIS_URL`, path absolut yang bisa ditulis untuk `CLIPS_DIR`, `PORT=3001`, dan `PUBLIC_WEB_URL=http://localhost:3000`. Siapkan basis data dan jalankan API dari direktori utama repositori.

```sh
pnpm --filter api exec prisma migrate deploy
pnpm --filter api prisma:generate
pnpm --filter api dev
```

Jalankan web di terminal terpisah dan buka [http://localhost:3000](http://localhost:3000). Untuk merender secara lokal, jalankan [worker Rust](worker-rust/README.md) dengan Redis dan direktori klip yang sama.

```sh
API_INTERNAL_URL=http://localhost:3001 pnpm --filter web dev
```

Jalankan pemeriksaan dari direktori utama repositori.

```sh
cargo check --workspace --manifest-path rust/Cargo.toml
pnpm lint
pnpm test
pnpm build
```

## Produksi & Keamanan

- Pengguna pertama menjadi admin. Pendaftaran berikutnya ditutup kecuali `ALLOW_REGISTRATION=true`.
- API menggunakan `scrypt` untuk membuat hash kata sandi. API menyimpan hash SHA-256 untuk token sesi dan token API `dc_`. Cookie sesi bersifat HttpOnly.
- Gunakan `SOCIAL_TOKEN_KEY` 32 byte yang sama di API dan `worker-rust`. API mengenkripsi kredensial sosial dan cookie YouTube per pengguna. Worker memakai kunci itu untuk mendekripsi cookie.
- Jalankan worker sebagai pengguna non-root bawaan dengan UID/GID `10001:10001` dan beri akses tulis ke volume klip. Buka hanya `apps/web` ke publik melalui HTTPS.
- Gunakan cookie Anda sendiri untuk unduhan yang diizinkan dan patuhi ketentuan platform serta hak atas konten.

## FAQ

**Pilih aplikasi desktop atau server sendiri?**

Desktop menyimpan dan merender klip secara lokal tanpa PostgreSQL atau Redis. Self-hosting menjalankan pipeline di server serta menyediakan akses browser, akun web, publikasi, dan MCP.

**Perlu kunci API untuk memotong klip?**

Pemotongan manual, pengeditan, dan pembingkaian bisa dilakukan tanpa kunci API model. Siapkan LLM untuk memilih momen atau membuat caption unggahan secara otomatis dan STT jika perlu mentranskripsi audio.

**Penyedia LLM, STT, dan gambar apa saja yang didukung?**

Gunakan LLM yang kompatibel dengan OpenAI, endpoint Whisper seperti Groq atau OpenAI, serta Gemini sebagai cadangan transkripsi jika diperlukan. Pembuatan gambar mendukung endpoint yang kompatibel dengan OpenAI dan model seperti `gpt-image-1`, dengan model gambar Gemini sebagai cadangan di desktop. Pencarian gambar mendukung SearXNG, Serper, dan Wikimedia.

**Bagaimana cara publikasi dari aplikasi desktop?**

Simpan URL API web di Pengaturan, masuk sekali, lalu hubungkan akun sosial di aplikasi web. DartClip mengunggah klip per bagian saat klip pertama kali dipublikasikan atau dijadwalkan. API web menangani publikasi dan mengirim statusnya ke desktop.

**Di mana berkas dan biner desktop disimpan?**

DartClip menggunakan `~/DartClip` di macOS dan `%USERPROFILE%\DartClip` di Windows. FFmpeg dan yt-dlp tersimpan di subdirektori `bin`. Atur `DARTCLIP_DATA_DIR` untuk memakai lokasi lain.

**Bagaimana dengan cookie dan hak cipta?**

Untuk mengunduh video YouTube yang memerlukan login, impor cookie berformat Netscape milik Anda lewat Pengaturan. Jaga kerahasiaan berkas cookie dan unduh, edit, atau publikasikan hanya materi yang Anda punya izin untuk gunakan.

## Pengelola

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

Laporkan bug atau usulkan perubahan lewat [GitHub Issues](https://github.com/renarchitec/clip-generator/issues).

## Lisensi

[Lisensi MIT](LICENSE). Copyright (c) 2026 Rizky Alfiansyah (renarchitec).
