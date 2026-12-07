import { DatabaseSync } from 'node:sqlite'
import { basename, dirname, extname } from 'node:path'
import { MAX_BODY_CHARS } from './limits'
import { isFileVersionOnDisk, statOrNull, type ScannedFile } from './scan'
import { buildSnippet, containsAny, excerpt, type SnippetPart } from './snippet'
import {
  parseQuery,
  termChars,
  termExpr,
  toIndexText,
  toMatchExpression,
  tokenExprs,
  tokenize,
  type QueryTerm,
} from './tokenize'

/** bump when tokenize() changes shape; the index is rebuilt from scratch */
const TOKENIZER_VERSION = 2
/**
 * bump when extraction changes what may enter a body; the index is rebuilt from
 * scratch. 1: text a file withholds from a model is indexed as its {{label}}
 * marker. An index with no stamp predates that and may hold the withheld words,
 * which search excerpts would quote. 2: pptx comments join the extracted body.
 * 3: Word marks, workbook hiding names and Hangul hiding memos are honoured too.
 */
const EXTRACT_VERSION = 3

/**
 * `cloud`: indexed by name only because the file is not on this PC and lies in
 * a project folder (spec 5.8); a later scan looks again and extracts the body
 * once the file is local.
 */
export type IndexStatus = 'ok' | 'name-only' | 'error' | 'cloud'

export interface IndexedFile {
  path: string
  mtimeMs: number
  sizeBytes: number
  status: IndexStatus
}

export interface SearchHit {
  path: string
  name: string
  ext: string
  mtimeMs: number
  sizeBytes: number
  /** excerpt around the first content match; null when only the name/path matched */
  snippet: SnippetPart[] | null
  /** the folded query fragments this file matched, for highlighting name and folder */
  needles: string[]
  /** body text around the first hit, only when `excerptChars` was requested */
  excerpt?: string
}

export interface SearchOptions {
  /** restrict to these lowercased extensions */
  exts?: readonly string[]
  offset?: number
  limit?: number
  /** attach this many characters of body around the first hit to each result */
  excerptChars?: number
  /**
   * keep only the files whose path passes; applied before ranking and paging, so
   * files elsewhere cannot fill the page first and `total` counts the kept ones
   */
  within?: (path: string) => boolean
}

export interface SearchResult {
  hits: SearchHit[]
  total: number
}

/** a term with no phrase hit still matches a file covering more than this share of its characters */
const RELAXED_MIN_COVERAGE = 0.5
const RELAXED_MIN_TOKENS = 3

interface Row {
  id: number
  path: string
  name: string
  ext: string
  mtime_ms: number
  size_bytes: number
}

/** how one file fares against the whole query */
interface Candidate {
  exact: number
  relaxed: number
  /** summed character coverage of relaxed term hits */
  cover: number
  /** summed BM25 over exact term hits (lower is better) */
  score: number
  needles: Set<string>
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  ext TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  body TEXT
);
`

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS file_fts USING fts5(
  name, path, body, name_u, path_u, body_u,
  content='', contentless_delete=1,
  tokenize='unicode61 remove_diacritics 2'
);
`

/**
 * SQLite FTS5 index over file names, folders and extracted text. FTS5 only sees
 * pre-tokenized shadow text (see tokenize.ts); the raw body stays in `files`
 * for snippets. Contentless FTS keeps the shadow text out of the database.
 */
export class FileIndexStore {
  private readonly db: DatabaseSync

  constructor(
    readonly dbPath: string,
    options: { readOnly?: boolean } = {},
  ) {
    this.db = new DatabaseSync(dbPath, options)
    if (options.readOnly) return
    try {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('BEGIN IMMEDIATE')
      this.db.exec(SCHEMA)
      if (
        this.meta('tokenizer') !== String(TOKENIZER_VERSION) ||
        this.meta('extract') !== String(EXTRACT_VERSION)
      ) {
        this.db.exec('DROP TABLE IF EXISTS file_fts; DELETE FROM files;')
        this.setMeta('tokenizer', String(TOKENIZER_VERSION))
        this.setMeta('extract', String(EXTRACT_VERSION))
      }
      this.db.exec(FTS_SCHEMA)
      this.db.exec('COMMIT')
    } catch (error) {
      // Closing rolls back any unfinished migration before a later open retries.
      this.db.close()
      throw error
    }
  }

  private meta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      { value: string } | undefined
    return row?.value ?? null
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value)
  }

  listAll(): Map<string, IndexedFile> {
    const rows = this.db
      .prepare('SELECT path, mtime_ms, size_bytes, status FROM files')
      .all() as Array<{ path: string; mtime_ms: number; size_bytes: number; status: IndexStatus }>
    const out = new Map<string, IndexedFile>()
    for (const r of rows)
      out.set(r.path, {
        path: r.path,
        mtimeMs: r.mtime_ms,
        sizeBytes: r.size_bytes,
        status: r.status,
      })
    return out
  }

  count(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM files').get() as { n: number }).n
  }

  /** insert or replace one file; `text` null indexes the name and folder only */
  upsert(
    meta: { path: string; mtimeMs: number; sizeBytes: number },
    text: string | null,
    status: IndexStatus,
    bodyTokens?: { readonly bi: string; readonly uni: string },
  ): void {
    const name = basename(meta.path)
    const ext = extname(meta.path).slice(1).toLowerCase()
    const body = text ? text.slice(0, MAX_BODY_CHARS) : null
    const nameTok = tokenize(name)
    const pathTok = tokenize(dirname(meta.path))
    const fallback = body && !bodyTokens ? tokenize(body) : null
    const bodyBi = bodyTokens?.bi ?? (fallback ? toIndexText(fallback.bi) : '')
    const bodyUni = bodyTokens?.uni ?? (fallback ? toIndexText(fallback.uni) : '')
    this.db.exec('BEGIN')
    try {
      const existing = this.db.prepare('SELECT id FROM files WHERE path = ?').get(meta.path) as
        { id: number } | undefined
      if (existing) {
        this.db.prepare('DELETE FROM file_fts WHERE rowid = ?').run(existing.id)
        this.db.prepare('DELETE FROM files WHERE id = ?').run(existing.id)
      }
      const inserted = this.db
        .prepare(
          'INSERT INTO files(path, name, ext, mtime_ms, size_bytes, status, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(meta.path, name, ext, meta.mtimeMs, meta.sizeBytes, status, body)
      this.db
        .prepare(
          'INSERT INTO file_fts(rowid, name, path, body, name_u, path_u, body_u) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          inserted.lastInsertRowid,
          toIndexText(nameTok.bi),
          toIndexText(pathTok.bi),
          bodyBi,
          toIndexText(nameTok.uni),
          toIndexText(pathTok.uni),
          bodyUni,
        )
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /** A lost acknowledgement can follow a successful commit. Preserve that row. */
  recordInterruptedExtraction(file: ScannedFile): void {
    const committed = this.db
      .prepare(
        "SELECT 1 FROM files WHERE path = ? AND mtime_ms = ? AND size_bytes = ? AND status != 'cloud'",
      )
      .get(file.path, file.mtimeMs, file.sizeBytes)
    if (!committed) this.upsert(file, null, 'error')
  }

  remove(paths: readonly string[]): void {
    if (paths.length === 0) return
    const select = this.db.prepare('SELECT id FROM files WHERE path = ?')
    const delFts = this.db.prepare('DELETE FROM file_fts WHERE rowid = ?')
    const delFile = this.db.prepare('DELETE FROM files WHERE id = ?')
    this.db.exec('BEGIN')
    try {
      for (const p of paths) {
        const row = select.get(p) as { id: number } | undefined
        if (!row) continue
        delFts.run(row.id)
        delFile.run(row.id)
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * Each term is judged on its own: a phrase hit, or failing that a file
   * holding most of the term's tokens. Files matching every term come first;
   * when none does, any term will do. Within that, a name starting with the
   * query, then name/folder hits, then more exact terms, then BM25 and recency.
   */
  search(input: string, opts: SearchOptions = {}): SearchResult {
    // Match rowids, metadata and excerpts must come from one WAL snapshot.
    // The writer can otherwise replace a row between these SELECTs.
    this.db.exec('BEGIN')
    try {
      return this.searchSnapshot(input, opts)
    } finally {
      this.db.exec('END')
    }
  }

  private searchSnapshot(input: string, opts: SearchOptions): SearchResult {
    const parsed = parseQuery(input)
    if (parsed.include.length === 0) return { hits: [], total: 0 }
    const candidates = new Map<number, Candidate>()
    const get = (id: number): Candidate => {
      let c = candidates.get(id)
      if (!c) {
        c = { exact: 0, relaxed: 0, cover: 0, score: 0, needles: new Set() }
        candidates.set(id, c)
      }
      return c
    }
    for (const term of parsed.include) {
      const exactIds = new Set<number>()
      for (const r of this.matchScored(termExpr(term))) {
        exactIds.add(r.rowid)
        const c = get(r.rowid)
        c.exact++
        c.score += r.score
        c.needles.add(term.text)
      }
      for (const [id, m] of this.relaxedMatches(term)) {
        if (exactIds.has(id)) continue
        const c = get(id)
        c.relaxed++
        c.cover += m.cover
        for (const t of m.tokens) c.needles.add(t)
      }
    }
    if (parsed.exclude.length) {
      const expr = toMatchExpression({ include: parsed.exclude, exclude: [] }, 'OR')
      if (expr) for (const id of this.matchIds(expr)) candidates.delete(id)
    }
    if (candidates.size === 0) return { hits: [], total: 0 }
    const wanted = parsed.include.length
    // the type filter applies before choosing all-term over any-term, so a pill never hides the fallback
    const fetched = this.fetchRows([...candidates.keys()], opts.exts)
    const within = opts.within
    const allRows = within ? fetched.filter((r) => within(r.path)) : fetched
    const fullRows = allRows.filter((r) => {
      const c = candidates.get(r.id)!
      return c.exact + c.relaxed === wanted
    })
    const rows = fullRows.length ? fullRows : allRows
    const first = parsed.include[0]!.text
    const rank = new Map<number, [number, number, number, number, number, number, number]>()
    for (const r of rows) {
      const c = candidates.get(r.id)!
      const needles = [...c.needles]
      const meta = containsAny(r.name, needles) || containsAny(dirname(r.path), needles)
      rank.set(r.id, [
        r.name.toLowerCase().startsWith(first) ? 0 : 1,
        -(c.exact + c.relaxed),
        meta ? 0 : 1,
        -c.exact,
        -c.cover,
        c.score,
        -r.mtime_ms,
      ])
    }
    rows.sort((a, b) => {
      const ra = rank.get(a.id)!
      const rb = rank.get(b.id)!
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! - rb[i]!
      return 0
    })
    const limit =
      opts.limit != null && Number.isFinite(opts.limit)
        ? Math.max(0, Math.min(200, opts.limit))
        : 50
    const offset =
      opts.offset != null && Number.isFinite(opts.offset) ? Math.max(0, opts.offset) : 0
    const page = rows.slice(offset, offset + limit)
    const bodies = this.fetchBodies(page.map((r) => r.id))
    const hits = page.map((r) => {
      const needles = [...candidates.get(r.id)!.needles]
      const body = bodies.get(r.id)
      return {
        path: r.path,
        name: r.name,
        ext: r.ext,
        mtimeMs: r.mtime_ms,
        sizeBytes: r.size_bytes,
        snippet: body ? buildSnippet(body, needles) : null,
        needles,
        ...(opts.excerptChars && body
          ? { excerpt: excerpt(body, needles, opts.excerptChars) }
          : {}),
      }
    })
    return { hits, total: rows.length }
  }

  /** Excerpts for outbound reranking. Check the metadata from the same row as the body. */
  excerptsFor(
    paths: readonly string[],
    q: string,
    chars: number,
  ): Array<ScannedFile & { name: string; excerpt: string }> {
    if (paths.length === 0) return []
    const parsed = parseQuery(q)
    const needles = parsed.include.flatMap((t) => [t.text, ...t.tokens.bi])
    const rows = this.db
      .prepare(
        `SELECT path, name, body, mtime_ms AS mtimeMs, size_bytes AS sizeBytes FROM files WHERE path IN (${paths.map(() => '?').join(',')})`,
      )
      .all(...paths) as unknown as Array<ScannedFile & { name: string; body: string | null }>
    const byPath = new Map(rows.map((r) => [r.path, r]))
    const out: Array<ScannedFile & { name: string; excerpt: string }> = []
    for (const p of paths) {
      const r = byPath.get(p)
      if (r && isFileVersionOnDisk(r))
        out.push({
          path: r.path,
          name: r.name,
          mtimeMs: r.mtimeMs,
          sizeBytes: r.sizeBytes,
          excerpt: r.body ? excerpt(r.body, needles, chars) : '',
        })
    }
    return out
  }

  /**
   * The paths whose indexed body is the file as it is on disk now: same mtime
   * and size, the test a scan uses to decide what to re-read. A file saved since
   * its last scan is still indexed as it was before the save, withheld spans it
   * has gained included, so a caller that sends excerpts out of the machine
   * asks this first. Unknown and vanished files are left out too.
   */
  pathsIndexedAsOnDisk(paths: readonly string[]): string[] {
    const indexed = new Map<string, { mtime_ms: number; size_bytes: number }>()
    for (let i = 0; i < paths.length; i += 500) {
      const chunk = paths.slice(i, i + 500)
      const rows = this.db
        .prepare(
          `SELECT path, mtime_ms, size_bytes FROM files WHERE path IN (${chunk.map(() => '?').join(',')})`,
        )
        .all(...chunk) as unknown as Array<{ path: string; mtime_ms: number; size_bytes: number }>
      for (const r of rows) indexed.set(r.path, r)
    }
    return paths.filter((path) => {
      const row = indexed.get(path)
      const now = row ? statOrNull(path) : null
      return !!row && !!now && now.mtimeMs === row.mtime_ms && now.sizeBytes === row.size_bytes
    })
  }

  private matchScored(expr: string): Array<{ rowid: number; score: number }> {
    return this.db
      .prepare(
        'SELECT rowid, bm25(file_fts, 10.0, 5.0, 1.0, 10.0, 5.0, 1.0) AS score FROM file_fts WHERE file_fts MATCH ?',
      )
      .all(expr) as unknown as Array<{ rowid: number; score: number }>
  }

  private matchIds(expr: string): number[] {
    return (
      this.db
        .prepare('SELECT rowid FROM file_fts WHERE file_fts MATCH ?')
        .all(expr) as unknown as Array<{
        rowid: number
      }>
    ).map((r) => r.rowid)
  }

  /** files covering more than half of the term's characters, with the tokens they hold */
  private relaxedMatches(term: QueryTerm): Map<number, { tokens: string[]; cover: number }> {
    const tokens = tokenExprs(term)
    const out = new Map<number, { tokens: string[]; at: Set<number> }>()
    if (tokens.length < RELAXED_MIN_TOKENS) return new Map()
    for (const t of tokens) {
      for (const id of this.matchIds(t.expr)) {
        let m = out.get(id)
        if (!m) out.set(id, (m = { tokens: [], at: new Set() }))
        m.tokens.push(t.text)
        for (const i of t.at) m.at.add(i)
      }
    }
    const total = termChars(term)
    const kept = new Map<number, { tokens: string[]; cover: number }>()
    for (const [id, m] of out) {
      const cover = m.at.size / total
      if (cover > RELAXED_MIN_COVERAGE) kept.set(id, { tokens: m.tokens, cover })
    }
    return kept
  }

  private fetchRows(ids: readonly number[], exts?: readonly string[]): Row[] {
    const lower = exts?.map((e) => e.toLowerCase()) ?? []
    const extClause = lower.length ? ` AND ext IN (${lower.map(() => '?').join(',')})` : ''
    const rows: Row[] = []
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      rows.push(
        ...(this.db
          .prepare(
            `SELECT id, path, name, ext, mtime_ms, size_bytes FROM files WHERE id IN (${chunk.map(() => '?').join(',')})${extClause}`,
          )
          .all(...chunk, ...lower) as unknown as Row[]),
      )
    }
    return rows
  }

  private fetchBodies(ids: readonly number[]): Map<number, string> {
    const out = new Map<number, string>()
    if (ids.length === 0) return out
    const rows = this.db
      .prepare(`SELECT id, body FROM files WHERE id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids) as unknown as Array<{ id: number; body: string | null }>
    for (const r of rows) if (r.body) out.set(r.id, r.body)
    return out
  }

  close(): void {
    this.db.close()
  }
}
