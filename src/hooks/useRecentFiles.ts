import { useCallback, useEffect, useRef, useState } from 'react'
import { addRecentFile, clearRecentFiles, pruneRecentFiles, removeRecentFile, type RecentEntry } from '../recent'
import { basename } from '../utils'
import { isLoadCancelledError } from '../loadErrors'
import { userFacingMessage } from '../errors'
import { t } from '../i18n'

// Home screen's recently-opened list. Loaded and pruned (dead paths
// dropped) once on mount; entries are added by the app whenever a file
// actually starts loading. All persistence is best-effort -- a failure to
// read or write recent.json must never surface as an error banner.
export function useRecentFiles(opts: {
  loadFile: (path: string) => Promise<void>
  onError: (msg: string) => void
}) {
  const [recents, setRecents] = useState<RecentEntry[]>([])
  const recentsGenerationRef = useRef(0)

  // Keep the latest callbacks reachable without re-running the mount
  // effect (same optsRef pattern as useFileAssociation).
  const optsRef = useRef(opts)
  useEffect(() => {
    optsRef.current = opts
  })

  // Load + prune once on mount. A file deleted since last run disappears
  // from the list right away instead of failing on click.
  useEffect(() => {
    const token = { cancelled: false }
    const generation = recentsGenerationRef.current
    ;(async () => {
      const list = await pruneRecentFiles()
      if (!token.cancelled && generation === recentsGenerationRef.current) setRecents(list)
    })()
    return () => {
      token.cancelled = true
    }
  }, [])

  // Records that a file was opened -- call AFTER a successful load so the
  // list only contains files that actually played. Fire-and-forget: the
  // UI updates from the returned list, but a persistence failure is
  // silently ignored.
  const recordOpened = useCallback((path: string) => {
    const generation = ++recentsGenerationRef.current
    void addRecentFile(path, basename(path))
      .then((list) => {
        if (generation === recentsGenerationRef.current && list.length > 0) setRecents(list)
      })
      .catch(() => {})
  }, [])

  const openRecent = useCallback(
    (path: string) => {
      void optsRef.current
        .loadFile(path)
        .then(() => {
          // Re-record the file on every successful open so it moves back
          // to the top of the list with a fresh timestamp. This hook's
          // loadFile is the player's raw loader (App wraps its own copy
          // with recordOpened for every other entry point); without this,
          // opening from the recents list never re-ranked the entry.
          recordOpened(path)
        })
        .catch((e) => {
          if (isLoadCancelledError(e)) return
          optsRef.current.onError(userFacingMessage(t('errRecentOpen'), e).message)
        })
    },
    [recordOpened],
  )

  const remove = useCallback((path: string) => {
    recentsGenerationRef.current += 1
    setRecents((current) => current.filter(
      (entry) => entry.path.toLowerCase() !== path.toLowerCase(),
    ))
    void removeRecentFile(path)
  }, [])

  const clear = useCallback(() => {
    // Invalidate pending prune/add results so they cannot repopulate the UI
    // after the user explicitly cleared the list.
    recentsGenerationRef.current += 1
    void clearRecentFiles()
    setRecents([])
  }, [])

  return { recents, recordOpened, openRecent, remove, clear }
}
