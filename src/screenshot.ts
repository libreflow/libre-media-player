// Screenshot capture (roadmap #60). mpv's `screenshot-to-file` command does
// the real work (it renders the displayed frame, subtitles included); this
// module computes the destination path and derives the mpv arguments.

import { splitPath } from './utils'

// Builds the PNG destination path: next to the video by default, or in
// the OS Pictures folder when configured. Name is "<video>.<n>.png" with a
// monotonic n: mpv's screenshot-to-file overwrites an existing file (mpv
// manual), so the first free index wins to keep every previous capture.
// The in-memory `existing` set covers captures made during THIS session;
// `fileExists` probes the disk so a PNG left by a previous run is skipped
// too instead of being overwritten.
export async function screenshotPath(
  videoPath: string,
  existing: Set<string>,
  fileExists: (path: string) => Promise<boolean>,
): Promise<string> {
  const { dir, name } = splitPath(videoPath)
  const base = `${dir}${name}`
  let n = 1
  let path = `${base}.${n}.png`
  // An unknown existence result is not permission to overwrite a PNG.
  // Let the probe error abort the capture instead of treating it as free.
  while (existing.has(path.toLowerCase()) || (await fileExists(path))) {
    n += 1
    path = `${base}.${n}.png`
  }
  return path
}
