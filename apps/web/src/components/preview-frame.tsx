import type { ReactNode } from 'react'

export const platforms = ['TikTok', 'Instagram Reels', 'YouTube Shorts'] as const
export type Platform = typeof platforms[number]
export type Device = 'Mobile' | 'Desktop'

type PlatformKey = 'tiktok' | 'instagram' | 'youtube'

const meta: Record<Platform, { key: PlatformKey; brand: string; handle: string; sound: string; tab: string }> = {
  TikTok: { key: 'tiktok', brand: 'TikTok', handle: '@draftclip', sound: 'Original sound · DraftClip', tab: 'For You' },
  'Instagram Reels': { key: 'instagram', brand: 'Instagram', handle: 'draftclip.studio', sound: 'Original audio · DraftClip', tab: 'Reels' },
  'YouTube Shorts': { key: 'youtube', brand: 'YouTube', handle: '@draftclip', sound: 'DraftClip · Original audio', tab: 'Shorts' },
}

function TikTokLogo({ className = 'size-5' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" data-logo="tiktok" className={className}>
    <path fill="#25F4EE" d="M9.4 9.6v-.9a6.8 6.8 0 0 0-1-.1 6.6 6.6 0 0 0-3.8 12 6.6 6.6 0 0 1 4.8-11Z"/>
    <path fill="#25F4EE" d="M9.6 19.9a3 3 0 0 0 3-2.9V2.6h2.6a5 5 0 0 1-.1-.9h-3.6v14.5a3 3 0 0 1-3 2.9 3 3 0 0 1-1.4-.4 3 3 0 0 0 2.5 1.2Zm10.6-12.5v-.9a5 5 0 0 1-2.7-.8 5 5 0 0 0 2.7 1.7Z"/>
    <path fill="#FE2C55" d="M17.5 5.7a5 5 0 0 1-1.2-3.2h-1a5 5 0 0 0 2.2 3.2ZM8.4 12.9a3 3 0 0 0-1.4 5.6 3 3 0 0 1 3.4-4.7V10a6.5 6.5 0 0 0-1-.1h-.1v2.8a3 3 0 0 0-.9.2Z"/>
    <path fill="#FE2C55" d="M20.2 7.4v2.8a8.6 8.6 0 0 1-5-1.6V16a6.6 6.6 0 0 1-10.3 5.4 6.6 6.6 0 0 0 11.4-4.5V9.5a8.6 8.6 0 0 0 5 1.6V7.6a5 5 0 0 1-1.1-.2Z"/>
    <path fill="#fff" d="M15.2 16V8.6a8.6 8.6 0 0 0 5 1.6V7.4a5 5 0 0 1-2.7-1.7 5 5 0 0 1-2.2-3.2h-2.7V17a3 3 0 0 1-5.4 1.5 3 3 0 0 1 1.4-5.6 3 3 0 0 1 .9.1V10a6.6 6.6 0 0 0-4.7 11.1A6.6 6.6 0 0 0 15.2 16Z"/>
  </svg>
}

function InstagramLogo({ className = 'size-5' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" data-logo="instagram" className={className} fill="none" stroke="#F1307C" strokeWidth="1.8">
    <rect x="3.25" y="3.25" width="17.5" height="17.5" rx="5.2"/>
    <circle cx="12" cy="12" r="4.1"/>
    <circle cx="17.7" cy="6.7" r="1.05" fill="#F9CE34" stroke="none"/>
  </svg>
}

function YouTubeLogo({ className = 'size-5' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" data-logo="youtube" className={className}>
    <rect x="1.4" y="4.6" width="21.2" height="14.8" rx="4.6" fill="#FF0033"/>
    <path fill="#fff" d="m9.9 8.6 6.3 3.4-6.3 3.4V8.6Z"/>
  </svg>
}

const logos: Record<Platform, (props: { className?: string }) => ReactNode> = {
  TikTok: TikTokLogo,
  'Instagram Reels': InstagramLogo,
  'YouTube Shorts': YouTubeLogo,
}

type IconName = 'heart' | 'comment' | 'share' | 'music' | 'search' | 'home' | 'compass' | 'user' | 'menu' | 'like' | 'dislike' | 'bookmark' | 'play' | 'grid'

const iconPaths: Record<IconName, ReactNode> = {
  heart: <path d="M12 20.5s-7.6-4.8-9.6-9.2A5.2 5.2 0 0 1 12 6.1a5.2 5.2 0 0 1 9.6 5.2c-2 4.4-9.6 9.2-9.6 9.2Z"/>,
  comment: <path d="M20.5 11.8a8 8 0 1 1-3.4-6.5l3.4-1.3-1.1 4a8 8 0 0 1 1.1 3.8Z"/>,
  share: <><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7"/><path d="M12 16V3m0 0L7.5 7.5M12 3l4.5 4.5"/></>,
  music: <><path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/></>,
  search: <><circle cx="10.8" cy="10.8" r="6.3"/><path d="m15.5 15.5 4.5 4.5"/></>,
  home: <><path d="m3.2 10.5 8.8-7 8.8 7"/><path d="M5.8 9v11.5h12.4V9"/></>,
  compass: <><circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5 5-2Z"/></>,
  user: <><circle cx="12" cy="8" r="3.6"/><path d="M4.8 20c.7-4 3.6-6 7.2-6s6.5 2 7.2 6"/></>,
  menu: <><path d="M4 7h16M4 12h16M4 17h16"/></>,
  like: <path d="M7 10.5 11 3a2 2 0 0 1 2.8 2.6L12.5 9H19a2 2 0 0 1 2 2.5l-1.7 7A2 2 0 0 1 17.3 20H7V10.5ZM7 10.5H4.5a1 1 0 0 0-1 1V19a1 1 0 0 0 1 1H7"/>,
  dislike: <path d="M7 13.5 11 21a2 2 0 0 0 2.8-2.6L12.5 15H19a2 2 0 0 0 2-2.5l-1.7-7A2 2 0 0 0 17.3 4H7v9.5ZM7 13.5H4.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H7"/>,
  bookmark: <path d="M6.5 3.5h11v17l-5.5-4-5.5 4v-17Z"/>,
  play: <path d="m8 5 11 7-11 7V5Z"/>,
  grid: <><rect x="3.5" y="3.5" width="7" height="7" rx="1.4"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.4"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.4"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.4"/></>,
}

function Icon({ name, className = 'size-4' }: { name: IconName; className?: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{iconPaths[name]}</svg>
}

const railDetail: Record<Platform, { icon: IconName; count: string; shell: string }> = {
  TikTok: { icon: 'heart', count: '24.1K', shell: 'border-cyan-300/50 bg-black/65 text-cyan-100' },
  'Instagram Reels': { icon: 'heart', count: '18.6K', shell: 'border-white/20 bg-gradient-to-br from-orange-500 to-fuchsia-600 text-white' },
  'YouTube Shorts': { icon: 'like', count: '12K', shell: 'border-white/20 bg-[#ff0033] text-white' },
}

function StageChrome({ platform, desktop }: { platform: Platform; desktop: boolean }) {
  const { key, handle, sound, tab } = meta[platform]
  const rail = railDetail[platform]
  const next = platform === 'TikTok' ? 'Following' : platform === 'Instagram Reels' ? 'You' : 'Subscriptions'

  return <div data-chrome={`${key}-stage`} aria-hidden="true" className="pointer-events-none absolute inset-0 z-[4] overflow-hidden">
    {platform === 'TikTok' && <div className="absolute inset-0 bg-[radial-gradient(circle_at_12%_18%,rgba(37,244,238,.16),transparent_35%),radial-gradient(circle_at_88%_78%,rgba(254,44,85,.18),transparent_38%)]"/>}
    {platform === 'Instagram Reels' && <div className="absolute inset-0 bg-[linear-gradient(135deg,rgba(249,190,52,.14),transparent_32%),radial-gradient(circle_at_85%_80%,rgba(225,48,108,.2),transparent_42%)]"/>}
    {platform === 'YouTube Shorts' && <div className="absolute inset-0 bg-[linear-gradient(to_bottom,rgba(255,0,51,.22),transparent_28%)]"/>}

    <div data-chrome={`${key}-top-bar`} className={`absolute inset-x-0 top-0 flex items-center gap-2 px-3 pt-2 text-[11px] ${platform === 'YouTube Shorts' ? 'bg-[#ff0033] pb-2 text-white' : 'bg-gradient-to-b from-black/80 to-transparent pb-6 text-white/85'}`}>
      {platform === 'Instagram Reels' && <InstagramLogo className="size-4"/>}
      {platform === 'YouTube Shorts' && <YouTubeLogo className="size-5"/>}
      {platform === 'TikTok' && <TikTokLogo className="size-4"/>}
      <span className={platform === 'YouTube Shorts' ? 'font-semibold tracking-wide' : 'font-medium'}>{meta[platform].brand}</span>
      <span className={platform === 'TikTok' ? 'ml-auto text-white/50' : 'ml-auto text-white/60'}>{next}</span>
      <span className="border-b-2 border-current pb-0.5 font-semibold text-white">{tab}</span>
      {platform === 'YouTube Shorts' && <Icon name="search" className="size-3.5"/>}
    </div>

    <div data-chrome={`${key}-action-rail`} className="absolute right-1 top-[24%] flex w-14 flex-col items-center gap-1.5 text-white">
      <span className={`grid size-9 place-items-center rounded-full border shadow-lg backdrop-blur-sm ${rail.shell}`}><Icon name={rail.icon} className="size-4"/></span>
      <span className="text-[10px] font-semibold tabular-nums drop-shadow">{rail.count}</span>
      <span className="mt-1 text-[9px] uppercase tracking-wide text-white/70">{platform === 'YouTube Shorts' ? 'Like' : 'Likes'}</span>
    </div>

    <div data-chrome={`${key}-caption`} className="absolute inset-x-0 bottom-[calc(2.5rem+env(safe-area-inset-bottom))] px-3 text-white">
      {platform === 'YouTube Shorts' ? (
        <div className="mb-1.5 flex items-center gap-1.5">
          <span className="rounded-full bg-[#ff0033] px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide">Subscribe</span>
          <span className="text-[10px] font-medium">{handle}</span>
          <span className="ml-auto flex items-center gap-1.5"><Icon name="dislike" className="size-3.5"/><Icon name="comment" className="size-3.5"/><Icon name="share" className="size-3.5"/></span>
        </div>
      ) : (
        <div className="mb-1.5 flex items-center gap-1.5 text-[10px] text-white/85">
          <Icon name="music" className="size-3.5"/>
          <span className="truncate">{sound}</span>
          {platform === 'Instagram Reels' && <span className="ml-auto shrink-0 rounded-full border border-white/40 px-2 py-0.5 text-[9px] font-semibold">Follow</span>}
        </div>
      )}
      {desktop && <div className="text-[10px] font-medium text-white/70">{handle} · {meta[platform].tab}</div>}
    </div>
  </div>
}

function TikTokWeb({ stage }: { stage: ReactNode }) {
  return <div data-web-layout="tiktok-web" className="grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[164px_minmax(0,1fr)_150px] bg-[#010101] text-white">
    <aside aria-hidden="true" className="hidden min-h-0 flex-col gap-1 border-r border-white/10 px-3 py-4 text-[11px] sm:flex">
      <div className="mb-4 flex items-center gap-1.5 text-sm font-bold"><TikTokLogo className="size-5"/> TikTok</div>
      <div className="mb-3 flex items-center gap-2 rounded-full bg-white/10 px-2.5 py-1.5 text-white/45"><Icon name="search" className="size-3.5"/> Search</div>
      {['For You', 'Following', 'Explore', 'Live'].map((item) => <div key={item} className={`rounded-md px-2.5 py-1.5 ${item === 'For You' ? 'bg-white/10 font-semibold text-white' : 'text-white/65'}`}>{item}</div>)}
      <div className="mt-auto border-t border-white/10 pt-3 text-[10px] leading-4 text-white/40">Log in to follow creators and like videos.</div>
    </aside>
    <div className="grid min-h-0 min-w-0 place-items-center overflow-hidden">{stage}</div>
    <aside aria-hidden="true" className="hidden min-h-0 border-l border-white/10 px-3 py-4 text-[11px] sm:block">
      <div className="mb-3 font-semibold">Suggested creators</div>
      {['@draftclip', '@hooklab', '@shortstudio'].map((name, index) => <div key={name} data-tiktok-suggestion className="mb-3 flex items-center gap-2">
        <span className={`size-7 rounded-full ${['bg-cyan-300/70', 'bg-fuchsia-400/70', 'bg-amber-300/70'][index]}`}/>
        <span className="min-w-0 flex-1 truncate text-white/80">{name}</span>
        <span className="rounded bg-[#fe2c55] px-1.5 py-0.5 text-[9px] font-semibold">Follow</span>
      </div>)}
    </aside>
  </div>
}

function ReelsWeb({ stage }: { stage: ReactNode }) {
  return <div data-web-layout="reels-web" className="grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[164px_minmax(0,1fr)] bg-[#0b0b0d] text-white">
    <aside aria-hidden="true" className="hidden min-h-0 flex-col gap-1 border-r border-white/10 px-3 py-4 text-[11px] sm:flex">
      <div className="mb-4 flex items-center gap-1.5 text-sm font-semibold"><InstagramLogo className="size-5"/> Instagram</div>
      {([['home', 'Home'], ['search', 'Search'], ['play', 'Reels'], ['user', 'Profile']] as const).map(([icon, label]) => <div key={label} className={`flex items-center gap-2.5 rounded-md px-2.5 py-1.5 ${label === 'Reels' ? 'bg-gradient-to-r from-orange-500/25 to-fuchsia-600/25 font-semibold' : 'text-white/60'}`}><Icon name={icon} className="size-3.5"/>{label}</div>)}
      <div className="mt-auto rounded-md bg-gradient-to-r from-orange-500/15 to-fuchsia-600/15 p-2 text-[10px] text-white/65">Create a reel with your clip</div>
    </aside>
    <div className="min-w-0 px-3 py-2">
      <div className="mb-2 flex items-center justify-between"><span className="text-sm font-semibold">Reels</span><span className="text-[10px] text-white/50">For you · Following</span></div>
      <div data-reels-feed className="grid min-h-0 grid-cols-[minmax(0,1fr)_160px] gap-2">
        <div className="grid min-h-0 min-w-0 place-items-center overflow-hidden">{stage}</div>
        <div aria-hidden="true" className="hidden grid-cols-2 content-start gap-1.5 sm:grid">
          {['from-orange-400/70 to-fuchsia-700/70', 'from-fuchsia-500/60 to-purple-800/70', 'from-amber-300/60 to-rose-600/60', 'from-violet-500/60 to-sky-700/70'].map((gradient, index) => <div key={gradient} data-reel-tile className={`relative aspect-[9/16] rounded-md bg-gradient-to-br ${gradient}`}>
            <span className="absolute inset-x-1 bottom-1 text-[8px] font-medium text-white/85">{index % 2 ? '@hooklab' : '@draftclip'}</span>
          </div>)}
        </div>
      </div>
    </div>
  </div>
}

function ShortsWeb({ stage }: { stage: ReactNode }) {
  return <div data-web-layout="shorts-web" className="grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[60px_minmax(0,1fr)] bg-[#0f0f0f] text-white">
    <aside aria-hidden="true" className="hidden min-h-0 flex-col items-center gap-1 border-r border-white/10 py-3 text-[9px] sm:flex">
      <Icon name="menu" className="mb-3 size-4"/>
      {([['home', 'Home'], ['play', 'Shorts'], ['compass', 'Explore'], ['grid', 'Library']] as const).map(([icon, label]) => <div key={label} className={`flex w-14 flex-col items-center gap-1 rounded-md py-1.5 ${label === 'Shorts' ? 'bg-[#ff0033]/15 text-[#ff0033]' : 'text-white/60'}`}><Icon name={icon} className="size-4"/>{label}</div>)}
    </aside>
    <div className="flex min-w-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-white/10 px-3">
        <YouTubeLogo className="size-5"/>
        <span className="text-xs font-semibold tracking-tight">Shorts</span>
        <span className="ml-auto flex items-center gap-2 text-[10px] text-white/55"><Icon name="search" className="size-3.5"/><span className="grid size-5 place-items-center rounded-full bg-fuchsia-600 text-[9px] text-white">D</span></span>
      </div>
      <div data-shorts-upnext className="grid min-h-0 grid-cols-[minmax(0,1fr)_150px] gap-2 p-2">
        <div className="grid min-h-0 min-w-0 place-items-center overflow-hidden">{stage}</div>
        <div aria-hidden="true" className="hidden flex-col gap-2 sm:flex">
          <span className="text-[10px] font-semibold">Up next</span>
          {['8.2K views · @hooklab', '31K views · @draftclip', '4.7K views · @shortstudio'].map((label) => <div key={label} className="flex gap-2">
            <div className="h-20 w-12 shrink-0 rounded bg-gradient-to-br from-[#ff0033]/70 to-purple-900/70"/>
            <span className="pt-1 text-[9px] leading-3 text-white/65">{label}</span>
          </div>)}
        </div>
      </div>
    </div>
  </div>
}

const webShells: Record<Platform, (props: { stage: ReactNode }) => ReactNode> = {
  TikTok: TikTokWeb,
  'Instagram Reels': ReelsWeb,
  'YouTube Shorts': ShortsWeb,
}

export function PreviewFrame({ platform, device, onPlatform, onDevice, children }: {
  platform: Platform; device: Device; onPlatform: (value: Platform) => void; onDevice: (value: Device) => void; children: ReactNode
}) {
  const desktop = device === 'Desktop'
  const key = meta[platform].key
  const button = 'rounded-md px-2 py-1.5 text-xs font-medium text-white/65 hover:text-white aria-pressed:bg-white/15 aria-pressed:text-white focus-visible:outline-white'
  const iconButton = 'grid size-9 place-items-center rounded-lg border border-transparent text-white/55 transition-colors hover:border-white/15 hover:text-white aria-pressed:border-white/25 aria-pressed:bg-white/10 aria-pressed:text-white focus-visible:outline-white'
  const WebShell = webShells[platform]
  const stage = <div data-preview-stage="video" className={`relative shrink-0 overflow-hidden bg-black ${desktop ? 'aspect-[9/16] h-full max-h-[660px] max-w-full w-auto shadow-[0_0_0_1px_rgba(255,255,255,.08),0_18px_50px_rgba(0,0,0,.6)]' : 'h-full w-full'}`}>
    {children}
    <StageChrome platform={platform} desktop={desktop}/>
  </div>

  return <div data-preview-platform={key} data-preview-device={device.toLowerCase()} className={`flex h-full max-h-dvh w-screen flex-col bg-neutral-950 sm:h-[min(92dvh,870px)] sm:max-w-[94vw] ${desktop ? 'sm:w-[780px]' : 'sm:w-[420px]'}`}>
    <header className="shrink-0 border-b border-white/15 px-3 py-2">
      <div className="mb-1 flex items-center justify-between gap-2">
        <strong className="font-display text-sm">Clip preview</strong>
        <div role="group" aria-label="Preview device">{(['Mobile', 'Desktop'] as const).map(d => <button type="button" key={d} aria-pressed={device === d} className={button} onClick={() => onDevice(d)}>{d}</button>)}</div>
      </div>
      <div role="group" aria-label="Preview platform" className="flex gap-1">
        {platforms.map(p => {
          const Logo = logos[p]
          return <button key={p} type="button" data-platform-switch={meta[p].key} aria-label={p} title={p} aria-pressed={platform === p} className={iconButton} onClick={() => onPlatform(p)}><Logo className="size-5"/></button>
        })}
      </div>
    </header>

    {desktop ? (
      <div className="relative flex min-h-0 flex-1 overflow-hidden bg-[#050505]"><WebShell stage={stage}/></div>
    ) : (
      <div className="relative flex min-h-0 flex-1 overflow-hidden bg-black">{stage}</div>
    )}
  </div>
}
