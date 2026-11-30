import type { PrintToPDFOptions, WebContents } from 'electron'
import type { PDFRawStream as RawStream } from 'pdf-lib'
import {
  MAX_PDF_BOLD_MARKS,
  PDF_BOLD_ATTRIBUTE,
  PDF_BOLD_ENABLED,
  PDF_BOLD_FAMILIES,
  rgbChannels,
  type PdfBoldMark,
} from '../shared/pdf-bold'

const STROKE_EM = 0.0285
const NUMBER = '-?(?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)'
const RGB = new RegExp(`(${NUMBER}) (${NUMBER}) (${NUMBER}) (RG|rg)\\b`, 'g')
const FONT = new RegExp(`^(/[A-Za-z0-9]+) (${NUMBER}) Tf$`)
const GLYPHS = '<[0-9a-fA-F]+>'
const TEXT = new RegExp(
  `^(?:(?:${NUMBER} ){6}Tm|${NUMBER} ${NUMBER} Td(?: ${GLYPHS} Tj)?|${GLYPHS} Tj|\\[(?:${GLYPHS}|${NUMBER}| )+\\] TJ)$`,
)

function markerFor(match: RegExpMatchArray): number {
  const [r, g, b] = match.slice(1, 4).map((n) => Math.round(Number(n) * 255))
  if ([r, g, b].some((n) => n < 0 || n > 255)) return -1
  return r * 65536 + g * 256 + b
}

function rgbOperands(ink: number): string {
  return rgbChannels(ink)
    .map((n) => (n / 255).toFixed(8))
    .join(' ')
}

/** Chromium emits one graphics-state or text instruction per line (with paired
 *  colors and glyph moves on one line). Reject unfamiliar marked paint rather
 *  than publishing a PDF with a temporary ink color or stroking other content. */
export function strokeMarkedPdfContent(
  content: string,
  marks: ReadonlyMap<number, PdfBoldMark>,
  isTrueTypeFace: (name: string, family: PdfBoldMark['family']) => boolean,
): string | null {
  const lines = content.split('\n')
  const parts: string[] = []
  const graphicsStack: Array<PdfBoldMark | undefined> = []
  let active: PdfBoldMark | undefined
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const colors = [...line.matchAll(RGB)]
    if (colors.length) {
      const fill = colors.find((m) => m[4] === 'rg')
      const mark = fill && marks.get(markerFor(fill))
      const marked = colors.some((m) => marks.has(markerFor(m)))
      if (marked) {
        if (
          !mark ||
          colors.map((m) => m[0]).join(' ') !== line ||
          colors.some((m) => markerFor(m) !== mark.marker)
        )
          return null
        parts.push(
          line.replace(RGB, (_, _r, _g, _b, op: string) => `${rgbOperands(mark.ink)} ${op}`),
        )
        changed = true
      } else parts.push(line)
      if (fill) active = mark
    } else if (line === 'q') {
      graphicsStack.push(active)
      parts.push(line)
    } else if (line === 'Q') {
      active = graphicsStack.pop()
      parts.push(line)
    } else if (active && line === 'BT') {
      const font = FONT.exec(lines[i + 1] ?? '')
      const size = Number(font?.[2])
      if (!font || size <= 0 || !isTrueTypeFace(font[1], active.family)) return null
      const end = lines.indexOf('ET', i + 2)
      if (end === -1 || lines.slice(i + 2, end).some((text) => !TEXT.test(text))) return null
      const w = (size * STROKE_EM).toFixed(6)
      parts.push(
        'q',
        `${rgbOperands(active.ink)} RG`,
        `${w} w`,
        '0 j',
        'BT',
        '2 Tr',
        lines.slice(i + 1, end + 1).join('\n'),
        'Q',
      )
      i = end
    } else {
      if (active && line && !/^(?:\/[A-Za-z0-9]+ gs|.* (?:cm|BDC|BMC)|EMC)$/.test(line)) return null
      parts.push(line)
    }
  }
  return changed ? parts.join('\n') : content
}

function readMarks(raw: unknown): Map<number, PdfBoldMark> {
  const marks = new Map<number, PdfBoldMark>()
  if (!Array.isArray(raw) || raw.length > MAX_PDF_BOLD_MARKS) return marks
  for (const value of raw as PdfBoldMark[]) {
    if (
      !value ||
      ![value.marker, value.ink].every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffffff) ||
      value.ink === value.marker ||
      !PDF_BOLD_FAMILIES.includes(value.family) ||
      marks.has(value.marker)
    )
      return new Map()
    marks.set(value.marker, value)
  }
  return marks
}

async function strokePrintedPdf(
  bytes: Buffer,
  marks: ReadonlyMap<number, PdfBoldMark>,
): Promise<Buffer | null> {
  const { PDFDocument, PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } =
    await import('pdf-lib')
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false })
  const decode = (stream: RawStream) =>
    Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1')
  const key = PDFName.of
  const contentsKey = key('Contents')
  const hasMark = (content: string) =>
    [...content.matchAll(RGB)].some((m) => marks.has(markerFor(m)))
  // A CSS effect can send text into a form. This pass only rewrites page text.
  for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
    if (
      obj instanceof PDFRawStream &&
      obj.dict.get(key('Subtype')) === key('Form') &&
      hasMark(decode(obj))
    )
      return null
  }
  let changed = false
  for (const page of pdf.getPages()) {
    const ref = page.node.get(contentsKey)
    const stream = page.node.Contents()
    if (stream instanceof PDFArray) {
      for (let i = 0; i < stream.size(); i++) {
        const child = stream.lookup(i)
        if (!(child instanceof PDFRawStream) || hasMark(decode(child))) return null
      }
      continue
    }
    if (!(stream instanceof PDFRawStream)) continue
    const content = decode(stream)
    const fonts = page.node.Resources()?.lookupMaybe(key('Font'), PDFDict)
    const patched = strokeMarkedPdfContent(content, marks, (name, family) => {
      const font = fonts?.lookupMaybe(key(name.slice(1)), PDFDict)
      const descendant = font
        ?.lookupMaybe(key('DescendantFonts'), PDFArray)
        ?.lookupMaybe(0, PDFDict)
      const descriptor = descendant?.lookupMaybe(key('FontDescriptor'), PDFDict)
      const base = font
        ?.lookupMaybe(key('BaseFont'), PDFName)
        ?.decodeText()
        .replace(/^[A-Z]{6}\+/, '')
      return (
        base === family &&
        font?.has(key('ToUnicode')) === true &&
        descendant?.get(key('Subtype')) === key('CIDFontType2') &&
        descriptor?.has(key('FontFile2')) === true
      )
    })
    if (patched === null) return null
    if (patched === content) continue
    const output = pdf.context.flateStream(Buffer.from(patched, 'latin1'))
    if (ref instanceof PDFRef) pdf.context.assign(ref, output)
    else page.node.set(contentsKey, output)
    changed = true
  }
  return changed ? Buffer.from(await pdf.save({ updateFieldAppearances: false })) : bytes
}

export async function printDocsPdf(
  sender: WebContents,
  options: PrintToPDFOptions,
  rawMarks?: unknown,
): Promise<Buffer> {
  const marks = readMarks(rawMarks)
  if (!marks.size) return sender.printToPDF(options)

  const rules = [...marks.values()].map(
    ({ marker }) =>
      `.pv-page [${PDF_BOLD_ATTRIBUTE}="${marker}"]{font-weight:400!important;-webkit-text-fill-color:rgb(${rgbChannels(marker).join(',')})!important}`,
  )
  let css: string | undefined
  try {
    css = await sender.insertCSS(`:root{${PDF_BOLD_ENABLED}:1}@media print{${rules.join('')}}`, {
      cssOrigin: 'user',
    })
    const printed = await sender.printToPDF(options)
    const stroked = await strokePrintedPdf(printed, marks)
    if (stroked) return stroked
  } catch {
    // The ordinary Chromium export is still available if a marked pass fails.
  } finally {
    if (css !== undefined) await sender.removeInsertedCSS(css)
  }
  return sender.printToPDF(options)
}
