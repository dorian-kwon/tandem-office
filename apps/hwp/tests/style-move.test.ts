/**
 * 한 줄 위로/아래로 in the style dialog, against the real engine (vendor/rhwp-core patch
 * 0063): a style changes its place in the list and nothing else. Paragraphs, next styles
 * and a saved file keep pointing at the same styles.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import init, { HwpDocument } from '@rhwp/core'
import { moveStyleInList, styleKeyLabel } from '../studio-plugin/hancom-keys.mjs'

const require = createRequire(import.meta.url)

beforeAll(async () => {
  const wasm = join(dirname(require.resolve('@rhwp/core')), 'rhwp_bg.wasm')
  await init({ module_or_path: readFileSync(wasm) })
})

interface StyleEntry {
  id: number
  name: string
  nextStyleId: number
}

function makeDoc(lines: string[]): HwpDocument {
  const doc = HwpDocument.createEmpty()
  doc.createBlankDocument()
  lines.forEach((line, index) => {
    if (index > 0) doc.insertParagraph(0, index)
    doc.insertText(0, index, 0, line)
  })
  return doc
}

const styles = (doc: HwpDocument) => JSON.parse(doc.getStyleList()) as StyleEntry[]
const names = (doc: HwpDocument) => styles(doc).map((style) => style.name)
const idOf = (doc: HwpDocument, name: string) => names(doc).indexOf(name)
const styleAt = (doc: HwpDocument, para: number) =>
  (JSON.parse(doc.getStyleAt(0, para)) as StyleEntry).name
const shapeAt = (doc: HwpDocument, para: number) => {
  const props = JSON.parse(doc.getParaPropertiesAt(0, para)) as Record<string, unknown>
  return [props.headType, props.paraLevel, props.marginLeft, props.alignment]
}

/** The studio around the engine: its bridge, and an edit as one entry of the undo history. */
function studioOf(doc: HwpDocument) {
  const wasm = {
    getStyleList: () => styles(doc),
    moveStyle: (from: number, to: number) => doc.moveStyle(from, to),
    saveSnapshot: () => doc.saveSnapshot(),
    restoreSnapshot: (id: number) => doc.restoreSnapshot(id),
    discardSnapshot: (id: number) => doc.discardSnapshot(id),
  }
  type Command = {
    type: string
    execute: (bridge: typeof wasm) => unknown
    undo: (bridge: typeof wasm) => unknown
  }
  const operations: string[] = []
  const history: Command[] = []
  const redoStack: Command[] = []
  const handler = {
    getPosition: () => ({ sectionIndex: 0, paragraphIndex: 0, charOffset: 0 }),
    executeOperation: ({ command }: { kind: 'command'; command: Command }) => {
      command.execute(wasm)
      history.push(command)
      operations.push(command.type)
    },
  }
  const undo = () => {
    const command = history.pop()!
    command.undo(wasm)
    redoStack.push(command)
  }
  const redo = () => {
    const command = redoStack.pop()!
    command.execute(wasm)
    history.push(command)
  }
  return { wasm, services: { getInputHandler: () => handler }, operations, undo, redo }
}

describe('moving a style in the style list', () => {
  it('moves the style one place and leaves every paragraph on its style', () => {
    const doc = makeDoc(['개요 3인 문단', '개요 2인 문단', '바탕글'])
    doc.applyStyle(0, 0, idOf(doc, '개요 3'))
    doc.applyStyle(0, 1, idOf(doc, '개요 2'))
    const before = names(doc)
    const shapes = [shapeAt(doc, 0), shapeAt(doc, 1), shapeAt(doc, 2)]
    const { wasm, services, operations } = studioOf(doc)

    // 개요 3 sits on Ctrl+5; one step up is 개요 2's place, Ctrl+4
    const from = idOf(doc, '개요 3')
    expect(styleKeyLabel(from)).toBe('Ctrl+5')
    const moved = moveStyleInList(wasm, services, undefined, from, -1)
    expect(moved).toBe(from - 1)
    expect(operations).toEqual(['moveStyle'])

    const after = names(doc)
    expect(after[from - 1]).toBe('개요 3')
    expect(after[from]).toBe('개요 2')
    expect([...after].sort()).toEqual([...before].sort())
    expect(styleKeyLabel(idOf(doc, '개요 3'))).toBe('Ctrl+4')
    expect(styleKeyLabel(idOf(doc, '개요 2'))).toBe('Ctrl+5')

    expect([styleAt(doc, 0), styleAt(doc, 1), styleAt(doc, 2)]).toEqual([
      '개요 3',
      '개요 2',
      '바탕글',
    ])
    expect([shapeAt(doc, 0), shapeAt(doc, 1), shapeAt(doc, 2)]).toEqual(shapes)

    // and back down again: the list is as it was
    expect(moveStyleInList(wasm, services, undefined, from - 1, 1)).toBe(from)
    expect(names(doc)).toEqual(before)
    expect(styleAt(doc, 0)).toBe('개요 3')
  })

  it.each(['before', 'after'])(
    'keeps the style in content copied %s the move on undo and redo',
    (when) => {
      const doc = makeDoc(['First', 'Second'])
      const from = idOf(doc, '개요 3')
      doc.applyStyle(0, 0, from)
      doc.applyStyle(0, 1, from)
      const { wasm, services, undo, redo } = studioOf(doc)
      const copy = () => doc.copySelection(0, 0, 0, 1, 'Second'.length)
      if (when === 'before') copy()
      expect(moveStyleInList(wasm, services, undefined, from, -1)).toBe(from - 1)
      if (when === 'after') copy()

      const pasteAtEnd = () => {
        const snapshot = doc.saveSnapshot()
        try {
          const para = doc.getParagraphCount(0)
          doc.insertParagraph(0, para)
          doc.pasteInternal(0, para, 0)
          return styleAt(doc, para + 1)
        } finally {
          doc.restoreSnapshot(snapshot)
          doc.discardSnapshot(snapshot)
        }
      }
      undo()
      expect(idOf(doc, '개요 3')).toBe(from)
      expect(pasteAtEnd()).toBe('개요 3')

      redo()
      expect(idOf(doc, '개요 3')).toBe(from - 1)
      expect(pasteAtEnd()).toBe('개요 3')
    },
  )

  it('restores the original HWP export on undo', () => {
    const fixture = new URL('./fixtures/memo-source.hwp', import.meta.url)
    const doc = new HwpDocument(readFileSync(fixture))
    const before = doc.exportHwp()
    const { wasm, services, undo, redo } = studioOf(doc)

    expect(moveStyleInList(wasm, services, undefined, 2, -1)).toBe(1)
    const moved = doc.exportHwp()
    expect(Buffer.from(moved).equals(before)).toBe(false)
    undo()
    expect(Buffer.from(doc.exportHwp()).equals(before)).toBe(true)
    redo()
    expect(Buffer.from(doc.exportHwp()).equals(moved)).toBe(true)
  })

  it('keeps each style pointing at the same next style', () => {
    const doc = makeDoc(['문단'])
    const nextOf = (name: string) => {
      const list = styles(doc)
      return list[list[idOf(doc, name)]!.nextStyleId]!.name
    }
    const pairs = () => names(doc).map((name) => [name, nextOf(name)])
    const before = pairs()
    const { wasm, services } = studioOf(doc)

    expect(moveStyleInList(wasm, services, undefined, idOf(doc, '개요 5'), -1)).not.toBeNull()
    expect(moveStyleInList(wasm, services, undefined, idOf(doc, '본문'), 1)).not.toBeNull()
    const byName = (list: string[][]) => Object.fromEntries(list)
    expect(byName(pairs())).toEqual(byName(before))
  })

  it('leaves the first style first and stops at the ends', () => {
    const doc = makeDoc(['문단'])
    const before = names(doc)
    const { wasm, services, operations } = studioOf(doc)

    expect(moveStyleInList(wasm, services, undefined, 0, 1)).toBeNull()
    expect(moveStyleInList(wasm, services, undefined, 1, -1)).toBeNull()
    expect(moveStyleInList(wasm, services, undefined, before.length - 1, 1)).toBeNull()
    expect(moveStyleInList(wasm, services, undefined, before.length, -1)).toBeNull()
    expect(moveStyleInList(wasm, services, undefined, 3, 0)).toBeNull()
    expect(operations).toEqual([])
    expect(names(doc)).toEqual(before)
    // the engine refuses the same moves on its own
    expect(doc.moveStyle(0, 2)).toBe(false)
    expect(doc.moveStyle(2, 0)).toBe(false)
    expect(doc.moveStyle(before.length, 1)).toBe(false)
  })

  it('tells the document changed when there is no editor to record the step', () => {
    const doc = makeDoc(['문단'])
    const { wasm } = studioOf(doc)
    const events: string[] = []
    const bus = { emit: (name: string) => events.push(name) }

    expect(moveStyleInList(wasm, undefined, bus, 2, 1)).toBe(3)
    expect(events).toEqual(['document-changed'])
  })

  it.each([
    ['HWP', (doc: HwpDocument) => doc.exportHwp()],
    ['HWPX', (doc: HwpDocument) => doc.exportHwpx()],
  ])('is what a saved %s file reads back', (_format, save) => {
    const doc = makeDoc(['개요 3인 문단', '개요 1인 문단'])
    doc.applyStyle(0, 0, idOf(doc, '개요 3'))
    doc.applyStyle(0, 1, idOf(doc, '개요 1'))
    expect(doc.moveStyle(idOf(doc, '개요 3'), 1)).toBe(true)
    const order = names(doc)
    const shapes = [shapeAt(doc, 0), shapeAt(doc, 1)]

    const reopened = new HwpDocument(save(doc))
    expect(names(reopened)).toEqual(order)
    expect(names(reopened)[1]).toBe('개요 3')
    expect([styleAt(reopened, 0), styleAt(reopened, 1)]).toEqual(['개요 3', '개요 1'])
    expect([shapeAt(reopened, 0), shapeAt(reopened, 1)]).toEqual(shapes)
  })
})
