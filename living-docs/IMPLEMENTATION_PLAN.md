# Rencana implementasi & Arsitektur Sistem

## First clip guide

The shared workspace loads Driver.js and its CSS only when the guide opens. Steps resolve rendered controls at launch without submitting the form. The versioned dismissal key in browser storage includes the signed-in account ID; it does not sync between devices.

## Ringkasan arsitektur

Platform dibangun dalam monorepo yang memisahkan aplikasi API, web front-end, paket tipe bersama, dan worker pemrosesan video di latar belakang.

| Lapisan | Pilihan | Alasan |
| --- | --- | --- |
| Repo | Monorepo Turborepo + pnpm workspaces + Cargo workspace | API, Web, `@clipper/shared`, dan worker dalam satu repositori |
| API | NestJS 11 + Prisma ORM + BullMQ | Framework TypeScript terstruktur, validasi DTO via `class-validator` / `zod`, dan listener event antrean |
| Web | TanStack Start + TanStack Query + shadcn/ui + Tailwind v4 | SSR + SPA type-safe, styling atomic responsif, caching query, i18n (EN/ID), serta dark/light theme |
| Web Server | srvx production server | Server runtime produksi performan untuk TanStack Start SSR |
| Worker | Rust (`dartclip-worker`) + bridge Node.js BullMQ | Menjalankan job render, preview, frame, caption, dan brief; Split Screen dan media lokal memerlukan worker Rust |
| Desktop | Tauri 2 + `dartclip-local-api` + SQLite | Menyematkan build SPA yang sama, membuka API Rust hanya di loopback, dan menjalankan pipeline tanpa NestJS/Redis |
| Antrean | Redis di Dokploy | Broker BullMQ (`clip-jobs`, `previews`, `clip-frames`, `source-info`, `captions`, `publish`), sinyal pembatalan, dan heartbeat LLM |
| Database | PostgreSQL di Dokploy | Penyimpanan relasional pengguna, sesi, metadata job, klip, dan unggahan |
| Penyimpanan | Bind mount host `/srv/storage/clips` → `/data/clips` | Disk tambahan VPS, di-mount bersama ke API dan worker pada direktori yang sama |
| Auth | Multi-user via database (`users` + `sessions`), scrypt, opaque session token | Keamanan cookie `clipper_session` (httpOnly, 30 hari), bearer token, isolasi per akun, klaim legacy jobs otomatis |

## Struktur repo

```text
clipper/
├─ apps/
│  ├─ api/                    # NestJS API
│  │  ├─ prisma/
│  │  │  ├─ schema.prisma     # Skema database
│  │  │  └─ migrations/       # Riwayat migrasi SQL Prisma
│  │  ├─ docker-entrypoint.sh # Menjalankan prisma migrate deploy sebelum boot
│  │  ├─ Dockerfile
│  │  └─ src/
│  │     ├─ auth/             # scrypt hash, sessions DB, auth guard (sesi + token API `dc_`), cookie
│  │     ├─ api-tokens/       # CRUD token API pribadi (GET/POST/DELETE /api/api-tokens)
│  │     ├─ mcp/              # server MCP Streamable HTTP stateless (POST /api/mcp) + definisi tool
│  │     ├─ jobs/             # CRUD job, cancel, retry, DTO, snapshot, SSE stream
│  │     ├─ previews/         # transkrip, kandidat LLM, dan storyboard B-roll
│  │     ├─ frames/           # pratinjau frame render
│  │     ├─ media/            # pustaka unggahan dan resolusi sumber milik pengguna
│  │     ├─ clips/            # stream Range, download, delete clip fisik + DB
│  │     ├─ social/           # akun sosial, OAuth YouTube, enkripsi token, fondasi publikasi
│  │     ├─ publish/          # publikasi sosial: endpoint, penjadwalan, antrean `publish`, uploader
│  │     ├─ system/           # status LLM worker dari Redis (GET /api/system/llm-status)
│  │     ├─ queue/            # BullMQ producer, listener QueueEvents, Redis
│  │     └─ config/           # validasi env (Zod)
│  └─ web/                    # TanStack Start + Vite
│     ├─ Dockerfile
│     └─ src/
│        ├─ routes/           # login, register, dashboard (/), job index (/jobs/), job detail (/jobs/$jobId), clips (/clips), settings (/settings: akun sosial terhubung, pustaka watermark, outro, dan gambar media via `components/media-library-manager.tsx`; unggah/hapus massal memakai `lib/media-bulk.ts` (rencana kuota + pool konkurensi) di atas `uploadMedia`/`deleteMedia` yang sudah ada; bagian API tokens via `components/api-tokens.tsx`: query `["api-tokens"]`, form create TanStack Form, dialog token sekali tampil, revoke AlertDialog, URL endpoint MCP dari `apiUrl("/mcp")`), reverse proxy (/api/$)
│        ├─ components/       # UI components (shadcn/ui), login-form, llm-status, chrome
│        └─ lib/              # auth helper, i18n (EN/ID), theme (dark/light/system), api client, formatting helpers
│  ├─ telegram-bot/           # Bot Telegram grammY (long polling) → klien MCP ke /api/mcp
│  │  ├─ Dockerfile
│  │  └─ src/                 # index (boot/shutdown), bot (perintah, tombol, alur publish), agent (loop LLM + guard),
│  │                          # mcp (klien Streamable HTTP), jobs (polling + kirim klip), flows/interactions (logika murni), config (zod)
│  └─ desktop-tauri/          # Shell Tauri 2, bridge native, bundling, updater
├─ packages/shared/src/index.ts # Kontrak TypeScript API, Web, dan payload worker
├─ rust/crates/
│  ├─ dartclip-core/src/      # models.rs, pipeline.rs, split_screen.rs, llm.rs, stt.rs, subtitles.rs
│  ├─ dartclip-face/          # deteksi wajah (YuNet)
│  ├─ dartclip-local-api/     # API loopback desktop, SQLite, media/template/job/editor routes
│  └─ dartclip-worker/        # CLI pemrosesan, input JSON / output JSONL
├─ worker-rust/               # Dockerfile dan bridge.mjs (BullMQ → CLI Rust)
├─ worker/                    # Worker Python; tidak mengimplementasikan Split Screen/media lokal
├─ pnpm-workspace.yaml
├─ turbo.json
└─ README.md
```

Tipe di `packages/shared/src/index.ts` mendefinisikan kontrak data. `rust/crates/dartclip-core/src/models.rs` mendeserialisasi payload Rust.

## Database Schema & Migrations

Database dikelola melalui Prisma ORM dengan PostgreSQL. Migrasi dijalankan secara otomatis saat container API dimulai via `docker-entrypoint.sh` (`prisma migrate deploy`).

### Daftar Riwayat Migrasi (`apps/api/prisma/migrations`)

1. `20260101000000_init`: Pembuatan tabel dasar `jobs` (enum `JobMode`: auto, manual; enum `JobStatus`: queued, running, done, failed) dan tabel `clips`.
2. `20260102000000_add_job_cancelled`: Penambahan status `cancelled` pada enum `JobStatus`.
3. `20260103000000_add_users_sessions_job_ownership`: Pembuatan tabel `users`, tabel `sessions`, serta penambahan relasi kepemilikan `userId` pada tabel `jobs`.
4. `20260104000000_add_job_description`: Penambahan kolom teks `description` pada tabel `jobs` untuk arahan brief mode otomatis.
5. `20260105000000_add_job_reframe`: Penambahan kolom `reframe` pada tabel `jobs` (default saat ini `center_crop`).
6. `20260106000000_add_job_captions`: Penambahan kolom boolean `captions` pada tabel `jobs` (default `true`).
7. `20260107000000_add_job_two_speakers`: Penambahan kolom boolean `twoSpeakers` pada tabel `jobs` (default `false`).
8. `20260110000000_add_job_aspect_ratio`: Penambahan kolom string `aspectRatio` pada tabel `jobs` (default `'9:16'`; nilai sah: `9:16` / `1:1` / `16:9`, divalidasi `@IsIn(ASPECT_RATIOS)` di DTO, parse toleran di worker: tidak dikenal/hilang -> `9:16`).
9. `20260111000000_add_job_max_source_sec`: Penambahan kolom `maxSourceSec` `INTEGER` nullable pada tabel `jobs` (batas pemindaian sumber 60–36000 detik; NULL = durasi penuh; divalidasi `@IsInt @Min(60) @Max(36000)` di DTO, parse toleran di worker: invalid/di luar rentang -> `None`).
10. `20260120000000_add_job_facecam`: Penambahan kolom boolean `facecam` pada tabel `jobs` (default `false`; API menormalkan ke `false` bila `aspectRatio` bukan `9:16` atau `twoSpeakers` aktif).
11. `20260122000000_add_social_publishing`: Penambahan `caption` dan `hashtags` pada `clips`, enum `SocialPlatform`/`PublicationStatus`, tabel `social_accounts` untuk token terenkripsi per pengguna, serta tabel `publications` sebagai fondasi status unggah Fase 2.
12. `20260123000000_publication_youtube_fields`: Penambahan `title` (default `''`), `madeForKids` (default `false`), `progress` (persen unggah, default 0), dan `publishedAt` pada `publications`, serta indeks `status` untuk pemulihan saat boot.
13. `20260124000000_caption_language`: Penambahan kolom `captionLanguage` `TEXT NOT NULL DEFAULT 'auto'` pada `jobs` (nilai sah `auto` / `id` / `en`, divalidasi `@IsIn(CAPTION_LANGUAGES)` di DTO, parse toleran di worker: tidak dikenal/hilang -> `auto`) dan kolom `transcript` `TEXT` nullable pada `clips` (cuplikan transkrip klip ≤ 2.000 karakter untuk regenerasi caption; NULL untuk klip lama).
14. `20260130000000_custom_hashtags`: Penambahan kolom `customHashtags` `TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]` pada `jobs` (hashtag kustom per job, maks 15 tag × 50 karakter; bila tidak kosong di-inject ke `clip.hashtags` dan LLM tidak membuat hashtag otomatis).

15. `20260203000000_hook_banner_viral_score`: Kolom `jobs.hookBanner` (`BOOLEAN NOT NULL DEFAULT false`), `jobs.normalizeAudio` (`BOOLEAN NOT NULL DEFAULT true`), `clips.viralScore` (`INTEGER` nullable), dan `clips.hookText` (`TEXT` nullable).

16. `20261128000000_split_screen_media`: Kolom JSONB nullable `Job.primarySource` dan `Job.splitScreen` pada tabel `jobs`, serta model `MediaAsset` (`media_assets`) di `apps/api/prisma/schema.prisma`. Aset menyimpan `id`, `userId` (FK cascade), `name`, `filePath` relatif, `mimeType`, `durationSec`, `width`, `height`, `sizeBytes`, `createdAt`; indeks `(userId, createdAt)`.

17. `20261202000000_api_tokens`: Tabel `api_tokens` (model `ApiToken`): `id`, `userId` (FK `users`, cascade), `name`, `tokenHash` (unique, SHA-256 dari token mentah), `prefix` (8 karakter pertama, mis. `dc_AbCdE`), `lastUsedAt`, `expiresAt`, `revokedAt` (semua nullable), `createdAt`; indeks `(userId, createdAt)`.

18. `20261203100000_job_live_stream`: Kolom teks nullable `jobs.liveStreamId` untuk identitas broadcast pada job YouTube Live.

19. `20261203110000_job_free_crop`: Kolom JSONB nullable `jobs.freeCrop`. SQLite desktop menyimpan JSON di `jobs.free_crop_json` dan menambahkan kolom saat membuka database lama.

20. `20261205100000_category_workspaces` menambahkan `workspaces` dengan relasi pemilik `ON DELETE CASCADE` dan indeks `(userId, updatedAt)`. Relasi `jobs.workspaceId` bernilai nullable dan memakai `ON DELETE SET NULL` serta indeks `(userId, workspaceId)`.

21. `20261205110000_clip_workspace_and_bulk` menambahkan `clips.workspaceId` dengan indeks dan FK `ON DELETE SET NULL`. Migrasi mengisi workspace klip lama dari job induknya satu kali.

### Kontrak workspace kategori

- `GET /api/workspaces` mengembalikan `WorkspaceResponse[]` urut `createdAt ASC`. Setiap baris memuat `id`, `name`, `color`, `icon`, `preset`, `jobsCount`, `createdAt`, dan `updatedAt`. `POST` menerima `name` dan opsi `color`, `icon`, `preset`, lalu mengembalikan workspace baru (201). Nama dirapikan menjadi 1–40 karakter dan batas koleksi adalah 30 workspace. Warna dan ikon mengikuti allowlist bersama di `@clipper/shared`.
- `PATCH /api/workspaces/:id` mengubah bidang yang dikirim dan mengembalikan workspace (200). `null` mengosongkan `color`, `icon`, atau `preset`. `DELETE` mengembalikan 204 dan mengosongkan FK workspace pada job dan klip yang terkait langsung. API cloud membatasi operasi pada workspace milik pengguna. ID yang tidak ditemukan atau milik akun lain menghasilkan 404.
- `WorkspacePreset` memakai `WorkspaceTemplateSettings`. API cloud memakai sanitizer dan pemeriksaan aset milik pengguna dari template. API lokal memakai sanitizer dan pustaka aset SQLite dari template desktop. Keduanya memangkas referensi watermark, outro, media, dan klip yang sudah hilang dari preset saat dimuat.
- `GET /api/jobs` memfilter menurut workspace job. `GET /api/clips` dan `GET /api/clips/recent` memfilter menurut workspace klip. Parameter `workspaceId` yang hilang atau `all` menampilkan seluruh workspace, `uncategorized` memilih FK `NULL`, dan ID memilih workspace tersebut. Status, paginasi, pencarian, dan kepemilikan klip tetap berlaku. Setiap klip dalam daftar, detail job, dan snapshot SSE memuat `workspaceId`. Daftar klip juga memuat `job.workspaceId`.
- `POST /api/jobs` menerima `workspaceId` atau `null`. `PATCH /api/jobs/:id` mempertahankan workspace job jika bidang dihilangkan, dan retry mewarisinya. `PATCH /api/jobs/:id/workspace` mewajibkan `{ workspaceId: string | null }`, memperbarui job dan seluruh klipnya dalam satu transaksi, lalu mengembalikan snapshot terbaru (200) tanpa menjalankan ulang job. Preset dipakai oleh pemanggil untuk menyusun pengaturan render. Payload worker memakai konfigurasi render yang sudah di-resolve.
- Klip baru dari progres, hasil render, dan impor mewarisi workspace job. Salinan editor mewarisi workspace klip sumber saat penyimpanan. Render yang memperbarui klip yang sudah ada mempertahankan workspace klip.
- `PATCH /api/clips/bulk-workspace` menerima `{ clipIds: string[], workspaceId: string | null }` dan mengembalikan 200 `{ updatedCount, clipIds, workspaceId }`. `workspaceId` wajib dikirim dan `null` memindahkan klip ke Uncategorized. Workspace tujuan yang tidak ada atau milik akun lain menghasilkan 404. Hanya klip aktif yang diproses.
- `POST /api/clips/bulk-delete` menerima `{ clipIds: string[] }` dan mengembalikan 200 `{ deletedCount, clipIds }`. Video dihapus terlebih dahulu, lalu baris database dihapus permanen. Penghapusan baris juga menghapus publikasi terkait di cloud atau data editor terkait di desktop. Pembersihan thumbnail dan cover dilakukan jika tersedia.
- Kedua operasi menerima 1–100 ID string yang terisi setelah trim sebelum deduplikasi. Daftar tidak valid menghasilkan 400. ID hasil mengikuti urutan kemunculan pertama, dengan ID yang tidak ditemukan atau milik pengguna lain diabaikan. API desktop mengirim snapshot SSE untuk setiap job yang klipnya berubah.

### Kontrak sumber media & Split Screen

- **`PrimaryMediaSource`**: `kind` (`url`, `upload`, `clip`), dengan `url`, `mediaId`, atau `clipId` sesuai jenis. API mengisi `filePath` relatif untuk sumber lokal, beserta label dan durasi. Untuk URL, `Job.url` tetap URL tervalidasi dan `primarySource` bernilai `null`; sumber lokal memakai `media://<id>` atau `clip://<id>` sebagai `Job.url`.
- **`MediaAssetResponse`**: `{ id, name, mimeType, durationSec, width, height, sizeBytes, createdAt }`, tanpa path disk. `createdAt` dalam ISO.
- **`SplitScreenConfig`**: `{ enabled, ratio, swap, primaryFit, secondaryFit, secondaryVolume, matchMode, clips }`. Rasio atas:bawah `50:50`, `40:60`, `60:40`; fit `cover` atau `contain_blur`; volume B-roll dinormalisasi ke `0..1` (default UI `0`); `matchMode` = `auto` atau `sequential`. Split aktif hanya untuk `9:16` tanpa Two Speakers atau Facecam (konflik → 400); nonaktif disimpan sebagai `null`. Opsional `layout: 'three_panel'` menuntut tepat dua gambar unggahan (atas, bawah) dan mengabaikan `ratio`/`swap`/`matchMode`. Field opsional khusus tiga panel: `topPct`/`bottomPct` (bilangan bulat 10–60, tengah ≥ 20), `topFit`/`bottomFit`, `topZoom`/`bottomZoom` (1–3) dan `topPanX`/`topPanY`/`bottomPanX`/`bottomPanY` (−100..100). Nilai di luar rentang ditolak DTO dan resolver (400); pada dua panel field banner dibuang. Field yang tidak dikirim berarti default (zoom 1, pan 0).
- **`SplitScreenClipSource`**: 1–10 entri dengan ID B-roll unik, sumber `url`/`upload`/`clip`, label, deskripsi opsional, dan trim `startSec`/`endSec` opsional. Jika keduanya diberikan, `endSec` harus lebih besar dari `startSec`. Untuk klip DartClip, deskripsi kosong dapat diisi dari transkrip atau caption klip.
- **`SplitScreenSegment`**: `{ atStart, atEnd, clipId, sourceStartSec?, reason? }`, dengan waktu relatif terhadap awal hasil klip; `clipId` menunjuk ID B-roll, dan `sourceStartSec` adalah offset pada sumber B-roll setelah trim. Preview mengembalikan `candidates[].splitTimeline` bila Split Screen aktif; edit dikirim lewat `ranges[].splitTimeline` pada job manual.

### API pustaka media

| Endpoint | Respons / perilaku |
| --- | --- |
| `GET /api/media` | Daftar `MediaAssetResponse[]` milik pengguna, terbaru dulu |
| `POST /api/media` | Multipart `file` (satu video) dan `name` opsional; HTTP 201 `MediaAssetResponse` |
| `GET /api/media/:id/file` | Streaming dengan MIME aset dan HTTP byte-range |
| `DELETE /api/media/:id` | HTTP 204; hapus baris aset dan coba hapus file fisik |

`apps/api/src/media/` memakai Multer `diskStorage` di `CLIPS_DIR/.tmp-uploads`. `ffprobe` (dari paket `ffmpeg` di `apps/api/Dockerfile`) memvalidasi kontainer MP4/MOV/WebM, stream video, dimensi, dan durasi. Batasnya 100 MiB (104.857.600 byte), 3.600 detik/file, dan 50 aset/pengguna; cek kuota akhir diserialkan dengan lock baris pengguna. File valid dipindah ke `CLIPS_DIR/media/<userId>/<id>.<ext>`.

`POST /api/jobs`, `POST /api/previews`, dan `POST /api/frames` memakai `MediaResolverService` untuk memvalidasi URL HTTP(S) YouTube/TikTok/Instagram dan memastikan aset/klip milik pengguna sesi aktif (klip harus belum dihapus; tidak ditemukan/bukan milik pengguna → 404). API mengisi path dari database sebelum mengantrekan job; klien tidak menentukan path disk. Retry memvalidasi ulang sumber dan meneruskan Split Screen serta rentang lama. Endpoint media juga membatasi akses ke pemilik.

- **`FreeCrop`**: `{ centerX, centerY, scale }`. Titik tengah relatif terhadap lebar/tinggi sumber (0–1). Perbesaran 1–8× menghitung ukuran dari bingkai terbesar yang sesuai dengan rasio output. Nilai kosong, tidak lengkap, atau di luar rentang memakai titik tengah (0,5; 0,5) dengan skala 1. Job, snapshot/SSE, dan template memakai properti `freeCrop` saat mode `free_crop` dipilih; retry dan edit membawa pengaturan yang sama.
- **Pratinjau Potong bebas:** `POST /api/frames` menerima `freeCrop` untuk JPEG hasil, atau `sourcePreview: true` untuk MP4 sumber singkat. Permintaan DVR menyertakan `liveStreamId` dan waktu absolut siaran. Status yang selesai menyediakan `imageUrl` atau `videoUrl`. Rute `GET /api/frames/:id/video` memeriksa kepemilikan dan melayani byte-range. MP4 dan JPEG pratinjau kedaluwarsa setelah satu jam. Monitor menggunakan file sumber langsung untuk unggahan dan klip pustaka.
- **Overlay Potong bebas:** Workspace web dan desktop memakai `WatermarkOverlay` di dalam bingkai `FreeCropSource`. Pegangan watermark dan `SubtitleOverlay` menerima seretan dan memperbarui koordinat watermark (`x`, `y`) serta `captionStyle.positionY` relatif terhadap bingkai output. Area kosong meneruskan pointer ke kontrol geser bingkai dan pegangan sudut menerima seretan untuk memperbesar. `HookThumbnailOverlay` tetap di tengah bingkai dan memakai progres dari penggeser waktu animasi hook.

### Runtime desktop Tauri dan API lokal

`apps/desktop-tauri` memulai `dartclip-local-api` pada alamat loopback acak lalu memberikan base URL ke build `apps/web` melalui bridge desktop. Helper `apiUrl()` menjadi satu-satunya pembentuk URL HTTP dari UI bersama: pada web nilainya tetap `/api/...`, sedangkan pada desktop nilainya diarahkan ke server loopback. URL stream, download, thumbnail, media, frame, SSE, cover, watermark, outro, dan editor semuanya melewati helper ini. Perintah native untuk membuka folder atau menampilkan file mengkanonisasi path dan menolaknya bila target berada di luar direktori data DartClip.

SQLite desktop dibuat dari `schema.sql`. `db::open` memeriksa `PRAGMA table_info(jobs)` dan menambahkan kolom `transcript_source`, `primary_source_json`, `split_screen_json`, `source_watermark_json`, `hook_template`, `hook_motion_entrance`, `hook_motion_exit`, `run_seq`, dan `workspace_id` bila belum ada. Tabel `media_assets`, `workspace_templates`, dan `workspaces` dibuat dengan `CREATE TABLE IF NOT EXISTS`. `db::open` menambahkan `clips.workspace_id` dan mengisinya dari job induk dalam satu transaksi saat kolom belum ada. Klip yang dipindahkan ke Uncategorized mempertahankan `NULL` saat aplikasi dibuka kembali. Indeks `jobs_workspace_index` dan `clips_workspace_index` dibuat setelah kolom masing-masing tersedia. SQLite mengaktifkan foreign key dan memakai `ON DELETE SET NULL` pada job dan klip saat workspace dihapus. Nilai motion yang hilang menjadi `none`, dan `run_seq` lama dinormalisasi ke 1. Job `queued`/`running` yang tersisa setelah aplikasi tertutup ditandai gagal saat startup.

Rute desktop yang setara dengan pemakaian UI bersama:

| Area | Rute lokal |
| --- | --- |
| Media | `GET/POST /api/media`, `GET /api/media/:id/file` (Range), `DELETE /api/media/:id`, serta `import-image`, `capture-frame`, `generate-image`, `find-moment`; `search-images` parsial (hanya Wikimedia) |
| Template | `GET/POST /api/templates`, `PATCH/DELETE /api/templates/:id`; referensi aset yang hilang dipangkas dan path dari klien dibuang |
| Workspace | `GET/POST /api/workspaces`, `PATCH/DELETE /api/workspaces/:id` pada SQLite pengguna lokal |
| Job | create/list/detail/SSE/cancel/retry/delete, `PATCH /api/jobs/:id`, `PATCH /api/jobs/:id/workspace`, dan `GET /api/jobs/source-info` |
| Preview/frame | sumber upload/clip di-resolve ulang dari SQLite sebelum diteruskan ke `dartclip-core` |
| Klip | list/recent dengan filter workspace klip, `PATCH /api/clips/bulk-workspace`, `POST /api/clips/bulk-delete`, stream/download/delete/caption, thumbnail hook PNG dari path `<clip>.hook.png`, dan `PATCH /api/clips/:id/remote-link` |
| Sosial | `GET /api/social/providers` dan `GET /api/social/accounts` membalas `[]`. Connect, callback, dan kredensial developer tidak ada di API lokal |
| Publish | Desktop mengimpor klip bila perlu, lalu memanggil endpoint cover, publish, dan publikasi di API web |

Media desktop disimpan relatif terhadap clips root dan tidak pernah menerima `filePath` dari klien. Upload menerima video MP4/MOV/WebM sampai 100 MiB/60 menit atau gambar PNG/JPEG/WebP sampai 15 MiB, maksimal 50 aset; salinan file besar dilakukan tanpa menahan mutex SQLite dan limit diperiksa ulang sebelum insert. Capture frame, generate image, find moment, preview, dan render memakai metode pipeline `dartclip-core` yang sama dengan worker, sementara output sementara generate/capture dijaga `TempDir` agar ikut dibersihkan saat request dibatalkan. Pencarian gambar desktop baru mendukung Wikimedia, bukan provider web lengkap pada cloud; generate image memakai provider LLM yang sudah tersedia di Desktop Settings, sehingga tidak ada kredensial search tambahan.

Token pembatalan job lokal diberi namespace `(jobId, runSeq)`. PATCH menaikkan `runSeq`, membatalkan token run lama, dan mengabaikan progress terlambat melalui kondisi SQL `WHERE run_seq=?`. Stop setelah sedikitnya satu klip selesai menutup job sebagai `done` dan mempertahankan klip tersebut; tanpa klip status menjadi `cancelled`. Retry hanya menerima job `failed`/`cancelled`, melakukan resolusi ulang watermark/outro dari ID, dan membuat ID baru tanpa menyentuh run aktif.

Fitur cloud-only yang tidak dirender di desktop: Umami dan event funnel, feedback, CTA unduh desktop, `/admin`, Google sign-in, Saweria, dan penjadwalan batch dari job. Pengaturan desktop menyimpan `publishApiBaseUrl` di `desktop-settings.json` (bukan secret store). `GET /api/system/runtime` tetap mengembalikan `publishEnabled: false`. UI desktop menampilkan publikasi dan Connected accounts bila `publishApiBaseUrl` tersimpan. UI desktop tetap memakai `apiUrl()` loopback untuk pembuatan klip, render, dan media. Path sosial dan publish (`/social/*`, `/publications/*`, `/clips/:id/publish`, cover, publications, dan `/clips/import` beserta turunannya) diarahkan ke alamat API web itu. Pengguna masuk lewat `POST /api/auth/login` dengan header `X-Dartclip-Desktop: 1`; respons menyertakan `sessionToken` yang disimpan di webview dan dikirim sebagai `Authorization: Bearer`. Cookie sesi web tetap HttpOnly dan tidak berisi token itu. API mengizinkan CORS dari origin Tauri dan loopback HTTP. `GET /api/social/:platform/connect` membalas `{ url }` bila `Accept` memuat `application/json`, lalu desktop membuka URL itu di browser sistem. Navigasi web tetap 302. Callback tetap di host publik. Bagian Developer apps dan tautan navigasinya hanya tampil di Settings web saat publish aktif. API web memakai kredensial developer per pengguna dengan fallback env bila kredensial provider belum disimpan.

Saat pengguna mengirim atau menjadwalkan publikasi satu klip, desktop mengambil cover YouTube yang dipilih dari stream lokal lalu mengunggah klip yang belum tertaut. `POST /api/clips/import/init` memvalidasi ukuran total (maksimal 250 MiB) dan jumlah bagian, menyimpan metadata yang sudah disanitasi di `.tmp-uploads/chunks/<userId>/<uploadId>/`, dan mengembalikan 201 dengan `uploadId` dan `chunkSize`. Desktop mengirim bagian 8 MiB secara berurutan lewat multipart `POST /api/clips/import/:uploadId/chunks/:index`. Bagian terakhir berisi sisa byte. API menulis ke disk, mengganti bagian yang dikirim ulang, dan mengembalikan 200 dengan `uploadId`, `index`, dan `receivedBytes`. Desktop mencoba ulang bagian hingga dua kali setelah galat jaringan, HTTP 408, 429, atau 5xx, dan memperbarui persentase setelah tiap bagian diterima.

`POST /api/clips/import/:uploadId/complete` memeriksa kelengkapan dan ukuran bagian, menggabungkannya lewat stream ke disk, lalu memvalidasi header serta format MP4/MOV, dimensi, dan durasi (maksimal 60 menit) dengan ffprobe. Klip tersimpan di `imports/<userId>/<clipId>.mp4` pada satu job selesai `Desktop upload` per pengguna dan rasio aspek. Respons 201 mengembalikan `clipId`, `jobId`, dan `durationSec`. Desktop menampilkan 100% saat impor selesai. Semua endpoint impor memerlukan autentikasi API web dan menolak akun demo. API menghapus direktori sesi setelah proses penyelesaian berakhir, termasuk saat gagal, dan mencoba membersihkan sesi berusia lebih dari satu jam saat membuka sesi baru. `POST /api/clips/import` tetap menerima unggahan multipart tunggal hingga 95 MiB dengan validasi dan respons yang sama.

Migrasi idempoten SQLite menambah `clips.remote_clip_id` dan `clips.remote_api_base_url`. `PATCH /api/clips/:id/remote-link` menyimpan atau mengosongkan keduanya dan mengirim snapshot job baru melalui SSE. Desktop memakai tautan yang cocok dengan alamat API web untuk cover, publikasi, riwayat, dan metrik. Respons 404 riwayat mengosongkan tautan. Respons 404 saat mengirim cover atau publikasi dengan tautan yang sudah ada memicu satu impor dan satu percobaan ulang. Menimpa hasil render di editor juga mengosongkan tautan.

### Kontrak API kualitas klip

- `POST /api/jobs` menerima boolean opsional `hookBanner` dan `normalizeAudio`, pasangan opsional `hookMotion` (`{ entrance, exit }` dengan nilai `none`/`fade`/`zoom`/`slide`), serta `ranges[].hookText` opsional (maks. 80 karakter). API menyimpan nilai yang dinormalisasi (`hookMotion` yang absen atau tidak dikenal menjadi `none`/`none`) dan meneruskannya ke payload BullMQ `clip-jobs`; retry, edit, dan snapshot menyalin pasangan yang sama. Desktop menyimpan pasangan itu di kolom `hook_motion_entrance` dan `hook_motion_exit`.
- `CaptionStyle.animate` memakai nilai boolean eksplisit atau default preset (`true` untuk `hook` dan `beast`, `false` untuk `boxed`, `neon`, dan `cinema`). Perbedaan animasi ikut menentukan preset `custom`. `POST /api/frames` tetap menerima `hookBanner` opsional untuk kompatibilitas (default `false`), tetapi Web tidak mengirimkannya karena kartu intro tidak mengubah frame klip.
- `ClipResult` dapat memuat `viralScore` dan `hookText`. Listener menyimpan keduanya dari progress dan completion: skor finite dibulatkan dan dibatasi ke 0–100, teks di-trim dan dipotong hingga 80 karakter; nilai yang tidak valid menjadi `NULL`. Detail job, snapshot SSE, dan klip terbaru menyertakan metadata klip ini. Daftar/detail job dan SSE menyertakan kedua opsi boolean job.

### Kontrak YouTube Live dan DVR

- `GET /api/jobs/source-info?url=…&live=1` menambahkan `liveStatus` (`is_live`, `is_upcoming`, `post_live`, `was_live`, `not_live`), `dvrWindow` opsional `{id, startSec, endSec}`, dan `liveError` opsional. Cloud memakai antrean BullMQ `source-info` dan task CLI Rust `source-info`; desktop memanggil core langsung. Metadata kanal untuk watermark memakai cache yang sudah ada. Pemeriksaan status dan DVR membaca sumber terkini.
- Untuk job manual live, POST/PATCH menerima `liveStreamId` dari `dvrWindow.id` bersama `ranges` dalam detik pada timeline fragmen YouTube. Workspace mengonversi detik mundur dari ujung jendela ke posisi tetap sebelum mengirim. ID mencakup generasi broadcast, disimpan di PostgreSQL (`jobs.liveStreamId`) dan SQLite (`jobs.live_stream_id`), serta dibawa dalam payload worker, snapshot, edit, dan retry. Posisi tetap menghindari pengambilan momen baru ketika job mengantre atau diulang.

## Pipeline Pemrosesan Worker

`worker-rust/bridge.mjs` menghubungkan `clip-jobs` (concurrency 1), `previews` (2), `source-info` (2), `captions` (2, termasuk brief), dan `clip-frames` (`FRAME_CONCURRENCY`, default 1) ke CLI Rust. Pipeline render berada di `rust/crates/dartclip-core/src/pipeline.rs`.

### 1. Pengecekan Awal

Worker memeriksa sisa ruang pada `CLIPS_DIR` (`MIN_FREE_GB`, default 5 GB).

### 2. Sumber Media (`download`)

- **TLS alat media:** Di Unix, `dartclip-core::tools::run` mengisi `SSL_CERT_FILE` pada subprocess dengan bundel CA sistem pertama yang tersedia jika `SSL_CERT_FILE` dan `SSL_CERT_DIR` kosong atau tidak disetel di proses induk dan konfigurasi subprocess. FFmpeg yang dijalankan oleh `yt-dlp` mewarisi bundel tersebut.
- **URL rekaman:** `yt-dlp` mengambil sumber. Untuk auto berlimit, worker mencoba section `0–maxSourceSec`; untuk manual, satu section per rentang. Setiap unduhan media memakai `-N 8`. `--http-chunk-size 10M` hanya ditambahkan bila probe `yt-dlp -f <selector> -j --skip-download` memilih protokol progresif `http`/`https`. Protokol terfragmentasi (`http_dash_segments`, `m3u8`, `m3u8_native`, atau nama yang memuat `dash`/`m3u8`) dan probe yang gagal tidak memakai `--http-chunk-size`; probe gagal tidak menggagalkan job. Jalur section memakai downloader FFmpeg (`--downloader ffmpeg`) dengan argumen reconnect/timeout (`--downloader-args "ffmpeg_i:-rw_timeout 30000000 -reconnect 1 -reconnect_on_network_error 1 -reconnect_streamed 1 -reconnect_delay_max 5"`), lalu `--force-keyframes-at-cuts` hanya bila probe A/V bilang video mulai lebih dari 50 ms sesudah audio, satu retry 403, dan satu retry timeout. Setelah percobaan ffmpeg itu habis, core mencoba jendela yang sama sekali dengan `--download-sections` native tanpa `--downloader ffmpeg`, dan bila A/V native tidak sinkron mengulangnya sekali dengan `--force-keyframes-at-cuts`. Batas timeout per-attempt 90–240 detik hanya diaktifkan untuk render editor cloud yang membawa `renderDeadlineMs`; caller lain (auto pipeline, B-roll, desktop local API, capture/frame) tetap memakai timeout penuh. Jika section gagal dan render editor tidak lagi punya sisa budget untuk unduh penuh, worker gagal cepat dengan pesan error editor. Fallback unduh video penuh hanya bila durasi sumber sudah diketahui dan paling lama 1200 detik (dari metadata yang sudah diambil, atau satu `yt-dlp --print %(duration)s`). Durasi yang tidak diketahui atau lebih panjang mengembalikan error section dengan kalimat bahwa sumber terlalu panjang untuk unduh penuh, tanpa memulai unduhan file penuh. Pesan "section gagal, mengunduh video penuh" hanya muncul di jalur sumber pendek yang benar-benar memulai unduhan itu. Saat render section manual, seek memakai waktu relatif dalam file, sedangkan cue dan hasil memakai waktu sumber.
- **YouTube Live:** `dartclip-core::live` membaca `live_status` dari yt-dlp, dengan fallback `is_live`, sebelum auto, preview, atau Find Moment. `is_upcoming` ditolak sampai mulai dan `post_live` sampai replay tersedia. Untuk siaran aktif, `--live-from-start` menemukan format DASH DVR H.264/AAC; unduhan section yt-dlp tidak mendukung format generator live ini. Core memeriksa ujung segmen yang sudah terbit pada kedua jalur dan menguji titik-titik DVR yang lebih lama. Untuk rentang pilihan (maksimal 30 menit), core memverifikasi generasi broadcast, mengambil fragmen audio/video bernomor yang diperlukan dari CDN YouTube, lalu merakit dan memangkasnya dengan FFmpeg menjadi file lokal untuk render biasa. Fragmen di luar retensi, siaran yang berubah/berakhir, dan unduhan terputus gagal dengan pesan khusus. Setiap unduhan memiliki batas waktu dan pembatalan.
- **Unggahan/klip:** worker membuka file dari volume bersama tanpa unduh; `split_screen.rs` mengkanonikalkan path dan menolak file di luar `CLIPS_DIR`.
- **Video B:** `split_screen.rs` mengunduh klip URL atau membuka file lokal, membaca durasi dengan `ffprobe`, dan menerapkan trim opsional. Auto-match dapat mendeskripsikan B-roll berlabel generik tanpa deskripsi dengan Vision AI: ambil hingga tiga frame (20%, 50%, 80% durasi) dan kirim ke model `LLM_VISION_MODEL` (default `clipper-vision`) melalui `llm.rs`.

### 3. Transkrip (`transcribe`)

- **URL rekaman:** `transcriptSource` memilih `youtube`, `auto`, atau `live_chat_stt`; worker memakai subtitle atau STT sesuai jalur yang dipilih. Pembacaan subtitle merapikan cue rolling dan menghasilkan timing kata.
- **YouTube Live:** bila diperlukan untuk takarir atau pencocokan B-roll, STT memakai audio rentang DVR yang sudah diambil. Worker melewati pengambilan subtitle sumber dan chat replay.
- **Unggahan/klip:** `stt.rs` memakai layanan STT kompatibel OpenAI (model utama default `groq/whisper-large-v3-turbo`). Auto dan preview mentranskripsi jendela sumber (dibatasi `maxSourceSec` bila ada) dan gagal bila tidak ada cue. Mode manual mentranskripsi rentang yang memerlukan takarir atau auto-match tanpa timeline yang sudah disediakan.

### 4. Pemilihan Momen (`select`)

- **Auto:** LLM memilih momen dari cue yang sudah dibatasi `maxSourceSec`, dengan brief opsional. Refinement `LLM_REFINE` (default aktif) dan snap deterministik `snap.rs` merapikan batas momen. Error pemilihan momen tidak digantikan oleh aturan heuristik.
- **Manual:** gunakan rentang pengguna tanpa refinement/snap; pertahankan `title`, `reason`, dan `hookText` jika disediakan. `hookText` yang tidak kosong adalah teks thumbnail hook dan tidak dikirim ke LLM. Bila kosong dan `hookBanner` aktif, worker meminta satu kalimat hook dari transkrip rentang itu; gagal, LLM tidak terkonfigurasi, atau transkrip kosong memakai judul momen. Override editor `hookText` tingkat job (string kosong menekan thumbnail) tetap menang pada satu rentang. `maxSourceSec` tidak berlaku.
- **Timeline Split Screen:** timeline manual yang tidak kosong diprioritaskan. Jika tidak ada, `llm.rs::plan_split_screen_timeline` mencocokkan cue komentator pada momen dengan katalog B-roll. `normalize_split_timeline` menyaring ID/waktu tidak valid, membatasi offset, menghapus segmen <1,5 detik kecuali yang terpanjang, dan menutup celah dari awal hingga akhir. Mode `sequential`, AI yang tidak menghasilkan rencana, atau hasil normalisasi kosong memakai urutan katalog; klip dapat berulang agar durasi tercukupi.

### 5. Rendering (`render`)

- **Layout biasa:** `9:16` = 1080×1920, `1:1` = 1080×1080, dan `16:9` = 1920×1080. Untuk potret/persegi, reframe menawarkan `center_crop`, `face_tracking`, `black_bars`, dan `blurred_fill`. Potong bebas tersedia pada ketiga rasio. Pada 9:16 tersedia juga Two Speakers dan Facecam. Tampilan landscape standar tetap memakai filter landscape.
- **Potong bebas:** Worker cloud dan API desktop memakai filter `dartclip-core` yang sama untuk isi klip dan pratinjau frame. Filter menghitung ukuran crop dari rasio output dan rasio piksel sumber, membatasi koordinat pada frame, lalu menskalakan ke dimensi output. Hook thumbnail memakai pembingkaian standar untuk rasio output.
- **Split Screen:** `split_screen.rs` membuat `broll_track.mp4` dari segmen B-roll 30 fps, dengan fit panel, pengulangan/padding bila perlu, lalu concat. FFmpeg `vstack` menggabungkan Video A dan track B-roll; tinggi panel atas 960/768/1152 px untuk `50:50`/`40:60`/`60:40`, dengan `swap` menukar isi tanpa memindahkan sambungan. `amix` mencampur audio jika Video A punya audio dan volume B-roll > 0,001; segmen B-roll tanpa audio diberi hening saat menyiapkan track audio. Normalisasi opsional diterapkan setelah pencampuran. Input B-roll memakai indeks `1`, sehingga indeks awal watermark bergeser dari `1` ke `2`.
- **Takarir:** ASS dibakar pada hasil komposit bila aktif dan cue tersedia; Split Screen menempatkannya pada sambungan kecuali ada `captionStyle.positionY` eksplisit. Pratinjau frame memakai B-roll pertama dari awal setelah trim, tanpa perencanaan AI/timeline.
- **Hook dan outro.** `hookBanner` dapat memakai cover komposit dari Video A dan segmen B-roll pertama (fallback: frame sumber utama), dengan teks hook rentang bila diisi, atau kalimat yang ditulis LLM saat teks itu kosong, atau judul momen bila LLM tidak menghasilkan kalimat. Teks yang diisi pengguna tidak diganti. Intro 0,9 detik dipasang sebelum isi klip. Outro dapat disambungkan sesudahnya. API cloud dan editor desktop lokal menerima sembilan kunci dari katalog `HOOK_TEMPLATES` yang dipakai pratinjau web. `HookTemplate::from_value` di Rust mengenali dan merender kesembilan gaya. Worker Python membaca `hookTemplate` atau `hook_template` dari payload, menulis `hookTemplate`, dan meneruskannya ke renderer Pillow. Rust dan Python menggambar `gold_luxe` dengan bingkai emas dan Montserrat, `tape_slam` dengan selotip krem diputar −2,8° dan Anton, serta `signal_glitch` dengan aksen merah/sian, scanline, dan Bebas Neue. Worker Python memakai tampilan `editorial` untuk enam gaya lainnya. Nilai kosong atau tidak dikenal memakai `editorial` saat payload dibaca oleh worker.

### 6. Penyimpanan (`save`)

File klip disimpan di `CLIPS_DIR/<job_id>/clip-01.mp4`, `clip-02.mp4`, dst. Direktori kerja Rust memakai `tempfile::TempDir` untuk pembersihan.

### 7. Pembatalan Job & Penghapusan Klip
- **Pembatalan (`POST /api/jobs/:id/cancel`):** API menyetel key `cancel:<job_id>` (TTL 24 jam) dan mencabut job yang belum berjalan dari antrean jika memungkinkan. Bridge memantau key untuk menghentikan proses Rust yang aktif.
- **Penghapusan Klip (`DELETE /api/clips/:id`):** Endpoint API langsung menghapus file fisik di filesystem (mengabaikan `ENOENT` jika sudah terhapus) dan menghapus baris dari tabel `clips` di PostgreSQL.
- **Penghapusan Job (`DELETE /api/jobs/:id`):** `JobsService.remove` memverifikasi kepemilikan via `findOne(id, userId)` (404 bila bukan milik user). Bila status job masih `queued`/`running`, endpoint menyetel key `cancel:<job_id>` di Redis (TTL 24 jam) dan mencabut job BullMQ bila masih `waiting`/`delayed`/`prioritized`. Setelah itu semua path klip di-resolve lewat `resolveClipPath(clipsDir, filePath)` (menolak path traversal) dan file fisiknya di-`unlink` (ENOENT diabaikan; error lain membatalkan operasi). Baris job lalu dihapus dengan `prisma.job.delete({ where: { id } })`; baris `clips` terhapus otomatis via FK `onDelete: Cascade`. Subscription SSE (`jobEvents.close(id)`) ditutup dan endpoint mengembalikan HTTP 204.
- **Pengulangan Job (`POST /api/jobs/:id/retry`):** `JobsService.retry` memeriksa kepemilikan (404) dan status `failed`/`cancelled` (selain itu 400). Sumber, Split Screen, dan rentang beserta timeline disalin bersama konfigurasi lama dan divalidasi ulang lewat `create`. Respons adalah snapshot job baru; job lama tetap utuh.

### 8. Sinkronisasi Status Job (Queue Listener & Pemulihan Basi)

`QueueListener` (`apps/api/src/queue/queue.listener.ts`) adalah satu-satunya penulis status job selain endpoint create. Setiap update menulis ke database lalu mem-publish snapshot SSE, jadi kolom DB dan SSE tidak pernah berbeda. Sumber event utama adalah `QueueEvents` BullMQ (`progress`, `completed`, `failed`).

Event BullMQ bisa hilang saat Redis/worker restart (job selesai di worker, tetapi API tidak pernah menerima `completed`; klip sudah tersimpan sementara status DB tetap `running`). Karena itu listener juga menjalankan **pemulihan status basi**:

- Berjalan sekali saat module init (setelah `waitUntilReady`) lalu tiap 60 detik (`setInterval`, di-`unref` dan dibersihkan saat shutdown).
- Query semua job DB berstatus `queued`/`running`, lalu bandingkan dengan state job BullMQ:
  - `completed` → jalankan logika `onCompleted` yang sama dengan `job.returnvalue`.
  - `failed` → jalankan `onFailed` dengan `failedReason`.
  - Job tidak ada di Redis dan `createdAt` lebih tua dari 1 jam → ditandai `failed` dengan pesan `"Job hilang dari antrean (worker/redis restart). Jalankan ulang."`; job yang lebih muda dibiarkan (race dengan `queue.add`).
- **Idempoten:** penulisan klip dari `progress` dan `onCompleted` mengunci baris job yang sama dengan update bersyarat pada `runSeq` dan status `queued`/`running`, lalu mencari klip menurut path. Completion memperbarui metadata klip yang sudah disimpan oleh progress. `fail` juga hanya mengubah job yang masih `queued`/`running`.
- **Metadata sosial AI:** `caption` opsional dari hasil LLM worker di-trim dan dibatasi 2.200 karakter (kosong menjadi `null`). Setiap hashtag dibuang awalan `#`-nya, hanya huruf/angka Unicode dan underscore yang dipertahankan, lalu dideduplikasi dan dibatasi 15 item. Nilai yang sudah dinormalisasi disimpan bersama clip dan disertakan pada `GET /api/clips/recent`, detail job, serta snapshot SSE.

## Publikasi Sosial — Fase 1 (YouTube)

Fase 1 menyediakan koneksi akun dan model data publikasi; pengunggahan clip melalui tabel `publications` berada di Fase 2 (bagian berikut). YouTube, TikTok, dan Instagram tersedia bila kredensial provider dikonfigurasi. Semua rute berada di balik `AuthGuard` global dan akun dibatasi pada pengguna sesi aktif.

| Endpoint | Respons / perilaku |
| --- | --- |
| `GET /api/social/app-credentials` | `{ youtube, instagram, tiktok }`. Tiap provider memuat id atau client key, `configId` untuk Instagram, `secretConfigured`, `secretHint` (null atau `••••` + 4 karakter terakhir), `saved`, dan `redirectUri`. Rahasia utuh tidak dikembalikan. Tampilan Settings tidak mengisi nilai dari env. |
| `PUT /api/social/app-credentials` | Body `{ youtube?, instagram?, tiktok? }` dengan field id/key/config/secret atau `{ clear: true }`. Secret kosong mempertahankan secret lama. Server menolak simpan secret baru bila `SOCIAL_TOKEN_KEY` belum di-set (503). |
| `GET /api/social/providers` | `[{ platform, configured, available }]`. YouTube, TikTok, dan Instagram `available=true`. `configured` true bila Settings provider itu lengkap, atau (hanya server) env-nya lengkap dan `SOCIAL_TOKEN_KEY` terisi. Instagram Settings lengkap hanya bila client id, secret, dan config id terisi. Env Instagram lengkap bila client id dan secret terisi; config id env tetap opsional. |
| `GET /api/social/accounts` | `[{ id, platform, displayName, avatarUrl, connectedAt, expiresAt, needsReconnect }]`; `needsReconnect=true` bila refresh token tidak ada dan access token sudah kedaluwarsa. Token terenkripsi tidak pernah dikembalikan. |
| `DELETE /api/social/accounts/:id` | HTTP 204; 404 bila akun bukan milik pengguna. YouTube direvokasi best-effort ke `https://oauth2.googleapis.com/revoke`, TikTok ke `https://open.tiktokapis.com/v2/oauth/revoke/`, lalu baris lokal dihapus. |
| `GET /api/social/youtube/connect` | HTTP 302 ke Google OAuth, atau ke `/settings?social_error=not_configured` bila konfigurasi belum lengkap. Bila `Accept` memuat `application/json`, responsnya `200 { url }` atau `400 { message }` tanpa redirect. Connect TikTok dan Instagram sama. |
| `GET /api/social/youtube/callback?code&state` | Menukar code, membaca channel YouTube, meng-upsert akun, lalu HTTP 302 ke `/settings?connected=youtube`. Kegagalan dialihkan ke `/settings?social_error=<short_code>` tanpa token pada URL/log. |

| `GET /api/social/tiktok/connect` | HTTP 302 ke `https://www.tiktok.com/v2/auth/authorize/?client_key=...&scope=user.info.basic,video.upload,video.publish&response_type=code&redirect_uri=...&state=...` (tanpa PKCE; state tetap disimpan di Redis 10 menit). Belum dikonfigurasi → `/settings?social_error=not_configured`. |
| `GET /api/social/tiktok/callback?code&state` | State dikonsumsi atomik, token ditukar di `/v2/oauth/token/` (form-urlencoded), profil diambil dari `/v2/user/info/` (`open_id` sebagai externalId), refresh token hasil rotasi selalu disimpan. Sukses → `/settings?connected=tiktok`; galat → `/settings?social_error=<kode>`. |
| `GET /api/social/accounts/:id/tiktok/creator-info` | 200 `{ nickname, username, avatarUrl, privacyLevelOptions, commentDisabled, duetDisabled, stitchDisabled, maxVideoPostDurationSec }`; 404 bila akun bukan milik pengguna, 400 `platform_mismatch`, 409 `needs_reconnect`, 502 galat TikTok. |

**Alur OAuth TikTok:** redirect_uri = `${PUBLIC_WEB_URL}/api/social/tiktok/callback`; scope dipisah koma; token/refresh memakai `client_key`/`client_secret`; revoke memakai `/v2/oauth/revoke/`. Refresh token berotasi dan diserialkan per akun agar dua refresh bersamaan tidak saling menimpa.

**Alur OAuth YouTube:

1. API membuat `state` acak dan PKCE verifier/challenge S256. Payload `{userId, platform, codeVerifier}` disimpan pada Redis key `social:oauth:<state>` dengan TTL 600 detik. Koneksi memakai `redisConnection()` yang sama dengan BullMQ.
2. Redirect Google memakai scope `youtube.upload` dan `youtube.readonly`, `access_type=offline`, `prompt=consent`, serta `include_granted_scopes=true`. `redirect_uri` adalah `${PUBLIC_WEB_URL}/api/social/youtube/callback`; web meneruskan `/api/*` ke API same-origin.
3. Callback mengonsumsi state secara atomik (`GET` + `DEL`, sekali pakai), memeriksa `userId` dan platform, lalu menukar authorization code di `https://oauth2.googleapis.com/token`. Channel diambil dari `youtube/v3/channels?part=snippet&mine=true`.
4. Access/refresh token dienkripsi AES-256-GCM dengan format `v1:<iv>:<tag>:<ciphertext>` (komponen base64url) sebelum upsert. Refresh token lama dipertahankan bila Google tidak mengirim yang baru.
5. `SocialService.getValidAccessToken(accountId)` untuk Fase 2 me-refresh token yang kedaluwarsa dalam 60 detik dan menyimpan token baru. Provider diabstraksikan lewat `SocialProvider` agar Instagram/TikTok dapat ditambahkan tanpa mengubah kontrak akun.

## Publikasi Sosial — Fase 2 (Publish dan Penjadwalan)

Fase 2 mengunggah klip ke akun YouTube, TikTok, dan Instagram terhubung. Pemrosesan berlangsung di API lewat antrean BullMQ `publish` (`PUBLISH_QUEUE_NAME` di `queue.constants.ts` dan `packages/shared`). Semua rute berada di balik `AuthGuard` global. Rute per klip atau akun mengembalikan 404 untuk ID di luar kepemilikan pengguna.

| Endpoint | Respons / perilaku |
| --- | --- |
| `POST /api/clips/:id/publish` | `PublishRequest` berisi 1..5 target (akun unik), opsional `scheduledAt` ISO di tingkat permintaan maupun target. Jadwal target non-null menggantikan jadwal permintaan. Klip harus sudah dirender dan belum dihapus, tetapi job tidak harus `done`. Pasangan dengan publikasi aktif (`scheduled`/`queued`/`uploading`/`processing`) → 409 `publication_in_progress`. HTTP 201 `PublicationResponse[]`. |
| `GET /api/clips/:id/publications` | `PublicationResponse[]` milik clip, terbaru dulu. |
| `POST /api/publications/summaries` | HTTP 200 `Record<string, ClipPublicationSummary[]>` dengan publikasi terbaru per akun. Body `{ clipIds: string[] }` menerima hingga 50 ID dan mengabaikan duplikat. Klip asing, terhapus, atau tidak ditemukan dilewati. Daftar kosong dan akun demo mendapat `{}`. |
| `POST /api/publications/:id/retry` | Hanya `failed` atau `cancelled`; 409 bila ada publikasi aktif lain untuk klip+akun. Reset ke `queued` dan kosongkan jadwal, progres, error, ID/URL eksternal, serta waktu publikasi. Masukkan unggahan tanpa delay. |
| `POST /api/publications/:id/cancel` | HTTP 200 `PublicationResponse`; hanya `scheduled`/`queued`, lain → 400 `publication_not_cancellable`. Klaim status `cancelled` dengan `updateMany` bersyarat sebelum menghapus job BullMQ secara best-effort. |
| `POST /api/jobs/:id/schedule-publish` | HTTP 201 `{ scheduled, skipped }`; body `{ clipIds? (maks. 20), accountIds (1..5), startAt?, intervalHours (0.5..168), privacy?, madeForKids?, tiktokMode?, tiktok? }`. Hanya klip belum dihapus, urutan `clipIds` bila diberikan atau `viralScore DESC NULLS LAST, createdAt ASC`. Satu slot per klip, semua akunnya memakai slot sama. Lewati pasangan aktif atau `published` dengan alasan `already_published_or_scheduled`. YouTube default `private`; TikTok default `inbox`, opsi divalidasi untuk `direct`. |

Untuk TikTok, target dapat menambahkan `mode?: 'direct'|'inbox'` (default `direct`) dan `tiktok?: { privacyLevel, disableComment, disableDuet, disableStitch, brandContent, brandOrganic }`; caption maksimal 2200 UTF-16, title opsional, `privacy` boleh absen. Mode inbox mengabaikan opsi dan menyimpan `privacy = 'inbox'`; direct menyimpan privacy level dan opsi di `publications.options` (JSONB, migrasi `20260125000000_publication_tiktok`). Validasi server: privacy level harus masih ada di `creator_info` segar, durasi klip ≤ `maxVideoPostDurationSec`, dan `brandContent` tidak boleh dipasang dengan `SELF_ONLY`.

Tanggal awal ISO ditolak jika lebih dari 60 detik di masa lalu atau 90 hari di masa depan; sampai 15 detik ke depan dihitung langsung. Batch menghitung slot dari waktu awal + indeks × interval. Baris `scheduled` menyimpan `scheduledAt` dan job `upload` dijadwalkan lewat `delay` BullMQ. Batch memakai metadata `platformCaptions[platform]` bila tersedia, atau judul/caption/hashtag generik, serta menerapkan batas metadata masing-masing platform.

`PublicationResponse` dan `ClipPublicationSummary` di `packages/shared` mengembalikan `scheduledAt` sebagai ISO atau `null`. Di web, klip terbaru, detail job, dan SSE menyertakan ringkasan publikasi terbaru per akun. Di desktop, `ClipFeedProvider` mengambil ringkasan melalui API web untuk ID klip remote yang tertaut saat ada sesi aktif. Badge dan metrik memakai cache tersebut. Query mengecek ulang setiap 3 detik selama ada status `queued`, `uploading`, atau `processing`. Jika permintaan gagal, kartu tetap dapat digunakan tanpa ringkasan. Refresh Stats di `/clips` mengirim ID remote dan memperbarui cache ringkasan. Migrasi `20260205000000_platform_captions_scheduled_publish` menambah nilai enum `scheduled`/`cancelled`, `clips.platformCaptions` (JSONB nullable), serta `publications.scheduledAt` (`TIMESTAMP(3)` nullable dengan indeks).

**Alur `PublishProcessor` (`@Processor('publish')`, concurrency 2):**

1. Job `upload` mengklaim publikasi `scheduled` atau `queued` (atau `uploading` yang stalled) menjadi `uploading`, `attempts++`, lalu memuat clip, memeriksa file di `CLIPS_DIR` lewat `resolveClipPath`, dan mengambil token via `SocialService.getValidAccessToken` (gagal refresh → `failed` dengan pesan "Reconnect your account").
2. Sesi resumable dibuat dengan `POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status` berisi `snippet {title, description: caption, categoryId: '22'}` dan `status {privacyStatus, selfDeclaredMadeForKids}` serta header `X-Upload-Content-Type: video/mp4` dan `X-Upload-Content-Length`.
3. File di-`PUT` per chunk 8 MiB (kelipatan 256 KiB) dengan `Content-Range`, di-stream dari disk (`createReadStream` start/end) tanpa buffer penuh. Respons 308 dilanjutkan dari header `Range`; 5xx/galat jaringan memakai backoff eksponensial (maks 5 kali per chunk) lalu menanyakan status sesi dengan `Content-Range: bytes */<size>`. Progres ditulis ke DB per chunk bila persen berubah.
4. Setelah unggah selesai, status menjadi `processing` dengan `externalId` = id video dan `externalUrl` = `https://youtube.com/shorts/<id>`. Job `check` tertunda 15 detik memanggil `videos.list?part=status,processingDetails`; `processed`/`succeeded` (atau `uploaded` tanpa processingDetails) → `published` + `publishedAt`; `failed`/`rejected`/`deleted` → `failed` dengan alasannya; masih diproses → job `check` berikutnya (maks 80 kali ≈ 20 menit, setelah itu dianggap `published` karena video sudah ada).
5. Galat Google dipetakan ke pesan singkat (`quotaExceeded`, `uploadLimitExceeded`, `youtubeSignupRequired`, 401 → "Reconnect your account", `forbidden`, dll.). Token tidak pernah dicatat atau disimpan pada `error`. Job BullMQ selalu selesai normal; pengulangan dilakukan lewat endpoint retry.
6. Untuk TikTok, processor mengambil token, memanggil `creator_info` segar untuk validasi privacy/durasi, lalu `POST /v2/post/publish/video/init/` (direct) atau `/v2/post/publish/inbox/video/init/` (inbox). `video_size`/`chunk_size`/`total_chunk_count` dihitung dari ukuran file (5–64 MiB per chunk, chunk terakhir menyerap sisa); `title` = caption untuk direct (maks 2200 UTF-16). PUT chunk berurutan dengan `Content-Type: video/mp4` dan `Content-Range: bytes first-last/total`; galat sementara diulang maksimal 3 kali. Status menjadi `processing` dengan `externalId` = `publish_id`. Job `check` tiap 5 detik memanggil `/v2/post/publish/status/fetch/` maksimal 120 kali (±10 menit, lalu gagal dengan pesan timeout). `SEND_TO_USER_INBOX`/`PUBLISH_COMPLETE` sukses untuk inbox; direct hanya `PUBLISH_COMPLETE`. URL `https://www.tiktok.com/@{username}/video/{id}` dibentuk hanya bila `publicaly_available_post_id` ada dan username diketahui dari `creator_info`; otherwise `null`. `fail_reason` dipetakan ke pesan Inggris (durasi/format/fps/ukuran, spam, auth_removed → reconnect, `unaudited_client_can_only_post_to_private_accounts` → "TikTok account must be private while the app is unaudited"). Aplikasi masih unaudited, sehingga Direct Post praktis hanya berfungsi untuk akun privat; privacy level tetap diambil dari opsi `creator_info`, bukan hardcode.
7. Saat API boot, publikasi aktif tanpa job BullMQ dipulihkan: `queued` dimasukkan ulang langsung, `scheduled` memakai sisa delay (atau langsung bila sudah jatuh tempo), `uploading` yang lebih tua dari 1 jam ditandai `failed` ("Upload interrupted"), dan `processing` dijadwalkan cek status ulang.

## Bahasa Caption & Regenerasi Caption

- **Kontrak shared** (`packages/shared/src/index.ts`, dicerminkan `rust/crates/dartclip-core/src/models.rs`): `CAPTION_LANGUAGES = ['auto','id','en']`, `CaptionLanguage`, `DEFAULT_CAPTION_LANGUAGE = 'auto'`, `CAPTION_QUEUE_NAME = 'captions'`, `CLIP_TRANSCRIPT_MAX = 2000`. `JobData.captionLanguage` wajib dikirim API; worker memakai `auto` bila field absen/tidak dikenal. `ClipResult.transcript?` berisi cuplikan transkrip klip. `CaptionJobData` = `{ clipId, title, transcript, currentCaption, description, language }`; `CaptionJobResult` = `{ caption, hashtags, platformCaptions? }`. `ClipResult` juga menerima `platformCaptions?`; listener menyimpannya saat progress dan completion. API hanya menerima varian `youtube`/`tiktok`/`instagram`, menormalkan `title` (maks. 100), `caption` (maks. 2200) dan hashtag, lalu meneruskannya di detail job, SSE, dan klip terbaru.
- **Job render**: `POST /api/jobs` menerima `captionLanguage` opsional (default `auto`), menyimpannya di `jobs.captionLanguage`, dan meneruskannya di `JobData`; retry menyalinnya dari job lama; daftar/detail job dan snapshot SSE menyertakannya. Di tahap `save`, `llm.generate_captions(..., language)` memilih aturan bahasa prompt: `auto` = bahasa transkrip, `id` = Bahasa Indonesia, `en` = English (hashtag boleh mengikuti bahasa pilihan). Render menyisipkan `llm.clip_transcript()` (teks cue di dalam rentang klip, tanpa timestamp, ≤ 2.000 karakter) ke `ClipResult.transcript`; `to_dict` hanya mengirimnya bila tidak kosong. `QueueListener.onCompleted` menyimpannya ke `clips.transcript` via `sanitizeClipTranscript` (trim, maks 2.000, kosong -> NULL).
- **Hashtag kustom (`customHashtags`)**: `POST /api/jobs` menerima string atau array string yang divalidasi DTO lalu dinormalisasi shared (`normalizeCustomHashtags`: split spasi/koma/`#`, Unicode letter/number/underscore, 50 karakter/tag, dedupe case-insensitive, 15 tag). API menyimpan array di `jobs.customHashtags`, meneruskannya di `JobData`, menyalinnya pada retry, dan menyertakannya pada snapshot/SSE. Bila tidak kosong, prompt batch dan single-caption melarang generator hashtag otomatis serta meminta `hashtags: []`; worker mengabaikan hashtag LLM, menghapus token hashtag inline dari caption, lalu memasang nilai kustom pada tiap `clip.hashtags`. Fallback LLM gagal/tidak dikonfigurasi juga memasang hashtag kustom. Regenerasi satu klip mengirim nilai job melalui `CaptionJobData` dan API menegakkan nilai tersebut untuk hashtag generik dan tiap varian platform sebelum menyimpan hasil.
- **Regenerasi caption** (`POST /api/clips/:id/caption`, body `RegenerateCaptionDto { language }` divalidasi `@IsIn(CAPTION_LANGUAGES)`): `ClipCaptionsService` mencari klip milik pengguna yang belum dihapus (404 bila tidak ada), mengantrekan `CaptionJobData` ke antrean BullMQ `captions` (`attempts: 1`, `removeOnComplete: true`, `removeOnFail: true`), lalu `job.waitUntilFinished(QueueEvents('captions'), 60_000)`. Hasil disanitasi dengan `parseCaptionResult` (sanitizer `sanitizeClipSocialMetadata` yang sama dengan job render) lalu disimpan ke `clips.caption`/`clips.hashtags`/`clips.platformCaptions` lewat update bersyarat (klip yang terhapus selama menunggu → 404). Timeout, job gagal, atau hasil tanpa caption → 503 `{ message: 'caption_unavailable' }`.
- **Worker Rust**: bridge meneruskan antrean `captions` (concurrency 2) ke CLI. Dengan transkrip, LLM menulis ulang caption berdasarkan transkrip; tanpa transkrip, gunakan judul dan caption lama. Bridge memetakan kegagalan ke `caption_unavailable`.

## Pratinjau Momen (Review Moments)

Tinjau Momen memindai sumber, mengembalikan kandidat dan transkrip, lalu memungkinkan pengguna memilih rentang untuk job manual. Split Screen menambahkan storyboard B-roll per kandidat.

- **`POST /api/previews`** → `201 { id }`. Menerima `url` atau `primarySource`, `splitScreen`, opsi layout (`aspectRatio`, `twoSpeakers`, `facecam`), `transcriptSource`, dan parameter pemindaian: `description` (maks. 500), `clipCount` (1–10, default 5), `targetDurationSec` (15–180, default 45), `maxSourceSec` (60–36000, `null` = durasi penuh).
- **`GET /api/previews/:id`** → status, konfigurasi sumber/Split Screen, kandidat, dan cue `{ start, end, text }` saat selesai. Kandidat Split Screen memuat `splitTimeline`; `brollSummaries` memetakan ID B-roll ke deskripsinya bila ada. ID yang tidak ada atau bukan milik pengguna → 404. Preview tidak memakai tabel DB; BullMQ menyimpan hasil/status selama 1 jam setelah selesai/gagal.
- **Worker:** memakai subtitle atau STT, memilih momen melalui jalur auto (refinement + snap), dan mempersiapkan B-roll untuk storyboard bila Split Screen aktif. `maxSourceSec` membatasi cue dan kandidat yang dikembalikan. Preview tidak merender klip.
- **Draf Web:** `sessionStorage` (`clipper-review-draft`) menyimpan konfigurasi, termasuk sumber utama dan Split Screen, serta `previewId` dan pilihan rentang. Polling dilanjutkan saat tab kembali ke Workspace. Jika preview hilang (404), polling berhenti dan UI menawarkan pindai ulang.

## Autentikasi dan Otorisasi

- **Multi-user:** Menggunakan tabel `users` dan `sessions`.
- **Registrasi Akun:**
  - Registrasi terbuka untuk pendaftar pertama (`/api/auth/register`).
  - Pengguna pertama yang mendaftar secara otomatis mengklaim semua job legacy yang sebelumnya belum memiliki pemilik (`userId: null`).
  - Setelah pengguna pertama terdaftar, pendaftaran baru otomatis terkunci (403 Forbidden) kecuali variabel lingkungan `ALLOW_REGISTRATION=true` diaktifkan.
- **Keamanan Password:** Menggunakan algoritma hash bawaan Node.js `scrypt` dengan salt acak 16 byte (`<salt_hex>:<hash_hex>`).
- **Manajemen Sesi:**
  - Token sesi dibuat dari 32-byte nilai acak berkode `base64url`.
  - Nilai hash SHA-256 dari token disimpan di tabel `sessions`.
  - Token dikirimkan ke klien melalui cookie httpOnly `clipper_session` (masa berlaku 30 hari, `SameSite=Lax`, flag `Secure` aktif di production) atau dapat dikirim melalui header `Authorization: Bearer <token>`.
  - Guard global `AuthGuard` memeriksa validitas sesi pada setiap rute kecuali yang ditandai decorator `@Public()`.
- **Token API (`src/api-tokens/`, `auth/crypto.ts`):**
  - Format `dc_` + `randomBytes(32).toString('base64url')`; DB hanya menyimpan `hashToken()` (SHA-256) dan `prefix` 8 karakter. Konstanta bersama di `packages/shared`: `API_TOKEN_MAX_ACTIVE = 20`, `API_TOKEN_NAME_MAX = 60`, `API_TOKEN_EXPIRES_DAYS_MAX = 3650`, `API_TOKEN_EXPIRY_PRESETS = [30, 90, 365, null]`; respons `ApiTokenResponse { id, name, prefix, lastUsedAt, expiresAt, createdAt }` dan `CreatedApiTokenResponse` (+ `token`).
  - `AuthGuard`: Bearer berawalan `dc_` dicari di `api_tokens`; token dicabut/kedaluwarsa → 401; valid → `request.user` = pemilik dan `request.authKind = 'api_token'`. Bila tidak ada baris yang cocok, guard melanjutkan ke pengecekan sesi biasa (`authKind = 'session'`). `lastUsedAt` ditulis best-effort tanpa menunggu, paling sering sekali per menit per token.
  - `GET /api/api-tokens` → token belum dicabut, termasuk yang sudah kedaluwarsa (terbaru dulu). `POST /api/api-tokens` body `CreateApiTokenDto { name (trim, 1–60), expiresInDays? (int 1–3650; absen = tanpa kedaluwarsa) }` → 201 `CreatedApiTokenResponse`. `DELETE /api/api-tokens/:id` → 204 (set `revokedAt`, idempoten; bukan pemilik → 404). Ketiganya menolak `authKind === 'api_token'` (403) sehingga token tidak bisa mencetak token lain; role demo → 403 lewat `demo.assertApiTokenAllowed`; token aktif ke-21 → 400.
- **Server MCP (`src/mcp/`):** `@modelcontextprotocol/sdk` dengan `StreamableHTTPServerTransport` stateless (`sessionIdGenerator: undefined`, `enableJsonResponse: true`). `POST /api/mcp` membangun `McpServer` baru per request lewat `buildMcpServer(user, deps)`, lalu menutup transport dan server saat respons selesai; metode lain → 405 JSON-RPC. Diautentikasi oleh `AuthGuard` global (token API atau sesi). Tool (`MCP_TOOL_NAMES`) memanggil service yang sama dengan controller HTTP: `list_social_accounts`, `list_templates` (`TemplatesService.list` + `summarizeTemplateSettings`), `create_job`, `list_jobs` (20 terbaru), `get_job`, `cancel_job`, `retry_job`, `list_clips` (semua job, `page`/`limit` 1–48/`search`), `get_clip` (menambah `downloadUrl` = `PUBLIC_WEB_URL` + `/api/clips/:id/download`), `regenerate_caption`, `publish_clip`, `schedule_job_publish`, `list_publications` (per klip), `cancel_publication`, `retry_publication`, `refresh_metrics`. Input divalidasi dua lapis: skema zod di SDK, lalu `ValidationPipe({ whitelist, transform })` pada kelas DTO asli (`CreateJobDto`, `PublishClipDto`, `BatchSchedulePublishDto`, `RegenerateCaptionDto`, `RefreshMetricsDto`) agar default dan aturan sama dengan HTTP. Galat (termasuk `HttpException`) dikembalikan sebagai hasil tool `isError`; sukses berisi teks JSON dan `structuredContent`. Role demo: daftar akun/publikasi kosong, tool publish/metrik/cancel/retry publikasi melempar via `demo.assertPublishOrSocialAllowed`. Template di `create_job`: `TemplatesService.resolveForJob(userId, { templateId, useDefault })` mengambil template (`templateId` asing → `NotFoundException`; tanpa id → baris `isDefault`, atau null bila `useDefaultTemplate: false`/tidak ada default), menyanitasi pengaturannya, membuang sumber split screen (media/klip) yang sudah terhapus, dan mengembalikan jenis watermark (`image`/`video`) serta id outro milik user. `buildTemplateJobPayload()` (`templates/template-job-payload.ts`, murni) membangun body yang sama dengan web untuk render langsung (`resolveTemplateForWorkspace` + `onSubmit` di `routes/index.tsx`): clamp demo (3 klip, 60 s, transcript `youtube`, batas pindai 7200 s), `maxSourceSec` dibulatkan ke menit seperti pilihan kustom web, `captionStyle` hanya bila captions aktif, watermark gambar tanpa `chromaKey`, `sourceWatermark` tanpa nilai resolved (server meresolusi ulang dari URL), `outro: { outroId }`, `primarySource: null`. Bagian yang tidak bisa diterapkan dicatat di `templateSkipped` alih-alih membuat job gagal: watermark/outro terhapus, split screen dua panel tanpa sumber sekunder atau tiga panel tanpa gambar `panel-top`/`panel-bottom` (rentang MCP tidak membawa `panelImages`; twoSpeakers/facecam tetap false seperti di template), template `manual` tanpa `ranges` → `auto`, dan `reviewFirst` (alur preview butuh browser; job dirender langsung). Override argumen eksplisit diterapkan di helper; payload akhir tetap melewati `toDto(CreateJobDto, …)`. Paritas diuji terhadap helper web asli di `template-job-payload.spec.ts`. Wrapper `addTool()` melonggarkan tipe `registerTool` untuk menghindari TS2589 dengan zod 3.25; validasi runtime SDK tetap berjalan.
- **Isolasi Data:** Setiap operasi membaca, streaming, download, membatalkan, atau menghapus job/klip memverifikasi bahwa entitas tersebut terhubung dengan `userId` sesi aktif. Permintaan ke job/klip milik orang lain menghasilkan respons 404 Not Found.

## Aplikasi Web Front-end

Aplikasi web berada di `apps/web`:
- **Framework:** TanStack Start (SSR dan file-based routing) + TanStack Query untuk state manajemen server; Swiper React untuk carousel klip (Navigation, Pagination, A11y, breakpoint responsif).
- **Standar library — TanStack-first:** Setiap fitur baru memilih library TanStack sebelum dependency lain bila ada padanannya (Router/Start = routing, Query = state server, Form = form + validasi, Table = tabel, Virtual = virtualisasi). Form `login`, `register`, dan kartu pembuatan job di `/` memakai `@tanstack/react-form` untuk validasi klien berpesan EN/ID. Kartu job memakai nilai field TanStack Form sebagai satu-satunya sumber kebenaran; posisi dan perbesaran Potong bebas juga tersimpan di form. Mode, pilihan reframe, takarir, dan opsi terkait tetap memakai state komponen. Draft review (`saveReviewDraft`) membaca store form, sementara prefill regenerate (`/?from`) mengisi field lewat `form.setFieldValue`; alur preview tetap menggunakan nilai form terkini. Validasi mencakup sumber wajib (URL valid atau ID sumber lokal), batas pindai kustom 1–600 menit, jumlah klip 1–10, durasi 15–180 detik, dan rentang manual 1–10 dengan end > start.
- **Shell dan dashboard:** Area aplikasi memakai sidebar navigasi menuju dashboard dan `/jobs/`, header sticky dengan navigasi ponsel, pencarian klien-side atas URL klip terbaru, preferensi bahasa/tema, dan sign out. Item Keluar di menu akun memakai `variant="destructive"` pada `DropdownMenuItem`, bukan hover `--accent`. Tema terang: label dan ikon `--destructive` di atas tint `--destructive` 10%. Tema gelap: latar hover tetap tint `--destructive` 20%, dan label serta ikon beralih ke `--foreground` karena `--destructive` (`#ef4444`) di atas tint itu jatuh di bawah kontras 4.5:1. Dashboard menampilkan composer tunggal dengan mode otomatis/manual tersegmen, daftar job aktif/gagal, dan carousel klip Swiper dengan dialog pemutar. Route `/jobs/` menggunakan `GET /api/jobs` melalui Query untuk menampilkan seluruh pekerjaan dalam baris responsif. Light theme memakai kanvas abu terang dan surface putih; dark theme memakai kanvas arang, surface gelap, dan aksen mint untuk tindakan utama serta state terpilih.
- **Komponen UI:** Komponen modular shadcn/ui berbasis Radix UI, termasuk dialog player aksesibel, ikon Lucide, dan utility `tw-animate-css`.
- **Tailwind CSS v4:** Styling modern menggunakan engine Tailwind v4.
- **Server Produksi:** Dijalankan menggunakan runtime `srvx` (`srvx --prod -s ../client dist/server/server.js`).
- **Internal Reverse Proxy:** Route `/api/$` mem-proxy permintaan HTTP ke NestJS via `API_INTERNAL_URL` (default `http://localhost:3000`). Cookie autentikasi web tetap *same-origin*. Proksi meneruskan stream permintaan `/api/clips/import` dan seluruh turunannya langsung ke NestJS.
- **Standar UI (Antislop):** Setiap pekerjaan pembuatan/perubahan UI diwajibkan memuat skills Antislop (core `antislop` + `antislop-ui`, dan skill turunannya sesuai konteks: `antislop-layoutmobile`, `antislop-human`, `antislop-copywriting`) sebelum menulis komponen.
- **Internasionalisasi (i18n):** Mendukung Bahasa Inggris (EN, default) dan Bahasa Indonesia (ID), disimpan di cookie `clipper_language`.
- **Tema:** Mendukung tema `light`, `dark`, dan `system`, disimpan di cookie `clipper_theme`.
- **Halaman & Rute Utama:**
  - `/login`: Masuk dengan email & password, mengarahkan ke dashboard.
  - `/register`: Pendaftaran akun (hanya aktif jika belum ada user atau `ALLOW_REGISTRATION=true`).
  - `/` (`apps/web/src/routes/index.tsx`): Workspace untuk sumber utama, opsi render, monitor/seam Split Screen, dan Tinjau Momen. `/?from=<jobId>` memulihkan sumber dan pengaturan Split Screen bersama opsi render lainnya.
  - `apps/web/src/components/media-source-picker.tsx` dipakai untuk Video A dan B: URL, unggah/pilih/hapus aset lokal, atau pilih klip terbaru milik pengguna. `split-screen-panel.tsx` mengatur urutan/label/trim B-roll, panel, fit, volume, dan mode pencocokan.
  - `apps/web/src/components/review-panel.tsx` menampilkan `split-timeline-editor.tsx` pada kartu kandidat; edit untuk kandidat terpilih dikirim sebagai `ranges[].splitTimeline` saat render.
  - `/jobs/`: Daftar seluruh job pengguna dari `GET /api/jobs`, status/tahap, progres job aktif, jumlah klip, usia relatif; diakses dari sidebar dan navigasi header mobile.
  - `/jobs/$jobId` (`apps/web/src/routes/jobs.$jobId.tsx`): detail progres SSE, pemutar hasil dan sumber lokal, ringkasan rasio/urutan panel/mode/volume serta daftar B-roll, pembatalan, unduh, buat ulang, dan hapus klip.

## Bot Telegram (`apps/telegram-bot`)

- **Runtime:** Node 22, ESM TypeScript (`tsc` → `dist/`, `rewriteRelativeImportExtensions` agar sumber `.ts` juga jalan dengan `node --experimental-strip-types`). `grammy` long polling (`allowed_updates: message, callback_query`) dengan plugin `@grammyjs/auto-retry` (maks. 3 percobaan, tunggu ≤ 60 detik untuk 429/5xx). Tidak membuka port.
- **Batas akses ke DartClip:** hanya `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport` ke `DARTCLIP_MCP_URL` dengan header `Authorization: Bearer ${DARTCLIP_API_TOKEN}`; satu klien baru per panggilan (`src/mcp.ts`, timeout 120 detik), jadi tidak ada sesi yang perlu dipulihkan setelah API restart. Hasil tool `isError` menjadi `McpToolError` (pesan aman ditampilkan); sukses dibaca dari `structuredContent`. Satu-satunya HTTP lain: unduh file `GET <origin DARTCLIP_MCP_URL>/api/clips/:id/download` dengan token yang sama, di-stream dan dihentikan bila melebihi 50 MB (lalu fallback ke link).
- **Allow-list:** middleware pertama; `ctx.from.id` di luar `TELEGRAM_ALLOWED_USER_IDS` → callback dijawab "Bot ini privat.", pesan di chat pribadi dibalas sekali, grup diabaikan.
- **Callback data:** `createCallbackMap` menyimpan aksi di memori dengan kunci acak 16 karakter base64url (< 64 byte), terikat ke ID pengguna, TTL 24 jam, maksimal 5000 entri (tertua dibuang). Restart = tombol lama kedaluwarsa.
- **Pemantauan job (`src/jobs.ts`):** satu tracker per `user:jobId`; `get_job` tiap 15 detik, berhenti di status terminal atau setelah 2 jam; galat MCP sesaat hanya di-log. Pesan status tunggal diedit bila teks berubah dan sudah ≥ 45 detik (selalu pada status terminal). Pengiriman klip diserialkan; `sendVideo` dengan tombol Publish/Caption/Jadwalkan.
- **Publish via tombol (`src/bot.ts`, `src/flows.ts`):** `get_clip` + `list_social_accounts` (akun `needsReconnect` disaring). Target: YouTube `title` = `platformCaptions.youtube.title` atau judul klip (tanpa `<`/`>`, ≤ 100), `privacy` pilihan (default `private`); TikTok `mode: 'inbox'`; caption = varian `platformCaptions[platform]` + hashtag, fallback caption umum + hashtag, dipotong 5000 (YouTube) / 2200. `publish_clip` hanya setelah tombol konfirmasi; sesi ditandai selesai agar ketukan ganda tidak menerbitkan dua kali. Jadwal: `parseScheduleTime` (`besok HH:MM`, `hari ini HH:MM`, `+Nj`, ISO; tanpa offset = +07:00) → `scheduledAt` ISO UTC. Input jadwal ditunggu 10 menit.
- **Perintah template:** `/templates` menampilkan hasil `list_templates` (default ditandai, plus ringkasan). `/clip` menerima `t:"nama"` atau `t:nama` (`_` tanpa kutip menjadi spasi). `matchTemplate` mengabaikan huruf: nama persis menang, selain itu satu awalan unik; ambigu atau tidak dikenal dibalas daftar nama dan job tidak dibuat. Tanpa `t:` bot tidak mengirim `templateId`, jadi server menerapkan template default. Pesan status di `jobs.ts` menambah baris `Template: <nama>` bila `create_job` mengembalikan `templateName`.
- **Agen (`src/agent.ts`):** `POST ${LLM_BASE_URL}/chat/completions` dengan `model = LLM_MODEL`, `tools` = hasil `listTools()` MCP yang dikonversi `toOpenAiTools` (JSON Schema `inputSchema` → `function.parameters`, `properties` default `{}`). Maks. 8 iterasi, timeout 150 detik, riwayat teks 20 pesan per pengguna di memori, satu permintaan agen per pengguna sekaligus. `GUARDED_TOOLS` (`publish_clip`, `schedule_job_publish`, `cancel_job`, `cancel_publication`, `retry_publication`) diintersepsi `runAgentTool`: bot mengirim ringkasan + tombol "Ya, …"/"Batal" dan mengembalikan `{status: 'awaiting_confirmation'}` ke LLM; tool dijalankan hanya saat tombol ditekan. `create_job`/`retry_job` sukses otomatis memasang pemantauan job (nama template dari hasil `create_job` ikut ke pesan status). Nama tool di luar daftar MCP ditolak. Prompt sistem: bila pengguna menyebut template, pakai `templateId` dari `list_templates`; bila tidak, biarkan template default.
- **Keamanan log:** `createRedactor` menghapus token bot, token API, kunci LLM, serta pola `dc_…`/`bot<id>:…` dari pesan galat; isi permintaan tidak di-log.
- **Shutdown:** SIGINT/SIGTERM → abort semua fetch/polling, `bot.stop()`, tunggu tracker, keluar (paksa setelah 10 detik).
- **Variabel lingkungan** (divalidasi zod saat start; galat hanya menyebut nama variabel): `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS` (ID numerik dipisah koma), `DARTCLIP_MCP_URL`, `DARTCLIP_API_TOKEN` (`dc_…`), `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (default `clipper-llm`), `BOT_LANGUAGE` (`id` default / `en`; dipakai sebagai `captionLanguage` job dan bahasa agen).
- **Test:** `pnpm --filter telegram-bot test` (`node --experimental-strip-types --test src/*.spec.ts`): parsing perintah/argumen, jadwal Asia/Jakarta, callback map, target publish & ringkasan, intersepsi guarded tool, loop agen dengan LLM palsu, konversi skema, config/redaksi, dan smoke test klien MCP terhadap server MCP Streamable HTTP in-process (Bearer, `isError`).

## Keteramatan Status LLM

Worker memantau konfigurasi dan status LLM melalui Redis:
- Setiap 30 detik (dan setiap kali panggilan inferensi selesai), worker menulis payload status ke Redis key `worker:status:llm` dengan TTL 90 detik.
- Payload mencakup: `configured` (apakah variabel env lengkap), `model` (nama model LLM yang digunakan), `lastCall` (`{ok, at, error}`), dan `updatedAt`.
- API menyediakan endpoint `GET /api/system/llm-status`.
- Front-end menampilkan badge status real-time di antarmuka (LLM siap, model yang aktif, atau peringatan bila worker offline / pemanggilan gagal).

## Konfigurasi Deployment Dokploy

Seluruh aplikasi di-deploy pada VPS tunggal di bawah project Dokploy `clipper`.

| Service | Tipe | Image / Build | Volume Mount | Domain / Routing | Catatan |
| --- | --- | --- | --- | --- | --- |
| `clipper-api` | Application | Dockerfile `apps/api` | Bind `/srv/storage/clips` → `/data/clips` | `https://api-clipper.rencraft.site` | Menjalankan `prisma migrate deploy` saat boot |
| `clipper-web` | Application | Dockerfile `apps/web` | — | `https://clipper.rencraft.site` | Server srvx TanStack Start, reverse proxy `/api/*` |
| `clipper-worker` | Application | Image Rust dari `worker-rust/Dockerfile` | Bind `/srv/storage/clips` → `/data/clips` | Tanpa domain eksternal | CLI Rust + bridge BullMQ; perlu untuk Split Screen/media lokal |
| `clipper-telegram-bot` | Application | Dockerfile `apps/telegram-bot` (build context root) | — | Tanpa domain (long polling keluar ke Telegram) | Satu replika saja (dua instance long polling bentrok); env bot di tabel di bawah |
| Postgres | Database | PostgreSQL Dokploy | Volume internal | Internal | Database relasional untuk API |
| Redis | Database | Redis Dokploy | Volume internal | Internal | Broker BullMQ (`clip-jobs`, `previews`), cancel keys, LLM heartbeat |

Akses jaringan publik dilindungi menggunakan **Cloudflare Tunnel** yang mengarahkan domain publik ke port internal container di server.

### Image Worker Rust

`worker-rust/Dockerfile` membangun `dartclip-worker`; image runtime menyertakan FFmpeg/ffprobe, yt-dlp, dan font. Container berjalan sebagai UID/GID `10001:10001`; volume `CLIPS_DIR` harus dapat ditulis oleh user tersebut. CLI menjalankan `self-check` saat boot sebelum bridge BullMQ. Worker Python masih ada untuk alur Reference Edit (`reference-jobs`), yang tidak dikonsumsi bridge Rust; jangan arahkan kedua worker ke antrean fitur ini.

### Variabel Lingkungan

| Variabel | Digunakan Oleh | Keterangan |
| --- | --- | --- |
| `DATABASE_URL` | API | Connection string PostgreSQL Dokploy internal |
| `REDIS_URL` | API, worker | Connection string Redis Dokploy internal |
| `CLIPS_DIR` | API, worker | Lokasi mount volume bersama (`/data/clips`) |
| `PORT` | API, web | Port listener HTTP (default 3000) |
| `ALLOW_REGISTRATION` | API | Boolean (`true`/`false`), membuka pendaftaran pengguna tambahan |
| `SOCIAL_TOKEN_KEY` | API | Kunci AES-256 32 byte dalam base64 atau hex untuk enkripsi token akun sosial dan rahasia aplikasi yang disimpan dari Settings. Wajib saat menyimpan secret baru |
| `PUBLIC_WEB_URL` | API | Opsional; origin web untuk callback/redirect OAuth (default `https://clipper.rencraft.site`). Desktop tidak memakai nilai ini |
| `GOOGLE_CLIENT_ID` | API | Opsional; fallback client ID YouTube bila Settings YouTube belum lengkap |
| `GOOGLE_CLIENT_SECRET` | API | Opsional; fallback client secret YouTube bila Settings YouTube belum lengkap |
| `INSTAGRAM_CLIENT_ID` | API | Opsional; fallback client ID Instagram bila Settings Instagram belum lengkap |
| `INSTAGRAM_CLIENT_SECRET` | API | Opsional; fallback client secret Instagram bila Settings Instagram belum lengkap |
| `INSTAGRAM_CONFIG_ID` | API | Opsional; config id Facebook Login. Env tetap opsional supaya Instagram Login lama jalan. Settings menganggap Instagram lengkap hanya bila config id ikut tersimpan |
| `TIKTOK_CLIENT_KEY` | API | Opsional; fallback client key TikTok bila Settings TikTok belum lengkap |
| `TIKTOK_CLIENT_SECRET` | API | Opsional; fallback client secret TikTok bila Settings TikTok belum lengkap |
| `API_INTERNAL_URL` | Web | URL upstream API untuk reverse proxy server (mis. `http://clipper-api:3000`) |
| `TELEGRAM_BOT_TOKEN` | Bot Telegram | Token dari @BotFather |
| `TELEGRAM_ALLOWED_USER_IDS` | Bot Telegram | ID pengguna Telegram yang dilayani, numerik dipisah koma |
| `DARTCLIP_MCP_URL` | Bot Telegram | URL MCP, mis. `https://clipper.rencraft.site/api/mcp` (atau `http://clipper-api:3000/api/mcp` internal); origin-nya juga dipakai untuk unduh klip |
| `DARTCLIP_API_TOKEN` | Bot Telegram | Token API `dc_…` dari `/settings` milik akun yang dipakai bot |
| `BOT_LANGUAGE` | Bot Telegram | `id` (default) atau `en` |
| `LLM_BASE_URL` | Worker, bot Telegram | URL endpoint OpenAI-compatible (mis. OpenRouter / OpenCode Go) |
| `LLM_API_KEY` | Worker, bot Telegram | Kunci API untuk otentikasi LLM |
| `LLM_MODEL` | Worker, bot Telegram | Nama model LLM untuk pemilihan momen dan refinement batas; bot memakai model yang sama untuk agen chat (default bot `clipper-llm`, harus mendukung tool calling) |
| `LLM_VISION_MODEL` | Worker Rust | Model deskripsi B-roll multimodal; default `clipper-vision` |
| `STT_BASE_URL`, `STT_API_KEY`, `STT_MODEL` | Worker Rust | Layanan transkripsi; endpoint/kunci mengikuti LLM jika kosong, model default `groq/whisper-large-v3-turbo` |
| `LLM_REFINE` | Worker | Pass-2 refinement batas momen oleh LLM; default aktif, matikan dengan `0`/`false`/`no`/`off` |
| `MIN_FREE_GB` | Worker | Ambang batas ruang disk minimum (default `5.0`) |
| `YTDLP_COOKIES_FILE` | Worker (Rust + Python), desktop | Opsional. Path cookies.txt (Netscape) dari browser yang sudah login. Bila diisi, semua panggilan `yt-dlp` (metadata, subtitle, section/unduh, probe format, live) memakai `--cookies <path>` agar video yang wajib login bisa diunduh. Jangan commit file ini |. Desktop: Pengaturan > Cookie YouTube menyimpan teks cookies.txt ke `<data_dir>/cookies.txt` (0600, maks 2 MiB) lewat `PATCH /settings` (`ytdlpCookies`, `clearYtdlpCookies`; `GET` mengembalikan `hasYtdlpCookies`) dan mengatur env ini ke file itu saat boot/simpan
| `YTDLP_COOKIES_FILE` (web per-user) | API + `worker-rust/bridge.mjs` | Web multi-user: `PUT/GET/DELETE /api/ytdlp-cookies` (sesi login saja, bukan API token) menyimpan cookies.txt terenkripsi AES-256-GCM (`SOCIAL_TOKEN_KEY`) di `users.ytdlpCookiesEnc`. Tiap payload antrean job/preview/frame/media/editor/source-info membawa `ytdlpCookiesEnc` bila user punya cookies. Bridge mendekripsi ke file sementara 0600, menyetel `YTDLP_COOKIES_FILE` hanya untuk subprocess task itu, lalu menghapusnya. Worker butuh `SOCIAL_TOKEN_KEY` yang sama dengan API. Tanpa cookies user, subprocess mewarisi env worker (cookie bersama opsional) |
| `LOG_LEVEL` | Worker | Tingkat logging (`INFO`, `DEBUG`, dsb.) |

## Testing

- **Worker Rust:** Unit test di `dartclip-core` mencakup normalisasi timeline, layout/fit panel, resolusi path lokal, dan penempatan takarir pada seam, termasuk uji integrasi tiga panel yang memeriksa panel merah/biru, gradasi tepi video pada pratinjau dan ekspor, audio utama, serta zoom/geser banner pada mode Fill dan Fit + blur. Suite Python tetap tersedia di `worker/tests/`.
- **API desktop Rust:** `cargo test -p dartclip-local-api` menguji migrasi SQLite lama, media multipart/range/delete, template create/update/pruning, source-info, lifecycle job/SSE/cancel/retry, editor, dan poster hook.
- **API (Node):** Contract spec via `node --experimental-strip-types` untuk validasi DTO cancel, delete job, retry job (kepemilikan, status gate, salinan konfigurasi, jalur create yang sama), description, reframe, captions, aspect ratio (persistensi, normalisasi `twoSpeakers` ke `false` di luar 9:16, ukuran output worker), manual ranges/preservasi title-reason, batas pemindaian sumber `maxSourceSec`, pemulihan status job basi, preview momen, penghapusan klip, kriptografi scrypt, sanitasi caption/hashtag, AES-256-GCM token sosial, serta PKCE/URL OAuth (`apps/api/src/**/*.spec.ts`, dijalankan lewat `pnpm --filter api test`).
- **Verifikasi CLI tanpa Redis:** `dartclip-worker --task job --payload-file <path>` memproses payload job langsung, dengan keluaran JSONL.

## Render Layout Tiga Panel

Kirim `splitScreen.layout = "three_panel"` bersama dua gambar unggahan milik pengguna di `clips`, berurutan atas lalu bawah; tanpa `layout`, perilaku split screen lama tidak berubah. Resolver API menolak layout ini bila klip bukan tepat dua gambar unggahan. Renderer Rust melewati timeline B-roll, menyusun panel (default 480/960/480 px, mengikuti `topPct`/`bottomPct` dengan tinggi genap) pada kanvas 1080×1920 lewat filter `vstack`, dan memakai graf yang sama (`three_panel_graph`) untuk frame pratinjau maupun ekspor sehingga gradasi tepi video konsisten.

Zoom dan geser banner diterapkan oleh `framed_panel_filter` (`rust/crates/dartclip-core/src/split_screen.rs`) per banner atas/bawah; video tengah tidak terpengaruh. Fill: `scale` ke ukuran panel × zoom dengan `force_original_aspect_ratio=increase`, lalu `crop` panel pada offset `(in_w-W)*(1-panX/100)/2` (sama untuk Y). Fit + blur: latar tetap cover + `gblur`, gambar tajam di-`scale` contain × zoom lalu di-`overlay` pada `(W-w)/2 + panX/200*|W-w|`. Zoom 1 dan pan 0 menghasilkan string filter yang identik dengan graf sebelumnya. Pratinjau web menghitung kotak gambar dalam piksel render (tinggi banner genap, `roundEven` pada kotak skala zoom) lalu menormalisasi ke persen (`threePanelBannerSize`, `bannerImageRect` di `apps/web/src/lib/split-screen.ts`), selaras dengan `framed_panel_filter`. Interaksi pratinjau: wheel zoom hanya dengan Ctrl/⌘ di atas banner; di `pointer-coarse`, geser banner memerlukan tombol Move (kelas `touch-none` hanya pada mode itu). Template ruang kerja menyimpan nilai ini setelah sanitasi (`sanitizeTemplateSplitScreen`: zoom dibulatkan 2 desimal, pan dibulatkan ke bilangan bulat, keduanya di-clamp). Gambar hasil generate berukuran ≥ 2 MiB dikodekan ulang (JPEG/PNG) dan diperkecil bertahap sebelum disimpan, sehingga tetap di bawah batas unggah watermark 2 MiB.

## Masukan & Ulasan Pengguna (User Feedback)

- **Skema DB & Migrasi:** Model Prisma `Feedback` (`feedbacks`, migrasi `20261129000000_user_feedback`) menyimpan `userId` (FK `users.id`, cascade), `jobId` opsional (FK `jobs.id`, `SetNull`), `rating` (`Int`, 1–5), `category` (`general` | `clip_quality` | `speed` | `feature_request` | `bug`), `comment` (`String?`, maks. 1000 karakter), `source` (`menu` | `post_generate` | `job_details`), `pagePath` (`String?`, maks. 120 karakter), dan `createdAt`, dengan indeks pada `(userId, createdAt)`, `(jobId)`, `(rating)`, dan `(createdAt)`.
- **Kontrak Shared (`packages/shared/src/index.ts`):** Mengekspor `FEEDBACK_CATEGORIES`, `FEEDBACK_SOURCES`, `FEEDBACK_RATING_MIN/MAX`, `FEEDBACK_COMMENT_MAX`, `FEEDBACK_DAILY_LIMIT` (10), event `'feedback_submitted'` di `USER_EVENT_TYPES`, tipe `CreateFeedbackRequest`, `FeedbackItemResponse`, `MyFeedbackResponse`, `AdminFeedbackRow`, `AdminFeedbackResponse`, serta `totalFeedback` dan `averageRating` pada `AdminOverviewResponse.kpis`.
- **API (`apps/api/src/feedback/*` & `apps/api/src/admin/*`):**
  - `POST /api/feedback`: validasi DTO `CreateFeedbackDto`, batas harian 10 masukan/24 jam per pengguna (429 Too Many Requests), verifikasi kepemilikan `jobId` bila dikirim (404 jika bukan milik pengguna), sanitasi komentar dan `pagePath`, serta pencatatan event `feedback_submitted`.
  - `GET /api/feedback/me`: 20 masukan terbaru milik pengguna aktif (dipakai untuk menampilkan riwayat singkat dan mendeteksi job yang sudah diulas).
  - `GET /api/admin/overview`, `GET /api/admin/feedback`, `GET /api/admin/feedback/export.csv`: KPI total/rata-rata rating, tabel filterable/paginated dengan ringkasan distribusi 1–5 bintang, dan ekspor CSV aman terhadap formula injection via `escapeCsvCell`.
- **Front-end (`apps/web/src/components/feedback.tsx`):** `FeedbackForm` dibangun dengan `@tanstack/react-form` + `@tanstack/react-query`, star rating radiogroup aksesibel keyboard & sentuh (44px di ponsel), dan copy EN/ID di `apps/web/src/lib/i18n.tsx`. Terpasang di `WorkspaceShell` (`chrome.tsx`: sidebar, topbar, footer via `ResponsiveDialog`), inline di panel hasil `/` (`index.tsx`) dan `/jobs/$jobId` (`jobs.$jobId.tsx`) saat job berstatus `done`/`failed`, serta tabel ulasan di `/admin` (`admin.tsx`).

## Aset Banner Siap Unggah

Banner kanal 2560×1440 asli (sekitar 2,52 MB per berkas) berada di `~/Downloads/DartClip-Subchannels/<kanal>/`. Salinan siap unggah ada di `artifacts/upload-ready/*.webp` (comedy, gaming, podcast, sport; 30–33 KB per berkas, jauh di bawah batas 2 MiB) dan dibuat ulang dengan `cwebp -q 88 <asli>.png -o artifacts/upload-ready/<nama>.webp`. Bukti render tiga panel (pratinjau dan ekspor 1 detik) tersimpan di `artifacts/verification/`.

## Workspace editor klip

Route `/clips/$clipId/edit` memakai `WorkspaceShell` mode full-bleed (`apps/web/src/components/chrome.tsx`) dan `GET /api/clips/:id/editor` untuk membaca klip dan pengaturan. Antarmuka dibangun dengan pola NLE workspace melalui empat modul utama: `apps/web/src/routes/clips_.$clipId.edit.tsx` (toolbar studio, monitor dengan switch Split/Source/9:16 Output serta toggle Pratinjau Hook & Safe Zone, overlay interaktif `WatermarkOverlay` mode `embedded` di atas video output standar maupun kanvas 9:16 `EditorCropPreview` untuk drag multi-lapisan watermark, `SourceWatermarkOverlay`, dan `SubtitleOverlay` `positionY`, inspector 3 tab Framing/Hook & Text/Brand & Outro, pintasan keyboard yang aman terhadap elemen fokus, dialog konfirmasi overwrite, dock simpan mobile, dan copy EN/ID penuh di `apps/web/src/lib/i18n.tsx`), `apps/web/src/components/editor-crop-preview.tsx` (`EditorCropPreview` kanvas output 9:16 real-time + `EditorSourceCropOverlay` drag/resize kotak crop ternormalisasi sejajar letterbox video), `apps/web/src/components/editor-timeline.tsx` (`EditorTimeline` transport, timecode `MM:SS.d`, input numerik In/Out, ruler scrubbing, pegangan trim awal/akhir, dan track V1/T1/FX), serta `apps/web/src/components/editor-brand-panel.tsx` (`EditorBrandPanel` untuk daftar multi-lapisan watermark hingga `WATERMARK_MAX_PER_JOB` dengan `WatermarkManager`, urutan z-order, slider ukuran/opasitas, chroma key watermark video, kontrol lengkap source watermark + deteksi `/api/jobs/source-info`, dan pilihan outro). Helper murni trim/timecode/crop preset dan normalisasi payload simpan (`prepareEditorSaveSettings`, `sanitizeEditorWatermarks`, `sanitizeEditorOutro` yang menghapus `filePath`/`mimeType`/`layerId`/`durationSec` demi memenuhi skema ketat cloud API maupun desktop local API) diuji di `apps/web/src/lib/clip-editor.ts` & `clip-editor.spec.mjs`.

Simpan bersifat asinkron di cloud API (`apps/api/src/clips/clip-editor.service.ts`) maupun desktop local API (`rust/crates/dartclip-local-api/src/editor.rs`): `POST /api/clips/:id/editor` dengan `{settings, mode}` (`overwrite` atau `new`) memvalidasi dan menjalankan render di latar belakang, lalu langsung membalas `202 {renderId, status: 'rendering'}`.

Di cloud API, sisa alur (tunggu worker, verifikasi output, commit compare-and-set `editorRevision`, hapus file lama, cleanup) berjalan di background task dengan timeout 10 menit dan timer pengaman (`WAIT_MS` + 30 detik). Payload editor menambahkan `renderDeadlineMs` agar worker bisa menyelaraskan fallback unduhan dengan budget tunggu API. Cloud API menyimpan status render in-memory (TTL 1 jam, batas 500) dengan progress worker (`stage`, `percent`, `message`) + `elapsedSec`, menyediakan `GET /api/clips/:id/editor/renders/:renderId`, `GET /api/clips/editor/renders/active` (`clipIds`, detail `active[]`, dan hasil terminal terbaru `finished[]`), serta `POST /api/clips/:id/editor/renders/:renderId/cancel` untuk membatalkan render aktif. `GET /api/clips/:id/editor` juga memuat `lastRender` (gagal terbaru, bukan cancel) agar error tetap terlihat saat editor dibuka ulang.

Untuk job sumber URL (YouTube dan sejenisnya), pratinjau crop editor tidak lagi memakai stream klip yang sudah dirender. Cloud API (`apps/api/src/clips/clip-editor-source.service.ts`) mengantre task worker Rust `editor-source` (antrean `captions`) yang mengunduh segmen trim, mentranskode ke MP4 H.264/AAC ≤720p dengan `faststart`, menulis ke staging `CLIPS_DIR/.editor-source/staging/<runId>/` (direktori worker-writable `01777`, mengikuti pola `media-actions`), lalu mempromosikan ke cache `CLIPS_DIR/.editor-source/cache/<fingerprint>/source.mp4` (deduplikasi per fingerprint, TTL 24 jam, batas 64 entri, maks. 2 unduhan aktif). Slot unduhan (maks. 2) dipegang hingga job BullMQ `editor-source` terminal (`completed`/`failed`) atau batas pemantauan ganda (2+2 menit) dengan pembatalan Redis ulang; bridge Rust mematikan proses `editor-source` setelah 9 menit; saat `waitUntilFinished` timeout API men-set Redis `cancel:<jobId>` (bridge memeriksa untuk task `editor-source` sama seperti render job). `GET /api/clips/:id/editor` membalas `settings` dari database tetapi opsional menerima query `sourceStart`/`sourceEnd` hanya untuk persiapan stream (`sourcePrep`, `sourceUrl`, `sourceTimelineOffset` mengikuti rentang itu, tanpa menulis ulang setting tersimpan). `POST /api/clips/:id/editor/source/retry` menerima body JSON `{ start, end }` untuk rentang yang sama; byte-range `GET /api/clips/:id/editor/source/:fingerprint` memvalidasi kepemilikan dan kecocokan fingerprint+file cache, dengan state persiapan diindeks per `clipId:fingerprint` (bukan satu slot per klip). Pembatalan timeout memakai `SET cancel:<jobId> 1 EX 3600` (sintaks ioredis). Unggahan/klip lokal tetap memakai `browserSourceUrl` langsung (`/api/media/.../file` atau `/api/clips/.../stream`). Web (`clips_.$clipId.edit.tsx`) memuat editor dasar lalu, bila facecam aktif pada job URL, query terpisah (`clip-editor-source` + kunci trim) ke GET dengan rentang trim form; simpan diblokir tanpa pratinjau asli siap; fallback stream klip dinonaktifkan saat facecam aktif; desktop memakai persiapan `editor_source` untuk job URL dengan kontrak yang sama.

Di desktop local API (`dartclip-local-api`), `RenderStore` dalam memori `AppState` tetap melacak status render per `renderId` (TTL 1 jam, batas 500) dan kunci per klip dengan `RenderGuard` RAII yang melepas kunci saat task selesai/gagal. Modul `editor_source` (in-memory, tanpa Redis) memanggil `Pipeline::run_editor_source` langsung dengan semaphore 2 slot, cache `CLIPS_DIR/.editor-source/cache/<fingerprint>/source.mp4` (fingerprint SHA-256 32 hex sama cloud), staging TTL, dan `CancellationToken` per fingerprint. `GET /api/clips/{id}/editor` menerima `sourceStart`/`sourceEnd` opsional dan membalas `sourcePrep`, `sourceUrl`, `sourceTimelineOffset` untuk job URL; unggahan lokal tetap `GET /api/clips/{id}/editor/source` (tanpa fingerprint) dengan offset 0. `POST /api/clips/{id}/editor/source/retry` (`202`/`200`, body `{start,end}`) dan byte-range `GET /api/clips/{id}/editor/source/{fingerprint}` mengikuti kontrak cloud. Endpoint cancel render desktop belum tersedia, sehingga tombol Cancel disembunyikan pada runtime desktop.

Web memulai polling status dari `activeRender` saat muat dan dari `renderId` pada 409 simpan (~2 detik via TanStack Query `refetchInterval`); saat `done` semua query di-invalidate dan mode `new` membuka `clipId` baru; saat `failed` error ditampilkan; 404 mengarahkan ke daftar klip. Poller global `use-editor-renders` di `EditorRenderPoller` (runtime cloud) memantau `GET /api/clips/editor/renders/active` setiap 3 detik saat aktif / 15 detik saat idle, menampilkan lencana progress+elapsed pada `ClipCard`/`ClipPlayerDialog`, menampilkan toast outcome lintas halaman (sukses dengan aksi buka editor klip hasil, gagal dengan alasan), dan tidak menampilkan toast gagal untuk render yang dibatalkan pengguna.
# Three-panel source preview

`WorkspaceLayoutPreview.sourceVideoUrl` receives the existing playable source URL from the workspace. The middle panel bounds the video element; `object-contain` implements Fit and `object-cover` implements Fill. Panel percentage changes update those bounds directly. No source URL is invented for embedded providers. The export pipeline continues using the panel-sized contain/blur filter in `dartclip-core/src/split_screen.rs`; the interactive source preview does not render that background blur.

### Hook text motion
The motion applies to the hook text block only. `resolveHookMotion` (`apps/web/src/lib/hook-motion.ts`) returns opacity, scale, and a vertical offset; `HookThumbnailOverlay` applies them to `.hook-headline` with the individual `opacity`/`scale`/`translate` properties, so template transforms (Tape Slam tilt) still apply. The media, scrim, accent rule, and frame do not move. Presets stay distinct: fade changes opacity only (cubic ease-out in, cubic ease-in out); zoom changes scale only and slide changes the offset only, both at full opacity with a smoothstep ease-in-out and no overshoot. Zoom starts at 88% scale and slide travels 6% of the frame height. The 900 ms preview has independent 260 ms entrance and exit windows with a hold between them; playback and timeline seeking derive the frame from clip-relative time, while replay drives a local 900 ms clock. `prefers-reduced-motion` skips the preview motion. The selected pair is `hookMotion.entrance` and `hookMotion.exit` (`none`, `fade`, `zoom`, or `slide`), saved on the job (`hookMotionEntrance` / `hookMotionExit`, default `none`) and on clip editor settings. Create, retry, edit, snapshot, queue payloads, workspace templates, and the desktop local API all carry the pair. Rust `hook_thumbnail::render_hook_layers` writes the flat poster plus two intro layers: a background PNG (media, scrim, template artwork, Editorial/Comic Pop accent rule) and an RGBA text PNG (headline and its card), with alpha recovered by painting the text over black and over white. `hook_thumbnail::intro` keeps the previous `zoompan` filter on the flat poster for `none`/`none`. Any other pair holds the background still and animates only the text layer with `geq` (same curves and travel as the preview), then overlays it. Entrance runs through the first 0.26s and exit ends on the last intro frame. The Python worker (`worker/clipper/hook_thumbnail.py`) still keyframes the whole frame and is not on the live render path. The intro is not lengthened and no extra concat stage is added. Prisma migration `20261202090000_hook_motion` adds `Job.hookMotionEntrance` and `Job.hookMotionExit`.
