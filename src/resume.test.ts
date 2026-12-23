import { beforeEach, describe, expect, it, vi } from 'vitest'

// resume.ts talks to the filesystem through @tauri-apps/plugin-fs and
// @tauri-apps/api/path, which only exist inside a Tauri webview. Mock both
// modules so the pure threshold logic (MIN_RESUMABLE / FINISHED) can be
// tested in isolation.
const memory = new Map<string, string>()

vi.mock('@tauri-apps/api/path', () => ({
  appConfigDir: vi.fn(async () => '/mock-config/'),
  // Collapse duplicate slashes: appConfigDir() already ends with '/', so a
  // naive parts.join('/') would build '/mock-config//resume.json' and the
  // mocked fs (keyed on '/mock-config/resume.json') would report missing.
  join: vi.fn(async (...parts: string[]) => parts.join('/').replace(/\/{2,}/g, '/')),
}))

vi.mock('./fsExists', () => ({
  pathExists: vi.fn(async (p: string) => memory.has(p)),
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async (p: string) => {
    if (!memory.has(p)) throw new Error('not found')
    return memory.get(p)!
  }),
  writeTextFile: vi.fn(async (p: string, contents: string) => {
    memory.set(p, contents)
  }),
}))

import { __resetResumeCacheForTests, getResumePosition, getResumeTracks, saveResumePosition } from './resume'

const PATH = 'C:/movies/film.mkv'

beforeEach(() => {
  memory.clear()
  // The resume module caches the map + path at module level; reset them
  // so each test starts from a clean slate (no leak from a previous test).
  __resetResumeCacheForTests()
  // prunedMap() checks that each tracked video still exists on disk; the
  // test's PATH must therefore "exist" in the mocked filesystem.
  memory.set(PATH, '')
})

describe('saveResumePosition / getResumePosition', () => {
  it('round-trips a mid-playback position', async () => {
    await saveResumePosition(PATH, 600, 7200)
    expect(await getResumePosition(PATH)).toBe(600)
  })

  it('does not resume when too close to the start', async () => {
    await saveResumePosition(PATH, 3, 7200)
    expect(await getResumePosition(PATH)).toBeNull()
  })

  it('drops the entry when the file is finished (>= 97%)', async () => {
    await saveResumePosition(PATH, 600, 7200)
    await saveResumePosition(PATH, 7100, 7200)
    expect(await getResumePosition(PATH)).toBeNull()
  })

  it('handles a null duration without treating the file as finished', async () => {
    await saveResumePosition(PATH, 600, 0)
    expect(await getResumePosition(PATH)).toBe(600)
  })

  it('returns null for a never-played file', async () => {
    expect(await getResumePosition('C:/movies/other.mkv')).toBeNull()
  })

  it('survives a corrupt resume file (treated as empty map)', async () => {
    memory.set('/mock-config/resume.json', '{not json')
    await saveResumePosition(PATH, 600, 7200)
    expect(await getResumePosition(PATH)).toBe(600)
  })

  // Regression test (audit #3): saving a NEW entry prunes entries whose
  // file was deleted from disk, but the pruned map never replaced the
  // in-memory cache -- the next periodic checkpoint read the UNPRUNED
  // cache and rewrote the ghost entry to disk, undoing the prune forever
  // (resume.json grew indefinitely). After a prune, the ghost entry must
  // stay out of every subsequent save.
  it('keeps a pruned ghost entry out of subsequent saves', async () => {
    const GONE = 'C:/movies/deleted.mkv'
    memory.set(GONE, '') // exists on disk when first saved
    await saveResumePosition(GONE, 600, 7200)
    expect(await getResumePosition(GONE)).toBe(600)

    // The file disappears from disk, then another file starts playing:
    // adding film.mkv (a new entry) triggers the prune.
    memory.delete(GONE)
    await saveResumePosition(PATH, 60, 7200)

    // A later periodic checkpoint of film.mkv (not a new entry -- no new
    // prune pass) must not resurrect deleted.mkv from a stale cache.
    await saveResumePosition(PATH, 90, 7200)
    // The mocked path helpers join with a plain '/', so the file lives
    // under a double-slash path; find it rather than hardcoding it.
    const resumeKey = [...memory.keys()].find((k) => k.endsWith('resume.json'))
    const raw = (resumeKey != null ? memory.get(resumeKey) : '') ?? ''
    expect(raw).not.toContain('deleted.mkv')
    expect(raw).toContain('film.mkv')
  })
  // Le validate du store doit rejeter les entrées mal formées UNE PAR UNE
  // (fichier édité à la main / écriture partielle) sans jeter tout le map.
  it('drops malformed entries individually and keeps well-formed ones', async () => {
    memory.set(
      '/mock-config/resume.json',
      JSON.stringify({
        [PATH]: { position: '50', duration: 100, updatedAt: 1 }, // position non numérique -> drop
        'C:/movies/nulldur.mkv': { position: 10, duration: null, updatedAt: 1 }, // duration null -> drop
        'C:/movies/badsid.mkv': { position: 10, duration: 100, updatedAt: 1, sid: 3 }, // sid non string -> drop
        'C:/movies/ok.mkv': { position: 42, duration: 600, updatedAt: 2, sid: '1', aid: '2' }, // OK
        'C:/movies/noupdated.mkv': { position: 7, duration: 600 }, // updatedAt manquant -> défaut, gardée
      }),
    )
    __resetResumeCacheForTests()
    await expect(getResumePosition(PATH)).resolves.toBeNull()
    await expect(getResumePosition('C:/movies/nulldur.mkv')).resolves.toBeNull()
    await expect(getResumePosition('C:/movies/badsid.mkv')).resolves.toBeNull()
    await expect(getResumePosition('C:/movies/ok.mkv')).resolves.toBe(42)
    await expect(getResumePosition('C:/movies/noupdated.mkv')).resolves.toBe(7)
    const tracks = await getResumeTracks('C:/movies/ok.mkv')
    expect(tracks).toEqual({ sid: '1', aid: '2' })
  })

  it('retrouve une position Windows malgré la casse et les séparateurs', async () => {
    const original = 'C:\\Movies\\Film.mkv'
    memory.set(original, '')
    await saveResumePosition(original, 600, 7200, { sid: '2', aid: '3' })

    await expect(getResumePosition('c:/movies/film.MKV')).resolves.toBe(600)
    await expect(getResumeTracks('C:/MOVIES/FILM.MKV')).resolves.toEqual({ sid: '2', aid: '3' })
  })

  it('rejects a top-level array or non-object entirely', async () => {
    memory.set('/mock-config/resume.json', JSON.stringify([{ position: 5, duration: 10 }]))
    __resetResumeCacheForTests()
    await expect(getResumePosition(PATH)).resolves.toBeNull()
    memory.set('/mock-config/resume.json', '"just a string"')
    __resetResumeCacheForTests()
    await expect(getResumePosition(PATH)).resolves.toBeNull()
  })
})
