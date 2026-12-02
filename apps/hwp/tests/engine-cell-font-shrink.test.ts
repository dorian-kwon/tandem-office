/**
 * A smaller font or line spacing in a table cell saves the table at its new height (rhwp patch
 * 0066).
 *
 * A character or paragraph format that changes the text flow re-wraps the cell paragraph, and
 * the open document lays the table out at the new height. The saved file did not follow: a
 * treat-as-char table kept the height (sz) it had before the format, and so did the stored line
 * the table sits on and the position of the paragraph after it. Typing or deleting text in the
 * same cell keeps them in step: the text edit marks only its paragraph for measuring, and the
 * pass after pagination (`sync_tac_host_rows`) resizes the tables of marked paragraphs. The
 * format edits rebuild the whole section, which marks every paragraph, and that pass skips a
 * whole-section rebuild because it cannot tell which table changed.
 *
 * Seen on a school poster form (2026-11-30): a long column of text was filled into one cell and
 * then set smaller. The edited form fitted on one page, but the saved HWPX kept the full-size
 * table height, and opening it again pushed the two tables after it onto a second page.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { beforeAll, describe, expect, it } from 'vitest'
import init, { HwpDocument } from '@rhwp/core'

const require = createRequire(import.meta.url)

beforeAll(async () => {
  const wasm = join(dirname(require.resolve('@rhwp/core')), 'rhwp_bg.wasm')
  await init({ module_or_path: readFileSync(wasm) })
})

/** HWPUNIT per CSS pixel at 96 dpi (7200 HU per inch). */
const HU_PER_PX = 75
const LINES = 40
const CELL = 2 // second row, first column
const line = (index: number) =>
  `Line ${index + 1}: a sentence long enough to wrap in a half-width cell`

/** Contents/section0.xml of an HWPX, read without a zip dependency. */
function section0(bytes: Uint8Array): string {
  const b = Buffer.from(bytes)
  let at = 0
  while (at < b.length - 30 && b.readUInt32LE(at) === 0x04034b50) {
    const method = b.readUInt16LE(at + 8)
    const size = b.readUInt32LE(at + 18)
    const nameLength = b.readUInt16LE(at + 26)
    const extraLength = b.readUInt16LE(at + 28)
    const name = b.toString('utf8', at + 30, at + 30 + nameLength)
    const data = at + 30 + nameLength + extraLength
    if (name === 'Contents/section0.xml') {
      const raw = b.subarray(data, data + size)
      return (method === 8 ? inflateRawSync(raw) : raw).toString('utf8')
    }
    at = data + size
  }
  throw new Error('no Contents/section0.xml')
}

/** The saved height (hp:sz) of the first table. */
function savedTableHeight(doc: HwpDocument): number {
  const xml = section0(doc.exportHwpx())
  const table = xml.indexOf('<hp:tbl ')
  return Number(/<hp:sz [^>]*height="(\d+)"/.exec(xml.slice(table))![1])
}

/** A treat-as-char 2×2 table followed by four short lines, the left bottom cell full of text. */
function filled(): { doc: HwpDocument; at: [number, number, number] } {
  const doc = HwpDocument.createEmpty()
  doc.createBlankDocument()
  doc.insertText(0, 0, 0, 'x')
  doc.splitParagraph(0, 0, 1)
  for (let para = 1; para < 4; para++) doc.splitParagraph(0, para, 0)
  doc.deleteText(0, 0, 0, 1)
  for (let para = 1; para <= 4; para++) doc.insertText(0, para, 0, `closing line ${para}`)
  const made = JSON.parse(
    doc.createTableEx(
      JSON.stringify({
        sectionIdx: 0,
        paraIdx: 0,
        charOffset: 0,
        rowCount: 2,
        colCount: 2,
        treatAsChar: true,
      }),
    ),
  )
  expect(made).toMatchObject({ ok: true })
  const at: [number, number, number] = [0, made.paraIdx, made.controlIdx]
  for (let index = 0; index < LINES; index++) {
    if (index > 0) doc.splitParagraphInCell(...at, CELL, index - 1, line(index - 1).length)
    doc.insertTextInCell(...at, CELL, index, 0, line(index))
  }
  return { doc, at }
}

function drawnHeight(doc: HwpDocument, at: [number, number, number]): number {
  return JSON.parse(doc.getTableBBox(...at)).height
}

describe('a smaller font in a table cell', () => {
  it('saves the table at the height it is drawn', () => {
    const { doc, at } = filled()
    expect(doc.pageCount()).toBe(2)
    const tall = savedTableHeight(doc)
    // the text path already keeps the saved height with the drawing
    expect(Math.abs(tall - drawnHeight(doc, at) * HU_PER_PX)).toBeLessThan(HU_PER_PX)

    for (let index = 0; index < LINES; index++) {
      doc.applyCharFormatInCell(
        ...at,
        CELL,
        index,
        0,
        line(index).length,
        JSON.stringify({ fontSize: 500 }),
      )
    }
    expect(doc.pageCount()).toBe(1)
    const saved = savedTableHeight(doc)
    expect(saved).toBeLessThan(tall / 2)
    expect(Math.abs(saved - drawnHeight(doc, at) * HU_PER_PX)).toBeLessThan(HU_PER_PX)
  })

  it('saves the table at the height it is drawn after a smaller line spacing', () => {
    const { doc, at } = filled()
    const tall = savedTableHeight(doc)
    for (let index = 0; index < LINES; index++) {
      doc.applyParaFormatInCell(
        ...at,
        CELL,
        index,
        JSON.stringify({ lineSpacing: 60, lineSpacingType: 'Percent' }),
      )
    }
    const saved = savedTableHeight(doc)
    expect(saved).toBeLessThan(tall)
    expect(Math.abs(saved - drawnHeight(doc, at) * HU_PER_PX)).toBeLessThan(HU_PER_PX)
  })

  it('opens the saved file as it was edited', () => {
    const { doc, at } = filled()
    for (let index = 0; index < LINES; index++) {
      doc.applyCharFormatInCell(
        ...at,
        CELL,
        index,
        0,
        line(index).length,
        JSON.stringify({ fontSize: 500 }),
      )
    }
    const reopened = new HwpDocument(doc.exportHwpx())
    expect(reopened.pageCount()).toBe(doc.pageCount())
    expect(savedTableHeight(reopened)).toBe(savedTableHeight(doc))
  })

  it('keeps the format edit out of other tables', () => {
    const { doc, at } = filled()
    const other = JSON.parse(
      doc.createTableEx(
        JSON.stringify({
          sectionIdx: 0,
          paraIdx: 4,
          charOffset: 0,
          rowCount: 3,
          colCount: 2,
          treatAsChar: true,
        }),
      ),
    )
    expect(other).toMatchObject({ ok: true })
    const before = JSON.parse(doc.getTableBBox(0, other.paraIdx, other.controlIdx)).height
    doc.applyCharFormatInCell(...at, CELL, 0, 0, line(0).length, JSON.stringify({ fontSize: 500 }))
    expect(JSON.parse(doc.getTableBBox(0, other.paraIdx, other.controlIdx)).height).toBe(before)
  })
})
