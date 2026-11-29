import type { ReactNode } from 'react'

export const platforms = ['TikTok', 'Instagram Reels', 'YouTube Shorts'] as const
export type Platform = typeof platforms[number]
export type Device = 'Mobile' | 'Desktop'

type PlatformKey = 'tiktok' | 'instagram' | 'youtube'

const meta: Record<Platform, { key: PlatformKey; brand: string }> = {
  TikTok: { key: 'tiktok', brand: 'TikTok' },
  'Instagram Reels': { key: 'instagram', brand: 'Instagram' },
  'YouTube Shorts': { key: 'youtube', brand: 'YouTube' },
}

function TikTokLogo({ className = 'size-5' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" data-logo="tiktok" className={className}>
    <path fill="#25F4EE" d="M16.7 2h-3.4v13.1a2.8 2.8 0 1 1-2.8-2.8c-.3 0-.6 0-.8.1v-3.5a6.3 6.3 0 1 0 7 6.2V8.7a7.6 7.6 0 0 0 4.5 1.4V6.7a4.4 4.4 0 0 1-4.5-4.7Z"/>
    <path fill="#FE2C55" d="M21.9 2h-3.4v13.1a2.8 2.8 0 1 1-2.8-2.8c-.2 0-.5 0-.7.1v-3.5c.2 0 .5-.1.7-.1a6.3 6.3 0 0 1 6.2 6.3V2Z"/>
    <path fill="#fff" d="M16.7 2h-3.4v13.1a2.8 2.8 0 1 1-2.8-2.8c-.3 0-.6 0-.8.1v-3.5a6.3 6.3 0 1 0 7 6.2V8.7a7.6 7.6 0 0 0 4.5 1.4V6.7a4.4 4.4 0 0 1-4.5-4.7Z"/>
  </svg>
}

function InstagramLogo({ className = 'size-5', id = 'ig' }: { className?: string; id?: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" data-logo="instagram" className={className}>
    <defs><linearGradient id={id} x1="0" y1="1" x2="1" y2="0">
      <stop offset="0" stopColor="#F9CE34"/><stop offset=".5" stopColor="#EE2A7B"/><stop offset="1" stopColor="#6228D7"/>
    </linearGradient></defs>
    <rect x="3" y="3" width="18" height="18" rx="5.4" fill="none" stroke={`url(#${id})`} strokeWidth="2"/>
    <circle cx="12" cy="12" r="4.1" fill="none" stroke={`url(#${id})`} strokeWidth="2"/>
    <circle cx="17.6" cy="6.5" r="1.2" fill={`url(#${id})`}/>
  </svg>
}

function YouTubeLogo({ className = 'size-5' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" data-logo="youtube" className={className}>
    <rect x="1.5" y="4.5" width="21" height="15" rx="4.6" fill="#FF0033"/>
    <path fill="#fff" d="m9.8 8.5 6.4 3.5-6.4 3.5V8.5Z"/>
  </svg>
}

const logos: Record<Platform, (props: { className?: string; id?: string }) => ReactNode> = {
  TikTok: TikTokLogo,
  'Instagram Reels': InstagramLogo,
  'YouTube Shorts': YouTubeLogo,
}

export function PreviewFrame({ platform, device, onPlatform, onDevice, children }: {
  platform: Platform; device: Device; onPlatform: (value: Platform) => void; onDevice: (value: Device) => void; children: ReactNode
}) {
  const desktop = device === 'Desktop'
  const key = meta[platform].key
  const BrandLogo = logos[platform]
  const iconButton = 'grid size-8 place-items-center rounded-md border border-transparent text-white/60 transition-colors hover:border-white/20 hover:bg-white/5 hover:text-white aria-pressed:border-white/25 aria-pressed:bg-white/10 aria-pressed:text-white focus-visible:outline-white'
  const deviceButton = 'rounded-md px-2 py-1 text-[11px] font-medium text-white/55 transition-colors hover:text-white aria-pressed:bg-white/10 aria-pressed:text-white focus-visible:outline-white'
  const stage = <div data-preview-stage="video" className={`relative min-h-0 overflow-hidden bg-black ${desktop ? 'aspect-[9/16] h-full max-h-[720px] w-auto max-w-full rounded-lg shadow-[0_18px_60px_rgba(0,0,0,.65)] ring-1 ring-white/10' : 'h-full w-full'}`}>{children}</div>

  return <div data-preview-platform={key} data-preview-device={device.toLowerCase()} className={`flex h-full max-h-dvh w-screen flex-col bg-neutral-950 text-white sm:h-[min(92dvh,870px)] sm:max-w-[94vw] ${desktop ? 'sm:w-[980px]' : 'sm:w-[420px]'}`}>
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-white/10 px-3 py-2">
      <strong className="hidden font-display text-sm font-semibold tracking-tight min-[380px]:inline">Clip preview</strong>
      <div className="ml-auto flex items-center gap-3">
        <div role="group" aria-label="Preview platform" className="flex items-center gap-1">
          {platforms.map(p => {
            const Logo = logos[p]
            return <button key={p} type="button" data-platform-switch={meta[p].key} aria-label={p} title={p} aria-pressed={platform === p} className={iconButton} onClick={() => onPlatform(p)}><Logo className="size-5" id={`switch-${meta[p].key}`}/></button>
          })}
        </div>
        <div role="group" aria-label="Preview device" className="flex items-center gap-0.5 rounded-md bg-white/5 p-0.5">
          {(['Mobile', 'Desktop'] as const).map(d => <button key={d} type="button" aria-pressed={device === d} className={deviceButton} onClick={() => onDevice(d)}>{d}</button>)}
        </div>
      </div>
    </header>

    {desktop ? (
      <div className="flex min-h-0 flex-1 overflow-hidden bg-[#08090b]">
        <aside data-preview-info aria-hidden="true" className="hidden w-36 shrink-0 border-r border-white/10 bg-neutral-950 px-4 py-5 sm:block">
          <div className="mb-7 flex items-center gap-2 font-semibold"><BrandLogo className="size-5" id="info-logo"/>{meta[platform].brand}</div>
          {(platform === 'TikTok' ? ['For You', 'Explore', 'Following'] : platform === 'Instagram Reels' ? ['Home', 'Explore', 'Reels'] : ['Home', 'Shorts', 'Subscriptions']).map(item => <div key={item} className={`mb-1 rounded-lg px-3 py-2 text-sm ${['For You','Reels','Shorts'].includes(item) ? 'bg-white/10 font-semibold text-white' : 'text-white/55'}`}>{item}</div>)}
        </aside>
        <div className="relative grid min-h-0 min-w-0 flex-1 place-items-center px-6 py-4">
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_38%,rgba(255,255,255,.045),transparent_62%)]"/>
          {stage}
        </div>

      </div>
    ) : (
      <div className="relative flex min-h-0 flex-1 overflow-hidden bg-black">{stage}</div>
    )}
  </div>
}
