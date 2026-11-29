import type { ReactNode } from 'react'

export const platforms = ['TikTok', 'Instagram Reels', 'YouTube Shorts'] as const
export type Platform = typeof platforms[number]
export type Device = 'Mobile' | 'Desktop'
const chrome = {
  TikTok: { feed: 'Following　/　For You', accent: 'bg-cyan-300', brand: 'TikTok' },
  'Instagram Reels': { feed: 'Reels　/　Friends', accent: 'bg-gradient-to-r from-orange-400 to-fuchsia-500', brand: 'Instagram' },
  'YouTube Shorts': { feed: 'Shorts　/　Subscriptions', accent: 'bg-red-500', brand: 'YouTube' },
}

export function PreviewFrame({ platform, device, onPlatform, onDevice, children }: {
  platform: Platform; device: Device; onPlatform: (value: Platform) => void; onDevice: (value: Device) => void; children: ReactNode
}) {
  const style = chrome[platform]
  const desktop = device === 'Desktop'
  const button = 'rounded-md px-2 py-1.5 text-xs font-medium text-white/65 hover:text-white aria-pressed:bg-white/15 aria-pressed:text-white focus-visible:outline-white'
  return <div className={`flex h-full max-h-dvh w-screen flex-col bg-neutral-950 sm:h-[min(92dvh,870px)] sm:max-w-[94vw] ${desktop ? 'sm:w-[780px]' : 'sm:w-[420px]'}`}>
    <header className="shrink-0 border-b border-white/15 px-3 py-2">
      <div className="mb-1 flex items-center justify-between gap-2"><strong className="font-display text-sm">Clip preview</strong><div role="group" aria-label="Preview device">{(['Mobile', 'Desktop'] as const).map(d => <button type="button" key={d} aria-pressed={device === d} className={button} onClick={() => onDevice(d)}>{d}</button>)}</div></div>
      <div role="group" aria-label="Preview platform" className="flex gap-1">{platforms.map(p => <button key={p} type="button" aria-pressed={platform === p} className={button} onClick={() => onPlatform(p)}>{p}</button>)}</div>
    </header>
    <div className={`flex min-h-0 flex-1 flex-col ${desktop ? 'bg-neutral-900 p-2 sm:p-4' : ''}`}>
      <div className="flex shrink-0 items-center justify-between gap-1 bg-black px-3 py-2 text-xs"><strong className="flex items-center gap-2"><i className={`h-4 w-1 rounded-full ${style.accent}`}/>{style.brand}</strong><span className="text-white/75">{style.feed}</span></div>
      <div className={`relative min-h-0 flex-1 self-center overflow-hidden bg-black ${desktop ? 'my-2 w-[90%] max-w-[400px] rounded-xl' : 'w-full'}`}>{children}</div>
    </div>
  </div>
}
