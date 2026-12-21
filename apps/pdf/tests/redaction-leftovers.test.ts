import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFRawStream, StandardFonts, decodePDFRawStream } from 'pdf-lib'
import { redactPdf } from '../src/main/redaction'

const WORDS = ['ALPHA', 'BRAVO', 'CHARLIE', 'PUBLIC'] as const

async function source(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([300, 250])
    WORDS.forEach((word, i) => page.drawText(word, { x: 20, y: 200 - i * 50, size: 18, font }))
  }
  return doc.save({ useObjectStreams: false })
}

const area = (pageIndex: number, line: number) => ({
  pageIndex,
  rect: [10, 190 - line * 50, 200, 225 - line * 50] as [number, number, number, number],
})

/** Words in ANY stream of the file, reached by the document or not. */
async function wordsInFile(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes)
  const found = new Set<string>()
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue
    let text: string
    try {
      text = Buffer.from(decodePDFRawStream(object).decode()).toString('latin1').toUpperCase()
    } catch {
      continue
    }
    for (const word of WORDS) {
      const hex = Buffer.from(word).toString('hex').toUpperCase()
      if (text.includes(word) || text.includes(hex)) found.add(word)
    }
  }
  return [...found].sort()
}

describe('redactPdf leaves no earlier copy of the page behind', () => {
  it('erases several areas of one page from every stream in the file', async () => {
    const input = await source(1)
    expect(await wordsInFile(input)).toEqual([...WORDS].sort())
    const out = await redactPdf(input, [area(0, 0), area(0, 1), area(0, 2)])
    expect(await wordsInFile(out)).toEqual(['PUBLIC'])
  })

  it('holds when the areas of two pages come interleaved', async () => {
    const out = await redactPdf(await source(2), [
      area(0, 0),
      area(1, 0),
      area(0, 1),
      area(1, 1),
      area(0, 2),
      area(1, 2),
    ])
    expect(await wordsInFile(out)).toEqual(['PUBLIC'])
  })
})
