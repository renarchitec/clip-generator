import { useQuery } from "@tanstack/react-query"
import { cachedPublishApiBase, getDesktopRuntime, getDesktopSettings, isDesktopBuild } from "@/lib/desktop"

export function useRuntime() {
  const desktopBuild = isDesktopBuild()
  const { data } = useQuery({
    queryKey: ["system", "runtime"],
    queryFn: getDesktopRuntime,
    // Production web doesn't need (and may not expose) the desktop endpoint.
    enabled: desktopBuild,
    staleTime: Infinity,
  })
  const settings = useQuery({
    queryKey: ["desktop", "settings"],
    queryFn: getDesktopSettings,
    enabled: desktopBuild,
    staleTime: Infinity,
  })
  const publishBase = settings.data ? settings.data.publishApiBaseUrl : cachedPublishApiBase()
  return {
    ...data,
    isDesktop: data?.isDesktop ?? desktopBuild,
    publishEnabled: desktopBuild ? Boolean(publishBase.trim()) : true,
  }
}
