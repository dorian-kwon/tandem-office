/**
 * What a save in flight lets through, with the real save flow and Univer: the
 * reopen that ends the save keeps the cells typed meanwhile and nothing else,
 * so everything else is refused, and undo afterwards finds only what the file has.
 */
import {
  CommandType,
  ICommandService,
  IUndoRedoService,
  LocaleType,
  LogLevel,
  RedoCommand,
  UndoCommand,
  Univer,
} from '@univerjs/core'
import { FUniver } from '@univerjs/core/lib/facade'
import { UniverFormulaEnginePlugin } from '@univerjs/engine-formula'
import { UniverRenderEnginePlugin } from '@univerjs/engine-render'
import {
  AddWorksheetMergeCommand,
  InsertRowCommand,
  InsertSheetCommand,
  SetRangeValuesCommand,
  SetRowHiddenCommand,
  UniverSheetsPlugin,
} from '@univerjs/sheets'
import sheetsEnUS from '@univerjs/sheets/locale/en-US'
import '@univerjs/sheets/facade'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { WorkbookFile } from '../src/shared/desktop-api'
import {
  createEditJournal,
  journalSize,
  recordSetRangeValues,
  recordSheetInsert,
  recordStructuralOp,
} from '../src/renderer/edit-journal'
import { handleSave, type SaveContext } from '../src/renderer/save-actions'
import { installSaveEditGate, refusedWhileSaving } from '../src/renderer/save-edit-gate'
import {
  consumePendingUndoCarry,
  hasPendingUndoCarry,
  stashUndoCarry,
} from '../src/renderer/undo-carry'
import { loadWorkbookSkeleton, showJournalBeyondData } from '../src/renderer/univer-sync'
import {
  installJournalSuppressionUndoFilter,
  journalSuppression,
  type LazyWorkbookState,
  type UniverRuntime,
} from '../src/renderer/univer-state'

const SHEET = {
  id: 'sheet-1',
  name: 'Sheet1',
  rowCount: 20,
  columnCount: 8,
  hidden: false,
  showGridLines: true,
  tabColor: null,
  defaultRowHeight: null,
  defaultColumnWidth: null,
  freeze: null,
  columnWidths: [],
  cells: {},
  tables: [],
  pivotTables: [],
  pivotRanges: [],
  sparklines: [],
}

const FILE = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  path: '/w/book.xlsx',
  name: 'book.xlsx',
  sha256: 'first',
  visuals: [],
  styles: [],
  definedNames: [],
  sheets: [SHEET],
} as unknown as WorkbookFile

function stateOf(file: WorkbookFile): LazyWorkbookState {
  return {
    file,
    editJournal: createEditJournal(),
    flags: { preloadComplete: true, preloadRunning: false },
    sheetProtectedRanges: new Map(),
    uninstalledDefinedNames: new Set(),
    appliedCfSheets: new Set(),
    appliedDvSheets: new Set(),
    appliedFilterSheets: new Set(),
    recalc: { timer: null, overlay: new Map(), formulaCells: new Map() },
  } as unknown as LazyWorkbookState
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const units: Univer[] = []

/** The app around one workbook: the gate, a journal that records cells and rows, and Save. */
function boot() {
  const univer = new Univer({
    logLevel: LogLevel.SILENT,
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: sheetsEnUS },
  })
  units.push(univer)
  univer.registerPlugin(UniverRenderEnginePlugin)
  univer.registerPlugin(UniverFormulaEnginePlugin)
  univer.registerPlugin(UniverSheetsPlugin)
  const univerAPI = FUniver.newAPI(univer)
  const runtime = { univer, univerAPI } as unknown as UniverRuntime
  const ref: { current: LazyWorkbookState | null } = { current: stateOf(structuredClone(FILE)) }
  loadWorkbookSkeleton(runtime, ref.current!.file)
  const commands = univer.__getInjector().get(ICommandService)
  // the UI plugin's, which needs a rendered grid
  commands.registerCommand({
    id: 'sheet.command.paste-value',
    type: CommandType.COMMAND,
    handler: () => true,
  })
  let saving = false
  let refusals = 0
  const gate = installSaveEditGate(runtime, {
    held: () => saving,
    isAddedSheet: (id) => ref.current!.editJournal.sheets.added.has(id),
    activeSheetId: () => univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId(),
    isCellEditing: () => false,
    onRefused: () => {
      refusals += 1
    },
  })
  commands.onCommandExecuted((command) => {
    if (journalSuppression.active) return
    const params = command.params as { subUnitId: string; cellValue?: unknown; range?: never }
    const journal = ref.current!.editJournal
    if (command.id === 'sheet.mutation.set-range-values') {
      recordSetRangeValues(journal, params.subUnitId, params.cellValue)
    } else if (command.id === 'sheet.mutation.insert-row') {
      recordStructuralOp(journal, params.subUnitId, { kind: 'insert-rows', index: 3, count: 1 })
    }
  })
  let answer: (result: unknown) => void = () => {}
  const save = vi.fn(
    (_request: unknown) =>
      new Promise((resolve, reject) => {
        answer = (result) => (result instanceof Error ? reject(result) : resolve(result))
      }),
  )
  ;(globalThis as unknown as { window: unknown }).window = {
    desktopApi: { saveWorkbookEdits: save },
  }
  const pending: number[] = []
  let beforeSwap: () => Promise<unknown> = async () => {}
  const ctx: SaveContext = {
    univerRef: { current: runtime },
    lazyWorkbookRef: ref,
    setMessage: () => {},
    setPendingEdits: (count) => pending.push(count),
    stashViewRestore: () => {},
    openLazyWorkbook: async (file, opts) => {
      // as App.tsx: the open cell is committed into the edited workbook first
      await beforeSwap()
      const next = stateOf(file)
      opts?.carryEdits?.(next.editJournal)
      ref.current = next
      loadWorkbookSkeleton(runtime, file)
      showJournalBeyondData(runtime, next)
      consumePendingUndoCarry(runtime, `file-${file.sha256}`)
      return true
    },
  }
  const unitId = (): string => univerAPI.getActiveWorkbook()!.getId()
  const sheet = () => univerAPI.getActiveWorkbook()!.getSheetBySheetId('sheet-1')!
  const command = (id: string, params: object = {}): Promise<boolean> =>
    univerAPI
      .executeCommand(id, { unitId: unitId(), subUnitId: 'sheet-1', ...params })
      .then(Boolean, () => false)
  return {
    runtime,
    ref,
    gate,
    pending,
    request: () => save.mock.calls.at(-1)![0] as { edits: unknown[] },
    refusals: () => refusals,
    command,
    value: (row: number, column = 0) => sheet().getRange(row, column).getValue(),
    sheet,
    type: (row: number, text: string, column = 0, subUnitId = 'sheet-1') =>
      command(SetRangeValuesCommand.id, {
        subUnitId,
        range: { startRow: row, endRow: row, startColumn: column, endColumn: column },
        value: { v: text },
      }),
    begin() {
      saving = true
      const count = save.mock.calls.length
      const done = handleSave(ctx, 'save').finally(() => {
        saving = false
      })
      return { done, taken: vi.waitFor(() => expect(save.mock.calls.length).toBe(count + 1)) }
    },
    written: () =>
      answer({ canceled: false, file: { ...structuredClone(FILE), sha256: 'second' } }),
    fails: () => answer(new Error('no room')),
    onSwap: (step: () => Promise<unknown>) => {
      beforeSwap = step
    },
    undos: () =>
      (
        univer.__getInjector().get(IUndoRedoService) as unknown as {
          _undoStacks: Map<string, unknown[]>
        }
      )._undoStacks.get(unitId())?.length ?? 0,
  }
}

beforeAll(() => installJournalSuppressionUndoFilter())
afterEach(() => {
  for (const univer of units.splice(0)) univer.dispose()
  stashUndoCarry(null)
})

const row = { startRow: 3, endRow: 3, startColumn: 0, endColumn: 7 }

describe('a workbook edit during a save', () => {
  it('cells are kept and shown, also outside the data of the file', async () => {
    const app = boot()
    await app.type(0, 'ONE')
    const save = app.begin()
    await save.taken
    await app.type(1, 'IN')
    await app.type(25, 'BELOW')
    await app.type(400, 'FAR')
    await app.type(1, 'RIGHT', 12)
    app.written()
    expect((await save.done).ok).toBe(true)
    await settle()
    const cells = app.ref.current!.editJournal.cells.get('sheet-1')!
    expect([...cells.keys()].sort()).toEqual(['1:0', '1:12', '25:0', '400:0'])
    expect(app.value(25)).toBe('BELOW')
    expect(app.value(400)).toBe('FAR')
    expect(app.value(1, 12)).toBe('RIGHT')
    expect(app.pending.at(-1) ?? journalSize(app.ref.current!.editJournal)).toBe(4)
    expect(app.refusals()).toBe(0)
    // and the next save writes them
    const again = app.begin()
    await again.taken
    expect(app.request().edits).toHaveLength(4)
    app.fails()
    await again.done
  })

  it('everything else is refused and leaves neither the screen nor undo changed', async () => {
    const app = boot()
    await app.type(0, 'ONE')
    const undos = app.undos()
    const save = app.begin()
    await save.taken
    expect(await app.command(InsertRowCommand.id, { range: row, direction: 0 })).toBe(false)
    expect(await app.command(AddWorksheetMergeCommand.id, { selections: [row] })).toBe(false)
    expect(await app.command(SetRowHiddenCommand.id, { ranges: [row] })).toBe(false)
    expect(await app.command(InsertSheetCommand.id)).toBe(false)
    expect(await app.command('sheet.command.paste-value')).toBe(false)
    expect(await app.command('sheet.command.auto-fill')).toBe(false)
    expect(await app.command(UndoCommand.id)).toBe(false)
    expect(await app.command(RedoCommand.id)).toBe(false)
    expect(app.refusals()).toBe(8)
    expect(app.value(0)).toBe('ONE')
    expect(app.sheet().getMergedRanges()).toEqual([])
    expect(app.undos()).toBe(undos)
    app.written()
    await save.done
    expect(journalSize(app.ref.current!.editJournal)).toBe(0)
    // and it is edited again
    expect(await app.command(InsertRowCommand.id, { range: row, direction: 0 })).toBe(true)
  })

  it('undo after the save takes back typing, never a row of the file', async () => {
    const app = boot()
    await app.type(0, 'ONE')
    const save = app.begin()
    await save.taken
    await app.type(1, 'LATE')
    await app.command(InsertRowCommand.id, { range: row, direction: 0 })
    app.written()
    await save.done
    await settle()
    expect(app.undos()).toBe(2)
    await app.command(UndoCommand.id)
    await settle()
    const journal = app.ref.current!.editJournal
    expect(journal.structuralOps.size).toBe(0)
    expect(journal.cells.get('sheet-1')?.get('1:0')?.value).toBeNull()
  })

  it('the cell committed by the reopen itself can be undone after the save', async () => {
    const app = boot()
    await app.type(0, 'ONE')
    const save = app.begin()
    await save.taken
    app.onSwap(() => app.type(2, 'LAST'))
    app.written()
    await save.done
    await settle()
    expect(app.ref.current!.editJournal.cells.get('sheet-1')?.get('2:0')?.value).toBe('LAST')
    expect(app.undos()).toBe(2)
    await app.command(UndoCommand.id)
    await settle()
    expect(app.ref.current!.editJournal.cells.get('sheet-1')?.get('2:0')?.value).toBeNull()
  })

  it('a structural edit that got through loses the undo history with it', async () => {
    const app = boot()
    await app.type(0, 'ONE')
    const save = app.begin()
    await save.taken
    app.gate.dispose()
    await app.command(InsertRowCommand.id, { range: row, direction: 0 })
    app.written()
    await save.done
    expect(hasPendingUndoCarry()).toBe(false)
    expect(app.undos()).toBe(0)
  })

  it('is taken back to normal when the save fails', async () => {
    const app = boot()
    await app.type(0, 'ONE')
    const save = app.begin()
    await save.taken
    await app.type(1, 'LATE')
    app.fails()
    expect((await save.done).ok).toBe(false)
    expect(journalSize(app.ref.current!.editJournal)).toBe(2)
    expect(await app.command(InsertRowCommand.id, { range: row, direction: 0 })).toBe(true)
  })

  it('cells of a sheet the save is still creating are refused', async () => {
    const app = boot()
    recordSheetInsert(app.ref.current!.editJournal, 'new-1', 'New')
    const deps = {
      isAddedSheet: (id: string) => app.ref.current!.editJournal.sheets.added.has(id),
      activeSheetId: () => 'new-1',
      isCellEditing: () => false,
    }
    const cells = 'sheet.mutation.set-range-values'
    expect(refusedWhileSaving(cells, { subUnitId: 'new-1' }, deps)).toBe(true)
    expect(refusedWhileSaving(cells, { subUnitId: 'sheet-1' }, deps)).toBe(false)
    expect(refusedWhileSaving('sheet.command.clear-selection-content', {}, deps)).toBe(true)
  })

  it('runs before a handler that cancels a command and does the work itself', async () => {
    const univer = new Univer({
      logLevel: LogLevel.SILENT,
      locale: LocaleType.EN_US,
      locales: { [LocaleType.EN_US]: sheetsEnUS },
    })
    units.push(univer)
    univer.registerPlugin(UniverRenderEnginePlugin)
    univer.registerPlugin(UniverFormulaEnginePlugin)
    univer.registerPlugin(UniverSheetsPlugin)
    const univerAPI = FUniver.newAPI(univer)
    const runtime = { univer, univerAPI } as unknown as UniverRuntime
    const log: string[] = []
    // like the large-filter takeover in App.tsx, installed before the gate
    univerAPI.addEvent(univerAPI.Event.BeforeCommandExecute, (event) => {
      if (event.id !== 'sheet.command.set-filter-criteria') return
      event.cancel = true
      log.push('took over')
    })
    let refusals = 0
    installSaveEditGate(runtime, {
      held: () => true,
      isAddedSheet: () => false,
      activeSheetId: () => 's1',
      isCellEditing: () => false,
      onRefused: () => {
        refusals += 1
      },
    })
    const commands = univer.__getInjector().get(ICommandService)
    commands.registerCommand({
      id: 'sheet.command.set-filter-criteria',
      type: CommandType.COMMAND,
      handler: () => true,
    })
    expect(
      await commands.executeCommand('sheet.command.set-filter-criteria', {}).catch(() => false),
    ).toBe(false)
    expect(refusals).toBe(1)
    expect(log).toEqual([])
  })

  it('pasting text into an open cell is typing', () => {
    const deps = {
      isAddedSheet: () => false,
      activeSheetId: () => 'sheet-1',
      isCellEditing: () => true,
    }
    expect(refusedWhileSaving('univer.command.paste', {}, deps)).toBe(false)
    expect(
      refusedWhileSaving('univer.command.paste', {}, { ...deps, isCellEditing: () => false }),
    ).toBe(true)
  })

  it('loading and formula results are not edits', async () => {
    const app = boot()
    await app.type(0, 'ONE')
    const save = app.begin()
    await save.taken
    journalSuppression.active = true
    try {
      app.sheet().setRowCount(60)
      expect(await app.command(AddWorksheetMergeCommand.id, { selections: [row] })).toBe(true)
    } finally {
      journalSuppression.active = false
    }
    expect(app.refusals()).toBe(0)
    app.fails()
    await save.done
  })
})
