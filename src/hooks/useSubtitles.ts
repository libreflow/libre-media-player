import { useCallback, useEffect, useRef, useState } from 'react'
import {
  audioTracks,
  countSubtitleTracks,
  externalSubtitleTrackId,
  findSidecarSubtitle,
  isSubtitleActive,
  loadSubtitle,
  selectedSubtitleTrackId,
  setAudioTrack,
  setSubtitleTrack,
  setSubtitleVisible,
  subtitleTracks,
  type MpvTrack,
} from '../subtitles'
import { loadSettings, updateSettings } from '../settings'
import { getResumeTracks } from '../resume'

// Applies the user's preferred audio language (roadmap #58) to the given
// track list: selects the first track whose mpv lang code matches the
// preference. 'any' (default) leaves mpv's own selection untouched. Pure
// and unit-testable.
export function pickPreferredAudioTrack(
  tracks: MpvTrack[],
  preferredLang: string,
): MpvTrack | null {
  if (preferredLang === 'any' || preferredLang === '') return null
  if (preferredLang.length >= 2) {
    const family = preferredLang.slice(0, 2).toLowerCase()
    // 'fr' matches 'fr', 'fra' and 'fre' (ISO 639-1 vs 639-2 codes for
    // the same language); a 3-letter preference matches the same family.
    const sameFamily = (lang: string) => lang.toLowerCase().startsWith(family)
    return tracks.find((t) => t.lang === preferredLang) ??
      tracks.find((t) => t.lang != null && sameFamily(t.lang)) ?? null
  }
  return null
}
import { userFacingMessage } from '../errors'
import { t } from '../i18n'

// Auto-loads a sidecar subtitle file (same name as the video, or with a
// common language tag) when a file is opened, and exposes a visible/hidden
// toggle. If no sidecar exists, the toggle is a no-op (embedded tracks are
// left to mpv's own defaults).
export function useSubtitles(onError?: (msg: string) => void) {
  const [available, setAvailable] = useState(false)
  const [visible, setVisible] = useState(false)
  const [subTracks, setSubTracks] = useState<MpvTrack[]>([])
  const [audio, setAudio] = useState<MpvTrack[]>([])
  // The (load generation, video path) pair for which the sidecar is
  // currently loaded, so we don't re-add the same sub track when the user
  // merely toggles visibility or re-triggers onFileLoaded within one
  // load. The generation comes from usePlayer's loadSeqRef and increments
  // on every successful loadfile AND on stop: mpv discards tracks added
  // via sub-add on each loadfile, so the same path reloaded (repeat loop,
  // stop then reopen from recents) must re-run the sidecar load -- a bare
  // path guard used to skip it and silently lose subtitles.
  const loadedForRef = useRef<{ generation: number; path: string } | null>(null)
  // Monotonic sequence number for onFileLoaded calls. onFileLoaded is
  // async and fire-and-forget from usePlayer, so two rapid file switches
  // (next/prev spam, multi-drop) can interleave: file A's sidecar
  // discovery can resolve AFTER file B's, and without a sequence guard
  // A's late result would overwrite B's subtitle state (wrong sidecar
  // loaded into mpv, wrong visible/available flags). Each call captures
  // its sequence; any await point that finds a newer sequence has been
  // superseded and bails without touching state.
  const loadSeqRef = useRef(0)

  // Refresh the track lists (sub + audio) for the currently loaded file.
  // `isStale` lets onFileLoaded pass its sequence guard so a refresh that
  // outlives a newer file load never overwrites the newer file's track
  // lists (each getTracks call is several sequential mpv IPC round-trips,
  // so a newer onFileLoaded can easily start while this one is pending).
  const refreshTracks = useCallback(
    async (isStale?: () => boolean) => {
      try {
        const subs = await subtitleTracks()
        if (isStale?.()) return
        const audio = await audioTracks()
        if (isStale?.()) return
        setSubTracks(subs)
        setAudio(audio)
      } catch {
        // Track listing is best-effort (e.g. no file loaded yet).
      }
    },
    [],
  )

  const onFileLoaded = useCallback(async (videoPath: string, loadGeneration?: number) => {
    const seq = ++loadSeqRef.current
    // True when a newer onFileLoaded call has started, meaning this one's
    // results are stale and must not touch state or mpv.
    const superseded = () => seq !== loadSeqRef.current
    try {
      const sidecar = await findSidecarSubtitle(videoPath)
      if (superseded()) return
      const alreadyLoadedForThisLoad =
        loadedForRef.current != null &&
        loadedForRef.current.path === videoPath &&
        loadGeneration != null &&
        loadedForRef.current.generation === loadGeneration
      if (!alreadyLoadedForThisLoad) {
        if (sidecar) {
          // mpv's own --sub-auto=exact already loads (and selects) a
          // same-basename sidecar at loadfile time, so sub-add it only
          // when it is NOT already in the track-list -- otherwise the
          // same external file appears TWICE in the track menu and the
          // persisted resume sid points at one copy or the other
          // arbitrarily.
          let sidecarId = await externalSubtitleTrackId(sidecar)
          if (superseded()) return
          if (sidecarId == null) {
            await loadSubtitle(sidecar)
            if (superseded()) return
            sidecarId = await externalSubtitleTrackId(sidecar)
            if (superseded()) return
          }
          // Mirror mpv's REAL track state instead of blindly lighting the
          // CC button: loadFileInner may have just restored a persisted
          // sid='no' ("Désactivés", the exact incoherence the embedded
          // branch already handles via isSubtitleActive), in which case
          // the sidecar must stay hidden.
          const sid = await selectedSubtitleTrackId()
          if (superseded()) return
          if (sid === 'no') {
            // The user's persisted choice for this file: subtitles off.
            setVisible(false)
          } else if (sid === 'auto') {
            // Fresh open, no explicit selection. mpv only auto-selects
            // its OWN --sub-auto discovery; the track we just sub-added
            // with the 'auto' flag stays unselected (nothing on screen
            // but a lit button). Select the sidecar so it actually
            // shows, like mpv's own same-name discovery does.
            if (sidecarId != null) {
              await setSubtitleTrack(sidecarId)
              if (superseded()) return
              await setSubtitleVisible(true)
              if (superseded()) return
              setVisible(true)
            } else {
              setVisible(false)
            }
          } else {
            // An explicit selection was restored (resume) or made by
            // mpv: mirror whether it is actually rendered.
            const active = await isSubtitleActive()
            if (superseded()) return
            setVisible(active)
          }
          if (superseded()) return
          setAvailable(true)
        } else {
          // No sidecar, but the container may embed sub tracks (MKV, MP4...).
          // Count only tracks of type 'sub' -- track-list/count would report
          // the total track count (video + audio + subs), which is always
          // non-zero for any playable file.
          const subCount = await countSubtitleTracks()
          if (superseded()) return
          // isSubtitleActive (sid != no AND sub-visibility) rather than
          // sub-visibility alone: mpv keeps sub-visibility=yes with sid=no,
          // which left the button lit after "Désactivés" + reopen.
          const active = subCount > 0 ? await isSubtitleActive() : false
          if (superseded()) return
          setAvailable(subCount > 0)
          setVisible(active)
        }
      }
      // Commit the loaded marker only after every sidecar/embedded-track
      // operation has succeeded. An optimistic marker would make a concurrent
      // same-generation reload skip the sidecar entirely.
      loadedForRef.current =
        loadGeneration != null ? { generation: loadGeneration, path: videoPath } : null
      // Preferred audio language (roadmap #58): nudge mpv toward the
      // user's saved language if the file has a matching track --
      // UNLESS this file has a remembered selection: loadFileInner just
      // restored the resume entry's aid, and re-applying the preference
      // on top silently overrode the per-file choice the user made (and
      // the next checkpoint would persist the WRONG track). Best-effort
      // -- a file without the preferred track keeps mpv's default.
      try {
        const audio = await audioTracks()
        if (superseded()) return
        const restored = await getResumeTracks(videoPath)
        if (superseded()) return
        if (restored?.aid != null) {
          await refreshTracks(superseded)
          return
        }
        const { preferredAudioLang } = await loadSettings()
        if (superseded()) return
        const preferred = pickPreferredAudioTrack(audio, preferredAudioLang)
        if (preferred) {
          await setAudioTrack(preferred.id)
          if (superseded()) return
        }
      } catch {
        // best-effort; mpv's default track selection applies
      }
      await refreshTracks(superseded)
    } catch {
      if (superseded()) return
      // Subtitle discovery is best-effort; never block playback on it.
      setAvailable(false)
      setVisible(false)
      // A failed load must remain retryable; marking it as loaded would
      // suppress the next attempt for the same generation.
      loadedForRef.current = null
    }
  }, [refreshTracks])

  const toggle = useCallback(async () => {
    const seq = loadSeqRef.current
    const superseded = () => seq !== loadSeqRef.current
    try {
      const count = await countSubtitleTracks()
      if (superseded() || count === 0) return
      // Base the toggle on the real active state, not sub-visibility alone:
      // mpv keeps sub-visibility=yes even with sid=no.
      const active = await isSubtitleActive()
      if (superseded()) return
      const next = !active
      await setSubtitleVisible(next)
      if (superseded()) return
      if (next) {
        const sid = await selectedSubtitleTrackId()
        if (superseded()) return
        if (sid === 'no') {
          // Visibility alone shows nothing when no track is selected.
          const tracks = await subtitleTracks()
          if (superseded()) return
          if (tracks.length > 0) {
            await setSubtitleTrack(tracks[0].id)
            if (superseded()) return
          }
        }
      }
      setVisible(next)
      setAvailable(true)
      void refreshTracks(superseded)
    } catch (e) {
      if (superseded()) return
      onError?.(userFacingMessage(t('errSubtitlesBad'), e).message)
    }
  }, [onError, refreshTracks])

  // Forget the sidecar-loaded marker on unmount: a StrictMode
  // remount (or a runtime reload) must not carry a stale (generation,
  // path) pair into the next mount, where it could wrongly suppress a
  // legitimate sidecar re-add for that same path.
  useEffect(() => () => {
    loadedForRef.current = null
  }, [])

  const selectSubtrack = useCallback(async (id: number) => {
    const seq = loadSeqRef.current
    const superseded = () => seq !== loadSeqRef.current
    try {
      await setSubtitleTrack(id)
      if (superseded()) return
      // Selecting a track must also make it visible natively; setting only
      // the React flag would claim subtitles are shown while mpv stays muted.
      await setSubtitleVisible(true)
      if (superseded()) return
      setVisible(true)
      setAvailable(true)
      void refreshTracks(superseded)
    } catch (e) {
      if (superseded()) return
      onError?.(userFacingMessage(t('errSelectSubBad'), e).message)
    }
  }, [refreshTracks, onError])

  const disableSubtitles = useCallback(async () => {
    const seq = loadSeqRef.current
    const superseded = () => seq !== loadSeqRef.current
    try {
      await setSubtitleTrack('no')
      if (superseded()) return
      setVisible(false)
      void refreshTracks(superseded)
    } catch (e) {
      if (superseded()) return
      onError?.(userFacingMessage(t('errDisableSubBad'), e).message)
    }
  }, [refreshTracks, onError])

  const selectAudioTrack = useCallback(async (id: number) => {
    const seq = loadSeqRef.current
    const superseded = () => seq !== loadSeqRef.current
    try {
      await setAudioTrack(id)
      if (superseded()) return
      // Persist the chosen track's language as the new preference (roadmap
      // #58) so future files auto-select it when available.
      try {
        const track = (await audioTracks()).find((t) => t.id === id)
        if (superseded()) return
        if (track?.lang) await updateSettings({ preferredAudioLang: track.lang })
      } catch {
        // best-effort persistence
      }
      if (superseded()) return
      void refreshTracks(superseded)
    } catch (e) {
      if (superseded()) return
      onError?.(userFacingMessage(t('errSelectAudioBad'), e).message)
    }
  }, [refreshTracks, onError])

  return {
    available,
    visible,
    subTracks,
    audioTracks: audio,
    onFileLoaded,
    toggle,
    selectSubtrack,
    disableSubtitles,
    selectAudioTrack,
  }
}
