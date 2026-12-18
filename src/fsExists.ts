import { invoke } from '@tauri-apps/api/core'

// Existence probe for ARBITRARY paths (screenshots next to the video, resume
// map keys, recents, sidecar subtitles -- all can live anywhere on disk).
// Done app-side via the `path_exists` Rust command because the fs plugin's
// `exists` is no longer granted to the webview (its old scope was the "**"
// wildcard, an existence oracle over the whole disk). App commands need no
// capability permission.
export async function pathExists(path: string): Promise<boolean> {
  try {
    return await invoke<boolean>('path_exists', { path })
  } catch {
    // Unreachable IPC / app not ready: report "does not exist" so callers
    // fall back to their default behavior instead of crashing.
    return false
  }
}
