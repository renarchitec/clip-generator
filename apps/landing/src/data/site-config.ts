import seoData from '../../seo-data.json' with { type: 'json' }

export type DownloadPlatform = 'macos' | 'windows'

export type DownloadConfig = {
  url: string
  arch: string
}

export type DonationChannel = {
  id: string
  name: string
  url: string | null
  qrSrc?: string
  noteId: string
  noteEn: string
}

const LATEST_RELEASE_URL = seoData.site.releasesUrl
const WEB_APP_URL = seoData.site.webAppUrl

/** Public landing-page links. Only put public URLs here, never credentials or private links. */
export const SITE_CONFIG = {
  appName: seoData.site.appName,
  siteUrl: seoData.site.siteUrl,
  cmsUrl: seoData.site.cmsUrl,
  cmsSiteSlug: seoData.site.cmsSiteSlug,
  repoUrl: seoData.site.repoUrl,
  releasesUrl: LATEST_RELEASE_URL,
  licenseUrl: seoData.site.licenseUrl,
  logoPath: seoData.site.logoPath,
  defaultOgImage: seoData.site.defaultOgImage,
  operatingSystem: seoData.site.operatingSystem,
  repoGuides: seoData.site.repoGuides,
  webAppUrl: WEB_APP_URL,
  webDemoHeroUrl: `${WEB_APP_URL}/register?src=landing_hero`,
  webDemoNavUrl: `${WEB_APP_URL}/register?src=landing_nav`,
  webDemoRegisterUrl: `${WEB_APP_URL}/register?src=landing_web_demo`,
  webDemoClosingUrl: `${WEB_APP_URL}/register?src=landing_closing`,
  webDemoFooterUrl: `${WEB_APP_URL}/register?src=landing_footer`,
  privacyUrl: seoData.site.privacyUrl,
  termsUrl: seoData.site.termsUrl,
  // Direct visitors to the latest GitHub Release so installers stay accurate across releases.
  downloads: {
    macos: {
      url: LATEST_RELEASE_URL,
      arch: seoData.site.downloads.macos.arch,
    },
    windows: {
      url: LATEST_RELEASE_URL,
      arch: seoData.site.downloads.windows.arch,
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
