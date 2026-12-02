/**
 * Excel's reading of a file's validation rules, for the renderer.
 *
 * errorStyle and operator are optional in OOXML, with the defaults "stop"
 * and "between"; Excel leaves both out when they hold the default. The
 * renderer fills them in (toUniverDvRule) so a rule works as Excel defines
 * it; the save writes neither default back (xlsx-dv.ts), so the file keeps
 * its attributes. `excelAcceptsEntry` is Excel's verdict on a typed value
 * where Univer's validators judge it differently (data-validation-entry.ts).
 */
import {
  CellValueType,
  getNumfmtParseValueFilter,
  type ICellData,
  type IDataValidationRule,
  type Nullable,
  type Workbook,
} from '@univerjs/core'

import { parseKoreanDateText } from './korean-date-input'
import type { LazyWorkbookState } from './univer-state'

/// An absolute A1 reference (`$A$1:$A$9`, `'My Sheet'!$B$2`, `$A:$A`) — the
/// only list source Excel evaluates the same way for every validated cell.
const ABSOLUTE_SOURCE_RE =
  /^=?(?:('(?:[^']|'')+'|[^'![\]]+)!)?\$([A-Z]{1,3})(?:\$(\d+))?(?::\$([A-Z]{1,3})(?:\$(\d+))?)?$/i

export interface ListSource {
  readonly sheetName: string | undefined
  readonly startRow: number
  readonly endRow: number
  readonly startColumn: number
  readonly endColumn: number
}

function columnNumber(letters: string): number {
  let column = 0
  for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64
  return column - 1
}

/** An absolute list source, or null for anything Excel resolves per cell or by name. */
export function absoluteListSource(formula: string | undefined): ListSource | null {
  const match = ABSOLUTE_SOURCE_RE.exec(formula?.trim() ?? '')
  if (!match) return null
  const [, sheet, firstColumn = 'A', firstRow, lastColumn, lastRow] = match
  const wholeColumns = firstRow === undefined
  // `$A$1:$B` and `$A:$A$1` mix cell and whole-column forms; Excel has neither.
  if (
    wholeColumns
      ? lastColumn === undefined || lastRow !== undefined
      : lastColumn !== undefined && lastRow === undefined
  ) {
    return null
  }
  return {
    sheetName: sheet?.startsWith("'") ? sheet.slice(1, -1).replaceAll("''", "'") : sheet,
    startRow: wholeColumns ? 0 : Number(firstRow) - 1,
    endRow: wholeColumns ? Number.POSITIVE_INFINITY : Number(lastRow ?? firstRow) - 1,
    startColumn: columnNumber(firstColumn),
    endColumn: columnNumber(lastColumn ?? firstColumn),
  }
}

export function isNumericLiteral(formula: string | undefined): boolean {
  const text = formula?.trim() ?? ''
  return text !== '' && Number.isFinite(Number(text))
}

/**
 * Whether Excel refuses invalid entries under a rule whose file left out
 * errorStyle (its default is "stop") — and this app can tell valid from
 * invalid the way Excel does. Rules that fail the second half keep no
 * errorStyle in Univer's model, as before: their formulas (custom, bounds
 * from cells, named or per-cell list sources) or their type (time) are
 * judged by Univer in ways Excel does not share, and refusing a value Excel
 * accepts is worse than letting one through.
 */
export function stopsByDefault(
  type: string,
  operator: string | undefined,
  formulas: readonly (string | undefined)[],
  file?: { readonly date1904?: boolean | undefined },
): boolean {
  switch (type) {
    case 'whole':
    case 'decimal':
    case 'textLength':
    case 'date': {
      // Typed dates are 1900-system serials; a 1904 workbook's bounds are not.
      if (type === 'date' && file?.date1904) return false
      const twoBounds = operator === 'between' || operator === 'notBetween'
      return isNumericLiteral(formulas[0]) && (!twoBounds || isNumericLiteral(formulas[1]))
    }
    case 'list': {
      const source = formulas[0]?.trim() ?? ''
      if (source.startsWith('"')) return source.length > 2
      return absoluteListSource(source) !== null
    }
    default:
      return false
  }
}

/// Whole-column sources are scanned only this far; a longer one stays unjudged.
const MAX_SOURCE_CELLS = 100_000

function entryValue(cell: Nullable<ICellData>): string | number | boolean | null {
  if (!cell) return null
  if (cell.p) return cell.p.body?.dataStream.replace(/\r?\n$/, '').replace(/\r$/, '') ?? null
  if (cell.v === null || cell.v === undefined || cell.v === '') return null
  if (cell.t === CellValueType.BOOLEAN) return cell.v === 1 || cell.v === true || cell.v === 'TRUE'
  return cell.v as string | number
}

/// The number an item stands for when typed into a cell (`10%`, `1,000`,
/// `3-1`, `10월 29일`), or null when it stays text.
function itemNumber(item: string): number | null {
  const text = item.trim()
  if (text === '') return null
  if (Number.isFinite(Number(text))) return Number(text)
  const parsed = getNumfmtParseValueFilter(text)?.v
  if (typeof parsed === 'number' && Number.isFinite(parsed)) return parsed
  return parseKoreanDateText(text)
}

/// Excel's list match: text without regard to case, numbers by value.
function matchesItem(entry: string | number | boolean, item: unknown): boolean {
  if (item === null || item === undefined || item === '') return false
  if (typeof entry === 'boolean') {
    return typeof item === 'boolean'
      ? item === entry
      : String(item).toUpperCase() === String(entry).toUpperCase()
  }
  if (typeof entry === 'number') {
    const value = typeof item === 'number' ? item : itemNumber(String(item))
    if (value !== null && value === entry) return true
  }
  return String(entry).toLowerCase() === String(item).toLowerCase()
}

function sourceIsResident(
  state: LazyWorkbookState | null,
  sheetId: string,
  source: ListSource,
): boolean {
  // Without the workbook's load state nothing is known to be resident.
  if (!state) return false
  if (state.flags.preloadComplete) return true
  const loaded = state.loadedRanges.get(sheetId)
  return (
    loaded !== undefined &&
    source.startRow >= loaded.startRow &&
    source.endRow <= loaded.endRow &&
    source.startColumn >= loaded.startColumn &&
    source.endColumn <= loaded.endColumn
  )
}

/** true: Excel accepts the entry, whatever Univer's check would say. */
export function excelAcceptsEntry(
  rule: IDataValidationRule,
  cell: Nullable<ICellData>,
  context: {
    readonly workbook: Workbook
    readonly sheetId: string
    readonly state: LazyWorkbookState | null
  },
): boolean {
  // A formula is judged by its result, which Univer has not computed yet.
  if (cell?.f || cell?.si) return true
  const entry = entryValue(cell)
  if (entry === null) return false
  if (rule.type === 'date') {
    if (typeof entry !== 'number' || !isNumericLiteral(rule.formula1)) return false
    const first = Number(rule.formula1)
    const second = isNumericLiteral(rule.formula2) ? Number(rule.formula2) : Number.NaN
    switch (rule.operator) {
      case 'between':
        return entry >= Math.min(first, second) && entry <= Math.max(first, second)
      case 'notBetween':
        return entry < Math.min(first, second) || entry > Math.max(first, second)
      case 'equal':
        return entry === first
      case 'notEqual':
        return entry !== first
      case 'greaterThan':
        return entry > first
      case 'greaterThanOrEqual':
        return entry >= first
      case 'lessThan':
        return entry < first
      case 'lessThanOrEqual':
        return entry <= first
      default:
        return false
    }
  }
  if (rule.type !== 'list') return false
  const formula = rule.formula1?.trim() ?? ''
  if (!formula.startsWith('=')) {
    return formula.split(',').some((item) => matchesItem(entry, item.trim()))
  }
  const source = absoluteListSource(formula)
  if (!source) return false
  const sheet = source.sheetName
    ? context.workbook.getSheetBySheetName(source.sheetName)
    : context.workbook.getSheetBySheetId(context.sheetId)
  if (!sheet) return true
  const endRow = Math.min(source.endRow, sheet.getRowCount() - 1)
  if (
    (endRow - source.startRow + 1) * (source.endColumn - source.startColumn + 1) >
    MAX_SOURCE_CELLS
  ) {
    return true
  }
  if (!sourceIsResident(context.state, sheet.getSheetId(), { ...source, endRow })) return true
  let items = 0
  for (let row = source.startRow; row <= endRow; row += 1) {
    for (let column = source.startColumn; column <= source.endColumn; column += 1) {
      const item = sheet.getCellRaw(row, column)
      // A formula item without its result yet cannot be compared.
      if ((item?.f || item?.si) && (item.v === null || item.v === undefined)) return true
      const value = entryValue(item)
      if (value === null) continue
      items += 1
      if (matchesItem(entry, value)) return true
    }
  }
  // An empty source offers nothing to compare against.
  return items === 0
}
