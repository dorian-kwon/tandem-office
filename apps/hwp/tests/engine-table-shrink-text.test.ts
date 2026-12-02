/**
 * A table of a saved .hwp follows its text and its size down while the document is open
 * (rhwp patch 0067).
 *
 * In an editing session the engine floors every row at the height it was drawn at when the file
 * was opened. Patch 0041 lets that floor down with the cells' stored height, but not with their
 * text: after a smaller line spacing or paragraph gap the rows stayed tall and empty, the file
 * was saved at that height, and opening it again stretched the rows to it. A floating table whose
 * rows are drawn taller than its cells ask for (a stale table height) could not be made shorter
 * either, and opened with the empty space Hangul does not draw: setting every cell to 1 mm changed nothing on the screen, and touching a width or a
 * margin along with it wrote the stale height back (a report form, 2026-11-30).
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import init, { HwpDocument } from '@rhwp/core'

const require = createRequire(import.meta.url)

beforeAll(async () => {
  const wasm = join(dirname(require.resolve('@rhwp/core')), 'rhwp_bg.wasm')
  await init({ module_or_path: readFileSync(wasm) })
})

type At = [number, number, number]
const HU_PER_PX = 75
const LINES = 6

const rows = (doc: HwpDocument, at: At): number[] =>
  JSON.parse(doc.getTableCellBboxes(...at))
    .filter((box: { col: number }) => box.col === 0)
    .map((box: { h: number }) => Math.round(box.h * HU_PER_PX))
const total = (doc: HwpDocument, at: At) => rows(doc, at).reduce((a, b) => a + b, 0)
const stored = (doc: HwpDocument, at: At): number =>
  JSON.parse(doc.getTableProperties(...at)).tableHeight
const reopen = (doc: HwpDocument) => new HwpDocument(doc.exportHwp())
const near = (a: number, b: number, within = HU_PER_PX) =>
  expect(Math.abs(a - b)).toBeLessThanOrEqual(within)

/** A 3×2 table, six lines of text in the first cell of each row, saved as .hwp and opened again. */
function savedTable(treatAsChar: boolean): { doc: HwpDocument; at: At } {
  const doc = HwpDocument.createEmpty()
  doc.createBlankDocument()
  const made = JSON.parse(
    doc.createTableEx(
      JSON.stringify({
        sectionIdx: 0,
        paraIdx: 0,
        charOffset: 0,
        rowCount: 3,
        colCount: 2,
        treatAsChar,
      }),
    ),
  )
  expect(made).toMatchObject({ ok: true })
  const at: At = [0, made.paraIdx, made.controlIdx]
  for (const cell of [0, 2, 4]) {
    for (let line = 0; line < LINES; line += 1) {
      if (line > 0) doc.splitParagraphInCell(...at, cell, line - 1, 4)
      doc.insertTextInCell(...at, cell, line, 0, 'line')
    }
  }
  return { doc: reopen(doc), at }
}

function lineSpacing(doc: HwpDocument, at: At, cells: number[], percent: number): void {
  for (const cell of cells) {
    for (let line = 0; line < LINES; line += 1) {
      doc.applyParaFormatInCell(
        ...at,
        cell,
        line,
        JSON.stringify({ lineSpacing: percent, lineSpacingType: 'Percent' }),
      )
    }
  }
}

/** What the screen shows is what the saved file opens to, and the save check accepts it. */
function savesAsDrawn(doc: HwpDocument, at: At): void {
  const again = reopen(doc)
  rows(again, at).forEach((height, row) => near(height, rows(doc, at)[row]))
  const verify = JSON.parse(String(doc.exportHwpVerify()))
  expect(verify.recovered).toBe(true)
  expect(verify.pageCountAfter).toBe(verify.pageCountBefore)
}

describe.each([
  ['floating', false],
  ['treat-as-char', true],
])('the text of a saved %s table gets shorter', (_name, treatAsChar) => {
  it('draws, stores and saves the rows at their new height', () => {
    const { doc, at } = savedTable(treatAsChar)
    const opened = total(doc, at)
    lineSpacing(doc, at, [0, 2, 4], 60)
    expect(total(doc, at)).toBeLessThan(opened * 0.7)
    near(stored(doc, at), total(doc, at))
    savesAsDrawn(doc, at)
  })

  it('moves only the row whose text changed', () => {
    const { doc, at } = savedTable(treatAsChar)
    const [first, second, third] = rows(doc, at)
    lineSpacing(doc, at, [2], 60)
    const now = rows(doc, at)
    near(now[0], first)
    expect(now[1]).toBeLessThan(second * 0.7)
    near(now[2], third)
    savesAsDrawn(doc, at)
  })

  it('goes back to the opened heights when the format does', () => {
    const { doc, at } = savedTable(treatAsChar)
    const opened = rows(doc, at)
    lineSpacing(doc, at, [0, 2, 4], 60)
    lineSpacing(doc, at, [0, 2, 4], 160)
    rows(doc, at).forEach((height, row) => near(height, opened[row]))
    savesAsDrawn(doc, at)
  })

  it('follows deleted lines down', () => {
    const { doc, at } = savedTable(treatAsChar)
    const [, second] = rows(doc, at)
    for (let line = LINES - 1; line > 0; line -= 1) {
      doc.deleteTextInCell(...at, 2, line, 0, 4)
      doc.mergeParagraphInCell(...at, 2, line)
    }
    expect(rows(doc, at)[1]).toBeLessThan(second / 2)
    savesAsDrawn(doc, at)
  })
})

describe('a floating table stored taller than its rows', () => {
  /**
   * A 3×1 table Hangul saved, its cells stored lower than their line of text, made to store
   * `extra` HWPUNIT more than its rows need (5046).
   */
  function stale(extra: number): { doc: HwpDocument; at: At; needed: number } {
    const doc = new HwpDocument(
      readFileSync(join(__dirname, 'fixtures', 'generated-form-tables-hancom.hwpx')),
    )
    const at: At = [0, 10, 0]
    const needed = total(doc, at)
    doc.resizeTableCells(
      ...at,
      JSON.stringify([0, 1, 2].map((cellIdx) => ({ cellIdx, heightDelta: extra / 3 }))),
    )
    return { doc: reopen(doc), at, needed }
  }

  it('opens at its text when the stored height is far more than that, as Hangul draws it', () => {
    const { doc, at, needed } = stale(3600)
    expect(stored(doc, at)).toBeGreaterThan(needed + 3000)
    near(total(doc, at), needed)
    savesAsDrawn(doc, at)
  })

  it('comes down to its text when every cell is made 1 mm, on the screen and in the file', () => {
    const { doc, at, needed } = stale(300)
    expect(total(doc, at)).toBeGreaterThan(needed + 200)
    for (let cell = 0; cell < 3; cell += 1) {
      doc.setCellProperties(...at, cell, JSON.stringify({ height: 283 }))
    }
    near(total(doc, at), needed)
    savesAsDrawn(doc, at)
  })

  it('also when a width changes along with the height', () => {
    const { doc, at, needed } = stale(300)
    for (let cell = 0; cell < 3; cell += 1) {
      const { width } = JSON.parse(doc.getCellProperties(...at, cell))
      doc.setCellProperties(...at, cell, JSON.stringify({ height: 283, width: width + 2 }))
    }
    near(total(doc, at), needed)
    savesAsDrawn(doc, at)
  })

  it('keeps its height when a character is typed and deleted', () => {
    const { doc, at } = stale(300)
    const opened = rows(doc, at)
    doc.insertTextInCell(...at, 1, 0, 0, 'x')
    doc.deleteTextInCell(...at, 1, 0, 0, 1)
    rows(doc, at).forEach((height, row) => near(height, opened[row]))
    savesAsDrawn(doc, at)
  })
})
