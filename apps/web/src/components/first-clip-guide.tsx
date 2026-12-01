import { useEffect, useRef, useState } from 'react'
import type { Driver } from 'driver.js'
import { Button } from '@/components/ui/button'
import { useLanguage } from '@/lib/i18n'

export function FirstClipGuide({ account }: { account: string }) {
  const id = useLanguage().language === 'id'
  const key = `dartclip:first-clip:v1:${account}`
  const [offer, setOffer] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const mounted = useRef(false)
  const active = useRef<Driver | undefined>(undefined)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    mounted.current = true
    let dismissed = false
    try { dismissed = Boolean(localStorage.getItem(key)) } catch { /* Storage is optional. */ }
    setOffer(!dismissed)
    const frame = requestAnimationFrame(() => {
      if (!document.cookie.split('; ').includes(`first_clip_signup=${encodeURIComponent(account)}`)) return
      document.cookie = 'first_clip_signup=; Path=/; Max-Age=0; SameSite=Lax'
      if (!dismissed) void start()
    })
    return () => { cancelAnimationFrame(frame); mounted.current = false; active.current?.destroy() }
  }, [key])

  function remember(status: 'done' | 'skipped') {
    setOffer(false)
    try { localStorage.setItem(key, status) } catch { /* This session still remembers dismissal. */ }
  }

  async function start() {
    if (busy || active.current) return
    setBusy(true)
    setError(false)
    try {
      const [{ driver }] = await Promise.all([import('driver.js'), import('driver.js/dist/driver.css')])
      if (!mounted.current) return
      const points = [
        ['[data-guide-source]', id ? 'Pilih video sumber' : 'Choose a source video', id ? 'Tambahkan video yang ingin kamu potong di sini.' : 'Add the video you want to clip here.'],
        ['[data-testid="output-layout-trigger"]', id ? 'Pilih tata letak' : 'Choose a layout', id ? 'Atur susunan video di dalam klip.' : 'Choose how the footage fits inside each clip.'],
        ['#review-heading', id ? 'Tinjau momen' : 'Review moments', id ? 'Dalam mode tinjauan, pilih momen yang ingin dijadikan klip.' : 'In review mode, choose which suggested moments to turn into clips.'],
        ['[data-guide-submit]', id ? 'Mulai proses' : 'Start processing', id ? 'Periksa pengaturan, lalu kirim saat sudah siap.' : 'Check the settings, then submit when you’re ready.'],
        ['#results-heading', id ? 'Lihat hasil' : 'Find your clips', id ? 'Klip yang selesai diproses muncul di sini.' : 'Finished clips appear here.'],
      ]
      const steps = points.flatMap(([selector, title, description]) => {
        const element = document.querySelector<HTMLElement>(selector)
        return element?.getClientRects().length && getComputedStyle(element).visibility === 'visible' ? [{ element, popover: { title, description } }] : []
      })
      if (!steps.length) { setError(true); return }
      let done = false
      const tour = driver({ steps, animate: false, disableActiveInteraction: true, showProgress: true,
        popoverClass: 'first-clip-popover', nextBtnText: id ? 'Lanjut' : 'Next', prevBtnText: id ? 'Kembali' : 'Back', doneBtnText: id ? 'Selesai' : 'Done', progressText: '{{current}} / {{total}}',
        onNextClick: () => { if (tour.isLastStep()) { done = true; tour.destroy() } else tour.moveNext() },
        onDestroyed: () => { active.current = undefined; if (mounted.current) { remember(done ? 'done' : 'skipped'); trigger.current?.focus() } },
      })
      active.current = tour
      tour.drive()
    } catch { if (mounted.current) setError(true) } finally { if (mounted.current) setBusy(false) }
  }
  return <div className="flex flex-wrap items-center gap-x-2 text-sm">
    {offer && <span>{id ? 'Baru pertama membuat klip?' : 'Making your first clip?'}</span>}
    <Button type="button" variant="ghost" size="sm" ref={trigger} aria-busy={busy} onClick={start}>{id ? 'Panduan klip pertama' : 'First clip guide'}</Button>
    {offer && <Button type="button" variant="ghost" size="sm" onClick={() => { remember('skipped'); trigger.current?.focus() }}>{id ? 'Lewati' : 'Skip'}</Button>}
    {error && <span role="status">{id ? 'Panduan belum tersedia. Coba lagi.' : 'The guide couldn’t open. Try again.'}</span>}
  </div>
}
