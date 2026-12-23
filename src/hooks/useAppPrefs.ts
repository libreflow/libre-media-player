import { useCallback, useEffect, useRef, useState } from 'react'
import { check, type Update } from '@tauri-apps/plugin-updater'
import { loadSettings, updateSettings } from '../settings'
import { setLocale, t, type Locale } from '../i18n'

// App-level preferences shared by the updater and language hooks (roadmap
// #63/#64).
export function useLocale() {
  // The locale lives in React state (mirroring i18n's module-level value):
  // setLocale() alone mutates a module variable and triggers no re-render,
  // so the UI used to stay in the old language until some unrelated state
  // change happened to re-render the tree.
  // Note: the FIRST paint is always FR -- the persisted locale is only known
  // after the async settings read and there is no synchronous store to peek
  // at; the persisted locale applies as soon as that read lands.
  const [locale, setLocaleState] = useState<Locale>('fr')
  const localeTouchedRef = useRef(false)

  useEffect(() => {
    const token = { cancelled: false }
    void loadSettings()
      .then((settings) => {
        if (!token.cancelled && !localeTouchedRef.current) {
          setLocale(settings.locale)
          setLocaleState(settings.locale)
        }
      })
      .catch(() => {})
    return () => {
      token.cancelled = true
    }
  }, [])

  const switchLocale = useCallback((next: Locale) => {
    localeTouchedRef.current = true
    setLocale(next)
    setLocaleState(next)
    void updateSettings({ locale: next }).catch(() => {})
  }, [])

  return { locale, switchLocale }
}

// Checks for a newer GitHub release once per app session (roadmap #63) and
// exposes a silent download+install action. The check is best-effort: on
// dev builds, unsigned releases or offline machines it resolves to
// "no update" without any error banner noise.
export function useUpdateCheck(onError: (msg: string) => void) {
  const [update, setUpdate] = useState<Update | null>(null)
  const [installing, setInstalling] = useState(false)
  const installingRef = useRef(false)
  // Set once downloadAndInstall succeeds: the prompt must switch from
  // "install" to "installed" -- a second click on a stale prompt re-ran a
  // download + install against an already-updated binary and failed
  // visibly.
  const [installed, setInstalled] = useState(false)

  useEffect(() => {
    const token = { cancelled: false }
    void check()
      .then((result) => {
        if (!token.cancelled && result != null) setUpdate(result)
      })
      .catch(() => {
        // Offline / no endpoint configured: stay silent.
      })
    return () => {
      token.cancelled = true
    }
  }, [])

  const install = useCallback(async () => {
    if (update == null || installingRef.current || installed) return
    installingRef.current = true
    setInstalling(true)
    try {
      await update.downloadAndInstall()
      setInstalled(true)
      // No onNotice here: App already renders a dedicated role="status"
      // prompt for `installed` -- announcing the same text through the
      // transient notice slot would show it twice.
    } catch (e) {
      onError(t('updateCheckFailed', { err: String(e) }))
    } finally {
      installingRef.current = false
      setInstalling(false)
    }
  }, [update, installed, onError])

  return { update, installing, installed, install }
}
