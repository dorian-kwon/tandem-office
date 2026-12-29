/**
 * Shared main-process state for GenOffice Slides, extracted from slides-main.ts so
 * the IPC modules (slides-main, ai-ipc, presenter-show) can share it:
 * per-renderer sessions, snapshot undo/redo history, runtime paths, window
 * references, and RenderSlide rebuild helpers.
 */
import { BrowserWindow, webContents } from 'electron'
import type { WebContents } from 'electron'
import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RecoveryIdentity, SaveDiskState } from '@genoffice/electron-utils'
import {
  materializeSlide,
  parseClrMap,
  parseTheme,
  resolveSchemeColor,
  type OpenedPptx,
  type Slide,
  type SlideElement,
  type TextElement,
} from '@genoffice/pptx-engine'
import {
  buildRenderSlide,
  type FontMetricsProvider,
  type RenderSlide,
} from '@genoffice/pptx-render'
import { createSystemFontMetrics, resetFontRegistry } from './fonts'
import { swapTranslationStep, type TranslationStep } from './translation-history'
import { tiffToPng } from './tiff-decode'
import { neutralizeJpegOrientation } from './jpeg-orientation'
import { displayMime } from './media-mime'
import type { SlideUpdate } from '../shared/ipc'

export interface RuntimePaths {
  preloadPath: string
  rendererDevUrl?: string | undefined
  rendererFilePath?: string | undefined
  /** Shell router used to open exported PDFs in a new GenOffice tab. */
  openGeneratedPath?: (path: string) => boolean
  /**
   * Project folders (spec 6): the folder an untitled document's save dialog
   * opens in for this view, or null for the default save folder.
   */
  newDocumentDir?: (webContentsId: number) => Promise<string | null>
  /**
   * Project folders (spec 6): write a new deck the AI made for this view into
   * the project its panel chose (the shell picks the folder and a free name,
   * never over a file); resolves to the path written, or null without a project.
   */
  writeNewDocument?: (
    webContentsId: number,
    fileName: string,
    bytes: Uint8Array,
  ) => Promise<string | null>
}

export const runtime: RuntimePaths = {
  preloadPath: join(__dirname, '../preload/index.js'),
  rendererDevUrl: process.env.ELECTRON_RENDERER_URL,
  rendererFilePath: join(__dirname, '../renderer/index.html'),
}

export function configureSlidesRuntime(paths: RuntimePaths): void {
  runtime.preloadPath = paths.preloadPath
  runtime.rendererDevUrl = paths.rendererDevUrl
  runtime.rendererFilePath = paths.rendererFilePath
  runtime.openGeneratedPath = paths.openGeneratedPath
  runtime.newDocumentDir = paths.newDocumentDir
  runtime.writeNewDocument = paths.writeNewDocument
}

// One session per renderer process (standalone window or shell tab), keyed by webContents.id
export interface Session {
  path: string
  opened: OpenedPptx
  fitWidthPx: number
  undoStack: HistorySnapshot[]
  redoStack: HistorySnapshot[]
  /** Split-view save guard (@genoffice/electron-utils/save-conflict): the disk
   *  snapshot of `path` this deck last read or wrote. Recorded at open and
   *  after every successful save. */
  diskState?: SaveDiskState
  /** The deck was opened from a password-protected file: every write of it
   *  (save, Save As, recovery copy, AI draft) is re-encrypted with this
   *  password. Held in memory only. */
  password?: string
  /** Nested history transaction used to collapse an AI tool/run into one undo step. */
  historyBatch?: {
    depth: number
    /** Only consecutive snapshots owned by this batch form one undo step. */
    entries: WeakSet<HistorySnapshot>
    aiRun: boolean
    /** null while a drop batch has no use for a pre-run copy of the deck */
    before: HistorySnapshot | null
    /** AI run with the "AI edit undo history" switch off: the run leaves no undo entry */
    dropUndo?: boolean
    /** drop batch only: keep `before` as an internal rollback point (the QC pass reverts a worse fix) */
    keepRollback?: boolean
    edited?: boolean
    interrupted?: boolean
  }
  /** Rollback points for the AI panel's Snapshots list, keyed by id (one per AI run that edited the deck). */
  aiSnapshots?: Map<number, HistorySnapshot>
  /** Edits that only touch archive entries (notes/comments; element-level dirty cannot detect them), reset after save */
  metaDirty?: boolean
  /** An untitled copy (a skill template's, spec 5.7): its first save asks where instead of using the drafts folder */
  askPathOnFirstSave?: boolean
  /** the file name that first save suggests */
  firstSaveName?: string | undefined
  /**
   * The crash-recovery copy of a deck without a path: an untitled deck's own
   * slot (made on its first copy), or the copy it was restored from (an
   * untitled copy, or a file copy whose original is missing). Dropped once the
   * deck is saved to a path.
   */
  recoveryId?: RecoveryIdentity
  /** Monotonic count of metaDirty transitions, so a save can tell a notes/comments
      edit committed while its write was streaming from one the write carried. */
  metaRev?: number
  saveSeq?: number
  /** Transform preview gesture in progress (the first preview already pushed an undo snapshot; later previews/final commit do not) */
  transformPreview?: boolean
  /** Redo stack as it was before the preview gesture's pushHistory cleared it; a cancel puts it back */
  previewRedo?: HistorySnapshot[]
  /** The part currently edited in master view (exception to the fidelity rule: only that part is written back) */
  masterEdit?: { partPath: string; slide: Slide } | null
  /** A history-state notification is already queued for this session (coalesces per task) */
  historyNotifyScheduled?: boolean
  /** A deck-changed broadcast is already queued for this session (coalesces per task) */
  deckBroadcastScheduled?: boolean
  /** One entry per queued edit; null requires a full resync, otherwise patches coalesce. */
  deckBroadcastUpdates?: Array<SlideUpdate | null>
  /** Monotonic sequence of the last journaled op entry (collab groundwork) */
  opSeq?: number
  /** Applied-op journal, capped ring — the attachment point for a future sync transport */
  opLog?: OpLogEntry[]
}
export const sessions = new Map<number, Session>()

export function sessionDirty(session: Session): boolean {
  return (
    !!session.metaDirty ||
    session.opened.deck.slides.some(
      (s) => s.structureDirty || s.elements.some((el) => el.dirty || el.dirtyTransform),
    )
  )
}

export function markSaved(session: Session, metaRev: number): void {
  if ((session.metaRev ?? 0) === metaRev) session.metaDirty = false
  session.saveSeq = (session.saveSeq ?? 0) + 1
}

/** Flag an archive-only edit (notes/comments) and advance the save-snapshot counter. */
export function markMetaDirty(session: Session): void {
  session.metaDirty = true
  session.metaRev = (session.metaRev ?? 0) + 1
}

// ── Op journal (collab groundwork) ──────────────────────────────────────
// Every applied transaction appends its records here in order. Snapshot restores
// (undo/redo/AI rollback) append a `reset` marker instead of inverse entries: a
// consumer that cannot invert must full-resync past one. Payloads (e.g. picture
// bytes) are kept verbatim; content-addressing them is the transport layer's job.
export interface OpLogEntry {
  seq: number
  source: 'edit' | 'batch' | 'script' | 'generate' | 'reset'
  ops: Array<{ op: { op: string; [k: string]: unknown }; slideId?: string; created?: string[] }>
}
const OP_LOG_MAX = 200

export function journalOps(
  session: Session,
  source: Exclude<OpLogEntry['source'], 'reset'>,
  records: Array<{
    op: { op: string; [k: string]: unknown }
    slideId?: string
    created?: string[]
  }>,
): void {
  if (records.length === 0) return
  const seq = (session.opSeq = (session.opSeq ?? 0) + 1)
  const log = (session.opLog ??= [])
  log.push({
    seq,
    source,
    ops: records.map((r) => ({
      op: r.op,
      ...(r.slideId ? { slideId: r.slideId } : {}),
      ...(r.created ? { created: r.created } : {}),
    })),
  })
  while (log.length > OP_LOG_MAX) log.shift()
}

// ── Undo/redo (snapshot-based) ─────────────────────────────────────────
// The document's source of truth lives in the main process (deck.slides mutated in place +
// archive.entries surgery), so history lives here too: snapshot both before every edit.
// slides needs a deep copy (elements are mutated in place); entries only needs a shallow Map
// copy (byte Buffers are never mutated in place, only replaced wholesale).
export interface HistorySnapshot {
  translation?: TranslationStep[]
  slides: Slide[]
  entries: Map<string, Uint8Array>
  size: { cx: number; cy: number }
  /** archive-only edits (notes, theme) flag the session, so undo must restore that too */
  metaDirty: boolean
  /** File revision represented by a clean snapshot. */
  savedAs: number | null
}
const MAX_HISTORY = 50

function trimHistory(stack: HistorySnapshot[]): void {
  while (stack.length > MAX_HISTORY) stack.shift()
}

export function takeSnapshot(session: Session): HistorySnapshot {
  return {
    slides: structuredClone(session.opened.deck.slides),
    entries: new Map(session.opened.archive.entries),
    size: { ...session.opened.deck.size },
    metaDirty: !!session.metaDirty,
    savedAs: sessionDirty(session) ? null : (session.saveSeq ?? 0),
  }
}

// slides must be deep-copied: restoreSnapshot hands them to the live deck, which mutates in place
function cloneSnapshot(snap: HistorySnapshot): HistorySnapshot {
  return {
    slides: structuredClone(snap.slides),
    entries: new Map(snap.entries),
    size: { ...snap.size },
    metaDirty: snap.metaDirty,
    savedAs: snap.savedAs,
  }
}

/**
 * Tell the renderer whether undo/redo have anything to apply (drives the QAT
 * button gray states). Deferred with setImmediate so no-op handlers that push
 * a snapshot and then pop it back in the same turn report the settled state,
 * and multiple stack changes per turn coalesce into one message.
 */
export function scheduleHistoryNotify(session: Session): void {
  if (session.historyNotifyScheduled) return
  session.historyNotifyScheduled = true
  setImmediate(() => {
    session.historyNotifyScheduled = false
    pruneMediaSources(session)
    // A shared session (second window on the same file, presenter audience) has
    // several attached webContents; the undo/redo button states change for all.
    for (const id of attachedIds(session)) {
      webContents.fromId(id)?.send('slides:history-changed', {
        canUndo: session.undoStack.length > 0,
        canRedo: session.redoStack.length > 0,
        snapshotIds: [...(session.aiSnapshots?.keys() ?? [])],
      })
    }
  })
}

/** webContents ids currently mapped to this session (aliased entries included). */
export function attachedIds(session: Session): number[] {
  const ids: number[] = []
  for (const [id, s] of sessions) if (s === session) ids.push(id)
  return ids
}

/**
 * View-only attachments (presenter audience windows). They receive broadcasts
 * but cannot save, so they must not count as "someone still holds this
 * document" in close guards.
 */
export const viewerWcIds = new Set<number>()

/** Attached windows that can actually edit/save the session. */
export function editorAttachedIds(session: Session): number[] {
  return attachedIds(session).filter((id) => !viewerWcIds.has(id))
}

/**
 * Push the session's current render state to every attached window (coalesced
 * per task, like scheduleHistoryNotify, so it fires after the handler's own
 * post-processing). No-op for the ordinary single-window session; with a second
 * window on the same file this is what makes one side's edit appear on the
 * other. The originating window applies its handler's return value and simply
 * receives the same state again.
 */
export function scheduleDeckBroadcast(session: Session): void {
  ;(session.deckBroadcastUpdates ??= []).push(null)
  if (session.deckBroadcastScheduled) return
  session.deckBroadcastScheduled = true
  setImmediate(() => {
    session.deckBroadcastScheduled = false
    const updates = session.deckBroadcastUpdates ?? []
    session.deckBroadcastUpdates = undefined
    const ids = attachedIds(session)
    if (ids.length < 2) return
    const last = updates.at(-1)
    const partial = last && updates.every((update) => update !== null)
    const changed = new Map<string | undefined, RenderSlide>()
    if (partial) {
      for (const update of updates) {
        for (const slide of update!.slides) changed.set(slide.partPath, slide)
      }
    }
    const payload = {
      ...(partial ? { order: last.order } : {}),
      slides: partial
        ? [...changed.values()].filter((s) => last.order.includes(s.partPath!))
        : buildAllRenderSlides(session.opened, session.fitWidthPx),
      size: { cx: session.opened.deck.size.cx, cy: session.opened.deck.size.cy },
    }
    for (const id of ids) webContents.fromId(id)?.send('slides:deck-changed', payload)
  })
}

/** Per-request AI source, preserved across async image fetches without capturing UI edits. */
interface AiHistoryRequest {
  record: boolean
  stacks: Map<
    HistorySnapshot[],
    {
      session: Session
      snapshots: Set<HistorySnapshot>
      redoBefore: HistorySnapshot[]
      redoAfter: HistorySnapshot[]
    }
  >
}
const aiHistorySource = new AsyncLocalStorage<AiHistoryRequest>()
const recordingAiEdit = new AsyncLocalStorage<boolean>()

export function withRecordedAiUndo<T>(run: () => T): T {
  return recordingAiEdit.run(true, run)
}

/** Keep the first snapshot of each uninterrupted run of batch edits. */
function collapseBatchEntries(stack: HistorySnapshot[], entries: WeakSet<HistorySnapshot>): void {
  for (let i = stack.length - 1; i > 0; i--) {
    const newer = stack[i]!
    const older = stack[i - 1]!
    if (!entries.has(newer) || !entries.has(older)) continue
    if (newer.translation || older.translation) {
      if (!newer.translation || !older.translation) continue
      for (const step of newer.translation) older.translation.push(step)
    }
    stack.splice(i, 1)
  }
}

export async function runAiHistoryRequest<T>(
  record: boolean,
  run: () => T | Promise<T>,
): Promise<T> {
  const request: AiHistoryRequest = { record, stacks: new Map() }
  return aiHistorySource.run(request, async () => {
    try {
      return await run()
    } finally {
      for (const [stack, change] of request.stacks) {
        const { session, snapshots, redoBefore, redoAfter } = change
        const committed = stack.some((snapshot) => snapshots.has(snapshot))
        if (!committed && session.redoStack === redoAfter) session.redoStack = redoBefore
        if (!record) {
          for (let i = stack.length - 1; i >= 0; i--) {
            if (snapshots.has(stack[i]!)) stack.splice(i, 1)
          }
          if (committed && session.historyBatch) session.historyBatch.edited = true
        } else if (!session.historyBatch) {
          trimHistory(stack)
        }
        scheduleHistoryNotify(session)
      }
    }
  })
}

export function withoutAiUndo<T>(run: () => T | Promise<T>): Promise<T> {
  return runAiHistoryRequest(false, run)
}

/** A full-deck rollback can only cover uninterrupted AI work. Invalidate
 * its panel/QC handles as soon as another editor action owns the deck. */
function invalidateAiRollback(session: Session): void {
  if (aiHistorySource.getStore() || recordingAiEdit.getStore()) return
  session.aiSnapshots?.clear()
  if (session.historyBatch?.aiRun || session.historyBatch?.dropUndo) {
    session.historyBatch.interrupted = true
  }
}

/** Call before an edit operation: push onto the undo stack and clear the redo stack. */
export function pushHistory(session: Session): void {
  invalidateAiRollback(session)
  const snapshot = takeSnapshot(session)
  const batch = session.historyBatch
  const request = aiHistorySource.getStore()
  const redoAfter: HistorySnapshot[] = []
  if (request) {
    const change = request.stacks.get(session.undoStack)
    if (change) {
      change.snapshots.add(snapshot)
      // A separate edit already invalidated the original redo branch.
      if (change.redoAfter !== session.redoStack) change.redoBefore = session.redoStack
      change.redoAfter = redoAfter
    } else {
      request.stacks.set(session.undoStack, {
        session,
        snapshots: new Set([snapshot]),
        redoBefore: session.redoStack,
        redoAfter,
      })
    }
  }
  if (batch && !batch.dropUndo && request?.record !== false) {
    // Earlier commands have finished and may now be collapsed. The snapshot
    // for this command must stay on top until its failure handler has run.
    collapseBatchEntries(session.undoStack, batch.entries)
    trimHistory(session.undoStack)
    if (!batch.aiRun || request?.record || recordingAiEdit.getStore()) batch.entries.add(snapshot)
  }
  session.undoStack.push(snapshot)
  if (!request && (!batch || batch.dropUndo)) trimHistory(session.undoStack)
  session.redoStack = redoAfter
  scheduleHistoryNotify(session)
}

export interface HistoryBatchOptions {
  aiRun?: boolean
  /**
   * The batch is an AI run and the "AI edit undo history" switch is off: its edits are
   * discarded from the undo stack when the outermost batch ends, so the run leaves no undo
   * step (and no rollback point). Edit handlers still push and pop their own snapshots while
   * the batch is open, so the stack stays consistent for their failure paths. The outermost
   * batch decides: a nested request never changes how an open batch ends.
   */
  dropUndo?: boolean
  /** With `dropUndo`: still return the pre-run snapshot at the end (an internal rollback, not an undo step). */
  keepRollback?: boolean
}

/** Begin a nestable transaction. Individual edit handlers keep their normal rollback behavior. */
export function beginHistoryBatch(session: Session, options: HistoryBatchOptions = {}): void {
  if (session.historyBatch) {
    session.historyBatch.depth += 1
    return
  }
  const dropUndo = options.dropUndo === true
  const keepRollback = dropUndo && options.keepRollback === true
  session.historyBatch = {
    depth: 1,
    entries: new WeakSet(),
    aiRun: options.aiRun === true,
    before: keepRollback ? takeSnapshot(session) : null,
    ...(dropUndo ? { dropUndo: true } : {}),
    ...(keepRollback ? { keepRollback: true } : {}),
  }
}

/**
 * End a transaction and collapse every successful edit since begin into the pre-transaction
 * snapshot. Failed/no-op handlers can continue popping their own snapshots safely.
 * Returns the pre-transaction snapshot when the outermost end collapsed real edits (null otherwise),
 * so the caller can register it as an AI-panel rollback point.
 */
export function endHistoryBatch(session: Session): HistorySnapshot | null {
  const batch = session.historyBatch
  if (!batch) return null
  batch.depth -= 1
  if (batch.depth > 0) return null
  session.historyBatch = undefined
  if (batch.dropUndo) {
    // Each AI request removes only its own temporary failure-rollback entries.
    // Human edits made while the model was waiting stay on the stack.
    scheduleHistoryNotify(session)
    return batch.edited && batch.keepRollback && !batch.interrupted ? batch.before : null
  }
  const first = session.undoStack.find((snap) => batch.entries.has(snap))
  collapseBatchEntries(session.undoStack, batch.entries)
  trimHistory(session.undoStack)
  scheduleHistoryNotify(session)
  return batch.interrupted ? null : (first ?? null)
}

/** Preserve the old deck and its history when AI replaces the entire presentation. */
export function carryHistoryForReplacement(
  previous: Session | undefined,
  replacement: Session,
): void {
  if (!previous) return
  pushHistory(previous)
  replacement.undoStack = previous.undoStack
  replacement.redoStack = previous.redoStack
  replacement.historyBatch = previous.historyBatch
  replacement.aiSnapshots = previous.aiSnapshots
  replacement.saveSeq = (previous.saveSeq ?? 0) + 1
  scheduleHistoryNotify(replacement)
}

/** Free a rollback point nobody will use (an internal rollback point that was kept). */
export function releaseAiSnapshot(session: Session, id: number): void {
  if (session.aiSnapshots?.delete(id)) scheduleHistoryNotify(session)
}

const MAX_AI_SNAPSHOTS = 20
let nextAiSnapshotId = 1

/** Reuse a checkpoint already owned by undo. Detach any other caller's input. */
export function registerAiSnapshot(session: Session, snap: HistorySnapshot): number {
  const map = (session.aiSnapshots ??= new Map())
  const id = nextAiSnapshotId++
  map.set(id, session.undoStack.includes(snap) ? snap : cloneSnapshot(snap))
  while (map.size > MAX_AI_SNAPSHOTS) map.delete(map.keys().next().value as number)
  scheduleHistoryNotify(session)
  return id
}

/** Roll the deck back to a registered AI snapshot; the pre-rollback state becomes one undo step. */
export function restoreAiSnapshot(
  session: Session,
  id: number,
  options: { recordUndo?: boolean; qcRollback?: boolean } = {},
): boolean {
  const snap = session.aiSnapshots?.get(id)
  if (!snap) return false
  // An internal rollback (QC reverting its own worse fix with the undo switch off) must not
  // leave an undo step that would bring the reverted AI edit back.
  const restore = () => {
    if (options.recordUndo !== false) pushHistory(session)
    restoreSnapshot(session, snap)
  }
  withRecordedAiUndo(restore)
  // A panel rewind consumes this turn and its discarded futures; the
  // preceding uninterrupted AI turns are still legitimate rollback points.
  if (options.qcRollback) session.aiSnapshots?.delete(id)
  else {
    for (const key of session.aiSnapshots!.keys()) {
      if (key >= id) session.aiSnapshots!.delete(key)
    }
  }
  scheduleHistoryNotify(session)
  return true
}

export function moveHistoryStep(
  session: Session,
  from: HistorySnapshot[],
  to: HistorySnapshot[],
): void {
  const checkpoint = from.at(-1)!
  if (!checkpoint.translation?.length) {
    to.push(takeSnapshot(session))
    restoreSnapshot(session, from.pop()!)
    return
  }
  invalidateAiRollback(session)
  let inverse = to.at(-1)
  if (!inverse?.translation) {
    inverse = takeSnapshot(session)
    inverse.translation = []
    to.push(inverse)
  }
  inverse.translation!.push(swapTranslationStep(session, checkpoint.translation.pop()!))
  if (!checkpoint.translation.length) from.pop()
  recordSnapshotJump(session)
}

export function translationHistoryEnabled(session: Session): boolean {
  return aiHistorySource.getStore()?.record !== false && !session.historyBatch?.dropUndo
}

export function restoreSnapshot(session: Session, snap: HistorySnapshot): void {
  // Clone: the live deck mutates elements in place, so handing a snapshot's own
  // arrays over would let later edits rewrite history still referenced by the
  // other stack (undo → edit → redo would replay mutated state).
  invalidateAiRollback(session)
  const fresh = cloneSnapshot(snap)
  session.opened.deck.slides = fresh.slides
  session.opened.deck.size = fresh.size
  session.metaDirty =
    fresh.metaDirty || (fresh.savedAs !== null && fresh.savedAs !== (session.saveSeq ?? 0))
  const entries = session.opened.archive.entries
  entries.clear()
  for (const [k, v] of fresh.entries) entries.set(k, v)
  recordSnapshotJump(session)
}

function recordSnapshotJump(session: Session): void {
  // The journal cannot express a snapshot jump as ops; mark the divergence so a
  // future consumer knows to full-resync rather than replay across it.
  if (session.opLog?.length) {
    const seq = (session.opSeq = (session.opSeq ?? 0) + 1)
    session.opLog.push({ seq, source: 'reset', ops: [] })
    while (session.opLog.length > OP_LOG_MAX) session.opLog.shift()
  }
}

/**
 * Close a history batch that outlived its run: an AI tool path that
 * throws between begin and end would otherwise leave historyBatch set forever,
 * and undo/redo — which refuse to run mid-batch — would silently do nothing for
 * the rest of the session. Collapsing here keeps the run's edits as one step.
 */
export function settleStaleHistoryBatch(session: Session): void {
  while (session.historyBatch) {
    const collapsed = endHistoryBatch(session)
    if (collapsed) registerAiSnapshot(session, collapsed)
  }
}

// ── Window references (shell tab mode + active renderer tracking) ──────
export const windowRefs = {
  /** Parent window for dialogs in tab mode (the shell's single BrowserWindow) */
  shellWindow: null as BrowserWindow | null,
  /** Currently active slides renderer (window or tab view) — target of menu commands; the shell updates it on tab switch */
  activeWebContents: null as WebContents | null,
}

export function setSlidesShellWindow(win: BrowserWindow | null): void {
  windowRefs.shellWindow = win
}

/** Shell-registered hook (aggregate/tab mode only): cover the tab strip with a tab's
 *  view during a slideshow without going through HTML fullscreen. Standalone slides
 *  windows have no tab strip and leave this null. */
export const showChrome = {
  setBleed: null as ((wc: WebContents, on: boolean) => void) | null,
  /** the window hosting a tab's WebContentsView when BrowserWindow.fromWebContents
   *  cannot tell (a detached "Open in New Window" / torn-off editor) */
  hostWindow: null as ((wc: WebContents) => BrowserWindow | undefined) | null,
}

export function setSlidesShowBleed(cb: (wc: WebContents, on: boolean) => void): void {
  showChrome.setBleed = cb
}

export function setSlidesHostWindowHook(
  fn: ((wc: WebContents) => BrowserWindow | undefined) | null,
): void {
  showChrome.hostWindow = fn
}

/** the window a tab view lives in: its own BrowserWindow, the shell-registered
 *  detached window, else the shell window */
export function hostWindowFor(wc: WebContents): BrowserWindow | undefined {
  const own = BrowserWindow.fromWebContents(wc) ?? showChrome.hostWindow?.(wc)
  if (own && !own.isDestroyed()) return own
  return windowRefs.shellWindow && !windowRefs.shellWindow.isDestroyed()
    ? windowRefs.shellWindow
    : undefined
}

export function setActiveSlidesWebContents(wc: WebContents | null): void {
  windowRefs.activeWebContents = wc
}

export function dialogParent(): BrowserWindow | undefined {
  // Focused window first: a detached editor window must parent its own dialogs
  // (the shell's tab views live inside the shell window, so tab mode is unchanged)
  return BrowserWindow.getFocusedWindow() ?? windowRefs.shellWindow ?? undefined
}

// ── RenderSlide rebuild helpers ─────────────────────────────────────────

/** Precise system-font metrics (lazily built, shared process-wide; unmatched fonts fall back to heuristics per run). */
let fontMetrics: FontMetricsProvider | null = null
export function getFontMetrics(): FontMetricsProvider {
  if (!fontMetrics) fontMetrics = createSystemFontMetrics()
  return fontMetrics
}

/** Drop the cached metrics (and its font registry) after the user font store changes. */
export function resetFontMetrics(): void {
  resetFontRegistry()
  fontMetrics = null
}

export function buildAllRenderSlides(opened: OpenedPptx, fitWidthPx: number): RenderSlide[] {
  return opened.deck.slides.map((s, i) =>
    buildRenderSlide(s, opened.deck.size, {
      fitWidthPx,
      media: makeMediaResolver(opened, s.path),
      metrics: getFontMetrics(),
      slideNo: i + 1,
    }),
  )
}

/** Insertions only change new pages and shifted slide-number fields. Order is cheap
 * metadata; unchanged render trees stay in the renderer, keyed by their part path. */
export function buildSlideUpdate(session: Session, before: string[], changed: number[] = []) {
  const previous = new Map(before.map((path, i) => [path, i]))
  const hasNumber = (el: SlideElement): boolean =>
    el.type === 'group'
      ? el.children.some(hasNumber)
      : !!(el as TextElement).text?.paragraphs.some((p) =>
          p.runs.some((r) => r.field === 'slidenum'),
        )
  const update: SlideUpdate = {
    order: session.opened.deck.slides.map((s) => s.path),
    slides: session.opened.deck.slides.flatMap((s, i) => {
      const oldIndex = previous.get(s.path)
      const renumber =
        oldIndex !== undefined &&
        oldIndex !== i &&
        [...s.elements, ...(s.decorations ?? [])].some(hasNumber)
      return oldIndex === undefined || changed.includes(i) || renumber
        ? [rebuildSlide(session, i)!]
        : []
    }),
  }
  // The transaction just queued this edit. Supply its partial state to other attached
  // windows too; any unrelated edit in the same task still forces a full resync.
  const pending = session.deckBroadcastUpdates
  if (pending?.length) pending[pending.length - 1] = update
  return update
}

/** Office theme-class slot (MsftOfcThm_<slot>_Fill/_Stroke) → schemeClr name. */
const SVG_THEME_SLOTS: Record<string, string> = {
  background1: 'bg1',
  text1: 'tx1',
  background2: 'bg2',
  text2: 'tx2',
  accent1: 'accent1',
  accent2: 'accent2',
  accent3: 'accent3',
  accent4: 'accent4',
  accent5: 'accent5',
  accent6: 'accent6',
  hyperlink: 'hlink',
  followedhyperlink: 'folHlink',
}

/**
 * Office-exported SVGs carry `.MsftOfcThm_<slot>_Fill/_Stroke` CSS classes whose baked
 * values PowerPoint rewrites to the CURRENT theme's colors at render time (the static
 * value is just the export-time snapshot — probe deck: a bg1-classed blob draws white
 * on a white theme, not its baked blue). Mirror that rewrite before serving the SVG.
 */
export function retintThemedSvg(svg: string, opened: OpenedPptx, slidePath?: string): string {
  const path = slidePath ?? opened.deck.slides[0]?.path
  if (!path) return svg
  let theme
  try {
    const chain = opened.archive.resolveSlideChain(path)
    const themeXml = chain.themePath ? opened.archive.readText(chain.themePath) : null
    if (!themeXml) return svg
    theme = parseTheme(themeXml)
    const masterXml = chain.masterPath ? opened.archive.readText(chain.masterPath) : undefined
    const layoutXml = chain.layoutPath ? opened.archive.readText(chain.layoutPath) : undefined
    theme.clrMap = parseClrMap(
      masterXml ?? undefined,
      layoutXml ?? undefined,
      opened.archive.readText(path) ?? undefined,
    )
  } catch {
    return svg
  }
  return svg.replace(
    /\.MsftOfcThm_(\w+?)_(Fill|Stroke)\w*\s*\{[^}]*\}/g,
    (rule, slot: string, kind: string) => {
      const scheme = SVG_THEME_SLOTS[slot.toLowerCase()]
      const color = scheme ? resolveSchemeColor(scheme, theme) : undefined
      if (!color) return rule
      const prop = kind === 'Stroke' ? 'stroke' : 'fill'
      return rule.replace(new RegExp(`${prop}\\s*:\\s*[^;}]+`, 'g'), `${prop}:${color}`)
    },
  )
}

type MediaSource = {
  opened: WeakRef<OpenedPptx>
  bytes: WeakRef<Uint8Array>
  mediaRef: string
  slidePath?: string
}
const mediaSources = new Map<string, MediaSource>()
const mediaUrls = new WeakMap<OpenedPptx, Map<string, string>>()
const mediaCleanup = new FinalizationRegistry<Map<string, string>>((urls) => {
  for (const url of urls.values()) mediaSources.delete(url)
})
const byteVersions = new WeakMap<Uint8Array, number>()
let nextByteVersion = 0
function byteVersion(bytes: Uint8Array | null): number {
  if (!bytes) return 0
  let version = byteVersions.get(bytes)
  if (version === undefined) byteVersions.set(bytes, (version = ++nextByteVersion))
  return version
}

/** Keep archive and rollback bytes, including media used by masters, layouts and notes. */
export function pruneMediaSources(session: Session): void {
  const urls = mediaUrls.get(session.opened)
  if (!urls) return
  const snapshots = [
    ...session.undoStack,
    ...session.redoStack,
    ...(session.previewRedo ?? []),
    ...(session.historyBatch?.before ? [session.historyBatch.before] : []),
    ...(session.aiSnapshots?.values() ?? []),
  ]
  const retained = new Set(session.opened.archive.entries.values())
  for (const snapshot of snapshots) {
    for (const bytes of snapshot.entries.values()) retained.add(bytes)
    for (const step of snapshot.translation ?? [])
      for (const bytes of step.entries.values()) if (bytes) retained.add(bytes)
  }
  for (const [key, url] of urls) {
    const bytes = mediaSources.get(url)?.bytes.deref()
    if (!bytes || !retained.has(bytes)) {
      urls.delete(key)
      mediaSources.delete(url)
    }
  }
}

/** Resolve opaque media URLs without cloning image bytes across the IPC boundary.
 * Weak references leave archive/history responsible for the lifetime of the bytes.
 * A replacement gets a new URL; undo reuses the original URL and decoded image. */
export function makeMediaResolver(opened: OpenedPptx, slidePath?: string) {
  return (mediaRef: string): string | undefined => {
    const bytes = opened.archive.readBytes(mediaRef)
    if (!bytes) return undefined
    const mime = displayMime(mediaRef, bytes)
    let context = ''
    // SVG theme classes depend on the live theme and clrMap, including per-slide overrides.
    if (mime === 'image/svg+xml') {
      const path = slidePath ?? opened.deck.slides[0]?.path
      if (path) {
        const chain = opened.archive.resolveSlideChain(path)
        context = [path, chain.layoutPath, chain.masterPath, chain.themePath]
          .map((p) => `${p}:${byteVersion(p ? opened.archive.readBytes(p) : null)}`)
          .join('|')
      }
    }
    let urls = mediaUrls.get(opened)
    if (!urls) {
      urls = new Map()
      mediaUrls.set(opened, urls)
      mediaCleanup.register(opened, urls)
    }
    const key = `${byteVersion(bytes)}:${mime}:${context}`
    let url = urls.get(key)
    if (!url) {
      url = `genoffice-slide-media://archive/${randomUUID()}?mime=${encodeURIComponent(mime)}`
      urls.set(key, url)
      mediaSources.set(url, {
        opened: new WeakRef(opened),
        bytes: new WeakRef(bytes),
        mediaRef,
        ...(slidePath ? { slidePath } : {}),
      })
    }
    return url
  }
}

/** Display-only conversion; the original archive bytes are untouched for PPTX save. */
export function readSlideMedia(url: string): { body: Uint8Array; mime: string } | null {
  const source = mediaSources.get(url)
  const opened = source?.opened.deref()
  const bytes = source?.bytes.deref()
  if (!source || !opened || !bytes) return null
  let mime = displayMime(source.mediaRef, bytes)
  let body = bytes
  if (mime === 'image/tiff') {
    const decoded = tiffToPng(bytes)
    if (!decoded) return null
    body = decoded.png
    mime = 'image/png'
  } else if (mime === 'image/svg+xml') {
    const text = Buffer.from(bytes).toString('utf8')
    body = Buffer.from(retintThemedSvg(text, opened, source.slidePath), 'utf8')
  } else if (mime === 'image/jpeg') {
    body = neutralizeJpegOrientation(bytes)
  }
  return { body, mime }
}

/** Rebuild a single page's RenderSlide (sent back to the renderer after an edit). */
export function rebuildSlide(session: Session, slideIndex: number): RenderSlide | null {
  const slide = session.opened.deck.slides[slideIndex]
  if (!slide) return null
  return buildRenderSlide(slide, session.opened.deck.size, {
    fitWidthPx: session.fitWidthPx,
    media: makeMediaResolver(session.opened, slide.path),
    metrics: getFontMetrics(),
    slideNo: slideIndex + 1,
  })
}

/**
 * Rebuild the RenderSlide after re-parsing the whole page (the model is stale after a chart
 * edit and needs a reparse). Equivalent to materializeSlide then rebuildSlide, but without the
 * structureDirty save logic.
 */
export function rebuildSlideWithReparse(session: Session, slideIndex: number): RenderSlide | null {
  const fresh = materializeSlide(session.opened, slideIndex)
  if (!fresh) return null
  return buildRenderSlide(fresh, session.opened.deck.size, {
    fitWidthPx: session.fitWidthPx,
    media: makeMediaResolver(session.opened, fresh.path),
    metrics: getFontMetrics(),
    slideNo: slideIndex + 1,
  })
}
