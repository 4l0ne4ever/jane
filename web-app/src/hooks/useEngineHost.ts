import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { useHardware } from '@/hooks/useHardware'
import { useLocalTools } from '@/hooks/useLocalTools'
import { isAppleSilicon } from '@/lib/modelCompatibility'
import { splashFamilies } from '@/lib/engineLinks'
import { SPLASH_FAMILIES_FALLBACK, type EngineHost } from '@/lib/modelEngines'

interface SplashFamiliesState {
  /** The installed Splash's families, once it reported them. */
  families: string[] | null
  /** The Splash path they were read from: a reinstall reads them again. */
  readFrom: string | null
  load: (path: string) => Promise<void>
}

let loading: string | null = null

export const useSplashFamilies = create<SplashFamiliesState>()((set, get) => ({
  families: null,
  readFrom: null,
  load: async (path) => {
    if (get().readFrom === path || loading === path) return
    loading = path
    try {
      const families = await splashFamilies()
      set({ families, readFrom: path })
    } catch (error) {
      // An older Splash, or one Jane cannot ask: the pinned release's list.
      console.warn('[engines] Splash did not report its families:', error)
      set({ families: null, readFrom: path })
    } finally {
      if (loading === path) loading = null
    }
  },
}))

/** This machine, as far as choosing an engine for a model goes. */
export function useEngineHost(): EngineHost {
  const hardware = useHardware((s) => s.hardwareData)
  const splash = useLocalTools((s) => s.tools.splash)
  const detectedAt = useLocalTools((s) => s.detectedAt)
  const detecting = useLocalTools((s) => s.detecting)
  const detect = useLocalTools((s) => s.detect)
  // Which apps are installed is only known once detected (the Engines page
  // does it too); a page offering engines needs it.
  useEffect(() => {
    if (detectedAt === null && !detecting) void detect()
  }, [detectedAt, detecting, detect])
  const families = useSplashFamilies((s) => s.families)
  const load = useSplashFamilies((s) => s.load)
  const splashPath = splash?.installed ? splash.path : null
  useEffect(() => {
    if (splashPath && !splashPath.endsWith('.app')) void load(splashPath)
  }, [splashPath, load])
  const appleSilicon = isAppleSilicon(hardware)
  return useMemo(
    () => ({ appleSilicon, splashFamilies: families ?? SPLASH_FAMILIES_FALLBACK }),
    [appleSilicon, families]
  )
}
