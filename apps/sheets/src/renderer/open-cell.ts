/**
 * The cell being typed in when a save's reopen replaces the workbook. The
 * editor is committed into the journal that is carried over. When that fails,
 * nothing is guessed from its text: the cell and text are taken as the editor
 * holds them at that moment and the editor is opened on the same cell of the
 * reopened workbook with that text, so the person's own Enter commits it the
 * usual way (number formats, text-formatted cells, a leading apostrophe, an
 * undo entry) — or Esc drops it, as before the save.
 */
import { DOCS_NORMAL_EDITOR_UNIT_ID_KEY, IUniverInstanceService } from '@univerjs/core'
import { IEditorService } from '@univerjs/docs-ui'
import { IEditorBridgeService } from '@univerjs/sheets-ui'

import type { UniverRuntime } from './univer-state'

export interface OpenCell {
  readonly sheetId: string
  readonly row: number
  readonly column: number
  readonly text: string
}

export interface OpenCellEditor {
  commit(): Promise<boolean>
  /** The open editor's cell and text; null when no editor is open or it cannot be read. */
  read(): OpenCell | null
}

/**
 * Commits the open cell. Null when that worked or no editor was open; else the
 * cell to open again, read after the failed commit (before it, if the failure
 * closed the editor).
 */
export async function commitOrTakeOpenCell(editor: OpenCellEditor): Promise<OpenCell | null> {
  const before = editor.read()
  if (await editor.commit().catch(() => false)) return null
  return editor.read() ?? before
}

export function readOpenCell(runtime: UniverRuntime | null): OpenCell | null {
  try {
    const injector = runtime?.univer.__getInjector()
    const bridge = injector?.get(IEditorBridgeService)
    const location = bridge?.isVisible().visible ? bridge.getEditLocation() : null
    if (!injector || !location) return null
    const body = (
      injector.get(IUniverInstanceService).getUnit(DOCS_NORMAL_EDITOR_UNIT_ID_KEY) as
        { getBody?(): { dataStream?: string } | undefined } | null | undefined
    )?.getBody?.()
    if (typeof body?.dataStream !== 'string') return null
    return {
      sheetId: location.sheetId,
      row: location.row,
      column: location.column,
      text: body.dataStream.replace(/\r\n$/, ''),
    }
  } catch {
    return null
  }
}

/** The slice of the facade reopenCell drives (Insert Function's cancel does the same). */
export interface CellEditorHost {
  workbook(): {
    getSheetBySheetId(sheetId: string): { getRange(row: number, column: number): unknown } | null
    setActiveSheet(sheet: never): unknown
    setActiveRange(range: never): unknown
    startEditing(): boolean
  } | null
  replaceText(text: string): boolean
}

/** Opens the editor on the cell again with its text; false when that could not be done. */
export function reopenCell(host: CellEditorHost, cell: OpenCell): boolean {
  try {
    const workbook = host.workbook()
    const sheet = workbook?.getSheetBySheetId(cell.sheetId)
    if (!workbook || !sheet) return false
    workbook.setActiveSheet(sheet as never)
    workbook.setActiveRange(sheet.getRange(cell.row, cell.column) as never)
    if (!workbook.startEditing()) return false
    return host.replaceText(cell.text)
  } catch {
    return false
  }
}

export function cellEditorHost(runtime: UniverRuntime): CellEditorHost {
  return {
    workbook: () =>
      runtime.univerAPI.getActiveWorkbook() as unknown as ReturnType<CellEditorHost['workbook']>,
    replaceText: (text) => {
      const editor = runtime.univer
        .__getInjector()
        .get(IEditorService)
        .getEditor(DOCS_NORMAL_EDITOR_UNIT_ID_KEY)
      if (!editor) return false
      editor.replaceText(text, true)
      return true
    },
  }
}

/**
 * The cell waiting to be opened again. It stays across later reopens (a second
 * save before it was opened) until the workbook it belongs to shows; another
 * workbook drops it, and the caller tells the user. While it waits it counts
 * as an unsaved edit.
 */
export interface ReopenedCell {
  keep(cell: OpenCell): void
  pending(): boolean
  /** A load starts. True when it dropped the cell (another workbook, not a save's reopen). */
  loading(continuesSave: boolean): boolean
  /** The loaded workbook shows: the cell to open, if this load is still the current one. */
  take(currentLoad: boolean): OpenCell | null
}

export function createReopenedCell(): ReopenedCell {
  let kept: OpenCell | null = null
  return {
    keep(cell) {
      kept = cell
    },
    pending: () => kept !== null,
    loading(continuesSave) {
      if (continuesSave || !kept) return false
      kept = null
      return true
    },
    take(currentLoad) {
      if (!kept || !currentLoad) return null
      const cell = kept
      kept = null
      return cell
    },
  }
}
