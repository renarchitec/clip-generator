# Changelog

## v0.1.46 - 2026-12-28

### Improvements

- Navigation now sits in the sidebar on desktop. The source form is at the top of Workspace with a paste-link button, and the preview is larger.
  <!-- id: Navigasi kini berada di sidebar pada desktop. Formulir sumber ada di bagian atas Workspace dengan tombol tempel tautan, dan pratinjau lebih besar. -->

### Fixes

- Merging clips with a new hook no longer leaves old title intro cards in the result, and existing clips do not need to be re-rendered.
  <!-- id: Menggabungkan klip dengan hook baru tidak lagi menyisakan kartu intro judul lama di hasil, dan klip yang sudah ada tidak perlu dirender ulang. -->

## v0.1.45 - 2026-12-26

### Fixes

- DartClip now creates captions even when the AI reply has a small formatting mistake. This applies to the main caption and the versions for YouTube, TikTok, and Instagram.
  <!-- id: DartClip kini tetap membuat caption meskipun ada kesalahan format kecil pada jawaban AI. Ini berlaku untuk caption utama dan versi YouTube, TikTok, serta Instagram. -->

## v0.1.44 - 2026-12-26

### New Features

- Added Top, Middle, and Bottom positions for live hook overlays in Workspace and Clip Editor. Preview and export use the saved position on Web and Desktop.
  <!-- id: Menambahkan posisi Atas, Tengah, dan Bawah untuk overlay hook langsung di Workspace dan Editor Klip. Pratinjau dan ekspor memakai posisi tersimpan di Web dan Desktop. -->

### Improvements

- Updated the default analytics address, legal-page attribution, and Wikimedia contact information to use `rencraft.tech`.
  <!-- id: Memperbarui alamat analitik bawaan, kredit di halaman legal, dan info kontak Wikimedia agar memakai `rencraft.tech`. -->
- Workspace shows errors only for the job you open. You can still retry any failed job from Jobs.
  <!-- id: Workspace hanya menampilkan galat untuk job yang sedang dibuka. Semua job gagal tetap bisa dicoba ulang di halaman Jobs. -->

### Fixes

- Opted out of 9router Token Saver for caption requests and added diagnostics for failed caption generation.
  <!-- id: Permintaan caption menonaktifkan Token Saver 9router. Kegagalan pembuatan caption dicatat untuk diagnosis. -->

## v0.1.43 - 2026-12-21

### New Features

- Add up to 10 text and image layers to a clip. Move, resize, and reorder them directly on the Clip Editor canvas.
  <!-- id: Tambahkan hingga 10 lapisan teks dan gambar pada klip. Pindahkan, ubah ukuran, dan atur urutannya langsung di kanvas Editor Klip. -->

### Improvements

- The desktop app now installs the Deno runtime and refreshes yt-dlp automatically once it is a week old, so YouTube downloads keep working without a manual update.
  <!-- id: Aplikasi desktop kini memasang runtime Deno dan memperbarui yt-dlp secara otomatis setelah berusia seminggu, sehingga unduhan YouTube tetap berjalan tanpa pembaruan manual. -->

### Fixes

- Fix **Save & re-run** and **Regenerate** failing on desktop for split-screen jobs with "filePath is not allowed in split screen clips".
  <!-- id: Memperbaiki **Simpan & jalankan ulang** dan **Buat ulang** yang gagal di desktop untuk job split-screen dengan pesan "filePath is not allowed in split screen clips". -->
- Fix intermittent 403 errors when downloading YouTube videos on desktop.
  <!-- id: Memperbaiki error 403 yang kadang muncul saat mengunduh video YouTube di desktop. -->

## v0.1.42 - 2026-12-19

### New Features

- Reframe and Speaker Focus now work on the main video in **Split Screen**, for both two-panel and three-panel layouts. Choose **Reframe main video** to apply your reframe settings to the main panel.
  <!-- id: Bingkai ulang dan Fokus Pembicara kini berlaku pada video utama di **Split Screen**, baik untuk tata letak dua panel maupun tiga panel. Pilih **Bingkai ulang video utama** agar pengaturan bingkai ulang dipakai pada panel utama. -->
- Speaker Focus follows the active speaker in the main panel and falls back to panel fit when no face is detected.
  <!-- id: Fokus Pembicara mengikuti pembicara yang sedang aktif di panel utama dan kembali ke fit panel jika wajah tidak terdeteksi. -->

### Improvements

- Choose **Use panel fit** to restore the default main panel fit at any time.
  <!-- id: Pilih **Ikuti pengaturan panel** untuk mengembalikan fit panel utama bawaan kapan saja. -->
- Frame previews in Review Moments show the reframed result at the start of each moment, using the panel media you picked.
  <!-- id: Pratinjau frame di Tinjau Momen kini menampilkan hasil pembingkaian pada awal momen, lengkap dengan media panel yang Anda pilih. -->
- The reframe notice now reads "Two Speakers and Facecam use their own framing", since split layouts no longer ignore reframe.
  <!-- id: Catatan bingkai ulang kini berbunyi "Dua pembicara dan facecam memakai pembingkaiannya sendiri", karena tata letak terpisah tidak lagi mengabaikan bingkai ulang. -->

### Fixes

- Fix split-screen layouts ignoring Reframe and Speaker Focus. The main panel now follows your choice instead of always using the default fit.
  <!-- id: Memperbaiki tata letak split-screen yang mengabaikan Bingkai ulang dan Fokus Pembicara. Panel utama kini mengikuti pilihan Anda, bukan selalu memakai fit bawaan. -->

## v0.1.41 - 2026-12-17

### New Features

- Choose from 20 new caption styles, bringing the total to **25 presets** plus **Custom**. Web, Desktop, and the Rust ASS renderer share the same presets and use the fonts already included with DartClip.
  <!-- id: Pilih dari 20 gaya takarir baru. Kini tersedia **25 preset** dan opsi **Kustom**. Versi web, desktop, dan perender ASS di Rust menggunakan preset yang sama dengan font bawaan DartClip. -->
- Filter presets by **Viral**, **Gaming**, **Podcast**, **Editorial**, or **Aesthetic** in Workspace and Clip Editor. Compare fonts, colors, and word highlights in live previews on each preset tile.
  <!-- id: Di Ruang Kerja dan Editor Klip, saring preset berdasarkan kategori **Viral**, **Gim**, **Siniar**, **Editorial**, atau **Estetik**. Bandingkan font, warna, dan sorotan kata langsung lewat pratinjau kecil di setiap kartu preset. -->

### Improvements

- Web and desktop previews now show **Studio Paper** and **Mint Cream** without a dark text shadow, keeping captions sharp on light backgrounds just like the ASS export (`Shadow=0`).
  <!-- id: Pratinjau web dan desktop kini menampilkan **Studio Paper** dan **Mint Cream** tanpa bayangan gelap pada teks. Takarir di atas latar terang tetap tajam seperti pada hasil ekspor ASS (`Shadow=0`). -->

### Fixes

- Fix OAuth links that failed to open when using **+ Add account** or **Reconnect** for YouTube, Instagram, or TikTok in **Settings > Connected accounts**. DartClip Desktop now accepts `&`, `=`, and `%` in OAuth query strings. On Windows, it opens the browser directly with `ShellExecuteW` instead of `cmd /C start`.
  <!-- id: Memperbaiki tautan OAuth yang gagal terbuka saat memilih **+ Tambah akun** atau **Hubungkan ulang** untuk YouTube, Instagram, atau TikTok di **Pengaturan > Akun terhubung**. DartClip Desktop kini menerima karakter `&`, `=`, dan `%` dalam parameter URL OAuth. Di Windows, DartClip membuka peramban langsung melalui `ShellExecuteW` sebagai pengganti `cmd /C start`. -->

## v0.1.40 - 2026-12-17

### New Features

- Preview YouTube clips in **Manual moments** without scanning the video first. Press Play on a moment to watch its parts in order, skip gaps and stop at the end of the last part.
  <!-- id: Putar pratinjau klip YouTube di **Momen manual** tanpa memindai video terlebih dahulu. Tekan Putar pada kartu momen untuk menonton semua bagian secara berurutan. Pemutar melewati jeda dan berhenti di akhir bagian terakhir. -->

### Improvements

- Choose **Create directly** or **Review moments** in the video source bar above the Layout preview. Use **Scan moments** in the same bar to review suggestions, or **Create clips now** at the bottom of **Tools & Settings** for direct creation.
  <!-- id: Pilih **Langsung buat klip** atau **Tinjau momen** di panel sumber video di atas pratinjau tata letak. Gunakan **Pindai momen** di panel yang sama untuk meninjau saran, atau **Buat klip sekarang** di bagian bawah **Alat & Pengaturan** untuk langsung membuat klip. -->

### Fixes

- Remove the duplicate **Scan moments** button from the empty review panel when scanning is available in the source bar.
  <!-- id: Menghapus tombol **Pindai momen** kedua dari panel tinjauan yang masih kosong saat tombol tersebut sudah tersedia di panel sumber video. -->

## v0.1.39 - 2026-12-15

### New Features

- Add an inline YouTube timeline preview player in Review Moments across candidate, transcript cue, merged multi-segment, and selected summary cards that streams directly from YouTube without downloading the source video, auto-stops at segment end (and auto-advances across merged segments), works across Web and Desktop (`?mode=review` loopback bridge with strict SHA-256 CSP), and falls back to `youtu.be/<ID>?t=` when embedded playback is restricted.
  <!-- id: Menambahkan pemutar pratinjau linimasa YouTube langsung di Tinjau Momen untuk kartu kandidat, baris transkrip, gabungan multi-segmen, dan ringkasan pilihan yang memutar langsung dari YouTube tanpa mengunduh video sumber, berhenti otomatis di akhir segmen (serta lanjut otomatis antar segmen gabungan), berjalan di Web maupun Desktop (jembatan loopback `?mode=review` dengan CSP SHA-256 ketat), dan menyediakan tautan cadangan `youtu.be/<ID>?t=` saat pemutaran tertanam dibatasi. -->

### Improvements

- Place direct clip creation (**Create directly** with primary **Create clips now** button) above the Workspace preview alongside clearly optional **Review moments (optional)** so users can start clipping immediately without extra steps.
  <!-- id: Menampilkan pembuatan klip langsung (**Langsung buat klip** dengan tombol utama **Buat klip sekarang**) di atas pratinjau Ruang Kerja berdampingan dengan opsi **Tinjau momen (opsional)** yang jelas agar pengguna dapat langsung membuat klip tanpa langkah tambahan. -->

## v0.1.38 - 2026-12-14

### New Features

- Add an icon-first quick actions menu on `/jobs` Card and List views with Edit clip or Edit settings, Regenerate, and guarded Delete with confirmation for terminal jobs.
  <!-- id: Menambahkan menu aksi cepat berbasis ikon di tampilan Kartu dan Daftar `/jobs` berisi Edit klip atau Edit pengaturan, Buat ulang, serta Hapus dengan konfirmasi yang hanya aktif untuk job berstatus selesai, gagal, atau dibatalkan. -->
- Add Workspace Manual unmerge/split-back (immediate and hydrated) and in-editor Replace and Add B-roll controls in Clip Editor with draft preview and `sourceIdentity` cache invalidation.
  <!-- id: Menambahkan pisah kembali (unmerge) pada Workspace Manual (langsung maupun setelah dimuat ulang) serta kontrol Ganti dan Tambah B-roll di Clip Editor dengan pratinjau draf dan invalidasi cache `sourceIdentity`. -->

### Fixes

- Preserve per-row primary and B-roll cuts (`splitParts`) when merging clips in Workspace Manual, and fix Clip Editor bottom B-roll mismatch by persisting `resolvedSplitTimeline` and aligning active-part editing.
  <!-- id: Mempertahankan potongan jalur utama dan B-roll per baris (`splitParts`) saat menggabungkan klip di Workspace Manual, serta memperbaiki ketidakcocokan B-roll bawah di Clip Editor dengan menyimpan `resolvedSplitTimeline` dan menyelaraskan pengeditan bagian aktif. -->

## v0.1.37 - 2026-12-13

### Improvements

- Compact the `/jobs` Card View into a denser responsive 2-to-6 column grid (`2` mobile, `3` sm, `4` tablet, `5` desktop, `6` wide) with high-contrast thumbnail corner overlays for status and clip count, a compact 2-line footer, and cleanly separated mobile touch hit targets while preserving List View and bulk selection.
  <!-- id: Memadatkan tampilan Kartu `/jobs` menjadi grid responsif 2 hingga 6 kolom (`2` ponsel, `3` sm, `4` tablet, `5` desktop, `6` layar lebar) dengan overlay sudut thumbnail berkontras tinggi untuk status dan jumlah klip, footer ringkas 2 baris, serta area sentuh mobile yang terpisah rapi tanpa mengubah tampilan Daftar maupun pemilihan massal. -->
- Update remaining `rencraft.site` URLs across the app, desktop defaults, and documentation to `dartclip.app` and `studio.dartclip.app`.
  <!-- id: Memperbarui sisa URL `rencraft.site` di seluruh aplikasi, setelan bawaan desktop, dan dokumentasi ke `dartclip.app` dan `studio.dartclip.app`. -->

## v0.1.36 - 2026-12-13

### New Features

- Add Multi-Crop Free Canvas and Picture-in-Picture layouts with up to 4 independent crop layers from the primary video, supporting free canvas placement, resizing, z-order controls, and quick presets (Stack, Side-by-Side, PiP) in standalone Free Crop (9:16, 1:1, 16:9) and inside the Primary Video panel of 2-panel and 3-panel Split Screen across Workspace, Sync & Cut, and Clip Editor (including live 3-panel Clip Editor preview), backed by a single-decode FFmpeg compositor with even-pixel preview and render parity across Cloud and Desktop.
  <!-- id: Menambahkan tata letak Multi-Crop Free Canvas dan Picture-in-Picture hingga 4 lapisan crop independen dari video utama, mendukung penempatan kanvas bebas, pengubahan ukuran, pengaturan urutan lapisan, serta preset cepat (Tumpuk, Berdampingan, PiP) pada Free Crop mandiri (9:16, 1:1, 16:9) maupun di dalam panel Video Utama pada Layar Terbagi 2-panel dan 3-panel di Ruang Kerja, Sinkronisasi & Potong, serta Clip Editor (termasuk pratinjau langsung 3-panel di Clip Editor), didukung kompositor FFmpeg dekode tunggal dengan paritas piksel genap antara pratinjau dan hasil render di Cloud maupun Desktop. -->
- Add an icon-first List and Card view switcher on `/jobs` (persisted in `localStorage`) with lazy clip poster and YouTube thumbnails, plus multi-select mode (up to 100 terminal jobs) and bulk delete (`POST /api/jobs/bulk-delete`) with confirmation dialog, write-ahead reversible file staging, and Cloud/Desktop parity.
  <!-- id: Menambahkan pengalih tampilan Daftar dan Kartu berbasis ikon di `/jobs` (tersimpan di `localStorage`) dengan poster klip dan thumbnail YouTube yang dimuat bertahap, serta mode pilih banyak (hingga 100 job selesai/gagal/dibatalkan) dan hapus massal (`POST /api/jobs/bulk-delete`) dengan dialog konfirmasi, staging berkas yang dapat dibatalkan, serta paritas Cloud dan Desktop. -->

## v0.1.35 - 2026-12-13

### New Features

- Merge 2 or more selected Review Moments (up to 30 cuts) into a single clip before rendering, with editable title and hook, overlap and quota validation, persistent drafts, and reversible unmerge.
  <!-- id: Menggabungkan 2 atau lebih momen Tinjau Momen terpilih (hingga 30 potongan) menjadi satu klip sebelum render, lengkap dengan judul dan hook yang bisa diedit, validasi tumpang tindih dan kuota, draf persisten, serta pisah kembali yang dapat dibatalkan. -->
- Add per-moment and shared Split Screen B-clip programs on merged Review clips to preserve each moment's B-roll (mixed videos or stills, independent sync offsets and loops, silent empty gaps, and per-part three-panel banners) or switch to shared B-roll without losing member selections, alongside sparse (>900s) Sync & Cut previews and durable per-clip editor snapshots across Review appends.
  <!-- id: Menambahkan program B-clip Layar Terbagi per momen maupun bersama pada klip gabungan Tinjau Momen untuk mempertahankan B-roll tiap momen (campuran video atau gambar, offset sinkronisasi dan pengulangan independen, jeda kosong senyap, serta banner tiga panel per bagian) atau beralih ke B-roll bersama tanpa kehilangan pilihan anggota, disertai pratinjau Sinkronisasi & Potong jarak jauh (>900 detik) dan snapshot editor per klip yang tahan terhadap penambahan Tinjau Momen. -->

### Fixes

- Keep Split Screen B-roll independent when cutting, trimming, or deleting segments on the primary or top track in Clip Editor and Workspace Sync & Cut, removing primary-to-B reflow, preserving offset-visible segments and loop phase, fixing swapped I/O shortcut routing, eliminating automatic join B-roll stutter, and ensuring Desktop composition forwards local B-roll timelines.
  <!-- id: Menjaga B-roll Layar Terbagi tetap independen saat memotong, memangkas, atau menghapus segmen pada jalur utama atau jalur atas di Clip Editor dan Sinkronisasi & Potong Ruang Kerja, menghapus reflow dari jalur utama ke B-roll, mempertahankan segmen terlihat akibat offset serta fase pengulangan, memperbaiki pintasan I/O saat jalur ditukar, menghilangkan tersendatnya B-roll pada sambungan otomatis, dan memastikan komposisi Desktop meneruskan linimasa B-roll lokal. -->

## v0.1.34 - 2026-12-11

### New Features

- Add an optional Loop B-roll toggle in Sync & Cut and Clip Editor so trimmed B-roll clips repeat across longer main videos in preview, timeline, and rendered output, with synced audio and offset support.
  <!-- id: Menambahkan tombol Ulangi B-roll opsional di Sinkronisasi & Potong dan Clip Editor agar klip B-roll yang dipangkas berulang sepanjang video utama yang lebih panjang pada pratinjau, linimasa, dan hasil render, dengan audio yang tetap sinkron serta dukungan offset. -->

### Fixes

- Keep explicit watermark-off, outro-off, and clip brief settings intact when applying or updating presets, navigating away from Workspace, or reloading the app.
  <!-- id: Menjaga pengaturan watermark mati, outro mati, dan arahan klip yang dipilih secara eksplisit tetap utuh saat menerapkan atau memperbarui preset, berpindah dari Ruang Kerja, atau memuat ulang aplikasi. -->
- Fix composition preview origin alignment for split-screen edits with non-zero cached source offsets.
  <!-- id: Memperbaiki keselarasan titik asal pratinjau komposisi pada edit split screen dengan offset sumber cache yang bukan nol. -->

## v0.1.33 - 2026-12-10

### Fixes

- Stitch multi-part Clip Editor previews from only the selected parts and reuse cached source footage instead of downloading a continuous 30-minute span, so clips spanning over 30 minutes load quickly without cutting off later parts.
  <!-- id: Menyambung pratinjau multi-bagian di Clip Editor hanya dari bagian yang dipilih serta memakai ulang video sumber di cache tanpa mengunduh rentang utuh 30 menit, sehingga klip yang membentang lebih dari 30 menit dimuat cepat tanpa memotong bagian akhir. -->
- Keep Save as new edits isolated from the original clip so B-clip, split-screen, and draft changes no longer leak back when reopening the source clip in Clip Editor.
  <!-- id: Menjaga perubahan Simpan baru tetap terpisah dari klip asli agar pengaturan B-clip, split screen, dan status draf tidak bocor kembali saat klip sumber dibuka ulang di Clip Editor. -->

## v0.1.32 - 2026-12-10

### Fixes

- Fix a workspace crash on launch (React error #185) when starting with clean storage or saved two-part manual drafts from earlier versions.
  <!-- id: Memperbaiki crash ruang kerja saat aplikasi dibuka (React error #185) pada penyimpanan kosong atau draf manual dua bagian dari versi sebelumnya. -->

## v0.1.31 - 2026-12-10

### New Features

- Add 20 new hook templates with live previews in the workspace, clip editor, and clip merge dialog.
  <!-- id: Menambahkan 20 template hook baru lengkap dengan pratinjau langsung di ruang kerja, editor klip, dan dialog gabung klip. -->
- Add a frame-accurate clip editor timeline with video filmstrips, editable timed captions, and motion presets.
  <!-- id: Menambahkan linimasa editor klip presisi frame lengkap dengan filmstrip video, subtitle berwaktu yang bisa diedit, dan preset gerak. -->
- Add multi-part manual moments with up to 30 segments per moment and the option to combine multiple moments into one clip.
  <!-- id: Menambahkan momen manual multi-bagian hingga 30 segmen per momen serta opsi menggabungkan beberapa momen menjadi satu klip. -->
- Publish direct desktop installer downloads and a one-click local setup prompt alongside the optional AI comparison on the landing page.
  <!-- id: Menyediakan tautan unduh installer desktop langsung dan prompt pemasangan lokal satu klik di samping perbandingan AI opsional pada halaman utama. -->

### Improvements

- Move the public website to dartclip.app and the web studio to studio.dartclip.app with branded error pages and updated link previews.
  <!-- id: Memindahkan situs publik ke dartclip.app dan studio web ke studio.dartclip.app lengkap dengan halaman galat bermerek dan pratinjau tautan terbaru. -->
- Reuse downloaded source footage across overlapping cuts and when opening Auto mode clips in the Clip Editor.
  <!-- id: Memakai ulang video sumber yang sudah diunduh untuk potongan yang beririsan dan saat membuka klip mode Auto di Editor Klip. -->
- Prepare longer Sync & Cut preview ranges with scaled wait budgets so long source clips load more reliably.
  <!-- id: Menyiapkan rentang pratinjau Sinkronisasi & Potong yang lebih panjang dengan batas waktu adaptif agar klip sumber panjang dimuat lebih stabil. -->

### Fixes

- Reject incomplete Sync & Cut source previews instead of caching truncated footage, and show clear failure reasons inline.
  <!-- id: Menolak pratinjau sumber Sinkronisasi & Potong yang terpotong agar tidak tersimpan di cache, serta menampilkan alasan kegagalan secara jelas. -->
- Edit and re-render merged clips in Clip Editor without URL errors, including clips merged in earlier versions.
  <!-- id: Edit dan render ulang klip hasil gabung di Clip Editor tanpa error URL, termasuk klip yang sudah digabung di versi sebelumnya. -->

## v0.1.30 - 2026-12-09

### New Features

- Paste images directly from the clipboard into B-clip and image upload controls.
  <!-- id: Menempel gambar langsung dari clipboard ke kontrol unggah B-clip dan gambar. -->
- Launch the public DartClip blog with search, category filters, and Indonesian and English reading support.
  <!-- id: Meluncurkan blog publik DartClip lengkap dengan pencarian, filter kategori, serta dukungan baca Bahasa Indonesia dan Inggris. -->

### Improvements

- Improve search indexing and link preview cards across the landing site and blog pages.
  <!-- id: Meningkatkan pengindeksan pencarian dan pratinjau tautan di seluruh halaman utama serta blog. -->

### Fixes

- Fix job details layout overflow and clipped video previews on narrower screens.
  <!-- id: Memperbaiki luapan tata letak detail job dan pratinjau video yang terpotong pada layar lebih sempit. -->

## v0.1.29 - 2026-12-07

### Improvements

- Keep cloud source previews private to the account that created them.
  <!-- id: Menjaga pratinjau sumber di cloud tetap privat untuk akun pembuatnya. -->
- Skip downloading unused B-roll footage and reuse matching Find Moment video segments.
  <!-- id: Melewati unduhan B-roll yang tidak terpakai dan memakai ulang segmen video Find Moment yang sesuai. -->

### Fixes

- Stop bounded cuts from falling back to full video downloads on sources longer than 20 minutes.
  <!-- id: Menghentikan potongan berbatas agar tidak beralih ke unduhan penuh untuk video sumber berdurasi lebih dari 20 menit. -->

## v0.1.28 - 2026-12-07

### New Features

- Merge 2 to 10 finished clips with intro-hook options and stitch two ranges together before rendering.
  <!-- id: Menggabungkan 2 hingga 10 klip jadi lengkap dengan opsi intro hook serta menyambung dua rentang sebelum render. -->
- Open public self-hosted and local desktop build guides with English and Indonesian documentation.
  <!-- id: Membuka panduan self-hosting dan build desktop lokal lengkap dengan dokumentasi Bahasa Inggris dan Indonesia. -->

### Improvements

- Reuse already downloaded media when running repeat renders on the same source video.
  <!-- id: Memakai ulang media yang sudah diunduh saat menjalankan render ulang pada video sumber yang sama. -->

### Fixes

- Fix raw JSON appearing inside generated hook text.
  <!-- id: Memperbaiki teks JSON mentah yang sempat muncul di dalam kalimat hook hasil generasi. -->
