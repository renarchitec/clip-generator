import { useMutation } from '@tanstack/react-query'
import { uploadMedia } from '@/lib/api'
import { Input } from './ui/input'
import { useSplitText } from './media-source-picker'

export function PanelImageInput({label, name, select}: {label:string; name?:string; select:(id:string,name:string)=>void}) {
  const t = useSplitText()
  const upload = useMutation({ mutationFn: (file: File) => uploadMedia(file) })
  return <div className="min-w-0 space-y-1">
    <label className="block space-y-1 text-xs font-medium"><span>{label}</span>
      <Input type="file" accept="image/jpeg,image/png,image/webp" disabled={upload.isPending} onChange={event=>{
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file) upload.mutate(file, {onSuccess:asset=>{if(asset.mimeType.startsWith('image/')) select(asset.id, asset.name)}})
      }}/>
    </label>
    <p role="status" className="break-words text-xs text-muted-foreground">{upload.isPending ? t.working : upload.isError || (upload.data && !upload.data.mimeType.startsWith('image/')) ? t.failed : name}</p>
  </div>
}
