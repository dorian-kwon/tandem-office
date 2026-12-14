/**
 * A layout placeholder that exists (same type and idx) but carries no lstStyle passes the
 * text style chain on to the master — it does not borrow a same-type sibling's lstStyle.
 *
 * Keynote's pptx export pairs an unstyled body idx="1" with a small body idx="21" heading
 * whose lstStyle says buNone. PowerPoint shows the master bodyStyle bullets on the slide's
 * body idx="1"; borrowing idx="21" made every bullet disappear.
 */
import { describe, it, expect } from 'vitest'
import { parseSlide, type TextElement } from '../src/index'
import { parseMasterTextStyles, parsePlaceholderMap } from '../src/placeholder'

const P = 'xmlns:p="p" xmlns:a="a"'

const masterXml =
  `<?xml version="1.0"?><p:sldMaster ${P}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>` +
  '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
  '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>' +
  '</p:spTree></p:cSld>' +
  '<p:txStyles><p:bodyStyle><a:lvl1pPr marL="381000" indent="-381000"><a:buSzPct val="123000"/><a:buChar char="•"/></a:lvl1pPr></p:bodyStyle></p:txStyles></p:sldMaster>'

const layoutXml =
  `<?xml version="1.0"?><p:sldLayout ${P}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>` +
  '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1" hasCustomPrompt="1"/></p:nvPr></p:nvSpPr>' +
  '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Slide bullet text</a:t></a:r></a:p></p:txBody></p:sp>' +
  '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Heading"/><p:cNvSpPr/><p:nvPr><p:ph type="body" sz="quarter" idx="21" hasCustomPrompt="1"/></p:nvPr></p:nvSpPr>' +
  '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle><a:lvl1pPr marL="0" indent="0"><a:buSzTx/><a:buNone/></a:lvl1pPr></a:lstStyle><a:p/></p:txBody></p:sp>' +
  '</p:spTree></p:cSld></p:sldLayout>'

const slideXml = (ph: string) =>
  `<?xml version="1.0"?><p:sld ${P}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="4" name="T"/><p:cNvSpPr txBox="1"/><p:nvPr>${ph}</p:nvPr></p:nvSpPr>` +
  '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>' +
  '<a:p><a:pPr marL="365759" indent="-365759"/><a:r><a:t>item</a:t></a:r></a:p>' +
  '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>'

const parseWith = (ph: string) =>
  parseSlide({
    path: 'ppt/slides/slide1.xml',
    slideXml: slideXml(ph),
    ctx: {
      layoutPlaceholders: parsePlaceholderMap(layoutXml),
      masterPlaceholders: parsePlaceholderMap(masterXml),
      masterTextStyles: parseMasterTextStyles(masterXml),
    },
  }).elements[0] as TextElement

describe('unstyled own placeholder entry', () => {
  it('body idx=1 reaches the master bodyStyle bullet instead of the buNone idx=21 sibling', () => {
    const para = parseWith('<p:ph type="body" idx="1"/>').text!.paragraphs[0]!
    expect(para.bullet?.type).toBe('char')
    expect(para.bullet).toMatchObject({ type: 'char', char: '•' })
  })

  it('body idx=21 still takes its own buNone', () => {
    const para = parseWith('<p:ph type="body" sz="quarter" idx="21"/>').text!.paragraphs[0]!
    expect(para.bullet).toEqual({ type: 'none' })
  })
})
