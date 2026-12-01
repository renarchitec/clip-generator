import {useEffect,useRef,type RefObject} from 'react'
import type {Layout} from '@/lib/clip-editor'

export function EditorCropPreview({video,layout}:{video:RefObject<HTMLVideoElement|null>;layout:Layout}) {
  const canvas=useRef<HTMLCanvasElement>(null)
  useEffect(()=>{
    const media=video.current; const ctx=canvas.current?.getContext('2d'); if(!media||!ctx)return
    function draw(){if(!media||!ctx||media.readyState<2)return
      let y=0
      for(const key of (layout.swap?['content','facecam']:['facecam','content']) as ('content'|'facecam')[]){
        const h=480*(key==='facecam'?layout.ratio:1-layout.ratio),r=layout[key]; const w=r.w*media.videoWidth, sh=r.h*media.videoHeight, scale=Math.max(270/w,h/sh)
        ctx.drawImage(media,r.x*media.videoWidth+(w-270/scale)/2,r.y*media.videoHeight+(sh-h/scale)/2,270/scale,h/scale,0,y,270,h); y+=h
      }
    }
    draw();const events=['loadeddata','seeked','timeupdate'];for(const name of events)media.addEventListener(name,draw);return ()=>{for(const name of events)media.removeEventListener(name,draw)}
  },[video,layout]);return <figure className="flex items-start gap-4"><canvas ref={canvas} width={270} height={480} className="w-28 rounded-md bg-black" aria-label="Preview of the two cropped panels"/><figcaption className="text-sm text-muted-foreground">Panel framing at the playhead</figcaption></figure>
}
