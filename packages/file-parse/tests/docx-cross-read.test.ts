import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REDACT_NS } from '@genoffice/agent-core/redact-range'
import { docxToText } from '../src/docx'
import { parseFileToText } from '../src/parse'

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const SECRET = 'withheld-customer-number'
const VISIBLE = '<w:r><w:t xml:space="preserve">Call </w:t></w:r>'
const MARK = '<go:redact w:label="client &amp; phone"/>'
const HIDDEN = `<w:r><w:rPr>${MARK}</w:rPr><w:t>${SECRET}</w:t></w:r>`

function story(tag: string, body: string): string {
  return `<w:${tag} xmlns:w="${WORD_NS}" xmlns:go="${REDACT_NS}">${body}</w:${tag}>`
}

function document(runs: string): string {
  return story('document', `<w:body><w:p>${runs}</w:p></w:body>`)
}

async function docx(xml: string, parts: Record<string, string> = {}): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file('word/document.xml', xml)
  for (const [name, value] of Object.entries(parts)) zip.file(name, value)
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

describe('DOCX redaction when read as another file', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('projects marked body runs and discards everything inside them', async () => {
    const draw =
      `<w:drawing xmlns:wp="urn:drawing"><wp:docPr descr="${SECRET}"/>` +
      `<w:p><w:r><w:t>${SECRET}</w:t></w:r></w:p></w:drawing>`
    const bytes = await docx(document(VISIBLE + HIDDEN.replace('</w:r>', `${draw}</w:r>`) + HIDDEN))
    expect(await docxToText(bytes)).toBe('Call {{client & phone}}')
  })

  it('projects notes, headers, footers and comments', async () => {
    const paragraphs = `<w:p>${VISIBLE}${HIDDEN}</w:p>`
    const rels = ['header:hdr', 'footer:ftr', 'comments:comments'].map((pair) => {
      const [type, tag] = pair.split(':')
      return `<Relationship Id="${tag}" Type="${REL_NS}/${type}" Target="${tag}.xml"/>`
    })
    const text = await docxToText(
      await docx(document(VISIBLE), {
        'word/_rels/document.xml.rels': `<Relationships>${rels.join('')}</Relationships>`,
        'word/footnotes.xml': story('footnotes', `<w:footnote>${paragraphs}</w:footnote>`),
        'word/endnotes.xml': story('endnotes', `<w:endnote>${paragraphs}</w:endnote>`),
        'word/hdr.xml': story('hdr', paragraphs),
        'word/ftr.xml': story('ftr', paragraphs),
        'word/comments.xml': story('comments', `<w:comment>${paragraphs}</w:comment>`),
      }),
    )
    for (const title of ['Footnotes', 'Endnotes', 'Header', 'Footer', 'Comments']) {
      expect(text).toContain(`## ${title}\nCall {{client & phone}}`)
    }
    expect(text).not.toContain(SECRET)
  })

  it.each([
    ['outside run properties', HIDDEN.replace(`<w:rPr>${MARK}</w:rPr>`, MARK)],
    ['unclosed', HIDDEN.replace('/>', '>')],
    ['unknown prefix', HIDDEN.replace('go:redact', 'other:redact')],
  ])('fails closed on %s', async (_name, run) => {
    const bytes = await docx(document(run))
    await expect(docxToText(bytes)).rejects.toThrow(/^Redaction marks/)
  })

  it('uses the default placeholder for a recognised mark without a label', async () => {
    const bytes = await docx(document(HIDDEN.replace(MARK, '<go:redact/>')))
    expect(await docxToText(bytes)).toBe('{{private}}')
  })

  it('fails closed on a mark in a style that could apply to multiple runs', async () => {
    const styles = story('styles', `<w:style><w:rPr>${MARK}</w:rPr></w:style>`)
    const bytes = await docx(document(VISIBLE), { 'word/styles.xml': styles })
    await expect(docxToText(bytes)).rejects.toThrow(/^Redaction marks/)
  })

  it.each(['docx', 'doc'])('uses a safe TS extraction for ZIP .%s', async (ext) => {
    vi.stubEnv('GENOFFICE_PARSE_SIDECAR', '0')
    const dir = mkdtempSync(join(tmpdir(), 'docx-cross-read-'))
    try {
      const path = join(dir, `marked.${ext}`)
      writeFileSync(path, await docx(document(VISIBLE + HIDDEN)))
      expect(await parseFileToText(path)).toMatchObject({
        ok: true,
        kind: 'text',
        text: 'Call {{client & phone}}',
      })
      writeFileSync(path, await docx(document(HIDDEN.replace(`<w:rPr>${MARK}</w:rPr>`, MARK))))
      expect(await parseFileToText(path)).toEqual({
        ok: false,
        kind: 'text',
        error: expect.stringMatching(/^Redaction marks/),
      })
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})
