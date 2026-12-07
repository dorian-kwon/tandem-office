import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import JSZip from 'jszip'
import { expect, it } from 'vitest'
import { REDACT_NS } from '@genoffice/agent-core/redact-range'
import { extractText } from '../src/main/file-index/extract'
import { FileIndexStore } from '../src/main/file-index/store'

const SECRET = '13800138000'
const LABEL = 'client phone'

async function wordDocument(): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file(
    'word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      `xmlns:go="${REDACT_NS}"><w:body><w:p><w:r><w:t>please call </w:t></w:r>` +
      `<w:r><w:rPr><go:redact w:label="${LABEL}"/></w:rPr><w:t>${SECRET}</w:t></w:r>` +
      '<w:r><w:t> to confirm the order</w:t></w:r></w:p></w:body></w:document>',
  )
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

it('discards DOCX bodies stored before DOCX redaction was applied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'indexed-docx-'))
  try {
    const dbPath = join(root, 'index.db')
    const path = join(root, 'marked.docx')
    writeFileSync(path, await wordDocument())
    const { mtimeMs, size } = statSync(path)
    const oldStore = new FileIndexStore(dbPath)
    try {
      oldStore.upsert({ path, mtimeMs, sizeBytes: size }, `please call ${SECRET} to confirm`, 'ok')
    } finally {
      oldStore.close()
    }
    const db = new DatabaseSync(dbPath)
    try {
      db.exec("UPDATE meta SET value = '2' WHERE key = 'extract'")
    } finally {
      db.close()
    }
    const store = new FileIndexStore(dbPath)
    try {
      expect(store.search(SECRET).total).toBe(0)
      expect(store.excerptsFor([path], 'confirm', 400)).toEqual([])
    } finally {
      store.close()
    }
    const rebuilt = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(rebuilt.prepare("SELECT value FROM meta WHERE key = 'extract'").get()).toMatchObject({
        value: '3',
      })
    } finally {
      rebuilt.close()
    }
    expect(await extractText(path)).toMatchObject({
      kind: 'text',
      text: `please call {{${LABEL}}} to confirm the order`,
    })
  } finally {
    rmSync(root, { recursive: true })
  }
})
