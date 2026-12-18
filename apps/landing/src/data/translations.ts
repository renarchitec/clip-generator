import seoData from '../../seo-data.json' with { type: 'json' }
import type { DownloadPlatform } from './site-config.ts'

export type Locale = 'id' | 'en'

type DemoChapter = {
  number: '01' | '02' | '03' | '04'
  startSec: number
  endSec: number
  timestamp: string
  title: string
  summary: string
}

type DownloadCard = {
  title: string
  description: string
  cta: string
  localDescription: string
  localCta: string
}
type SelfHostedCard = { title: string; badge: string; arch: string; description: string; cta: string }
type AiInstallPrompt = {
  heading: string
  badge: string
  description: string
  command: string
  copyLabel: string
  copiedLabel: string
}
type SystemSpecRow = { label: string; value: string }
type SystemRequirementsPlatform = {
  minimum: SystemSpecRow[]
  recommended: SystemSpecRow[]
  note: string
}
type Comparison = { feature: string; dartclip: string; socialVisuals: string; opusClip: string; submagic: string }
type LlmModeColumn = {
  badge: string
  title: string
  summary: string
  items: string[]
}

export type LandingCopy = {
  meta: { title: string; description: string }
  nav: {
    githubStarLabel: string
    brandLabel: string; links: Record<'studio' | 'demo' | 'comparison' | 'download' | 'faq' | 'blog' | 'changelog', string>
    downloadCta: string; webDemoCta: string; menuLabel: string; closeMenuLabel: string
    themeLightLabel: string; themeDarkLabel: string; langToggleLabel: string
  }
  hero: {
    headlineBefore: string; headlineAccent: string; headlineAfter: string
    subheadline: string; primaryCta: string; secondaryCta: string; watchDemoCta: string; repoAccessCta: string
    metaLine: string; demoMetaLine: string; repoMetaLine: string
    monitorLabels: Record<'scene' | 'source' | 'output' | 'realRenderBadge' | 'play' | 'pause' | 'mute' | 'unmute' | 'mode' | 'sourceMode' | 'outputMode' | 'platformView' | 'platformSwitcherAria', string>
  }
  studio: {
    kicker: string; heading: string; subheading: string
    tabs: Record<'frame' | 'captions' | 'branding', string>
    aspectRatio: string; reframeMode: string; captionPreset: string
    hookToggle: string; hookInputLabel: string; hookInputPlaceholder: string; hookEmptyError: string
    safeZoneToggle: string; watermarkToggle: string; outroToggle: string; playbackToggle: string
    resetLabel: string
    realOutputLabel: string; overlayPreviewLabel: string; muteLabel: string; unmuteLabel: string; realRenderNote: string
    illustrationBadge: string; illustrationNote: string
    specs: Record<'aspectRatio' | 'reframeMode' | 'captionPreset' | 'audio' | 'hookDuration', string>
  }
  marquee: {
    eyebrow: string
    title: string
    subtitle: string
    allLabel: string
    sourceBadge: string
    pauseLabel: string
    resumeLabel: string
  }
  demo: {
    kicker: string
    heading: string
    subheading: string
    badge: string
    playLabel: string
    pauseLabel: string
    replayLabel: string
    playAria: string
    pauseAria: string
    replayAria: string
    chaptersAria: string
    timelineAria: string
    chapters: DemoChapter[]
  }
  webDemo: {
    kicker: string
    badge: string
    heading: string
    subheading: string
    highlights: string[]
    panelTitle: string
    metaRows: { label: string; value: string }[]
    primaryCta: string
    secondaryCta: string
  }
  architecture: {
    kicker: string; heading: string; subheading: string
    tableLabel: string; dartclipBadge: string; footnote: string
    columnHeaders: Comparison
    rows: Comparison[]
  }
  llmComparison: {
    kicker: string
    heading: string
    subheading: string
    withoutLlm: LlmModeColumn
    withLlm: LlmModeColumn
    footnote: string
  }
  download: {
    kicker: string; heading: string; subheading: string; repoOpenSubheading: string
    freeNote: string; demoNotice: string; repoOpenNotice: string
    latestReleaseBadge: string; disabledBadge: string; disabledCta: string; localBuildBadge: string
    releaseNotesHint: string
    macosCard: DownloadCard; windowsCard: DownloadCard; selfHostedCard: SelfHostedCard
    aiInstall: AiInstallPrompt
    requirementsJumpLabel: string
  }
  systemRequirements: {
    kicker: string
    heading: string
    subheading: string
    tablistLabel: string
    tabs: Record<DownloadPlatform, string>
    minimumTitle: string
    minimumTag: string
    recommendedTitle: string
    recommendedTag: string
    platforms: Record<DownloadPlatform, SystemRequirementsPlatform>
  }
  donate: {
    heading: string; inlineNote: string; triggerLabel: string
    dialog: Record<'title' | 'subtitleNotReady' | 'subtitleReady' | 'channelNotReadyBadge' | 'openChannelCta' | 'qrAlt' | 'qrHint' | 'repoCta' | 'closeLabel', string>
  }
  faq: { kicker: string; heading: string; items: { question: string; answer: string }[] }
  closing: { headingBefore: string; headingAccent: string; subheading: string; demoSubheading: string; repoSubheading: string; downloadCta: string; webDemoCta: string; repoCta: string }
  footer: { tagline: string; productLinksHeading: string; projectLinksHeading: string; webDemoLabel: string; privacyLabel: string; termsLabel: string; donateLabel: string; copyright: string }
  blog: {
    metaTitle: string
    metaDescription: string
    kicker: string
    headingBefore: string
    headingAccent: string
    subheading: string
    searchLabel: string
    searchPlaceholder: string
    clearSearchLabel: string
    categoriesLabel: string
    allCategories: string
    activeTagPrefix: string
    clearTagLabel: string
    featuredBadge: string
    readingTimeSuffix: string
    readArticleCta: string
    loadingLabel: string
    loadingPostLabel: string
    emptyTitle: string
    emptyBody: string
    emptyHomeCta: string
    filteredEmptyTitle: string
    filteredEmptyBody: string
    resetFiltersCta: string
    errorTitle: string
    errorBody: string
    retryCta: string
    paginationLabel: string
    prevPageLabel: string
    nextPageLabel: string
    pageCounterPrefix: string
    backToBlog: string
    publishedLabel: string
    updatedLabel: string
    copyLinkLabel: string
    copiedLinkLabel: string
    tagsHeading: string
    relatedHeading: string
    emptyContentFallback: string
    notFoundPostTitle: string
    notFoundPostBody: string
    notFoundPostCta: string
  }
  changelog: {
    metaTitle: string
    metaDescription: string
    kicker: string
    headingBefore: string
    headingAccent: string
    subheading: string
    releasesCountSingular: string
    releasesCountPlural: string
    latestBadge: string
    allReleasesCta: string
    copyLinkLabel: string
    copiedLinkLabel: string
    githubReleaseLabel: string
    githubReleaseTooltip: string
    categories: Record<'New Features' | 'Improvements' | 'Fixes', string>
    emptyTitle: string
    emptyBody: string
    emptyCta: string
    errorTitle: string
    errorBody: string
    errorCta: string
    homeCta: string
  }
  errors: {
    notFound: {
      signalLabel: string
      statusText: string
      metaTitle: string
      metaDescription: string
      headingBefore: string
      headingAccent: string
      body: string
      pathLabel: string
      homeCta: string
      blogCta: string
      releasesCta: string
      monitorFooter: string
    }
    serverError: {
      signalLabel: string
      statusText: string
      metaTitle: string
      metaDescription: string
      headingBefore: string
      headingAccent: string
      body: string
      reloadCta: string
      homeCta: string
      monitorFooter: string
    }
  }
}

export const TRANSLATIONS: Record<Locale, LandingCopy> = {
  id: {
    meta: seoData.locales.id.meta,
    nav: {
      githubStarLabel: 'Bintangi DartClip di GitHub',
      brandLabel: 'DartClip', links: { studio: 'Studio', demo: 'Demo', comparison: 'Perbandingan', download: 'Unduh', faq: 'FAQ', blog: 'Blog', changelog: 'Changelog' },
      downloadCta: 'Unduh Gratis', webDemoCta: 'Coba Demo Web', menuLabel: 'Menu', closeMenuLabel: 'Tutup menu',
      themeLightLabel: 'Pakai tema terang', themeDarkLabel: 'Pakai tema gelap', langToggleLabel: 'Switch to English',
    },
    hero: {
      headlineBefore: 'Dari video panjang', headlineAccent: 'jadi klip pendek', headlineAfter: 'di komputermu.',
      subheadline: 'Tempel URL YouTube, TikTok, atau Instagram. Pilih momennya, atur framing dan caption, lalu render di komputer sendiri tanpa langganan bulanan.',
      primaryCta: 'Unduh Gratis', secondaryCta: 'Coba Demo Web', watchDemoCta: 'Tonton video demo',
      repoAccessCta: 'Jalankan desktop lokal atau self-hosted dari GitHub',
      metaLine: 'Gratis diunduh · macOS (Apple Silicon & Intel) · Windows 64-bit',
      demoMetaLine: 'Demo web aktif sekarang untuk uji coba alur kerja di browser',
      repoMetaLine: 'Demo web aktif · Repo GitHub terbuka untuk self-hosted & desktop lokal',
      monitorLabels: {
        scene: 'Klip contoh', source: 'Sumber', output: 'Hasil', realRenderBadge: 'Hasil render DartClip',
        play: 'Putar klip', pause: 'Jeda klip', mute: 'Matikan suara', unmute: 'Nyalakan suara',
        mode: 'Mode tampilan video', sourceMode: 'Lihat sumber', outputMode: 'Lihat klip',
        platformView: 'Tampilan platform', platformSwitcherAria: 'Pilih pratinjau platform',
      },
    },
    studio: {
      kicker: 'Pratinjau interaktif', heading: 'Coba framing dan caption',
      subheading: 'Tonton klip hasil render DartClip, atau buka pratinjau untuk mencoba layout, preset caption, dan panduan safe zone.',
      realOutputLabel: 'Hasil render asli', overlayPreviewLabel: 'Pratinjau overlay',
      muteLabel: 'Matikan suara klip', unmuteLabel: 'Nyalakan suara klip',
      realRenderNote: 'Klip ini ditampilkan sebagaimana dirender oleh DartClip. Pengaturan pratinjau tidak mengubah file video.',
      illustrationBadge: 'Ilustrasi framing',
      illustrationNote: 'Ilustrasi skema framing untuk mode ini. Mode Facecam menampilkan klip asli hasil render DartClip.',
      tabs: { frame: 'Framing', captions: 'Caption', branding: 'Branding' },
      aspectRatio: 'Rasio aspek', reframeMode: 'Mode framing', captionPreset: 'Preset caption',
      hookToggle: 'Tampilkan kartu pembuka', hookInputLabel: 'Teks kartu pembuka', hookInputPlaceholder: 'Tulis kalimat pembuka',
      hookEmptyError: 'Isi teks untuk menampilkan kartu pembuka.', safeZoneToggle: 'Panduan safe zone 9:16',
      watermarkToggle: 'Watermark contoh', outroToggle: 'Outro contoh', playbackToggle: 'Putar atau jeda pratinjau',
      resetLabel: 'Reset pratinjau',
      specs: { aspectRatio: 'Rasio output', reframeMode: 'Framing', captionPreset: 'Caption', audio: 'Target audio', hookDuration: 'Durasi kartu pembuka' },
    },
    marquee: {
      eyebrow: 'Kategori video',
      title: 'Dari Gaming, Sport, sampai Comedy',
      subtitle: 'Contoh klip vertikal dari sesi siaran game, diskusi sepak bola, sketsa komedi, sampai obrolan podcast yang dirender di DartClip.',
      allLabel: 'Semua',
      sourceBadge: 'Pratinjau ringan',
      pauseLabel: 'Jeda pratinjau',
      resumeLabel: 'Lanjutkan pratinjau',
    },
    demo: {
      kicker: 'Demo platform',
      heading: 'Dari URL sampai klip siap unggah',
      subheading: 'Tonton rekaman singkat ruang kerja DartClip, atau klik salah satu dari empat langkah untuk langsung lompat ke bagiannya.',
      badge: 'Rekaman antarmuka',
      playLabel: 'Putar',
      pauseLabel: 'Jeda',
      replayLabel: 'Ulang',
      playAria: 'Putar video demo platform',
      pauseAria: 'Jeda video demo platform',
      replayAria: 'Putar ulang video demo dari awal',
      chaptersAria: 'Langkah video demo',
      timelineAria: 'Linimasa chapter video demo',
      chapters: [
        {
          number: '01',
          startSec: 0,
          endSec: 7,
          timestamp: '00:00',
          title: 'Masukkan URL & transkrip',
          summary: 'Tempel tautan YouTube, TikTok, atau Instagram, lalu pilih sumber transkrip seperti Live Chat + STT.',
        },
        {
          number: '02',
          startSec: 7,
          endSec: 18.03,
          timestamp: '00:07',
          title: 'Pilih momen & atur framing',
          summary: 'Centang momen terbaik beserta skornya, aktifkan layout facecam, lalu cek safe zone dan pratinjau hook 9:16.',
        },
        {
          number: '03',
          startSec: 18.03,
          endSec: 27.23,
          timestamp: '00:18',
          title: 'Proses render & hasil klip',
          summary: 'Klik Buat klip, pantau progres render 5 tahap secara langsung sampai ketiga klip selesai muncul di panel Hasil.',
        },
        {
          number: '04',
          startSec: 27.23,
          endSec: 34.92,
          timestamp: '00:27',
          title: 'Jelajahi daftar klip',
          summary: 'Gulir pustaka klip hasil render, lalu buka pemutar vertikalnya untuk pratinjau dan publikasi.',
        },
      ],
    },
    webDemo: {
      kicker: 'Demo platform web',
      badge: 'Mode uji coba · Kuota terbatas',
      heading: 'Coba langsung ruang kerja DartClip di browser',
      subheading: 'Ingin menguji alur kerja sebelum mengunduh aplikasi desktop atau menjalankan self-hosted? Buka demo web untuk langsung mencoba antarmuka dan proses klipnya.',
      highlights: [
        'Bisa langsung dicoba di browser tanpa instalasi lokal.',
        'Jumlah klip demo dibatasi. Akun demo tidak bisa menghubungkan akun media sosial.',
        'Untuk akses penuh tanpa batas paket, jalankan aplikasi desktop lokal atau deploy self-hosted di server sendiri.',
      ],
      panelTitle: 'Akses Demo Web',
      metaRows: [
        { label: 'Tujuan', value: 'Uji coba alur kerja' },
        { label: 'Kuota demo', value: 'Batas fitur & jumlah klip berlaku' },
        { label: 'Akses penuh', value: 'Aplikasi desktop atau self-hosted' },
      ],
      primaryCta: 'Buka Demo Platform Web',
      secondaryCta: 'Atau lihat opsi desktop & self-hosted',
    },
    architecture: {
      kicker: 'PILIH CARA KERJAMU', heading: 'Kontennya jalan. Tanpa tagihan bulanan.',
      subheading: 'Aplikasi tetap ada di perangkatmu, bahkan saat kamu lagi rehat bikin konten.',
      tableLabel: 'Perbandingan model akses', dartclipBadge: 'GRATIS',
      columnHeaders: { feature: 'Fitur', dartclip: 'DartClip', socialVisuals: 'SocialVisuals', opusClip: 'OpusClip', submagic: 'Submagic' },
      rows: [
        { feature: 'Pembayaran', dartclip: 'Gratis diunduh', socialVisuals: 'Sekali bayar', opusClip: 'Langganan bulanan', submagic: 'Langganan bulanan' },
        { feature: 'Akses', dartclip: 'Tetap di perangkatmu', socialVisuals: 'Lifetime', opusClip: 'Selama berlangganan', submagic: 'Selama berlangganan' },
        { feature: 'Generate', dartclip: 'Tanpa limit paket (Self-hosted LLM: BYOK)', socialVisuals: 'Tanpa limit', opusClip: 'Kuota paket', submagic: 'Kuota paket' },
        { feature: 'Proses video', dartclip: 'Di perangkat', socialVisuals: 'Di perangkat', opusClip: 'Cloud', submagic: 'Cloud' },
        { feature: 'Update', dartclip: 'Termasuk', socialVisuals: 'Termasuk', opusClip: 'Ikut paket', submagic: 'Ikut paket' },
      ],
      footnote: 'Kuota dan fitur layanan pembanding mengikuti paket masing-masing. Untuk fitur AI/LLM opsional di Self-hosted (maupun desktop), kamu memakai API key milikmu sendiri (BYOK).',
    },
    llmComparison: {
      kicker: 'AI opsional · Tanpa kunci wajib',
      heading: 'Tetap jalan penuh tanpa LLM. Tambahkan AI hanya saat butuh.',
      subheading: 'LLM tidak wajib di DartClip. Seluruh alur potong, framing, subtitle, dan render lokal bekerja tanpa API key AI, sementara menyambungkan API key LLM sendiri menambahkan otomasi opsional.',
      withoutLlm: {
        badge: 'Tanpa API key AI',
        title: 'Tanpa LLM',
        summary: 'Semua proses edit, framing, dan render lokal berjalan penuh tanpa perlu menyambungkan API key AI.',
        items: seoData.locales.id.llmComparison.withoutLlmItems,
      },
      withLlm: {
        badge: 'Opsional · BYOK',
        title: 'Dengan LLM',
        summary: 'Hubungkan API key LLM milikmu sendiri (BYOK) kapan saja kamu butuh otomasi berbasis AI.',
        items: seoData.locales.id.llmComparison.withLlmItems,
      },
      footnote: seoData.locales.id.llmComparison.footnote,
    },
    download: {
      kicker: 'Desktop & Self-hosted', heading: 'Unduh DartClip atau jalankan sendiri',
      subheading: 'Unduh installer desktop terbaru dari GitHub Releases untuk render lokal, atau jalankan versi web secara self-hosted di server milikmu sendiri.',
      repoOpenSubheading: 'Clone repositori GitHub untuk menjalankan aplikasi desktop di komputermu atau deploy versi web secara self-hosted di server sendiri.',
      freeNote: 'Gratis diunduh dari GitHub Releases. Tanpa paywall atau kredit bulanan yang hangus.',
      demoNotice: 'Akses pada deployment ini dibuka lewat Demo Platform Web di browser.',
      repoOpenNotice: 'Repositori GitHub terbuka dengan lisensi MIT. Clone untuk mem-build aplikasi desktop secara lokal atau pasang versi self-hosted di server sendiri.',
      latestReleaseBadge: 'Rilis terbaru',
      disabledBadge: 'Nonaktif',
      disabledCta: 'Tidak tersedia',
      localBuildBadge: 'Dari repo',
      releaseNotesHint: 'Catatan rilis GitHub menyertakan langkah membuka aplikasi desktop tanpa tanda tangan lokal di macOS dan Windows.',
      macosCard: {
        title: 'macOS',
        description: 'Installer .dmg untuk Mac Apple Silicon dan Intel di GitHub Releases. Panduan buka aplikasi tanpa tanda tangan tersedia di catatan rilis.',
        cta: 'Unduh untuk macOS',
        localDescription: 'Clone repositori GitHub untuk build dan jalankan aplikasi desktop lokal di Mac Apple Silicon maupun Intel.',
        localCta: 'Panduan lokal macOS',
      },
      windowsCard: {
        title: 'Windows',
        description: 'Installer -setup.exe untuk Windows 10 atau 11 (64-bit) di GitHub Releases. Panduan buka aplikasi tanpa tanda tangan tersedia di catatan rilis.',
        cta: 'Unduh untuk Windows',
        localDescription: 'Clone repositori GitHub untuk build dan jalankan aplikasi desktop lokal di Windows 64-bit.',
        localCta: 'Panduan lokal Windows',
      },
      selfHostedCard: {
        title: 'Self-hosted',
        badge: 'Server sendiri',
        arch: 'Versi web penuh · Penjadwalan & multi-akun',
        description: 'Jalankan workspace web penuh di server milikmu sendiri tanpa bergantung pada akses web terkelola. Cocok untuk tim, penjadwalan klip, dan publikasi multi-akun.',
        cta: 'Panduan self-host di GitHub',
      },
      aiInstall: {
        heading: 'Pasang lokal pakai agen AI',
        badge: 'Prompt agen AI',
        description: 'Salin prompt ini ke Claude Code, Cursor, Codex, atau agen coding lainnya untuk clone dan jalankan DartClip di perangkatmu tanpa buka GitHub dulu.',
        command: seoData.locales.id.aiInstallCommand,
        copyLabel: 'Salin prompt pasang lokal AI',
        copiedLabel: 'Prompt tersalin',
      },
      requirementsJumpLabel: 'Lihat kebutuhan sistem lengkap untuk desktop',
    },
    systemRequirements: {
      kicker: 'Kebutuhan sistem',
      heading: 'Spesifikasi untuk aplikasi desktop',
      subheading: 'Render video berlangsung langsung di komputermu. Pastikan perangkat memenuhi standar minimum berikut agar proses potong, caption, dan ekspor berjalan lancar.',
      tablistLabel: 'Pilih sistem operasi',
      tabs: { macos: 'macOS', windows: 'Windows' },
      minimumTitle: 'Minimum',
      minimumTag: 'Bisa jalan',
      recommendedTitle: 'Disarankan',
      recommendedTag: 'Render lebih cepat',
      platforms: seoData.locales.id.systemRequirements,
    },
    donate: {
      heading: 'Suka pakai DartClip? Traktir secangkir kopi.',
      inlineNote: 'DartClip gratis dipakai tanpa langganan. Kalau klipmu jadi lebih cepat kelar berkat app ini, traktiran kopi darimu ikut bantu biaya build dan update berikutnya.',
      triggerLabel: 'Traktir kopi',
      dialog: {
        title: 'Traktir kopi untuk DartClip', subtitleNotReady: 'Kanal traktiran kopi belum aktif saat ini. Terima kasih sudah ikut pakai DartClip.',
        subtitleReady: 'DartClip tetap gratis dipakai. Traktiran kopi sepenuhnya sukarela untuk membantu biaya build dan pengembangan.', channelNotReadyBadge: 'Belum aktif',
        openChannelCta: 'Buka halaman Saweria', qrAlt: 'Kode QR Saweria untuk donasi DartClip', qrHint: 'Scan lewat kamera HP atau aplikasi e-wallet', repoCta: 'Lihat di GitHub', closeLabel: 'Tutup',
      },
    },
    faq: {
      kicker: 'FAQ', heading: 'Yang sering ditanyakan',
      items: seoData.locales.id.faqItems,
    },
    closing: {
      headingBefore: 'Sudah nemu momennya?', headingAccent: 'Bikin klipnya.',
      subheading: 'Coba satu bagian dari stream atau podcast berikutnya. Pilih rentangnya dan render di komputermu.',
      demoSubheading: 'Coba langsung ruang kerja DartClip di browser. Tempel URL, pilih momennya, dan lihat hasil klipmu.',
      repoSubheading: 'Coba ruang kerja DartClip di browser, atau buka repositori GitHub untuk menjalankan desktop lokal dan self-hosted.',
      downloadCta: 'Unduh DartClip', webDemoCta: 'Coba Demo Web', repoCta: 'Lihat di GitHub',
    },
    footer: {
      tagline: 'Potong, atur framing, dan render klip di komputer sendiri.', productLinksHeading: 'Produk', projectLinksHeading: 'Proyek',
      webDemoLabel: 'Demo Web', privacyLabel: 'Privasi', termsLabel: 'Ketentuan', donateLabel: 'Traktir kopi', copyright: '© DartClip',
    },
    blog: {
      metaTitle: seoData.locales.id.blogMeta.title,
      metaDescription: seoData.locales.id.blogMeta.description,
      kicker: 'Jurnal Produk',
      headingBefore: 'Catatan rilis, tutorial,',
      headingAccent: 'dan panduan klip.',
      subheading: 'Pembaruan aplikasi, tips framing vertikal 9:16, serta catatan praktis seputar alur produksi klip pendek.',
      searchLabel: 'Cari artikel',
      searchPlaceholder: 'Cari judul atau topik...',
      clearSearchLabel: 'Hapus pencarian',
      categoriesLabel: 'Filter kategori artikel',
      allCategories: 'Semua',
      activeTagPrefix: 'Tag',
      clearTagLabel: 'Hapus filter tag',
      featuredBadge: 'Pilihan',
      readingTimeSuffix: 'mnt baca',
      readArticleCta: 'Baca artikel',
      loadingLabel: 'Memuat daftar artikel...',
      loadingPostLabel: 'Memuat isi artikel...',
      emptyTitle: 'Belum ada artikel yang terbit',
      emptyBody: 'Catatan rilis, tutorial framing, dan panduan kerja DartClip akan tampil di halaman ini begitu diterbitkan.',
      emptyHomeCta: 'Kembali ke beranda',
      filteredEmptyTitle: 'Tidak ada artikel yang cocok',
      filteredEmptyBody: 'Coba kata kunci lain atau tampilkan kembali semua kategori.',
      resetFiltersCta: 'Reset filter',
      errorTitle: 'Gagal memuat artikel',
      errorBody: 'Server konten belum merespons saat ini. Silakan muat ulang sebentar lagi.',
      retryCta: 'Muat ulang',
      paginationLabel: 'Navigasi halaman artikel',
      prevPageLabel: 'Halaman sebelumnya',
      nextPageLabel: 'Halaman berikutnya',
      pageCounterPrefix: 'Hal.',
      backToBlog: 'Semua artikel',
      publishedLabel: 'Diterbitkan',
      updatedLabel: 'Diperbarui',
      copyLinkLabel: 'Salin tautan artikel',
      copiedLinkLabel: 'Tautan disalin',
      tagsHeading: 'Topik terkait',
      relatedHeading: 'Artikel lainnya',
      emptyContentFallback: 'Isi lengkap artikel ini belum tersedia dalam bahasa yang dipilih.',
      notFoundPostTitle: 'Artikel tidak ditemukan',
      notFoundPostBody: 'Tautan ini mungkin sudah berubah atau belum memiliki artikel pada alamat tersebut.',
      notFoundPostCta: 'Lihat daftar artikel',
    },
    changelog: {
      metaTitle: seoData.locales.id.changelogMeta.title,
      metaDescription: seoData.locales.id.changelogMeta.description,
      kicker: 'Pembaruan Produk',
      headingBefore: 'Riwayat rilis,',
      headingAccent: 'versi demi versi.',
      subheading: 'Setiap fitur baru, peningkatan alur kerja, dan perbaikan pada aplikasi desktop serta studio web DartClip dicatat berurutan di sini.',
      releasesCountSingular: 'rilis',
      releasesCountPlural: 'rilis',
      latestBadge: 'Terbaru',
      allReleasesCta: 'Rilis di GitHub',
      copyLinkLabel: 'Salin tautan versi',
      copiedLinkLabel: 'Tautan versi disalin',
      githubReleaseLabel: 'Buka rilis di GitHub',
      githubReleaseTooltip: 'Lihat di GitHub',
      categories: {
        'New Features': 'Fitur Baru',
        Improvements: 'Peningkatan',
        Fixes: 'Perbaikan',
      },
      emptyTitle: 'Belum ada catatan rilis',
      emptyBody: 'Daftar pembaruan DartClip belum tersedia di halaman ini. Cek halaman GitHub Releases untuk installer dan riwayat rilis terbaru.',
      emptyCta: 'Buka GitHub Releases',
      errorTitle: 'Catatan rilis gagal dibaca',
      errorBody: 'Format berkas changelog tidak dapat diproses saat ini. Kamu tetap bisa melihat seluruh catatan rilis di GitHub Releases.',
      errorCta: 'Buka GitHub Releases',
      homeCta: 'Kembali ke beranda',
    },
    errors: {
      notFound: {
        signalLabel: 'NO SIGNAL',
        statusText: 'HALAMAN TIDAK DITEMUKAN',
        metaTitle: 'Halaman tidak ditemukan | DartClip',
        metaDescription: 'Alamat yang kamu buka tidak ditemukan di situs DartClip.',
        headingBefore: 'Halaman ini',
        headingAccent: 'tidak ditemukan.',
        body: 'Tautan yang kamu buka mungkin sudah dipindahkan, salah ketik, atau memang tidak tersedia di DartClip.',
        pathLabel: 'Alamat',
        homeCta: 'Kembali ke beranda',
        blogCta: 'Buka blog',
        releasesCta: 'Unduh rilis desktop',
        monitorFooter: 'FRAME KOSONG · 9:16',
      },
      serverError: {
        signalLabel: 'SIGNAL INTERRUPTED',
        statusText: 'TERJADI KESALAHAN',
        metaTitle: 'Terjadi kesalahan | DartClip',
        metaDescription: 'Halaman ini mengalami gangguan tak terduga. Muat ulang atau kembali ke beranda DartClip.',
        headingBefore: 'Terjadi gangguan',
        headingAccent: 'pada halaman.',
        body: 'Kesalahan tak terduga menghentikan tampilan halaman ini. Muat ulang untuk mencoba lagi, atau kembali ke beranda.',
        reloadCta: 'Muat ulang halaman',
        homeCta: 'Kembali ke beranda',
        monitorFooter: 'SINYAL TERPUTUS · 500',
      },
    },
  },
  en: {
    meta: seoData.locales.en.meta,
    nav: {
      githubStarLabel: 'Star DartClip on GitHub',
      brandLabel: 'DartClip', links: { studio: 'Studio', demo: 'Demo', comparison: 'Compare', download: 'Download', faq: 'FAQ', blog: 'Blog', changelog: 'Changelog' },
      downloadCta: 'Download Free', webDemoCta: 'Try Web Demo', menuLabel: 'Menu', closeMenuLabel: 'Close menu',
      themeLightLabel: 'Use light theme', themeDarkLabel: 'Use dark theme', langToggleLabel: 'Ganti ke Bahasa Indonesia',
    },
    hero: {
      headlineBefore: 'Turn long videos into', headlineAccent: 'short clips', headlineAfter: 'on your own computer.',
      subheadline: 'Paste a YouTube, TikTok, or Instagram URL. Pick the moment, set the framing and captions, then render locally with no monthly subscription.',
      primaryCta: 'Download Free', secondaryCta: 'Try Web Demo', watchDemoCta: 'Watch demo video',
      repoAccessCta: 'Run desktop locally or self-host from GitHub',
      metaLine: 'Free to download · macOS (Apple Silicon & Intel) · 64-bit Windows',
      demoMetaLine: 'Web demo live now for trying the workflow in your browser',
      repoMetaLine: 'Web demo live · Public GitHub repo open for self-hosting & local desktop',
      monitorLabels: {
        scene: 'Sample clip', source: 'Source', output: 'Output', realRenderBadge: 'Rendered with DartClip',
        play: 'Play clip', pause: 'Pause clip', mute: 'Mute', unmute: 'Unmute',
        mode: 'Video display mode', sourceMode: 'View source', outputMode: 'View clip',
        platformView: 'Platform view', platformSwitcherAria: 'Choose platform preview',
      },
    },
    studio: {
      kicker: 'Interactive preview', heading: 'Try the framing and captions',
      subheading: 'Watch clips rendered with DartClip, or open the preview to try layouts, caption presets, and the safe zone guide.',
      realOutputLabel: 'Original render', overlayPreviewLabel: 'Overlay preview',
      muteLabel: 'Mute clip', unmuteLabel: 'Unmute clip',
      realRenderNote: 'This clip plays as rendered by DartClip. Preview settings do not change the video file.',
      illustrationBadge: 'Framing illustration',
      illustrationNote: 'Framing schematic for this mode. Switch to Facecam to watch a real DartClip render.',
      tabs: { frame: 'Framing', captions: 'Captions', branding: 'Branding' },
      aspectRatio: 'Aspect ratio', reframeMode: 'Reframe mode', captionPreset: 'Caption preset',
      hookToggle: 'Show intro card', hookInputLabel: 'Intro card text', hookInputPlaceholder: 'Write an opening line',
      hookEmptyError: 'Enter text to show the intro card.', safeZoneToggle: '9:16 safe zone guide',
      watermarkToggle: 'Sample watermark', outroToggle: 'Sample outro', playbackToggle: 'Play or pause preview',
      resetLabel: 'Reset preview',
      specs: { aspectRatio: 'Output ratio', reframeMode: 'Framing', captionPreset: 'Captions', audio: 'Audio target', hookDuration: 'Intro card duration' },
    },
    marquee: {
      eyebrow: 'Video categories',
      title: 'Across Gaming, Sport, and Comedy',
      subtitle: 'Sample vertical clips from gaming streams, football debates, comedy sketches, and podcast talks rendered in DartClip.',
      allLabel: 'All',
      sourceBadge: 'Lightweight preview',
      pauseLabel: 'Pause previews',
      resumeLabel: 'Resume previews',
    },
    demo: {
      kicker: 'Platform demo',
      heading: 'From URL to ready-to-post clip',
      subheading: 'Watch a short walkthrough of the DartClip workspace, or click any of the four steps to jump straight to that moment.',
      badge: 'Workspace capture',
      playLabel: 'Play',
      pauseLabel: 'Pause',
      replayLabel: 'Replay',
      playAria: 'Play platform demo video',
      pauseAria: 'Pause platform demo video',
      replayAria: 'Replay platform demo from start',
      chaptersAria: 'Demo video steps',
      timelineAria: 'Demo video chapter timeline',
      chapters: [
        {
          number: '01',
          startSec: 0,
          endSec: 7,
          timestamp: '00:00',
          title: 'Paste URL & transcript mode',
          summary: 'Drop in a YouTube, TikTok, or Instagram link and pick a transcript mode like Live Chat + STT.',
        },
        {
          number: '02',
          startSec: 7,
          endSec: 18.03,
          timestamp: '00:07',
          title: 'Pick moments & framing',
          summary: 'Select top-scored moments, switch on facecam layout, and verify the 9:16 safe zone and hook card.',
        },
        {
          number: '03',
          startSec: 18.03,
          endSec: 27.23,
          timestamp: '00:18',
          title: 'Render progress & results',
          summary: 'Start rendering and follow the 5-stage progress bar live until all finished vertical clips appear in Results.',
        },
        {
          number: '04',
          startSec: 27.23,
          endSec: 34.92,
          timestamp: '00:27',
          title: 'Browse clip library',
          summary: 'Scroll through finished cuts in the Clips library and open the vertical player to preview and publish.',
        },
      ],
    },
    webDemo: {
      kicker: 'Web platform demo',
      badge: 'Trial mode · Limited quota',
      heading: 'Try the DartClip workspace right in your browser',
      subheading: 'Want to test the workflow before installing desktop or setting up self-hosting? Open the web demo to explore the workspace and try clip generation directly.',
      highlights: [
        'Runs directly in your browser with no local install required.',
        'Demo clip count is limited. Demo accounts cannot connect social media accounts.',
        'For full unrestricted workflows, run the desktop app locally or self-host on your own server.',
      ],
      panelTitle: 'Web Demo Access',
      metaRows: [
        { label: 'Purpose', value: 'Live workflow preview' },
        { label: 'Demo quota', value: 'Feature & clip limits apply' },
        { label: 'Full access', value: 'Desktop app or self-hosted' },
      ],
      primaryCta: 'Open Web Platform Demo',
      secondaryCta: 'Or explore desktop & self-hosted',
    },
    architecture: {
      kicker: 'CHOOSE HOW YOU WORK', heading: 'Keep shipping clips. Skip monthly bills.',
      subheading: 'The app stays on your device, even when you take a break from posting.',
      tableLabel: 'Access model comparison', dartclipBadge: 'FREE',
      columnHeaders: { feature: 'Feature', dartclip: 'DartClip', socialVisuals: 'SocialVisuals', opusClip: 'OpusClip', submagic: 'Submagic' },
      rows: [
        { feature: 'Payment', dartclip: 'Free to download', socialVisuals: 'One-time fee', opusClip: 'Monthly subscription', submagic: 'Monthly subscription' },
        { feature: 'Access', dartclip: 'Stays on your device', socialVisuals: 'Lifetime', opusClip: 'While subscribed', submagic: 'While subscribed' },
        { feature: 'Generate', dartclip: 'No plan limit (Self-hosted LLM: BYOK)', socialVisuals: 'Unlimited', opusClip: 'Plan quota', submagic: 'Plan quota' },
        { feature: 'Video processing', dartclip: 'On device', socialVisuals: 'On device', opusClip: 'Cloud', submagic: 'Cloud' },
        { feature: 'Updates', dartclip: 'Included', socialVisuals: 'Included', opusClip: 'Tied to plan', submagic: 'Tied to plan' },
      ],
      footnote: 'Quotas and features of compared services follow their respective plans. Optional AI/LLM features on Self-hosted (and desktop) require your own API key (BYOK).',
    },
    llmComparison: {
      kicker: 'Optional AI · No key required',
      heading: 'Full local pipeline with no LLM. Add AI only when you want it.',
      subheading: 'An LLM is not required to use DartClip. Local cutting, framing, captions, and rendering work with zero AI API key, while connecting your own LLM API key adds optional AI automation.',
      withoutLlm: {
        badge: 'No AI API key',
        title: 'No LLM',
        summary: 'The full local editing, framing, and rendering workflow runs without connecting any AI API key.',
        items: seoData.locales.en.llmComparison.withoutLlmItems,
      },
      withLlm: {
        badge: 'Optional · BYOK',
        title: 'With LLM',
        summary: 'Connect your own LLM API key (BYOK) whenever you want optional AI automation.',
        items: seoData.locales.en.llmComparison.withLlmItems,
      },
      footnote: seoData.locales.en.llmComparison.footnote,
    },
    download: {
      kicker: 'Desktop & Self-hosted', heading: 'Download DartClip or host it yourself',
      subheading: 'Download the latest desktop installer from GitHub Releases for local rendering, or run the full web workspace self-hosted on your own server.',
      repoOpenSubheading: 'Clone the GitHub repository to run the desktop app on your own computer or deploy the full web workspace on your own server.',
      freeNote: 'Free to download from GitHub Releases. No paywall or expiring monthly credits.',
      demoNotice: 'Access on this deployment is open through the Web Platform Demo in your browser.',
      repoOpenNotice: 'The GitHub repository is open under the MIT license. Clone it to build the desktop app locally or deploy self-hosted on your own server.',
      latestReleaseBadge: 'Latest release',
      disabledBadge: 'Disabled',
      disabledCta: 'Unavailable',
      localBuildBadge: 'From repo',
      releaseNotesHint: 'GitHub release notes include steps to open the unsigned desktop app on macOS and Windows.',
      macosCard: {
        title: 'macOS',
        description: 'Desktop .dmg installers for Apple Silicon and Intel Macs on GitHub Releases. Unsigned-app open steps are included in the release notes.',
        cta: 'Download for macOS',
        localDescription: 'Clone the GitHub repo to build and run the desktop app locally on Apple Silicon or Intel Macs.',
        localCta: 'Local macOS guide',
      },
      windowsCard: {
        title: 'Windows',
        description: 'Desktop -setup.exe installer for 64-bit Windows 10 or 11 on GitHub Releases. Unsigned-app open steps are included in the release notes.',
        cta: 'Download for Windows',
        localDescription: 'Clone the GitHub repo to build and run the desktop app locally on 64-bit Windows.',
        localCta: 'Local Windows guide',
      },
      selfHostedCard: {
        title: 'Self-hosted',
        badge: 'Your server',
        arch: 'Full web workspace · Scheduling & multi-account',
        description: 'Run the complete web workspace on your own server instead of relying on hosted web access. Built for scheduling clips and multi-account publishing.',
        cta: 'Self-host guide on GitHub',
      },
      aiInstall: {
        heading: 'Install locally with an AI agent',
        badge: 'AI agent prompt',
        description: 'Copy this prompt into Claude Code, Cursor, Codex, or another coding agent to clone and set up DartClip locally without opening GitHub first.',
        command: seoData.locales.en.aiInstallCommand,
        copyLabel: 'Copy AI local install prompt',
        copiedLabel: 'Prompt copied',
      },
      requirementsJumpLabel: 'View full desktop system requirements',
    },
    systemRequirements: {
      kicker: 'System requirements',
      heading: 'Specs for the desktop app',
      subheading: 'Video rendering runs directly on your computer. Make sure your setup meets these baseline specs for smooth cutting, captioning, and exports.',
      tablistLabel: 'Choose operating system',
      tabs: { macos: 'macOS', windows: 'Windows' },
      minimumTitle: 'Minimum',
      minimumTag: 'Baseline',
      recommendedTitle: 'Recommended',
      recommendedTag: 'Faster renders',
      platforms: seoData.locales.en.systemRequirements,
    },
    donate: {
      heading: 'Enjoying DartClip? Buy me a coffee.',
      inlineNote: 'DartClip is free to use with no subscription. If it saves you time on every upload, a cup of coffee helps cover signed builds and future updates.',
      triggerLabel: 'Buy me a coffee',
      dialog: {
        title: 'Buy me a coffee', subtitleNotReady: 'Coffee support channels are not active yet. Thanks for using DartClip either way.',
        subtitleReady: 'DartClip stays free to use. Buying a coffee is completely optional and helps fund signed builds and ongoing updates.', channelNotReadyBadge: 'Not active yet',
        openChannelCta: 'Open Saweria page', qrAlt: 'Saweria QR code to support DartClip', qrHint: 'Scan with your phone camera or an e-wallet app', repoCta: 'View on GitHub', closeLabel: 'Close',
      },
    },
    faq: {
      kicker: 'FAQ', heading: 'Common questions',
      items: seoData.locales.en.faqItems,
    },
    closing: {
      headingBefore: 'Found the moment?', headingAccent: 'Make it a clip.',
      subheading: 'Try a cut from your next stream or podcast. Pick the time range and render it on your computer.',
      demoSubheading: 'Try the DartClip workspace right in your browser. Paste a URL, pick the moment, and preview your clips.',
      repoSubheading: 'Try the DartClip workspace in your browser, or open the GitHub repository to run desktop locally and self-host.',
      downloadCta: 'Download DartClip', webDemoCta: 'Try Web Demo', repoCta: 'View on GitHub',
    },
    footer: {
      tagline: 'Cut, reframe, and render clips on your own computer.', productLinksHeading: 'Product', projectLinksHeading: 'Project',
      webDemoLabel: 'Web Demo', privacyLabel: 'Privacy', termsLabel: 'Terms', donateLabel: 'Buy me a coffee', copyright: '© DartClip',
    },
    blog: {
      metaTitle: seoData.locales.en.blogMeta.title,
      metaDescription: seoData.locales.en.blogMeta.description,
      kicker: 'Product Journal',
      headingBefore: 'Release notes, tutorials,',
      headingAccent: 'and clip guides.',
      subheading: 'Product updates, 9:16 vertical framing tips, and practical notes on short-form video workflows.',
      searchLabel: 'Search articles',
      searchPlaceholder: 'Search titles or topics...',
      clearSearchLabel: 'Clear search',
      categoriesLabel: 'Filter articles by category',
      allCategories: 'All',
      activeTagPrefix: 'Tag',
      clearTagLabel: 'Clear tag filter',
      featuredBadge: 'Featured',
      readingTimeSuffix: 'min read',
      readArticleCta: 'Read article',
      loadingLabel: 'Loading articles...',
      loadingPostLabel: 'Loading article...',
      emptyTitle: 'No published articles yet',
      emptyBody: 'DartClip release notes, framing tutorials, and workflow guides will appear here once published.',
      emptyHomeCta: 'Back to home',
      filteredEmptyTitle: 'No matching articles',
      filteredEmptyBody: 'Try a different search term or reset the active category filter.',
      resetFiltersCta: 'Reset filters',
      errorTitle: 'Could not load articles',
      errorBody: 'The content server did not respond right now. Please try reloading in a moment.',
      retryCta: 'Reload',
      paginationLabel: 'Article page navigation',
      prevPageLabel: 'Previous page',
      nextPageLabel: 'Next page',
      pageCounterPrefix: 'Page',
      backToBlog: 'All articles',
      publishedLabel: 'Published',
      updatedLabel: 'Updated',
      copyLinkLabel: 'Copy article link',
      copiedLinkLabel: 'Link copied',
      tagsHeading: 'Related topics',
      relatedHeading: 'More articles',
      emptyContentFallback: 'The full body of this article is not available in the selected language yet.',
      notFoundPostTitle: 'Article not found',
      notFoundPostBody: 'This link may have changed or does not have an article at this address.',
      notFoundPostCta: 'Browse all articles',
    },
    changelog: {
      metaTitle: seoData.locales.en.changelogMeta.title,
      metaDescription: seoData.locales.en.changelogMeta.description,
      kicker: 'Product Releases',
      headingBefore: 'What shipped,',
      headingAccent: 'release by release.',
      subheading: 'Every new feature, workflow improvement, and fix across the DartClip desktop app and web studio, recorded in dated order.',
      releasesCountSingular: 'release',
      releasesCountPlural: 'releases',
      latestBadge: 'Latest',
      allReleasesCta: 'GitHub Releases',
      copyLinkLabel: 'Copy release link',
      copiedLinkLabel: 'Release link copied',
      githubReleaseLabel: 'Open release on GitHub',
      githubReleaseTooltip: 'View on GitHub',
      categories: {
        'New Features': 'New Features',
        Improvements: 'Improvements',
        Fixes: 'Fixes',
      },
      emptyTitle: 'No releases recorded yet',
      emptyBody: 'Release entries are not available on this page right now. Visit GitHub Releases for desktop installers and version notes.',
      emptyCta: 'Open GitHub Releases',
      errorTitle: 'Could not read release notes',
      errorBody: 'The changelog file could not be parsed right now. You can still read all release notes on GitHub Releases.',
      errorCta: 'Open GitHub Releases',
      homeCta: 'Back to home',
    },
    errors: {
      notFound: {
        signalLabel: 'NO SIGNAL',
        statusText: 'PAGE NOT FOUND',
        metaTitle: 'Page not found | DartClip',
        metaDescription: 'The address you opened could not be found on the DartClip site.',
        headingBefore: 'This page could',
        headingAccent: 'not be found.',
        body: 'The link you opened may have moved, been typed incorrectly, or no longer exists on DartClip.',
        pathLabel: 'Path',
        homeCta: 'Back to Home',
        blogCta: 'Browse Blog',
        releasesCta: 'Download Releases',
        monitorFooter: 'EMPTY FRAME · 9:16',
      },
      serverError: {
        signalLabel: 'SIGNAL INTERRUPTED',
        statusText: 'SOMETHING WENT WRONG',
        metaTitle: 'Something went wrong | DartClip',
        metaDescription: 'This page ran into an unexpected error. Reload the page or return to the DartClip home page.',
        headingBefore: 'Something went',
        headingAccent: 'wrong.',
        body: 'An unexpected error stopped this page from loading. Reload to try again, or return to the home page.',
        reloadCta: 'Reload Page',
        homeCta: 'Back to Home',
        monitorFooter: 'FEED HALTED · 500',
      },
    },
  },
}
