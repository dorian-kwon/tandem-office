import { describe, expect, it } from 'vitest'
import {
  addElement,
  createBlankPptx,
  openPptx,
  savePptx,
  type OpenedPptx,
} from '@genoffice/pptx-engine'
import { runTxn } from '../src/ops/executor'
import '../src/ops/index'

const stops = [
  { pos: 0.2, color: '#11223380' },
  { pos: 0.75, color: '#445566' },
  { pos: 1, color: '#AABBCC' },
]
const angle = 8100000

async function openWithGradient(scaled = true): Promise<OpenedPptx> {
  const opened = await openPptx(await createBlankPptx())
  const slide = opened.deck.slides[0]!
  addElement(slide, {
    kind: 'textbox',
    offset: { x: 914400, y: 914400, cx: 1828800, cy: 914400 },
    paragraphs: [
      {
        runs: [
          {
            text: 'Original gradient',
            rawXml:
              '<a:r><a:rPr sz="2200"><a:gradFill><a:gsLst>' +
              '<a:gs pos="20000"><a:srgbClr val="112233"><a:alpha val="50196"/></a:srgbClr></a:gs>' +
              '<a:gs pos="75000"><a:srgbClr val="445566"/></a:gs>' +
              '<a:gs pos="100000"><a:srgbClr val="AABBCC"/></a:gs>' +
              `</a:gsLst><a:lin ang="${angle}" scaled="${scaled ? 1 : 0}"/></a:gradFill>` +
              '<a:latin typeface="Pretendard"/></a:rPr><a:t>Original gradient</a:t></a:r>',
          },
        ],
      },
    ],
  })
  addElement(slide, {
    kind: 'textbox',
    offset: { x: 914400, y: 2400000, cx: 1828800, cy: 914400 },
    paragraphs: [{ runs: [{ text: 'Unchanged element' }] }],
  })
  return openPptx(await savePptx(opened))
}

function textRuns(opened: OpenedPptx) {
  const element = opened.deck.slides[0]!.elements[0]
  if (element?.type !== 'text') throw new Error('missing text box')
  return element.text!.paragraphs.flatMap(({ runs }) => runs)
}

async function setText(opened: OpenedPptx, paragraphs: unknown[]) {
  const slide = opened.deck.slides[0]!
  const otherXml = slide.elements[1]!.anchor.originalXml
  const result = runTxn(opened, {
    ops: [{ op: 'setText', target: { slide: 0, el: slide.elements[0]!.id }, paragraphs }],
  })
  expect(result.applied).toBe(true)
  const reopened = await openPptx(await savePptx(opened))
  expect(reopened.deck.slides[0]!.elements[1]!.anchor.originalXml).toBe(otherXml)
  return reopened
}

describe('setText with an imported native run gradient', () => {
  it.each([true, false])(
    'preserves gradient across a structural split (scaled %s)',
    async (scaled) => {
      const opened = await openWithGradient(scaled)
      const gradient = { stops, angle, ...(scaled ? { scaled: true } : {}) }
      expect(textRuns(opened)[0]?.gradient).toEqual(gradient)
      const updated = await setText(opened, [
        { srcPara: 0, runs: [{ text: 'First', srcRun: 0 }] },
        { srcPara: 0, runs: [{ text: 'Second', srcRun: 0 }] },
      ])
      const runs = textRuns(updated)
      expect(runs.map(({ text }) => text)).toEqual(['First', 'Second'])
      expect(runs.map((run) => run.gradient)).toEqual([gradient, gradient])
      expect(runs.map(({ fontFamily, fontSize }) => ({ fontFamily, fontSize }))).toEqual([
        { fontFamily: 'Pretendard', fontSize: 22 },
        { fontFamily: 'Pretendard', fontSize: 22 },
      ])
      const xml = updated.archive.readText(updated.deck.slides[0]!.path)!
      expect(xml.match(/<a:gradFill(?=[\s>])/g)).toHaveLength(2)
      expect(xml).toContain(`<a:lin ang="${angle}" scaled="${scaled ? 1 : 0}"/>`)
    },
  )

  it('uses an explicit solid recolor without flattening the other split run', async () => {
    const opened = await openWithGradient()
    const updated = await setText(opened, [
      {
        runs: [
          { text: 'Solid', srcRun: 0, color: '#126644' },
          { text: 'Gradient', srcRun: 0 },
        ],
      },
    ])
    const runs = textRuns(updated)
    expect(runs[0]).toMatchObject({ text: 'Solid', color: '#126644' })
    expect(runs[0]).not.toHaveProperty('gradient')
    expect(runs[1]).toMatchObject({ text: 'Gradient', gradient: { stops, angle, scaled: true } })
    const xml = updated.archive.readText(updated.deck.slides[0]!.path)!
    expect(xml.match(/<a:gradFill(?=[\s>])/g)).toHaveLength(1)
  })

  it('keeps the old gradient XML on an in-place change', async () => {
    const opened = await openWithGradient(false)
    const original = opened.archive.readText(opened.deck.slides[0]!.path)!
    const originalFill = original.match(/<a:gradFill>[^]*?<\/a:gradFill>/)![0]
    const updated = await setText(opened, [{ runs: [{ text: 'Updated', srcRun: 0 }] }])
    expect(updated.archive.readText(updated.deck.slides[0]!.path)).toContain(originalFill)
    expect(textRuns(updated)[0]).toMatchObject({ text: 'Updated', gradient: { stops, angle } })
  })

  it('writes exactly the same package parts when opened and saved without an edit', async () => {
    const opened = await openWithGradient()
    const unchanged = await openPptx(await savePptx(opened))
    expect(unchanged.archive.entries).toEqual(opened.archive.entries)
  })
})
