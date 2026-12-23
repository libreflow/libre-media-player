import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type {
  MpvConfig,
  MpvEvent,
  MpvEventFromProperties,
  MpvFormat,
  MpvFormatToType,
  MpvObservableProperty,
} from 'tauri-plugin-libmpv-api'

export type {
  MpvConfig,
  MpvEvent,
  MpvEventFromProperties,
  MpvFormat,
  MpvFormatToType,
  MpvObservableProperty,
} from 'tauri-plugin-libmpv-api'

// The webview must never choose the native window label or supply mpv's
// initialization options: those can select another window or inject options
// such as `wid`. The Rust command owns the current window and a fixed config.
export async function init(
  _mpvConfig?: MpvConfig,
  _windowLabel?: string,
): Promise<string> {
  return invoke<string>('mpv_init')
}

export async function destroy(_windowLabel?: string): Promise<void> {
  await invoke('mpv_destroy')
}

export function getProperty<T extends MpvFormat>(
  name: string,
  format: T,
  _windowLabel?: string,
): Promise<MpvFormatToType[T] | null>
export function getProperty<R>(
  name: string,
  format: MpvFormat,
  _windowLabel?: string,
): Promise<R>
export async function getProperty(
  name: string,
  format: MpvFormat,
  _windowLabel?: string,
): Promise<unknown> {
  // Scalar formats only: the backend rejects `node` and every property that
  // is not part of the application's explicit allowlist.
  return invoke('mpv_get_property', { name, format })
}

export async function setProperty(
  name: string,
  value: string | boolean | number,
  _windowLabel?: string,
): Promise<void> {
  // The backend validates both the property and its JSON value before FFI.
  await invoke('mpv_set_property', { name, value })
}

// Events are emitted by the native plugin on mpv-event-{window}. Keep the
// subscription on the current window rather than accepting an arbitrary
// label from IPC callers.
export async function listenEvents(
  callback: (event: MpvEvent) => void,
  _windowLabel?: string,
): Promise<UnlistenFn> {
  const eventName = `mpv-event-${getCurrentWindow().label}`
  return listen(eventName, (event) => callback(event.payload as MpvEvent))
}

export async function observeProperties<const T extends ReadonlyArray<MpvObservableProperty>>(
  properties: T,
  callback: (event: MpvEventFromProperties<T[number]>) => void,
  _windowLabel?: string,
): Promise<UnlistenFn> {
  const propertyNames: string[] = properties.map((property) => property[0])
  return listenEvents((event) => {
    if (event.event === 'property-change' && propertyNames.includes(event.name)) {
      callback(event as MpvEventFromProperties<T[number]>)
    }
  })
}
