import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { printDocsPdf, strokeMarkedPdfContent } from '../src/main/pdf-bold'
import { preparePdfBold } from '../src/renderer/pdf-bold'
import { PDF_BOLD_ATTRIBUTE, PDF_BOLD_ENABLED, type PdfBoldMark } from '../src/shared/pdf-bold'

const mark: PdfBoldMark = { marker: 0x03070b, ink: 0x0000ff, family: 'Dotum' }
const marks = new Map([[mark.marker, mark]])
const markerInk = '.0118 .0275 .0431 RG .0118 .0275 .0431 rg'
const text = 'BT\n/F4 17.33 Tf\n1 0 0 -1 8 24 Tm\n<0362> Tj\nET'
const black = '0 0 0 RG 0 0 0 rg'
const patchedInk = '0.00000000 0.00000000 1.00000000'
const isDotum = (font: string, family: string) => font === '/F4' && family === 'Dotum'

describe('Word PDF native bold', () => {
  it('strokes the marked TrueType glyph once and preserves ordinary text', () => {
    const content = `${black}\nq\n${markerInk}\n/G3 gs\n${text}\nQ\n${text}`
    const patched = strokeMarkedPdfContent(content, marks, isDotum)
    expect(patched).toContain(`${patchedInk} RG ${patchedInk} rg`)
    expect(patched).toContain(`${patchedInk} RG\n0.493905 w\n0 j\nBT\n2 Tr\n/F4 17.33 Tf`)
    expect(patched?.match(/<0362> Tj/g)).toHaveLength(2)
    expect(patched?.match(/2 Tr/g)).toHaveLength(1)
    expect(patched?.endsWith(text)).toBe(true)
  })

  it('rejects marked ink outside text or with a different font', () => {
    expect(strokeMarkedPdfContent(`${markerInk}\n0 0 5 5 re\nf`, marks, isDotum)).toBeNull()
    expect(strokeMarkedPdfContent(`${markerInk}\n${text}`, marks, () => false)).toBeNull()
    expect(strokeMarkedPdfContent(`${black}\n${text}`, marks, isDotum)).toBe(`${black}\n${text}`)
  })

  it('removes temporary print CSS before retrying if PDF rewriting fails', async () => {
    const calls: string[] = []
    const original = Buffer.from('ordinary PDF')
    const sender = {
      insertCSS: vi.fn(async () => {
        calls.push('mark')
        return 'key'
      }),
      removeInsertedCSS: vi.fn(async () => {
        calls.push('unmark')
      }),
      printToPDF: vi.fn(async () => {
        calls.push('print')
        return calls.length === 2 ? Buffer.from('unsupported marked PDF') : original
      }),
    } as unknown as WebContents
    expect(await printDocsPdf(sender, {}, [mark])).toBe(original)
    expect(calls).toEqual(['mark', 'print', 'unmark', 'print'])
  })
})

describe('marking the Word PDF snapshot', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
    document.documentElement.style.removeProperty(PDF_BOLD_ENABLED)
  })

  it('marks only installed regular-only legacy faces and restores the preview', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    const installed = ['Dotum', 'DotumChe', 'DotumChe Bold', 'BatangChe']
    vi.stubGlobal(
      'FontFace',
      class {
        constructor(
          _name: string,
          private sources: string,
        ) {}
        async load() {
          if (!installed.some((name) => this.sources.includes(`local('${name}')`)))
            throw new Error('missing')
          return this
        }
      },
    )
    const page = document.createElement('div')
    page.className = 'pv-page'
    document.body.append(page)
    page.innerHTML = `
      <strong style='font:700 13pt "GenOffice Grid Strut", "\ub3cb\uc6c0", serif;color:rgb(17,34,51)'>A</strong>
      <strong style='font:700 13pt DotumChe;color:rgb(17,34,51)'>B</strong>
      <strong style='font:700 13pt BatangChe;color:rgb(17,34,51)'>C</strong>
      <span style='font:400 13pt Dotum;color:rgb(17,34,51)'>D</span>`
    const ready = await preparePdfBold(
      [page],
      [{ family: 'BatangChe', bold: true, italic: false, data: new Uint8Array() }],
    )
    expect(ready?.marks).toMatchObject([{ family: 'Dotum', ink: 0x112233 }])
    const live = page.cloneNode(true) as HTMLElement
    page.replaceWith(live)
    expect(live.querySelectorAll(`[${PDF_BOLD_ATTRIBUTE}]`)).toHaveLength(0)
    window.dispatchEvent(new Event('beforeprint'))
    expect(live.querySelectorAll(`[${PDF_BOLD_ATTRIBUTE}]`)).toHaveLength(0)
    document.documentElement.style.setProperty(PDF_BOLD_ENABLED, '1')
    window.dispatchEvent(new Event('beforeprint'))
    expect(live.querySelectorAll(`[${PDF_BOLD_ATTRIBUTE}]`)).toHaveLength(1)
    window.dispatchEvent(new Event('afterprint'))
    expect(live.querySelectorAll(`[${PDF_BOLD_ATTRIBUTE}]`)).toHaveLength(0)
    window.dispatchEvent(new Event('beforeprint'))
    ready?.restore()
    expect(live.querySelectorAll(`[${PDF_BOLD_ATTRIBUTE}]`)).toHaveLength(0)
  })
})
