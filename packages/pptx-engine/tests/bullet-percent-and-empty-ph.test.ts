/**
 * Bullet size percentage string form (<a:buSzPct val="100%"/>), empty placeholder
 * tags (<p:ph/>), and empty auto-number tags (<a:buAutoNum/>).
 *
 * ISO/IEC 29500-1 ST_TextBulletSizePercent allows %-suffixed strings ("100%"), and
 * fast-xml-parser parses attribute-less tags (<p:ph/>, <a:buAutoNum/>) as the empty
 * string "", which is falsy under truthy checks.
 */
import { describe, it, expect } from 'vitest'
import JSZip from 'jszip'
import {
  openPptx,
  parseSlide,
  savePptx,
  setElementParagraphFormat,
  type TextElement,
} from '../src/index'
import { parseLstStyleLevels, parseMasterTextStyles, parsePlaceholderMap } from '../src/placeholder'

const slideWith = (bodyShapes: string) =>
  '<?xml version="1.0"?><p:sld xmlns:p="p" xmlns:a="a" xmlns:r="r"><p:cSld>' +
  `<p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${bodyShapes}</p:spTree></p:cSld></p:sld>`

async function makeMinimalPptx(opts: {
  slideShapes: string
  layoutShapes?: string
  masterBodyStyle?: string
}): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
      '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
      '</Types>',
  )
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
      '</Relationships>',
  )
  zip.file(
    'ppt/presentation.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
      '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>' +
      '<p:sldSz cx="12192000" cy="6858000"/>' +
      '<p:notesSz cx="6858000" cy="9144000"/>' +
      '</p:presentation>',
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
      '</Relationships>',
  )
  const bodyStyle =
    opts.masterBodyStyle ??
    '<a:lvl1pPr marL="342900" indent="-342900"><a:buChar char="•"/><a:defRPr sz="2000"/></a:lvl1pPr>'
  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>' +
      '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
      '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
      `<p:txStyles><p:titleStyle/><p:bodyStyle>${bodyStyle}</p:bodyStyle><p:otherStyle/></p:txStyles>` +
      '</p:sldMaster>',
  )
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
      '</Relationships>',
  )
  zip.file(
    'ppt/slideLayouts/slideLayout1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="obj">' +
      `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${opts.layoutShapes ?? ''}</p:spTree></p:cSld>` +
      '</p:sldLayout>',
  )
  zip.file(
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
      '</Relationships>',
  )
  zip.file(
    'ppt/slides/slide1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${opts.slideShapes}</p:spTree></p:cSld>` +
      '</p:sld>',
  )
  zip.file(
    'ppt/slides/_rels/slide1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
      '</Relationships>',
  )
  return await zip.generateAsync({ type: 'uint8array' })
}

describe('buSzPct percentage string form', () => {
  it('parses "100%" and "75%" (and integer "100000") on paragraph pPr', () => {
    const sp =
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="500000"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/>' +
      '<a:p><a:pPr marL="342900" indent="-342900"><a:buSzPct val="100%"/><a:buChar char="•"/></a:pPr><a:r><a:t>one</a:t></a:r></a:p>' +
      '<a:p><a:pPr marL="342900" indent="-342900"><a:buSzPct val="75%"/><a:buChar char="•"/></a:pPr><a:r><a:t>two</a:t></a:r></a:p>' +
      '<a:p><a:pPr marL="342900" indent="-342900"><a:buSzPct val="100000"/><a:buChar char="•"/></a:pPr><a:r><a:t>three</a:t></a:r></a:p>' +
      '</p:txBody></p:sp>'
    const slide = parseSlide({ path: 'ppt/slides/slide1.xml', slideXml: slideWith(sp), ctx: {} })
    const paras = (slide.elements[0] as TextElement).text!.paragraphs
    expect(paras[0]!.bullet?.sizePct).toBe(100)
    expect(paras[1]!.bullet?.sizePct).toBe(75)
    expect(paras[2]!.bullet?.sizePct).toBe(100)
  })

  it('parses "100%" and "75%" inside a:lstStyle / master bodyStyle', () => {
    const levels = parseLstStyleLevels({
      'a:lvl1pPr': {
        'a:buSzPct': { '@_val': '100%' },
        'a:buChar': { '@_char': '•' },
      },
      'a:lvl2pPr': {
        'a:buSzPct': { '@_val': '75%' },
        'a:buChar': { '@_char': '–' },
      },
    })
    expect(levels?.levels[0]?.bullet?.sizePct).toBe(100)
    expect(levels?.levels[1]?.bullet?.sizePct).toBe(75)
  })
})

describe('attribute-less <p:ph/> and <a:buAutoNum/> tags', () => {
  it('treats empty <p:ph/> as a body placeholder inheriting master bodyStyle bullet and marL', () => {
    const masterXml =
      '<?xml version="1.0"?><p:sldMaster xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/></p:spTree></p:cSld>' +
      '<p:txStyles><p:bodyStyle><a:lvl1pPr marL="342900" indent="-342900"><a:buChar char="•"/><a:defRPr sz="2000"/></a:lvl1pPr></p:bodyStyle></p:txStyles></p:sldMaster>'
    const layoutXml =
      '<?xml version="1.0"?><p:sldLayout xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Content"/><p:cNvSpPr/><p:nvPr><p:ph/></p:nvPr></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="100" y="200"/><a:ext cx="3000" cy="4000"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle><a:lvl1pPr marL="457200" indent="-228600"><a:buChar char="–"/></a:lvl1pPr></a:lstStyle><a:p/></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sldLayout>'
    const slideSp =
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph/></p:nvPr></p:nvSpPr>' +
      '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>item</a:t></a:r></a:p></p:txBody></p:sp>'

    // Master-only inheritance (no layout placeholder)
    const fromMaster = parseSlide({
      path: 'ppt/slides/slide1.xml',
      slideXml: slideWith(slideSp),
      ctx: { masterTextStyles: parseMasterTextStyles(masterXml) },
    })
    const elMaster = fromMaster.elements[0] as TextElement
    expect(elMaster.placeholder).toBe('body')
    expect(elMaster.text!.paragraphs[0]!.bullet).toEqual({ type: 'char', char: '•' })
    expect(elMaster.text!.paragraphs[0]!.marL).toBe(342900)
    expect(elMaster.text!.paragraphs[0]!.indent).toBe(-342900)

    // Layout empty <p:ph/> map entry also parsed and inherited
    const layoutMap = parsePlaceholderMap(layoutXml)
    expect(layoutMap.entries).toHaveLength(1)
    const fromLayout = parseSlide({
      path: 'ppt/slides/slide1.xml',
      slideXml: slideWith(slideSp),
      ctx: {
        layoutPlaceholders: layoutMap,
        masterTextStyles: parseMasterTextStyles(masterXml),
      },
    })
    const elLayout = fromLayout.elements[0] as TextElement
    expect(elLayout.text!.paragraphs[0]!.bullet).toEqual({ type: 'char', char: '–' })
    expect(elLayout.text!.paragraphs[0]!.marL).toBe(457200)
    expect(elLayout.transform.offset).toEqual({ x: 100, y: 200, cx: 3000, cy: 4000 })
  })

  it('parses empty <a:buAutoNum/> as a numbered bullet in both pPr and lstStyle', () => {
    const sp =
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="500000"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle><a:lvl2pPr><a:buAutoNum/></a:lvl2pPr></a:lstStyle>' +
      '<a:p><a:pPr><a:buAutoNum/></a:pPr><a:r><a:t>one</a:t></a:r></a:p>' +
      '<a:p><a:pPr lvl="1"/><a:r><a:t>two</a:t></a:r></a:p>' +
      '</p:txBody></p:sp>'
    const slide = parseSlide({ path: 'ppt/slides/slide1.xml', slideXml: slideWith(sp), ctx: {} })
    const paras = (slide.elements[0] as TextElement).text!.paragraphs
    expect(paras[0]!.bullet).toEqual({ type: 'number' })
    expect(paras[1]!.bullet).toEqual({ type: 'number' })
  })
})

describe('round-trip save fidelity for buSzPct "%" and empty <p:ph/>', () => {
  it('no-op save keeps every archive part byte-identical', async () => {
    const original = await makeMinimalPptx({
      slideShapes:
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph/></p:nvPr></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="5000000" cy="2000000"/></a:xfrm></p:spPr>' +
        '<p:txBody><a:bodyPr/><a:lstStyle/>' +
        '<a:p><a:pPr marL="342900" indent="-342900"><a:buSzPct val="100%"/><a:buChar char="•"/></a:pPr><a:r><a:t>keep</a:t></a:r></a:p>' +
        '</p:txBody></p:sp>',
    })
    const opened = await openPptx(original)
    const saved = await savePptx(opened)
    const origZip = await JSZip.loadAsync(original)
    const savedZip = await JSZip.loadAsync(saved)
    const origNames = Object.values(origZip.files)
      .filter((f) => !f.dir)
      .map((f) => f.name)
      .sort()
    const savedNames = Object.values(savedZip.files)
      .filter((f) => !f.dir)
      .map((f) => f.name)
      .sort()
    expect(savedNames).toEqual(origNames)
    for (const name of origNames) {
      const a = await origZip.file(name)!.async('uint8array')
      const b = await savedZip.file(name)!.async('uint8array')
      expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).toBe(0)
    }
  })

  it('editing and rebuilding a "100%" buSzPct paragraph writes val="100000" instead of clamping to 25000', async () => {
    const original = await makeMinimalPptx({
      slideShapes:
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="5000000" cy="2000000"/></a:xfrm></p:spPr>' +
        '<p:txBody><a:bodyPr/><a:lstStyle/>' +
        '<a:p><a:pPr marL="342900" indent="-342900"><a:buSzPct val="100%"/><a:buChar char="•"/></a:pPr><a:r><a:t>first</a:t></a:r></a:p>' +
        '</p:txBody></p:sp>',
    })
    const opened = await openPptx(original)
    const slide = opened.deck.slides[0]!
    const el = slide.elements[0] as TextElement
    expect(el.text!.paragraphs[0]!.bullet?.sizePct).toBe(100)

    // Structural change (adding a second run) triggers rebuildTxBody -> generateParagraphXml
    el.text!.paragraphs[0]!.runs.push({ text: ' second' })
    el.dirty = true

    const saved = await savePptx(opened)
    const savedZip = await JSZip.loadAsync(saved)
    const slideXml = await savedZip.file('ppt/slides/slide1.xml')!.async('string')
    expect(slideXml).toContain('<a:buSzPct val="100000"/>')
    expect(slideXml).not.toContain('val="25000"')

    const reopened = await openPptx(saved)
    const reopenedEl = reopened.deck.slides[0]!.elements[0] as TextElement
    expect(reopenedEl.text!.paragraphs[0]!.bullet?.sizePct).toBe(100)

    // Surgical pPr patch (bullet color change) also writes 100000 instead of 25000
    const opened2 = await openPptx(original)
    const slide2 = opened2.deck.slides[0]!
    const el2 = slide2.elements[0] as TextElement
    expect(setElementParagraphFormat(slide2, el2.id, { bulletColor: '#C00000' })).toBe(true)
    const saved2 = await savePptx(opened2)
    const slideXml2 = await (
      await JSZip.loadAsync(saved2)
    )
      .file('ppt/slides/slide1.xml')!
      .async('string')
    expect(slideXml2).toContain('<a:buSzPct val="100000"/>')
    expect(slideXml2).not.toContain('val="25000"')
  })
})
