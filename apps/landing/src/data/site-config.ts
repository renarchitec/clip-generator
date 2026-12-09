export type DownloadPlatform = 'macos' | 'windows'

export type DownloadConfig = {
  url: string
  arch: string
  ext: '.dmg' | '-setup.exe'
}

export type DonationChannel = {
  id: string
  name: string
  url: string | null
  qrSrc?: string
  noteId: string
  noteEn: string
}

const LATEST_RELEASE_URL = 'https://github.com/renarchitec/clip-generator/releases/latest'

/** Public landing-page links. Only put public URLs here, never credentials or private links. */
export const SITE_CONFIG = {
  appName: 'DartClip',
  siteUrl: 'https://dartclip.app',
  cmsUrl: 'https://cms.spendly.ai.id',
  cmsSiteSlug: 'dartclip',
  repoUrl: 'https://github.com/renarchitec/clip-generator',
  releasesUrl: LATEST_RELEASE_URL,
  repoGuides: {
    desktopBuild: {
      id: 'https://github.com/renarchitec/clip-generator/blob/main/README.id.md#build-desktop-dari-kode-sumber',
      en: 'https://github.com/renarchitec/clip-generator#build-desktop-from-source',
    },
    selfHosted: {
      id: 'https://github.com/renarchitec/clip-generator/blob/main/README.id.md#self-hosting',
      en: 'https://github.com/renarchitec/clip-generator#self-hosting',
    },
  },
  webAppUrl: 'https://studio.dartclip.app',
  webDemoHeroUrl: 'https://studio.dartclip.app/register?src=landing_hero',
  webDemoNavUrl: 'https://studio.dartclip.app/register?src=landing_nav',
  webDemoRegisterUrl: 'https://studio.dartclip.app/register?src=landing_web_demo',
  webDemoClosingUrl: 'https://studio.dartclip.app/register?src=landing_closing',
  webDemoFooterUrl: 'https://studio.dartclip.app/register?src=landing_footer',
  privacyUrl: 'https://studio.dartclip.app/privacy',
  termsUrl: 'https://studio.dartclip.app/terms',
  // Direct visitors to the latest GitHub Release so installers stay accurate across releases.
  downloads: {
    macos: {
      url: LATEST_RELEASE_URL,
      arch: 'Apple Silicon (arm64) & Intel (x64) · .dmg',
      ext: '.dmg',
    },
    windows: {
      url: LATEST_RELEASE_URL,
      arch: 'Windows 10/11 (64-bit) · -setup.exe',
      ext: '-setup.exe',
    },
  } as Record<DownloadPlatform, DownloadConfig>,
  donate: {
    // Optional main donation page. Leave null until the page is live.
    primaryUrl: 'https://saweria.co/rizkyalfnsyh' as string | null,
    // Paste each channel's public donation URL when available. Leave unopened
    // channels null so the UI can mark them as unavailable rather than link to a placeholder.
    channels: [
      {
        id: 'saweria',
        name: 'Saweria',
        url: 'https://saweria.co/rizkyalfnsyh',
        qrSrc: '/donate/saweria-qr.png',
        noteId: 'Donasi dalam rupiah lewat Saweria.',
        noteEn: 'Donate in Indonesian rupiah via Saweria.',
      },
    ] as DonationChannel[],
  },
}
