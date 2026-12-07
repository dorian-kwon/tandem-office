import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import init, { HwpDocument } from '@rhwp/core'

const require = createRequire(import.meta.url)
const CORE = dirname(require.resolve('@rhwp/core'))

beforeAll(async () => {
  await init({ module_or_path: readFileSync(join(CORE, 'rhwp_bg.wasm')) })
})

interface MetricBatch {
  revision: number
  requests: Array<{ key: string; cluster: string; font: string }>
}

function buildMultiParagraphWithTable(): HwpDocument {
  const doc = HwpDocument.createEmpty()
  doc.createBlankDocument()
  doc.insertText(0, 0, 0, 'Title paragraph for typing latency parity 😀')
  for (let i = 1; i <= 25; i += 1) {
    doc.splitParagraph(0, i - 1, doc.getParagraphLength(0, i - 1))
    doc.insertText(0, i, 0, `Paragraph ${i}: Korean and English text sample 가나다라마바사 12345`)
  }
  doc.splitParagraph(0, 25, doc.getParagraphLength(0, 25))
  doc.pasteHtml(
    0,
    26,
    0,
    '<table><tr><td>Cell A</td><td>Cell B</td></tr><tr><td>Cell C</td><td>Cell D</td></tr></table>',
  )
  return doc
}

describe('rhwp typing perf patches (0081, 0082) parity and cache correctness', () => {
  it('returns identical canvas metric requests across body edits, table edits, splits, and style changes', () => {
    // Both comparisons start from the font aliases produced by the HWPX reader.
    const seed = buildMultiParagraphWithTable()
    const doc = new HwpDocument(seed.exportHwpx())
    seed.free()
    const first = JSON.parse(doc.collectCanvasMetricRequests(1, 0)) as MetricBatch
    expect(first.revision).toBe(1)
    expect(first.requests.map(({ cluster }) => cluster)).toContain('😀')

    // Edit body paragraph with Hangul and symbols, then collect again (hits cache for untouched paras).
    const p2Len = doc.getParagraphLength(0, 2)
    doc.insertText(0, 2, p2Len, ' 추가 입력 한글 테스트 ₩ ★ 🎨')
    const afterBodyEdit = JSON.parse(doc.collectCanvasMetricRequests(1, 0)) as MetricBatch

    // Compare against a fresh document opened from exported bytes (cold uncached collection).
    const exportedAfterBody = doc.exportHwpx()
    const freshBody = new HwpDocument(exportedAfterBody)
    const freshAfterBody = JSON.parse(freshBody.collectCanvasMetricRequests(1, 0)) as MetricBatch
    expect(afterBodyEdit.requests.map(({ cluster }) => cluster)).toContain('🎨')
    expect(afterBodyEdit.requests).toEqual(freshAfterBody.requests)

    // Edit table cell text and collect again.
    const cellPath = JSON.stringify([{ controlIndex: 0, cellIndex: 1, cellParaIndex: 0 }])
    doc.insertTextInCellByPath(0, 26, cellPath, 0, '셀 편집 🎵 ')
    const afterTableEdit = JSON.parse(doc.collectCanvasMetricRequests(1, 0)) as MetricBatch
    const freshTable = new HwpDocument(doc.exportHwpx())
    const freshAfterTable = JSON.parse(freshTable.collectCanvasMetricRequests(1, 0)) as MetricBatch
    expect(afterTableEdit.requests.map(({ cluster }) => cluster)).toContain('🎵')
    expect(afterTableEdit.requests).toEqual(freshAfterTable.requests)

    // Split a paragraph in the middle (shifts subsequent indices) and verify parity.
    doc.splitParagraph(0, 5, 10)
    const afterSplit = JSON.parse(doc.collectCanvasMetricRequests(1, 0)) as MetricBatch
    const freshSplit = new HwpDocument(doc.exportHwpx())
    const freshAfterSplit = JSON.parse(freshSplit.collectCanvasMetricRequests(1, 0)) as MetricBatch
    expect(afterSplit.requests).toEqual(freshAfterSplit.requests)

    doc.applyCharFormat(0, 0, 0, doc.getParagraphLength(0, 0), JSON.stringify({ bold: true }))
    const afterStyle = JSON.parse(doc.collectCanvasMetricRequests(1, 0)) as MetricBatch
    const freshStyle = new HwpDocument(doc.exportHwpx())
    const freshAfterStyle = JSON.parse(freshStyle.collectCanvasMetricRequests(1, 0)) as MetricBatch
    expect(afterStyle.requests.find(({ cluster }) => cluster === '😀')?.font).toContain('bold')
    expect(afterStyle.requests).toEqual(freshAfterStyle.requests)

    // Changing font generation resets the session cleanly and keeps exact requests.
    const afterFontGen = JSON.parse(doc.collectCanvasMetricRequests(1, 1)) as MetricBatch
    expect(afterFontGen.requests).toEqual(freshAfterStyle.requests)

    freshBody.free()
    freshTable.free()
    freshSplit.free()
    freshStyle.free()
    doc.free()
  })

  it('keeps saved .hwp and .hwpx bytes identical regardless of metric request caching', () => {
    const docUncached = buildMultiParagraphWithTable()
    const docCached = buildMultiParagraphWithTable()

    // Warm metric request cache on docCached before and between edits.
    docCached.collectCanvasMetricRequests(1, 0)

    const applyEdits = (doc: HwpDocument, warmCache: boolean) => {
      for (const ch of ['가', '나', '다', 'A', 'B']) {
        const len = doc.getParagraphLength(0, 2)
        doc.insertText(0, 2, len, ch)
        if (warmCache) doc.collectCanvasMetricRequests(1, 0)
      }
      const cellPath = JSON.stringify([{ controlIndex: 0, cellIndex: 0, cellParaIndex: 0 }])
      for (const ch of ['표', '셀', '1']) {
        doc.insertTextInCellByPath(0, 26, cellPath, 0, ch)
        if (warmCache) doc.collectCanvasMetricRequests(1, 0)
      }
    }

    applyEdits(docUncached, false)
    applyEdits(docCached, true)

    const hwpUncached = docUncached.exportHwp()
    const hwpCached = docCached.exportHwp()
    expect(Buffer.compare(Buffer.from(hwpCached), Buffer.from(hwpUncached))).toBe(0)

    const hwpxUncached = docUncached.exportHwpx()
    const hwpxCached = docCached.exportHwpx()
    expect(Buffer.compare(Buffer.from(hwpxCached), Buffer.from(hwpxUncached))).toBe(0)

    // Round-trip verify edited text survives in both exported formats.
    const reopenedHwp = new HwpDocument(hwpCached)
    const reopenedHwpx = new HwpDocument(hwpxCached)
    expect(reopenedHwp.getTextFileText()).toContain('가나다AB')
    expect(reopenedHwpx.getTextFileText()).toContain('가나다AB')
    expect(reopenedHwp.getTextFileText()).toContain('1셀표')
    expect(reopenedHwpx.getTextFileText()).toContain('1셀표')

    reopenedHwp.free()
    reopenedHwpx.free()
    docUncached.free()
    docCached.free()
  })
})
