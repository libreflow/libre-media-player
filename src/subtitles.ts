import { pathExists } from './fsExists'
import { getProperty, setProperty, type MpvFormat } from './mpvApi'
import { command } from './mpvCommand'
import { splitPath, swapExtension } from './utils'

// Subtitle extensions mpv can load as external sidecar files.
export const SUBTITLE_EXTENSIONS = ['srt', 'ass', 'ssa', 'vtt', 'sub', 'idx']

function subtitleCandidates(videoPath: string): string[] {
  const sameExt = SUBTITLE_EXTENSIONS.map((ext) => swapExtension(videoPath, ext))
  const { dir, name } = splitPath(videoPath)
  const bare = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name
  // Also try "<bare>.<lang>.<ext>" patterns mpv would auto-discover.
  // Covers the major languages in both ISO 639-1 and 639-2 codes so a
  // "movie.de.srt" or "film.es.srt" sidecar is found too, not just EN/FR.
  const langVariants = [
    'en', 'fr', 'de', 'es', 'it', 'nl', 'pt', 'ru', 'ja', 'ko', 'zh',
    'eng', 'fre', 'ger', 'spa', 'ita', 'dut', 'por', 'rus', 'jpn', 'kor', 'chi', 'zho',
  ]
  return [
    ...sameExt,
    ...langVariants.flatMap((lang) =>
      SUBTITLE_EXTENSIONS.map((ext) => `${dir}${bare}.${lang}.${ext}`),
    ),
  ]
}

// mpv's `sub-auto` option handles same-directory discovery natively, but it
// requires exact name matching and doesn't report WHAT it found. For an
// explicit toggle we check whether a sidecar exists ourselves. Candidates
// are probed in parallel -- ~30 sequential exists() round-trips added
// visible latency before the first frame on files without any sidecar.
// Order is preserved when resolving: the first existing candidate (in
// candidate priority order) wins.
export async function findSidecarSubtitle(videoPath: string): Promise<string | null> {
  const candidates = subtitleCandidates(videoPath)
  const results = await Promise.all(candidates.map((c) => pathExists(c).catch(() => false)))
  const index = results.indexOf(true)
  return index === -1 ? null : candidates[index]
}

// A playable track as reported by mpv's track-list (embedded or sidecar).
export interface MpvTrack {
  id: number
  type: 'sub' | 'audio'
  title?: string
  lang?: string
  selected: boolean
}

// NOTE: getProperty(name, 'node') on 'track-list' is deliberately never
// used here. On at least one real-world setup it reliably segfaults inside
// the native libmpv-wrapper DLL (mpv_wrapper_get_property, out-of-bounds
// array read) when decoding the nested node structure for files with
// several tracks -- reproduced consistently with a multi-track 4K HDR MKV.
// Every sub-field below is a scalar mpv property (string/int64/flag), which
// goes through a different, unaffected native code path. One extra IPC
// round-trip per field is the price for not crashing the whole app.
async function getTrackField<T>(index: number, field: string, format: MpvFormat): Promise<T | undefined> {
  try {
    return await getProperty<T>(`track-list/${index}/${field}`, format)
  } catch {
    // Missing/inapplicable sub-field (e.g. no title) -- not a real error.
    return undefined
  }
}

async function getTracks(): Promise<MpvTrack[]> {
  // No try/catch here: propagate errors (e.g. mpv not ready yet) exactly
  // like the old `getProperty('track-list', 'node')` call did. Callers
  // already handle this at the right layer -- useSubtitles.refreshTracks
  // treats listing as best-effort (silent), while toggle() surfaces it via
  // onError. Swallowing it here would silently turn "mpv isn't ready" into
  // "this file has 0 tracks", which made toggle() wrongly no-op instead of
  // reporting the real error.
  const count = (await getProperty<number>('track-list/count', 'int64')) ?? 0
  const tracks: MpvTrack[] = []
  for (let i = 0; i < count; i++) {
    const type = await getTrackField<string>(i, 'type', 'string')
    if (type !== 'sub' && type !== 'audio') continue
    const id = await getTrackField<number>(i, 'id', 'int64')
    if (id === undefined) continue
    const title = await getTrackField<string>(i, 'title', 'string')
    const lang = await getTrackField<string>(i, 'lang', 'string')
    const selected = await getTrackField<boolean>(i, 'selected', 'flag')
    tracks.push({
      id,
      type,
      ...(title !== undefined && { title }),
      ...(lang !== undefined && { lang }),
      selected: selected === true,
    })
  }
  return tracks
}

export async function subtitleTracks(): Promise<MpvTrack[]> {
  return (await getTracks()).filter((t) => t.type === 'sub')
}

export async function audioTracks(): Promise<MpvTrack[]> {
  return (await getTracks()).filter((t) => t.type === 'audio')
}

// Counts the container's embedded subtitle tracks via mpv's track-list.
// track-list/count can't be used here: it totals video + audio + sub tracks
// and is therefore non-zero for every playable file.
export async function countSubtitleTracks(): Promise<number> {
  return (await subtitleTracks()).length
}

// The track id of the EXTERNAL subtitle track (added via sub-add, or
// auto-loaded by mpv's own --sub-auto=exact same-name discovery) whose
// source file is `path`, or null when no external track matches. mpv
// exposes external tracks through the per-track 'external' flag and
// 'external-filename' properties; paths are compared case-insensitively
// because both sides derive from the same absolute video path but may
// differ in separator/case normalization.
export async function externalSubtitleTrackId(path: string): Promise<number | null> {
  const count = (await getProperty<number>('track-list/count', 'int64')) ?? 0
  for (let i = 0; i < count; i++) {
    const type = await getTrackField<string>(i, 'type', 'string')
    if (type !== 'sub') continue
    const external = await getTrackField<boolean>(i, 'external', 'flag')
    if (external !== true) continue
    const filename = await getTrackField<string>(i, 'external-filename', 'string')
    // Normalize BOTH case and separators: mpv may report external-filename
    // with forward slashes (C:/V/movie.srt) while the video path arrives
    // with backslashes -- comparing raw strings would miss the match and
    // sub-add the same sidecar twice.
    const norm = (p: string) => p.replaceAll('\\', '/').toLowerCase()
    if (filename == null || norm(filename) !== norm(path)) continue
    const id = await getTrackField<number>(i, 'id', 'int64')
    if (id != null) return id
  }
  return null
}

// mpv's aid/sid properties are MPV_FORMAT_STRING under the hood (accepted
// values are "<ID>", "auto" or "no" -- see mpv's --aid/--sid docs), even
// though the ID itself is numeric. Passing a JS number lets TypeScript
// compile fine (setProperty accepts string | boolean | number) but the
// native wrapper rejects it at runtime ("error accessing property"),
// silently no-op'ing track selection (the failure was an unhandled
// rejection nobody awaited). Always send the numeric ID as a string.
export async function setSubtitleTrack(id: number | 'no'): Promise<void> {
  await setProperty('sid', String(id))
}

export async function setAudioTrack(id: number): Promise<void> {
  await setProperty('aid', String(id))
}

export async function isSubtitleVisible(): Promise<boolean> {
  return (await getProperty('sub-visibility', 'flag')) ?? false
}

// `sub-visibility` stays `yes` even when no subtitle track is selected
// (sid=no, e.g. after picking "Désactivés" in the track menu), so it alone
// can't tell whether subtitles are actually rendered -- the toggle button
// ended up lit ("active") with nothing on screen. The real condition is:
// a track is selected AND visibility is on.
export async function isSubtitleActive(): Promise<boolean> {
  const sid = (await getProperty<string>('sid', 'string')) ?? 'no'
  if (sid === 'no') return false
  return isSubtitleVisible()
}

export async function selectedSubtitleTrackId(): Promise<string> {
  return (await getProperty<string>('sid', 'string')) ?? 'no'
}

export async function setSubtitleVisible(visible: boolean): Promise<void> {
  await setProperty('sub-visibility', visible)
}

export async function loadSubtitle(path: string): Promise<void> {
  await command('sub-add', [path, 'auto'])
}
