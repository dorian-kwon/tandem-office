// A real desktop Univer (the sheets core and data-validation presets) in
// jsdom, holding a workbook read from the real xlsx sidecar: the rules go in
// through applyDataValidations exactly as the app installs them, and cell
// entries commit the way Univer's cell editor commits them.
import { join } from 'node:path'
import {
  ICommandService,
  IUndoRedoService,
  LocaleType,
  mergeLocales,
  type ICellData,
} from '@univerjs/core'
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core'
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'
import { UniverSheetsDataValidationPreset } from '@univerjs/preset-sheets-data-validation'
import UniverPresetSheetsDataValidationEnUS from '@univerjs/preset-sheets-data-validation/locales/en-US'
import { SetRangeValuesCommand, SheetInterceptorService } from '@univerjs/sheets'
import { DesktopDialogService } from '@univerjs/ui'
import { vi } from 'vitest'
import { z } from 'zod'

import { XlsxSidecarClient } from '../src/main/xlsx-sidecar-client'
import { createUniver } from '../src/renderer/create-univer'
import { installDataValidationEntry } from '../src/renderer/data-validation-entry'
import { applyDataValidations } from '../src/renderer/univer-sync'
import type { UniverRuntime } from '../src/renderer/univer-state'
import { workbookRangeResultSchema } from '../src/shared/desktop-api'

export type RangeResult = z.infer<typeof workbookRangeResultSchema>

export function sidecarBinaryPath(): string {
  const fromEnv = process.env.IEUM_XLSX_SIDECAR_EXE
  if (fromEnv) return fromEnv
  const executable = process.platform === 'win32' ? 'xlsx-sidecar.exe' : 'xlsx-sidecar'
  // jsdom gives this module an http: import.meta.url; vitest still defines __dirname.
  return join(__dirname, '..', 'native', 'xlsx-engine', 'target', 'release', executable)
}

/** The fixture's two sheets as the sidecar reports them (cells and rules). */
export async function readFixture(
  path: string,
): Promise<{ home: RangeResult; lists: RangeResult; client: XlsxSidecarClient }> {
  const client = new XlsxSidecarClient(sidecarBinaryPath())
  const opened = z
    .object({
      sessionId: z.string(),
      sheets: z.array(z.object({ id: z.string(), rowCount: z.number(), columnCount: z.number() })),
    })
    .parse(await client.open(path))
  const read = async (sheetId: string) => {
    const sheet = opened.sheets.find((candidate) => candidate.id === sheetId)!
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const result = workbookRangeResultSchema.parse(
        await client.readRange({
          sessionId: opened.sessionId,
          sheetId,
          range: {
            startRow: 0,
            endRow: sheet.rowCount - 1,
            startColumn: 0,
            endColumn: sheet.columnCount - 1,
          },
        }),
      )
      if (result.indexingComplete) return result
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error('sheet never finished indexing')
  }
  const home = await read('sheet-1')
  const lists = await read('sheet-2')
  await client.close(opened.sessionId)
  return { home, lists, client }
}

function stubBrowser(): void {
  vi.stubGlobal('requestIdleCallback', (callback: () => void) => setTimeout(callback, 0))
  vi.stubGlobal('cancelIdleCallback', clearTimeout)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return new Proxy(
      {
        canvas: this,
        measureText: () => ({
          width: 10,
          actualBoundingBoxAscent: 8,
          actualBoundingBoxDescent: 2,
          fontBoundingBoxAscent: 8,
          fontBoundingBoxDescent: 2,
        }),
        getImageData: () => ({ data: new Uint8ClampedArray(4) }),
      },
      { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) },
    ) as unknown as CanvasRenderingContext2D
  } as never)
}

function cellData(cells: RangeResult['cells']): Record<number, Record<number, ICellData>> {
  const matrix: Record<number, Record<number, ICellData>> = {}
  for (const cell of cells) {
    if (cell.value === null || cell.value === undefined) continue
    matrix[cell.row] ??= {}
    matrix[cell.row]![cell.column] = { v: cell.value as string | number }
  }
  return matrix
}

export interface DvHarness {
  readonly runtime: UniverRuntime
  readonly state: {
    appliedDvSheets: Set<string>
    file: object
    flags: object
    loadedRanges: Map<string, object>
  }
  /** Univer's reject dialogs, by message. */
  readonly rejected: string[]
  /** Types `text` into the cell (A1 address) and commits it like Enter does. */
  commit(address: string, text: string, numberFormat?: string): Promise<boolean>
  value(address: string): unknown
  dispose(): void
}

export async function bootDvHarness(
  home: RangeResult,
  lists: RangeResult,
  options: { entryCheck?: boolean } = {},
): Promise<DvHarness> {
  stubBrowser()
  const container = document.body.appendChild(document.createElement('div'))
  container.id = 'univer-container'
  const runtime = createUniver({
    locale: LocaleType.EN_US,
    locales: {
      [LocaleType.EN_US]: mergeLocales(
        UniverPresetSheetsCoreEnUS,
        UniverPresetSheetsDataValidationEnUS,
      ),
    },
    presets: [
      UniverSheetsCorePreset({ container: 'univer-container' }),
      UniverSheetsDataValidationPreset(),
    ],
  }) as unknown as UniverRuntime
  const rejected: string[] = []
  vi.spyOn(DesktopDialogService.prototype, 'open').mockImplementation(((options: {
    children?: { title?: string }
  }) => {
    rejected.push(String(options.children?.title ?? ''))
    return { dispose() {} }
  }) as never)
  const workbook = runtime.univerAPI.createWorkbook({
    id: 'file-dvfixture',
    sheetOrder: ['sheet-1', 'sheet-2'],
    sheets: {
      'sheet-1': {
        id: 'sheet-1',
        name: 'Home',
        rowCount: 40,
        columnCount: 26,
        cellData: cellData(home.cells),
      },
      'sheet-2': {
        id: 'sheet-2',
        name: 'Lists',
        rowCount: 40,
        columnCount: 26,
        cellData: cellData(lists.cells),
      },
    },
  } as never)
  const injector = runtime.univer.__getInjector()
  // Univer's validators register once the sheet has rendered.
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const state = {
    appliedDvSheets: new Set<string>(),
    file: {
      sha256: 'dvfixture',
      definedNames: [{ name: 'Fruit', formula: 'Home!$T$1:$T$5' }],
      sheets: [
        { id: 'sheet-1', name: 'Home', tables: [] },
        { id: 'sheet-2', name: 'Lists', tables: [] },
      ],
    },
    flags: { preloadComplete: true, preloadRunning: false },
    loadedRanges: new Map<string, object>(),
  }
  if (options.entryCheck !== false) {
    installDataValidationEntry(runtime, { current: state as never })
  }
  applyDataValidations(runtime, state as never, 'sheet-1', home.dataValidations)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const sheet = workbook.getSheetBySheetId('sheet-1')!
  const interceptors = injector.get(SheetInterceptorService)
  return {
    runtime,
    state,
    rejected,
    async commit(address, text, numberFormat) {
      const range = sheet.getRange(address)
      if (numberFormat) range.setNumberFormat(numberFormat)
      const row = range.getRow()
      const column = range.getColumn()
      const model = workbook.getWorkbook()
      const worksheet = sheet.getSheet()
      const raw: ICellData = { ...(worksheet.getCellRaw(row, column) ?? {}) }
      delete raw.t
      const typed: ICellData = text.startsWith('=')
        ? { ...raw, f: text, v: null, p: null }
        : { ...raw, v: text, f: null, p: null }
      const written = interceptors.onWriteCell(model, worksheet, row, column, typed)
      const redoUndoId = `entry-${Math.random()}`
      injector.get(ICommandService).syncExecuteCommand(SetRangeValuesCommand.id, {
        unitId: workbook.getId(),
        subUnitId: 'sheet-1',
        range: { startRow: row, endRow: row, startColumn: column, endColumn: column },
        value: written,
        redoUndoId,
      })
      const accepted = await interceptors.onValidateCell(model, worksheet, row, column)
      if (accepted === false) injector.get(IUndoRedoService).rollback(redoUndoId, workbook.getId())
      return accepted !== false
    },
    value: (address) => sheet.getRange(address).getValue(),
    dispose() {
      runtime.univer.dispose()
      container.remove()
    },
  }
}
