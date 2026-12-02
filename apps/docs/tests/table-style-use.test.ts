import { Editor } from '@tiptap/core'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { parseDocx } from '@genoffice/docx-engine'
import { describe, expect, it } from 'vitest'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { docStyleCss } from '../src/renderer/doc-style-css'
import { blocksToPmDoc } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { useDrawnDocCss, withoutUnusedTableStyles } from '../src/renderer/table-style-use'

;(globalThis as { CSS?: unknown }).CSS ??= { escape: (s: string) => s }
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const style = (id: string) =>
  `<w:style w:type="table" w:styleId="${id}"><w:name w:val="${id}"/>` +
  '<w:pPr><w:spacing w:after="0"/><w:jc w:val="center"/></w:pPr><w:rPr><w:sz w:val="28"/></w:rPr>' +
  '<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="1F3864"/></w:tcPr>' +
  '<w:tblStylePr w:type="firstRow"><w:rPr><w:b/></w:rPr>' +
  '<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="4472C4"/></w:tcPr></w:tblStylePr>' +
  '<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="DDDDDD"/></w:tcPr></w:tblStylePr>' +
  '</w:style>'
const TABLE =
  '<w:tbl><w:tblPr><w:tblStyle w:val="UsedOne"/></w:tblPr>' +
  '<w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'

const parsedDoc = async () =>
  parseDocx(
    await buildDocx({ bodyXml: TABLE, extraStylesXml: style('UsedOne') + style('OtherOne') }),
  )

describe('rules of unused table styles', () => {
  it('drops every rule of an unused style and nothing else', async () => {
    const css = docStyleCss(await parsedDoc())
    const out = withoutUnusedTableStyles(css, new Set(['UsedOne']))
    expect(css).toContain('"OtherOne"')
    expect(out).not.toContain('"OtherOne"')
    const others = (s: string) => s.split('\n').filter((l) => !l.includes('"OtherOne"'))
    expect(out.split('\n')).toEqual(others(css))
    // one style per rule: dropping a line never drops a used style's rule
    for (const line of css.split('\n')) {
      const ids = new Set([...line.matchAll(/data-tbl-style="([^"]*)"/g)].map((m) => m[1]))
      expect(ids.size).toBeLessThan(2)
    }
  })

  it('adds the rules of a style as soon as a table takes it', async () => {
    const parsed = await parsedDoc()
    const css = docStyleCss(parsed)
    const host = document.createElement('div')
    const root = createRoot(host)
    const Probe = () => createElement('style', null, useDrawnDocCss(css))
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc(parsed.blocks) as never,
    })
    await act(async () => root.render(createElement(Probe)))
    expect(host.textContent).toContain('"UsedOne"')
    expect(host.textContent).not.toContain('"OtherOne"')

    await act(async () => {
      editor
        .chain()
        .setTextSelection(3)
        .updateAttributes('docTable', { tblStyleId: 'OtherOne' })
        .run()
    })
    expect(host.textContent).toContain('"OtherOne"')
    editor.destroy()
    await act(async () => root.unmount())
  })
})
