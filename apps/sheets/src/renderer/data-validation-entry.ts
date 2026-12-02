/**
 * Excel's verdict on a value typed into a cell whose validation rule stops
 * invalid entries, where Univer's own validators would judge it differently.
 *
 * Univer's check runs right after the edit lands and rolls the edit back on
 * anything but VALID. Excel accepts several entries Univer rejects there:
 * - a formula (Univer has not computed it yet, so the cell reads as blank);
 * - a date Univer cannot read back from the cell's display text (a Korean
 *   date format, a bare serial number in a General cell);
 * - a list entry that differs only in case, or that matches a numeric item
 *   by value (`10%` against 0.1);
 * - a list whose source range is not resident yet (another sheet of a
 *   streamed workbook) — nothing can be judged, so nothing is refused.
 * Those entries are accepted here before Univer's check runs. Every other
 * entry goes on to Univer's check unchanged, so this never refuses more than
 * Univer did; it only lets through what Excel lets through.
 *
 * The entry check is excelAcceptsEntry in data-validation-defaults.ts.
 */
import { DataValidationErrorStyle } from '@univerjs/core'
import { SheetDataValidationModel } from '@univerjs/preset-sheets-data-validation'
import { SheetInterceptorService, VALIDATE_CELL } from '@univerjs/sheets'

import { excelAcceptsEntry } from './data-validation-defaults'
import type { LazyWorkbookState, UniverRuntime } from './univer-state'

export function installDataValidationEntry(
  runtime: UniverRuntime,
  lazyWorkbookRef: { readonly current: LazyWorkbookState | null },
): { dispose(): void } {
  const injector = runtime.univer.__getInjector()
  const interceptors = injector.get(SheetInterceptorService)
  const model = injector.get(SheetDataValidationModel)
  const dispose = interceptors.writeCellInterceptor.intercept(VALIDATE_CELL, {
    // Ahead of Univer's reject step, which runs at the default priority. The
    // chain passes each handler's return value on and stops at a handler
    // that does not call next(): an accepted entry stops it here, so Univer
    // neither judges it nor opens its dialog.
    priority: 10,
    handler: (lastResult, context, next) => {
      const { unitId, subUnitId, row, col, workbook, worksheet } = context
      const rule = model.getRuleByLocation(unitId, subUnitId, row, col)
      if (!rule || rule.errorStyle !== DataValidationErrorStyle.STOP) return next(lastResult)
      const state = lazyWorkbookRef.current
      const cell = worksheet.getCellRaw(row, col)
      if (excelAcceptsEntry(rule, cell, { workbook, sheetId: subUnitId, state })) {
        return lastResult
      }
      return next(lastResult)
    },
  })
  return { dispose }
}
