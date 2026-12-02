/**
 * The cell being typed in when a save's reopen replaces the workbook: committed
 * into the journal that is carried, or — when that fails — opened again on the
 * reopened workbook with its text, so its commit converts it as typing does.
 */
import { describe, expect, it, vi } from 'vitest'

import {
  commitOrTakeOpenCell,
  createReopenedCell,
  reopenCell,
  type CellEditorHost,
  type OpenCell,
} from '../src/renderer/open-cell'

const cell = (text: string): OpenCell => ({ sheetId: 'sheet-1', row: 1, column: 0, text })

describe('commitOrTakeOpenCell', () => {
  it('leaves a committed cell to the commit', async () => {
    expect(await commitOrTakeOpenCell({ commit: async () => true, read: () => cell('12%') })).toBe(
      null,
    )
  })

  it.each([
    ['is refused', async (): Promise<boolean> => false],
    ['throws', async (): Promise<boolean> => Promise.reject(new Error('no'))],
  ])('takes the cell as the editor holds it after the commit %s', async (_how, commit) => {
    let text = '12'
    const kept = await commitOrTakeOpenCell({
      commit: async () => {
        // typed while the commit ran
        text = '12%'
        return commit()
      },
      read: () => cell(text),
    })
    expect(kept).toEqual(cell('12%'))
  })

  it('falls back to the text before the commit when the failure closed the editor', async () => {
    let open = true
    const kept = await commitOrTakeOpenCell({
      commit: async () => {
        open = false
        return false
      },
      read: () => (open ? cell("'00123") : null),
    })
    expect(kept).toEqual(cell("'00123"))
  })
})

describe('reopenCell', () => {
  function host(sheet: boolean, starts = true) {
    const calls: string[] = []
    const fake: CellEditorHost = {
      workbook: () => ({
        getSheetBySheetId: (id) =>
          sheet ? { getRange: (row, column) => `${id}!${row}:${column}` } : null,
        setActiveSheet: () => calls.push('sheet'),
        setActiveRange: (range) => calls.push(`range ${String(range)}`),
        startEditing: () => {
          calls.push('edit')
          return starts
        },
      }),
      replaceText: vi.fn((text: string) => {
        calls.push(`text ${text}`)
        return true
      }),
    }
    return { fake, calls }
  }

  it('opens the editor on the same cell with the text as it was, unconverted', () => {
    const { fake, calls } = host(true)
    for (const text of ['12%', '00123', "'00123", '2026-12-02']) {
      calls.length = 0
      expect(reopenCell(fake, cell(text))).toBe(true)
      expect(calls).toEqual(['sheet', 'range sheet-1!1:0', 'edit', `text ${text}`])
    }
  })

  it('says so when the sheet is gone or the editor does not open', () => {
    expect(reopenCell(host(false).fake, cell('x'))).toBe(false)
    expect(reopenCell(host(true, false).fake, cell('x'))).toBe(false)
  })
})

describe('createReopenedCell', () => {
  it('waits through a second save before the first one showed, and counts as unsaved', () => {
    const waiting = createReopenedCell()
    waiting.keep(cell('12%'))
    expect(waiting.pending()).toBe(true)
    // the first reopen's workbook is replaced by the second save's before it showed
    expect(waiting.loading(true)).toBe(false)
    expect(waiting.take(false)).toBeNull()
    expect(waiting.pending()).toBe(true)
    // the second one shows
    expect(waiting.take(true)).toEqual(cell('12%'))
    expect(waiting.pending()).toBe(false)
  })

  it('is dropped, and says so, when another workbook is opened', () => {
    const waiting = createReopenedCell()
    waiting.keep(cell('x'))
    expect(waiting.loading(false)).toBe(true)
    expect(waiting.pending()).toBe(false)
    expect(waiting.loading(false)).toBe(false)
  })
})
