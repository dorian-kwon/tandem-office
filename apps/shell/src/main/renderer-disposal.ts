import { webContents as electronWebContents } from 'electron'

/**
 * On Windows, unload the detached Word editor and close the empty view.
 * Killing its process based on current main-frame PIDs can also take out a
 * different document with a provisional frame there. Closing the loaded
 * Word editor directly has also wedged Electron in a native modal loop.
 *
 * Other platforms retain the existing native-close workaround: leave the
 * webContents detached, and release its renderer only when unshared.
 */
export interface ReleasableContents {
  id: number
  isDestroyed(): boolean
  getOSProcessId(): number
  loadURL(url: string): Promise<void>
  close(): void
  forcefullyCrashRenderer(): void
}

/** webContents ids of closed views handed here: their process ends on purpose */
const closed = new Set<number>()

/** true for a view the shell closed (its renderer's exit is not a crash) */
export function wasReleasedRenderer(webContentsId: number): boolean {
  return closed.has(webContentsId)
}

/** whether ending the target's process would leave every open view untouched */
export function canEndRendererProcess(
  target: ReleasableContents,
  peers: readonly ReleasableContents[],
): boolean {
  if (target.isDestroyed()) return false
  const pid = target.getOSProcessId()
  if (!pid) return false
  return !peers.some(
    (peer) =>
      peer.id !== target.id &&
      !peer.isDestroyed() &&
      !closed.has(peer.id) &&
      peer.getOSProcessId() === pid,
  )
}

/** True when release was started for this detached document. */
export function releaseClosedRenderer(
  target: ReleasableContents,
  peers: () => readonly ReleasableContents[] = () => electronWebContents.getAllWebContents(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (closed.has(target.id)) return false
  closed.add(target.id)
  try {
    if (platform === 'win32') {
      if (target.isDestroyed()) return false
      // Detachment and neighbour activation finish before disposal. Navigation
      // unloads only this document and lets Chromium manage shared renderers.
      void target
        .loadURL('about:blank')
        .then(() => {
          if (!target.isDestroyed()) target.close()
        })
        .catch(() => {
          // The window can be destroyed while the blank page is loading.
        })
      return true
    }
    if (!canEndRendererProcess(target, peers())) return false
    target.forcefullyCrashRenderer()
    return true
  } catch {
    // a view torn down meanwhile: nothing left to free
    return false
  }
}
