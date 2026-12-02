import { describe, expect, it, vi } from 'vitest'
import { savedCopiesAgree } from '../studio-plugin/save-readback.mjs'

interface Copy {
  pages: number
  text: string
  sections?: number
}

/** A document whose .hwp and .hwpx open as the given copies (null: the copy does not open). */
function documentWith(hwp: Copy | null, hwpx: Copy | null, text = 'text') {
  const free = vi.fn()
  class Opened {
    copy: Copy
    constructor(bytes: string) {
      const copy = bytes === 'hwp' ? hwp : hwpx
      if (!copy) throw new Error('cannot open')
      this.copy = copy
    }
    pageCount = () => this.copy.pages
    getSectionCount = () => this.copy.sections ?? 1
    getTextFileUnicode = () => this.copy.text
    free = free
  }
  const doc = {
    exportHwp: () => 'hwp',
    exportHwpx: () => 'hwpx',
    getSectionCount: () => 1,
    getTextFileUnicode: () => text,
  }
  return { doc, Opened, free }
}

const agree = (made: ReturnType<typeof documentWith>) =>
  savedCopiesAgree(made.doc, made.Opened as never)

describe('savedCopiesAgree', () => {
  it('holds when both written copies open with the same pages and the document text', () => {
    const made = documentWith({ pages: 2, text: 'text' }, { pages: 2, text: 'text' })
    expect(agree(made)).toBe(true)
    expect(made.free).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['pages differ', { pages: 2, text: 'text' }, { pages: 3, text: 'text' }],
    ['the .hwp lost text', { pages: 2, text: 'te' }, { pages: 2, text: 'text' }],
    ['the .hwpx lost text', { pages: 2, text: 'text' }, { pages: 2, text: 'te' }],
    ['both lost the same text', { pages: 2, text: 'te' }, { pages: 2, text: 'te' }],
    ['no pages opened', { pages: 0, text: 'text' }, { pages: 0, text: 'text' }],
    [
      'the .hwpx lost a section',
      { pages: 2, text: 'text' },
      { pages: 2, text: 'text', sections: 2 },
    ],
    [
      'the .hwp lost a section',
      { pages: 2, text: 'text', sections: 2 },
      { pages: 2, text: 'text' },
    ],
    ['the .hwp does not open', null, { pages: 2, text: 'text' }],
    ['the .hwpx does not open', { pages: 2, text: 'text' }, null],
  ])('does not hold when %s', (_name, hwp, hwpx) => {
    expect(agree(documentWith(hwp, hwpx))).toBe(false)
  })
})
