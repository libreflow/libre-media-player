import { useEffect, useRef, useState } from 'react'
import { open as openFileDialog } from '@tauri-apps/plugin-dialog'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { hasVideoExtension, pickSupportedFile, VIDEO_EXTENSIONS } from '../utils'
import { userFacingMessage } from '../errors'
import { t } from '../i18n'

// File picking via the native dialog + acceptance of files dropped onto the
// window (native OS drag-drop, not the HTML5 DnD API — mpv's video surface
// sits behind the webview and would otherwise swallow the drop before any
// HTML listener sees it).
export function useFilePicker(opts: {
  readyRef: React.MutableRefObject<boolean>
  loadFile: (path: string) => Promise<void>
  onFilesDropped?: (paths: string[]) => void
  onError: (msg: string) => void
}) {
  const [isDragOver, setIsDragOver] = useState(false)

  const openFile = async () => {
    try {
      const paths = await openFileDialog({
        title: t('dialogTitle'),
        multiple: true,
        filters: [{ name: t('dialogFilterName'), extensions: VIDEO_EXTENSIONS }],
      })
      if (!paths) return
      // Keep only actual video files, mirroring the drag-drop path below:
      // the dialog's filter can be bypassed ("All files" on some platforms),
      // and a subtitle or artwork file must not enter the playback queue.
      const videos = (Array.isArray(paths) ? paths : [paths]).filter(hasVideoExtension)
      if (videos.length === 0) return
      // Route through the queue like drag-drop does, so picked file(s)
      // get prev/next navigation too instead of playing "outside". The
      // dialog always returns an array (multiple: true), so there is no
      // single-path branch to keep.
      if (opts.onFilesDropped) {
        opts.onFilesDropped(videos)
      } else if (videos[0]) {
        await opts.loadFile(videos[0])
      }
    } catch (e) {
      opts.onError(userFacingMessage(t('errDialogBad'), e).message)
    }
  }

  // Mirror the whole opts object in a ref (synced in an effect, not during
  // render) so the once-attached drag-drop listener always reads the latest
  // callbacks -- App passes onFilesDropped as an inline closure recreated
  // every render, which a [opts.loadFile]-only dep would capture stale.
  const optsRef = useRef(opts)
  useEffect(() => {
    optsRef.current = opts
  })

  useEffect(() => {
    // Detached via the promise, not a `let` the async closure reassigns:
    // an unmount racing the not-yet-attached listener used to leak it
    // forever on the drag-drop entry point.
    const unlistenPromise = getCurrentWebview().onDragDropEvent((event) => {
        const o = optsRef.current
        if (event.payload.type === 'enter') setIsDragOver(true)
        if (event.payload.type === 'leave') setIsDragOver(false)
        if (event.payload.type === 'drop') {
          setIsDragOver(false)
          const paths = event.payload.paths
          // Keep only actual video files: a subtitle or artwork file
          // dropped alongside the movie must not enter the playback queue.
          const videos = paths.filter(hasVideoExtension)
          if (videos.length === 0) return
          if (o.onFilesDropped) {
            o.onFilesDropped(videos)
          } else {
            const path = pickSupportedFile(paths)
            // loadFile re-throws after surfacing the error via player.error;
            // catch here so a dropped unreadable file doesn't leak an
            // unhandled rejection from this fire-and-forget call site.
            if (path && o.readyRef.current) void o.loadFile(path).catch(() => {})
          }
        }
    })
    return () => {
      void unlistenPromise.then((unlisten) => unlisten(), () => {})
    }
  }, [])

  return { isDragOver, openFile }
}
