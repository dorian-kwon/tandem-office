/**
 * The editor's own 한 수준 증가/감소 (toolbar, menu) and the style keys beside the style
 * names, against the real engine: the level comes from what the document says of the
 * paragraph (its own level, its style's level, the level mapping), not from a style name.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { JSDOM } from 'jsdom'
import { beforeAll, describe, expect, it } from 'vitest'
import init, { HwpDocument } from '@rhwp/core'
import {
  STYLE_KEYS,
  changeHeadLevel,
  installStyleKeyHints,
  styleKeyLabel,
} from '../studio-plugin/hancom-keys.mjs'
import { MAX_NUMBER_LEVEL, planHeadLevelChange } from '../studio-plugin/outline.mjs'

const require = createRequire(import.meta.url)

beforeAll(async () => {
  const wasm = join(dirname(require.resolve('@rhwp/core')), 'rhwp_bg.wasm')
  await init({ module_or_path: readFileSync(wasm) })
})

interface StyleEntry {
  id: number
  name: string
}

type Target =
  | { kind: 'body'; sec: number; para: number }
  | {
      kind: 'cell'
      sec: number
      parentPara: number
      controlIdx: number
      cellIdx: number
      cellParaIdx: number
    }

function makeDoc(lines: string[]): HwpDocument {
  const doc = HwpDocument.createEmpty()
  doc.createBlankDocument()
  lines.forEach((line, index) => {
    if (index > 0) doc.insertParagraph(0, index)
    if (line) doc.insertText(0, index, 0, line)
  })
  return doc
}

const styleId = (doc: HwpDocument, name: string): number => {
  const found = (JSON.parse(doc.getStyleList()) as StyleEntry[]).find((s) => s.name === name)
  if (!found) throw new Error(`no style ${name}`)
  return found.id
}

const newStyle = (doc: HwpDocument, name: string, outlineLevel?: number): number => {
  const id = doc.createStyle(JSON.stringify({ name, englishName: name, type: 0, nextStyleId: 0 }))
  if (outlineLevel !== undefined) {
    doc.updateStyleShapes(
      id,
      '{}',
      JSON.stringify({ headType: 'Outline', paraLevel: outlineLevel - 1 }),
    )
  }
  return id
}

/** The studio's bridge over the engine, as far as the level keys use it. */
function bridgeOf(doc: HwpDocument) {
  const parse = (json: string) => JSON.parse(json) as never
  return {
    getStyleList: () => parse(doc.getStyleList()),
    getStyleDetail: (id: number) => parse(doc.getStyleDetail(id)),
    getParaPropertiesAt: (s: number, p: number) => parse(doc.getParaPropertiesAt(s, p)),
    getStyleAt: (s: number, p: number) => parse(doc.getStyleAt(s, p)),
    applyStyle: (s: number, p: number, id: number) => parse(doc.applyStyle(s, p, id)),
    applyParaFormat: (s: number, p: number, json: string) => doc.applyParaFormat(s, p, json),
    getCellParaPropertiesAt: (s: number, pp: number, ci: number, c: number, cp: number) =>
      parse(doc.getCellParaPropertiesAt(s, pp, ci, c, cp)),
    getCellStyleAt: (s: number, pp: number, ci: number, c: number, cp: number) =>
      parse(doc.getCellStyleAt(s, pp, ci, c, cp)),
    applyCellStyle: (s: number, pp: number, ci: number, c: number, cp: number, id: number) =>
      parse(doc.applyCellStyle(s, pp, ci, c, cp, id)),
    applyParaFormatInCell: (
      s: number,
      pp: number,
      ci: number,
      c: number,
      cp: number,
      json: string,
    ) => doc.applyParaFormatInCell(s, pp, ci, c, cp, json),
  }
}

/** The editor around the bridge: the caret's or selection's paragraphs, and one undo step. */
function servicesOf(doc: HwpDocument, targets: Target[]) {
  const wasm = bridgeOf(doc)
  const operations: string[] = []
  const handler = {
    getParaFormatTargetsAtCursor: () => targets,
    getCursorPosition: () => ({ sectionIndex: 0, paragraphIndex: 0, charOffset: 0 }),
    executeOperation: (desc: { operationType: string; operation: (w: typeof wasm) => unknown }) => {
      operations.push(desc.operationType)
      desc.operation(wasm)
    },
  }
  return { services: { wasm, getInputHandler: () => handler }, operations }
}

const body = (para: number): Target => ({ kind: 'body', sec: 0, para })
const head = (doc: HwpDocument, para: number) =>
  JSON.parse(doc.getParaPropertiesAt(0, para)) as { headType: string; paraLevel: number }
const styleName = (doc: HwpDocument, para: number) =>
  (JSON.parse(doc.getStyleAt(0, para)) as StyleEntry).name

describe('한 수준 증가/감소 on what the document says of the paragraph', () => {
  it('moves 개요 N to 개요 N±1 as one undo step', () => {
    const doc = makeDoc(['장 제목'])
    doc.applyStyle(0, 0, styleId(doc, '개요 1'))
    const { services, operations } = servicesOf(doc, [body(0)])

    expect(changeHeadLevel(services, 1)).toBe(true)
    expect(styleName(doc, 0)).toBe('개요 2')
    expect(head(doc, 0)).toMatchObject({ headType: 'Outline', paraLevel: 1 })
    expect(operations).toEqual(['changeHeadLevel'])

    expect(changeHeadLevel(services, -1)).toBe(true)
    expect(styleName(doc, 0)).toBe('개요 1')
  })

  it('moves an outline paragraph whose style is not named 개요 N', () => {
    const doc = makeDoc(['바탕글에 건 개요', '문서의 제목 스타일'])
    doc.applyParaFormat(0, 0, JSON.stringify({ headType: 'Outline', paraLevel: 0 }))
    doc.applyStyle(0, 1, newStyle(doc, '큰제목', 1))
    newStyle(doc, '중제목', 2)

    expect(changeHeadLevel(servicesOf(doc, [body(0)]).services, 1)).toBe(true)
    expect(head(doc, 0)).toMatchObject({ headType: 'Outline', paraLevel: 1 })
    expect(styleName(doc, 0)).toBe('바탕글')

    expect(changeHeadLevel(servicesOf(doc, [body(1)]).services, 1)).toBe(true)
    expect(styleName(doc, 1)).toBe('중제목')
    expect(head(doc, 1)).toMatchObject({ headType: 'Outline', paraLevel: 1 })
  })

  it('moves a level set on the paragraph, which the style alone would not', () => {
    const doc = makeDoc(['개요 1인데 2수준'])
    doc.applyStyle(0, 0, styleId(doc, '개요 1'))
    doc.applyParaFormat(0, 0, JSON.stringify({ paraLevel: 1 }))

    expect(changeHeadLevel(servicesOf(doc, [body(0)]).services, 1)).toBe(true)
    expect(head(doc, 0)).toMatchObject({ headType: 'Outline', paraLevel: 2 })
    expect(styleName(doc, 0)).toBe('개요 1')
  })

  it('moves each paragraph of a selection by one from its own level', () => {
    const doc = makeDoc(['하나', '둘'])
    doc.applyStyle(0, 0, styleId(doc, '개요 1'))
    doc.applyStyle(0, 1, styleId(doc, '개요 3'))
    const { services, operations } = servicesOf(doc, [body(0), body(1)])

    expect(changeHeadLevel(services, 1)).toBe(true)
    expect([styleName(doc, 0), styleName(doc, 1)]).toEqual(['개요 2', '개요 4'])
    expect(operations).toHaveLength(1)
  })

  it('moves a numbered paragraph by its number level and stops at the ends', () => {
    const doc = makeDoc(['번호 문단'])
    doc.applyParaFormat(
      0,
      0,
      JSON.stringify({
        headType: 'Number',
        numberingId: doc.ensureDefaultNumbering(),
        paraLevel: 0,
      }),
    )
    const { services } = servicesOf(doc, [body(0)])

    expect(changeHeadLevel(services, -1)).toBe(false)
    expect(changeHeadLevel(services, 1)).toBe(true)
    expect(head(doc, 0)).toMatchObject({ headType: 'Number', paraLevel: 1 })
    expect(
      planHeadLevelChange({
        head: { headType: 'Number', paraLevel: MAX_NUMBER_LEVEL - 1 },
        style: null,
        styles: [],
        headOfStyle: () => null,
        delta: 1,
      }),
    ).toMatchObject({ ok: false, reason: 'level_out_of_range' })
  })

  it('moves a paragraph of a mapped style to the style mapped to the next level', () => {
    const doc = makeDoc(['수준 연결로 제목인 문단'])
    doc.applyStyle(0, 0, newStyle(doc, '제목 1'))
    newStyle(doc, '제목 2')
    const { services } = servicesOf(doc, [body(0)])

    expect(changeHeadLevel(services, 1)).toBe(true)
    expect(styleName(doc, 0)).toBe('제목 2')
    // the document has no level 3 style: nothing to move to
    expect(changeHeadLevel(services, 1)).toBe(false)
    expect(styleName(doc, 0)).toBe('제목 2')
  })

  it('leaves a plain paragraph alone', () => {
    const doc = makeDoc(['본문'])
    const { services, operations } = servicesOf(doc, [body(0)])
    expect(changeHeadLevel(services, 1)).toBe(false)
    expect(operations).toEqual([])
    expect(styleName(doc, 0)).toBe('바탕글')
  })

  it('moves an outline paragraph in a table cell', () => {
    const doc = makeDoc([''])
    const made = JSON.parse(doc.createTable(0, 0, 0, 1, 1)) as {
      paraIdx: number
      controlIdx: number
    }
    const at = [0, made.paraIdx, made.controlIdx, 0, 0] as const
    doc.insertTextInCell(...at, 0, '칸 안의 개요')
    doc.applyCellStyle(...at, styleId(doc, '개요 1'))
    const cell: Target = {
      kind: 'cell',
      sec: 0,
      parentPara: made.paraIdx,
      controlIdx: made.controlIdx,
      cellIdx: 0,
      cellParaIdx: 0,
    }

    expect(changeHeadLevel(servicesOf(doc, [cell]).services, 1)).toBe(true)
    expect((JSON.parse(doc.getCellStyleAt(...at)) as StyleEntry).name).toBe('개요 2')
    expect(JSON.parse(doc.getCellParaPropertiesAt(...at))).toMatchObject({
      headType: 'Outline',
      paraLevel: 1,
    })
  })
})

describe("a style's key beside its name", () => {
  it('names Ctrl+1..0 for the first ten styles and nothing past them', () => {
    expect(STYLE_KEYS).toBe(10)
    expect([0, 1, 8, 9, 10, -1].map(styleKeyLabel)).toEqual([
      'Ctrl+1',
      'Ctrl+2',
      'Ctrl+9',
      'Ctrl+0',
      '',
      '',
    ])
  })

  it('labels the toolbar list while it is in use and leaves the names as they are', () => {
    const { document } = new JSDOM(
      `<select id="style-name">${Array.from(
        { length: 12 },
        (_, i) => `<option value="${i}">스타일 ${i}</option>`,
      ).join('')}</select>`,
    ).window
    const select = document.querySelector('select') as HTMLSelectElement
    const event = (type: string) => select.dispatchEvent(new document.defaultView!.Event(type))
    const labels = () => Array.from(select.options, (option) => option.getAttribute('label'))
    const names = () => Array.from(select.options, (option) => option.textContent)

    installStyleKeyHints(document)
    installStyleKeyHints(document) // a second activation adds nothing
    expect(labels().every((label) => label === null)).toBe(true)

    event('pointerdown')
    expect(labels().slice(0, 2)).toEqual(['스타일 0 Ctrl+1', '스타일 1 Ctrl+2'])
    expect(labels()[9]).toBe('스타일 9 Ctrl+0')
    expect(labels().slice(10)).toEqual([null, null])
    // the plugin matches the list against the document by the option's text
    expect(names()[0]).toBe('스타일 0')

    event('change')
    expect(labels().every((label) => label === null)).toBe(true)
    event('focus')
    expect(labels()[0]).toBe('스타일 0 Ctrl+1')
    event('blur')
    expect(labels().every((label) => label === null)).toBe(true)
  })
})
