import { invoke } from '@tauri-apps/api/core'

// All mpv commands from the webview go through this wrapper, which calls the
// app-side `mpv_command` Rust command (lib.rs) enforcing a whitelist. The
// plugin's own `command` IPC stays DENIED for the webview (capabilities has
// no libmpv:allow-command): mpv exposes dangerous commands such as `run`
// (shell execution), so a compromised webview must not reach them.
//
// Same signature as tauri-plugin-libmpv-api's `command` so call sites are
// drop-in replacements.
export async function command(name: string, args?: (string | boolean | number)[]): Promise<void> {
  await invoke('mpv_command', { name, args: args ?? [] })
}
