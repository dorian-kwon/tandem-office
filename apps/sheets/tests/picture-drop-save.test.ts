// @vitest-environment jsdom
/**
 * A picture dropped on the grid is read and measured before it is inserted: the
 * whole drop is one edit a save waits for, and a drop during a save is refused.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createEditJournal } from '../src/renderer/edit-journal'
import { t } from '../src/renderer/i18n/locale'
import { createSaveHold } from '../src/renderer/save-hold'
import { handleInsertPictureFile, type VisualActionContext } from '../src/renderer/visual-actions'

const RealImage = globalThis.Image
beforeEach(() => {
  // jsdom loads no images: decode on the next turn, like a browser
  class DecodingImage {
    naturalWidth = 64
    naturalHeight = 32
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    set src(_value: string) {
      setTimeout(() => this.onload?.(), 5)
    }
  }
  ;(globalThis as unknown as { Image: unknown }).Image = DecodingImage
})
afterEach(() => {
  ;(globalThis as unknown as { Image: unknown }).Image = RealImage
})

function setup() {
  const state = { editJournal: createEditJournal(), file: { visuals: [] } }
  const sheets: Record<string, { getSheetId: () => string }> = {
    'sheet-1': { getSheetId: () => 'sheet-1' },
    'sheet-2': { getSheetId: () => 'sheet-2' },
  }
  const view = { active: 'sheet-1', row: 0 }
  const workbook = {
    getId: () => 'file-a',
    getActiveSheet: () => sheets[view.active],
    getSheetBySheetId: (id: string) => sheets[id] ?? null,
    getActiveRange: () => ({ getRow: () => view.row, getColumn: () => 0 }),
  }
  const services = {
    pushUndoRedo: () => {},
    registerCommand: () => ({ dispose() {} }),
    getRenderById: () => null,
  }
  const runtime = {
    univerAPI: { getActiveWorkbook: () => workbook },
    univer: { __getInjector: () => ({ get: () => services }) },
  }
  const hold = createSaveHold({
    commitOpenCell: async () => true,
    document: () => state,
    replacedMessage: () => 'another workbook',
  })
  const refused: string[] = []
  const messages: string[] = []
  const ctx = {
    univerRef: { current: runtime },
    lazyWorkbookRef: { current: state },
    setMessage: (message: string) => messages.push(message),
    setPendingEdits: () => {},
    refreshLazyVisuals: () => {},
    visualDisposablesRef: { current: [] },
    visualInstallTimerRef: { current: null },
    chartEditRef: { current: () => {} },
    chartVectorRef: { current: async () => ({}) },
    shapeEditRef: { current: () => {} },
    runEdit: (edit: () => Promise<void>) => {
      if (hold.held()) {
        refused.push('refused')
        return Promise.resolve()
      }
      return hold.run(edit)
    },
  } as unknown as VisualActionContext
  const file = new File([new Uint8Array([137, 80, 78, 71])], 'dot.png', { type: 'image/png' })
  return { state, hold, ctx, file, refused, messages, sheets, view }
}

const decoded = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 20))

describe('a picture dropped around a save', () => {
  it('a save started during the drop waits until the picture is in', async () => {
    const { state, hold, ctx, file } = setup()
    handleInsertPictureFile(ctx, file, { row: 2, column: 1 })
    const release = await hold.hold()
    expect(state.editJournal.visualAdds).toHaveLength(1)
    expect(state.editJournal.visualAdds[0]?.anchor.fromRow).toBe(2)
    release!()
  })

  it('a drop during a save is refused and nothing lands in the journal', async () => {
    const { state, hold, ctx, file, refused } = setup()
    const release = (await hold.hold())!
    handleInsertPictureFile(ctx, file)
    await decoded()
    expect(refused).toEqual(['refused'])
    expect(state.editJournal.visualAdds).toHaveLength(0)
    release()
  })

  it('a picture is not inserted into a workbook opened during the drop', async () => {
    const { state, ctx, file } = setup()
    handleInsertPictureFile(ctx, file)
    const other = { ...state, editJournal: createEditJournal() }
    ctx.lazyWorkbookRef.current = other as never
    await decoded()
    expect(state.editJournal.visualAdds).toHaveLength(0)
    expect(other.editJournal.visualAdds).toHaveLength(0)
  })

  it('lands on the sheet and cell it was dropped on, whatever is active when it is read', async () => {
    const { state, ctx, file, view } = setup()
    view.row = 4
    handleInsertPictureFile(ctx, file)
    view.active = 'sheet-2'
    view.row = 9
    await decoded()
    expect(state.editJournal.visualAdds).toHaveLength(1)
    expect(state.editJournal.visualAdds[0]).toMatchObject({
      sheetId: 'sheet-1',
      anchor: { fromRow: 4, fromColumn: 0 },
    })
  })

  it('is refused with a notice when its sheet was deleted while it was read', async () => {
    const { state, ctx, file, sheets, messages } = setup()
    handleInsertPictureFile(ctx, file)
    delete sheets['sheet-1']
    await decoded()
    expect(state.editJournal.visualAdds).toHaveLength(0)
    expect(messages.at(-1)).toBe(t('appPictureSheetGone'))
  })
})
