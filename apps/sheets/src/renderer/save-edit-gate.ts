/**
 * Refuses, while a save runs, every workbook edit but cell typing. The save
 * reopens the file it wrote in place of the edited workbook and carries over
 * only the cells typed meanwhile (save-actions.ts); rows, merges, filters,
 * sheet changes and the rest would be gone, and undoing one of them afterwards
 * would remove what the file really has.
 *
 * Commands are refused whole, before their first mutation; the mutations the
 * edit journal records are refused as well, so nothing gets around by another
 * way. Loading (journalSuppression) and
 * formula results are no edits.
 */
import { CanceledError, ICommandService, RedoCommand, UndoCommand } from '@univerjs/core'

import {
  AXIS_ATTR_MUTATIONS,
  CF_MUTATIONS,
  DEFINED_NAME_MUTATIONS,
  DV_MUTATIONS,
  FILTER_MUTATIONS,
  MERGE_MUTATIONS,
  MOVE_RANGE_MUTATION,
  MOVE_ROWS_MUTATION,
  NOTE_MUTATIONS,
  OPEN_FILTER_PANEL_OPERATION,
  REMOVE_NUMFMT_MUTATION,
  REORDER_RANGE_MUTATION,
  ROW_COLUMN_MUTATIONS,
  SET_FROZEN_MUTATION,
  SET_NUMFMT_MUTATION,
  SET_RANGE_VALUES_MUTATION,
  SET_RIGHT_TO_LEFT_MUTATION,
  SET_ZOOM_OPERATION,
  SHEET_LIFECYCLE_MUTATIONS,
  TOGGLE_GRIDLINES_MUTATION,
} from './app-constants'
import { journalSuppression, type UniverRuntime } from './univer-state'

const REFUSED_MUTATIONS: ReadonlySet<string> = new Set([
  ...Object.keys(ROW_COLUMN_MUTATIONS),
  ...Object.keys(MERGE_MUTATIONS),
  ...Object.keys(AXIS_ATTR_MUTATIONS),
  ...SHEET_LIFECYCLE_MUTATIONS,
  ...FILTER_MUTATIONS,
  ...CF_MUTATIONS,
  ...DV_MUTATIONS,
  ...DEFINED_NAME_MUTATIONS,
  ...NOTE_MUTATIONS,
  REORDER_RANGE_MUTATION,
  MOVE_RANGE_MUTATION,
  MOVE_ROWS_MUTATION,
  SET_FROZEN_MUTATION,
  TOGGLE_GRIDLINES_MUTATION,
  SET_RIGHT_TO_LEFT_MUTATION,
  // Zoom is the sheet's stored view (sheetView/@zoomScale): the reopen would
  // show the file's zoom again and drop the new one.
  SET_ZOOM_OPERATION,
])

/// Sheet commands are refused unless listed: several push their undo entry even
/// when their mutation was refused, or change cells before the refused part.
const SHEET_COMMAND = /^(?:sheets?|data-validation)\.command\./
const ACCEPTED_COMMANDS: ReadonlySet<string> = new Set(
  [
    // typing
    'set-range-values',
    'clear-selection-content',
    'auto-clear-content',
    'toggle-cell-checkbox',
    'replace',
    // moving around
    'copy',
    'copy-formula-only',
    'cut',
    'expand-selection',
    'move-selection',
    'move-selection-enter-tab',
    'select-all',
    'select-range',
    'scroll-to-cell',
    'scroll-view',
    'scroll-view-reset',
    'set-scroll-relative',
    'set-worksheet-activate',
    'toggle-note-popup',
    // the app's own layout of headings
    'set-row-header-width',
    'set-col-header-height',
    'set-worksheet-row-count',
    'set-worksheet-column-count',
  ].map((name) => `sheet.command.${name}`),
)
const PASTE_COMMAND = 'univer.command.paste'

/** Ribbon commands that change nothing a save would write. */
export const READING_COMMANDS: ReadonlySet<string> = new Set([
  'find',
  'replace',
  'copy',
  'scroll-to-active',
  'comment-prev',
  'comment-next',
  'note-prev',
  'note-next',
  'comments-pane-toggle',
  'note-pictures-pane-toggle',
  'workbook-statistics',
])

/** What writes cells: typing and clearing contents, with the number format typing brings. */
const CELL_EDITS: ReadonlySet<string> = new Set([
  'sheet.command.set-range-values',
  'sheet.command.clear-selection-content',
  'sheet.command.auto-clear-content',
  'sheet.command.toggle-cell-checkbox',
  SET_RANGE_VALUES_MUTATION,
  SET_NUMFMT_MUTATION,
  REMOVE_NUMFMT_MUTATION,
])

export function refusedWhileSaving(
  id: string,
  params: unknown,
  deps: {
    isAddedSheet(sheetId: string): boolean
    activeSheetId(): string | undefined
    isCellEditing(): boolean
  },
): boolean {
  if (id === UndoCommand.id || id === RedoCommand.id) return true
  if (id === PASTE_COMMAND) return !deps.isCellEditing()
  if (id === OPEN_FILTER_PANEL_OPERATION || REFUSED_MUTATIONS.has(id)) return true
  if (SHEET_COMMAND.test(id) && !ACCEPTED_COMMANDS.has(id)) return true
  if (!CELL_EDITS.has(id)) return false
  // A sheet added this session gets its lasting id from the save: what is
  // typed on it meanwhile has no place in the reopened workbook.
  const sheetId = (params as { subUnitId?: string } | undefined)?.subUnitId ?? deps.activeSheetId()
  return sheetId !== undefined && deps.isAddedSheet(sheetId)
}

export function installSaveEditGate(
  runtime: UniverRuntime,
  deps: {
    held(): boolean
    isAddedSheet(sheetId: string): boolean
    activeSheetId(): string | undefined
    isCellEditing(): boolean
    onRefused(): void
  },
): { dispose(): void } {
  const commands = runtime.univer.__getInjector().get(ICommandService)
  // not the facade's BeforeCommandExecute: that one leaves out undo and redo
  const listener: Parameters<typeof commands.beforeCommandExecuted>[0] = (command, options) => {
    if (!deps.held() || journalSuppression.active || options?.fromFormula) return
    if (!refusedWhileSaving(command.id, command.params, deps)) return
    deps.onRefused()
    throw new CanceledError()
  }
  const disposable = commands.beforeCommandExecuted(listener)
  runFirst(commands, listener)
  return disposable
}

/// Listeners run in the order they came, and some of the app's own (the large
/// filter, protected sheets) cancel a command and do the work themselves —
/// after a save started, that work would be dropped. The gate goes first.
/// Private, like the undo stacks undo-carry.ts reads; without it the gate
/// still refuses everything nothing else takes over.
function runFirst(commands: unknown, listener: unknown): void {
  const listeners = (commands as { _beforeCommandExecutionListeners?: unknown[] })
    ._beforeCommandExecutionListeners
  if (!Array.isArray(listeners)) return
  const at = listeners.indexOf(listener)
  if (at <= 0) return
  listeners.splice(at, 1)
  listeners.unshift(listener)
}
