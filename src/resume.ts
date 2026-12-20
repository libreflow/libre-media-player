import { pathExists } from './fsExists'
import { createJsonStore } from './jsonStore'

// Below this many seconds from the start, resuming is pointless -- just
// start from 0 like a fresh play.
const MIN_RESUMABLE_SECONDS = 5

// Above this fraction of the duration, treat the file as "finished" rather
// than resumable (avoids re-seeking to 99% and immediately hitting EOF).
const FINISHED_THRESHOLD = 0.97

interface ResumeEntry {
  position: number
  duration: number
  updatedAt: number
  /** Selected subtitle track id at exit ('no' = forced off), if any. */
  sid?: string
  /** Selected audio track id at exit, if any. */
  aid?: string
}

type ResumeMap = Record<string, ResumeEntry>

// Windows paths are case-insensitive and accept both separator styles. Use
// one canonical key so reopening the same file with different casing does not
// create a second resume entry or lose the saved position.
function resumeKey(filePath: string): string {
  const windowsPath = /^[A-Za-z]:/.test(filePath) || filePath.includes('\\') || filePath.startsWith('//')
  return windowsPath ? filePath.replaceAll('\\', '/').toLowerCase() : filePath
}

function findResumeKey(map: ResumeMap, filePath: string): string | null {
  if (map[filePath]) return filePath
  const wanted = resumeKey(filePath)
  return Object.keys(map).find((key) => resumeKey(key) === wanted) ?? null
}

// Persistence (cache + serialized writes + atomic write + corrupt-file
// fallback) is shared through jsonStore.ts.
const store = createJsonStore<ResumeMap>({
  fileName: 'resume.json',
  fallback: () => ({}),
  // Validate EVERY entry, not just the top-level shape: a hand-edited or
  // partially-written file with `position: "50"` used to flow straight into
  // getResumePosition's numeric comparisons (NaN comparisons are always
  // false) and then into command('seek', ["50", ...]) with 5 useless
  // retries. Malformed entries are dropped individually.
  validate: (parsed) => {
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const out: ResumeMap = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'object' || value === null) continue
      const e = value as Record<string, unknown>
      if (typeof e.position !== 'number' || !Number.isFinite(e.position)) continue
      if (typeof e.duration !== 'number' || !Number.isFinite(e.duration)) continue
      if (e.sid !== undefined && typeof e.sid !== 'string') continue
      if (e.aid !== undefined && typeof e.aid !== 'string') continue
      out[key] = {
        position: e.position,
        duration: e.duration,
        updatedAt: typeof e.updatedAt === 'number' && Number.isFinite(e.updatedAt) ? e.updatedAt : Date.now(),
        ...(typeof e.sid === 'string' ? { sid: e.sid } : {}),
        ...(typeof e.aid === 'string' ? { aid: e.aid } : {}),
      }
    }
    return out
  },
})

// Test-only escape hatch: drops the store's caches so the next read
// actually hits the (mocked) disk -- see jsonStore.resetCacheForTests.
export function __resetResumeCacheForTests(): void {
  store.resetCacheForTests()
}

// Drops entries whose file no longer exists on disk, so the map doesn't
// grow forever with positions of deleted/moved videos. Best-effort: an
// exists() that throws (e.g. unreadable directory) keeps the entry.
//
// NOTE: called only when a NEW entry is added, not on every checkpoint --
// saveResumePosition fires every few seconds during playback, and probing
// one path per map entry that often is pure IPC/disk churn for no benefit
// (existing entries were already pruned when they were added).
async function prunedMap(map: ResumeMap): Promise<ResumeMap> {
  const entries = await Promise.all(
    Object.entries(map).map(async ([filePath, entry]) => {
      let fileExists = true
      try {
        fileExists = await pathExists(filePath)
      } catch {
        fileExists = true
      }
      return fileExists ? [filePath, entry] : null
    }),
  )
  return Object.fromEntries(entries.filter((e): e is [string, ResumeEntry] => e !== null))
}

// Returns the remembered position for this file, or null if there is
// nothing resumable (never played, too close to the start, or already
// finished).
export async function getResumeTracks(filePath: string): Promise<{ sid?: string; aid?: string } | null> {
  const map = await store.read()
  const key = findResumeKey(map, filePath)
  const entry = key == null ? undefined : map[key]
  if (!entry) return null
  return { sid: entry.sid, aid: entry.aid }
}

export async function getResumePosition(filePath: string): Promise<number | null> {
  const map = await store.read()
  const key = findResumeKey(map, filePath)
  const entry = key == null ? undefined : map[key]
  if (!entry) return null
  if (entry.position < MIN_RESUMABLE_SECONDS) return null
  if (entry.duration > 0 && entry.position / entry.duration >= FINISHED_THRESHOLD) return null
  return entry.position
}

// Best-effort save -- never throws into the caller. Losing a resume point
// is a minor inconvenience, not a reason to interrupt playback or surface
// an error banner. The mutate chain serializes this against every other
// map mutation, and the returned map replaces the store's cache -- a
// pruned entry therefore stays out of every subsequent save (audit #3).
export async function saveResumePosition(
  filePath: string,
  position: number,
  duration: number,
  tracks?: { sid?: string; aid?: string },
): Promise<void> {
  try {
    await store.mutate((map) => {
      const key = findResumeKey(map, filePath) ?? filePath
      if (position < MIN_RESUMABLE_SECONDS || (duration > 0 && position / duration >= FINISHED_THRESHOLD)) {
        // Clean up a stale entry once the file has been watched to the end,
        // so re-opening it later starts fresh instead of re-seeking to 100%.
        if (!map[key]) return map // nothing to clean: no write
        const next = { ...map }
        delete next[key]
        return next
      }
      const isNewEntry = map[key] == null
      const entryMap: ResumeMap = {
        ...map,
        [key]: {
          position,
          duration,
          updatedAt: Date.now(),
          ...(tracks?.sid != null && { sid: tracks.sid }),
          ...(tracks?.aid != null && { aid: tracks.aid }),
        },
      }
      // Prune only when the map grows (a new file started playing) -- see
      // prunedMap's NOTE above.
      return isNewEntry ? prunedMap(entryMap) : entryMap
    })
  } catch {
    // Disk full, permission error, etc. -- silently skip.
  }
}
