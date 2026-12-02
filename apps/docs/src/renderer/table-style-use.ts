import { useMemo, useSyncExternalStore } from 'react'

/**
 * Which table styles the documents of this window have drawn. docStyleCss emits
 * every table style the file defines (a Word or python-docx template carries a
 * hundred), and all those rules end in `td`: each one is tried against every cell,
 * and a hundred unused styles were four fifths of the style time of a long table
 * document, again for every page of the preview and every print job. Only the
 * rules of styles some table carries are put in the page.
 */
let used: ReadonlySet<string> = new Set()
const listeners = new Set<() => void>()
let notifying = false

/** The table node renders with this style: its rules are in the page before the next paint. */
export function noteTableStyle(styleId: string): void {
  if (used.has(styleId)) return
  used = new Set(used).add(styleId)
  if (notifying) return
  notifying = true
  queueMicrotask(() => {
    notifying = false
    for (const listener of listeners) listener()
  })
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const TABLE_STYLE = /\[data-tbl-style="((?:[^"\\]|\\.)*)"\]/

/** docStyleCss (one rule per line, one table style per rule) without the unused table styles. */
export function withoutUnusedTableStyles(css: string, styleIds: ReadonlySet<string>): string {
  if (!css.includes('[data-tbl-style=')) return css
  const escaped = new Set([...styleIds].map((id) => CSS.escape(id)))
  return css
    .split('\n')
    .filter((line) => {
      const id = TABLE_STYLE.exec(line)?.[1]
      return id === undefined || escaped.has(id)
    })
    .join('\n')
}

export function useDrawnDocCss(css: string): string {
  const styleIds = useSyncExternalStore(subscribe, () => used)
  return useMemo(() => withoutUnusedTableStyles(css, styleIds), [css, styleIds])
}
