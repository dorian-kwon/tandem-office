// A workbook whose validation rules are written the way Excel writes them:
// attributes holding their schema default (errorStyle="stop",
// operator="between") are left out, and a rule whose source sits on another
// sheet rides in the x14 extension.
import JSZip from 'jszip'

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const X14 = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main'
const XM = 'http://schemas.microsoft.com/office/excel/2006/main'
const SHOW = 'allowBlank="1" showInputMessage="1" showErrorMessage="1"'

/** Column letter → what the rule there is (the tests address rules by these). */
export const DV_COLUMNS = {
  whole: 'A',
  wholeNoBlank: 'B',
  decimal: 'C',
  date: 'D',
  textLength: 'E',
  listLiteral: 'F',
  listRange: 'G',
  listOtherSheet: 'H',
  custom: 'I',
  noErrorMessage: 'J',
  time: 'K',
  warning: 'L',
  formulaBounds: 'M',
  explicitStop: 'N',
  listName: 'O',
} as const

export const DATA_VALIDATIONS_XML =
  '<dataValidations count="14">' +
  `<dataValidation type="whole" ${SHOW} sqref="A1:A20"><formula1>1</formula1><formula2>10</formula2></dataValidation>` +
  `<dataValidation type="whole" showInputMessage="1" showErrorMessage="1" sqref="B1:B20"><formula1>1</formula1><formula2>10</formula2></dataValidation>` +
  `<dataValidation type="decimal" ${SHOW} sqref="C1:C20"><formula1>0</formula1><formula2>1</formula2></dataValidation>` +
  `<dataValidation type="date" ${SHOW} sqref="D1:D20"><formula1>45292</formula1><formula2>46022</formula2></dataValidation>` +
  `<dataValidation type="textLength" operator="lessThanOrEqual" ${SHOW} sqref="E1:E20"><formula1>5</formula1></dataValidation>` +
  `<dataValidation type="list" ${SHOW} sqref="F1:F20"><formula1>"Yes,No,10%"</formula1></dataValidation>` +
  `<dataValidation type="list" ${SHOW} sqref="G1:G20"><formula1>$T$1:$T$5</formula1></dataValidation>` +
  `<dataValidation type="custom" ${SHOW} sqref="I1:I20"><formula1>LEN(I1)&gt;2</formula1></dataValidation>` +
  `<dataValidation type="whole" allowBlank="1" showInputMessage="1" sqref="J1:J20"><formula1>1</formula1><formula2>10</formula2></dataValidation>` +
  `<dataValidation type="time" ${SHOW} sqref="K1:K20"><formula1>0.25</formula1><formula2>0.75</formula2></dataValidation>` +
  `<dataValidation type="whole" errorStyle="warning" ${SHOW} sqref="L1:L20"><formula1>1</formula1><formula2>10</formula2></dataValidation>` +
  `<dataValidation type="whole" ${SHOW} sqref="M1:M20"><formula1>$Z$1</formula1><formula2>$Z$2</formula2></dataValidation>` +
  `<dataValidation type="whole" errorStyle="stop" operator="between" ${SHOW} sqref="N1:N20"><formula1>1</formula1><formula2>10</formula2></dataValidation>` +
  `<dataValidation type="list" ${SHOW} sqref="O1:O20"><formula1>Fruit</formula1></dataValidation>` +
  '</dataValidations>'

const X14_XML =
  '<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" ' +
  `xmlns:x14="${X14}"><x14:dataValidations xmlns:xm="${XM}" count="1">` +
  `<x14:dataValidation type="list" ${SHOW}>` +
  '<x14:formula1><xm:f>Lists!$A$1:$A$3</xm:f></x14:formula1><xm:sqref>H1:H20</xm:sqref>' +
  '</x14:dataValidation></x14:dataValidations></ext></extLst>'

function cell(ref: string, value: string | number): string {
  return typeof value === 'number'
    ? `<c r="${ref}"><v>${value}</v></c>`
    : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`
}

/// A3 = 999 already violates the whole-number rule: opening and saving must
/// keep it, and only new entries are judged.
const HOME =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${MAIN}">` +
  '<dimension ref="A1:T20"/><sheetData>' +
  `<row r="1">${cell('T1', 'Apple')}</row>` +
  `<row r="2">${cell('T2', 'Pear')}</row>` +
  `<row r="3">${cell('A3', 999)}${cell('T3', 0.5)}</row>` +
  `<row r="4">${cell('T4', 45292)}</row>` +
  `<row r="5">${cell('T5', 'Fig')}</row>` +
  '</sheetData>' +
  DATA_VALIDATIONS_XML +
  '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
  X14_XML +
  '</worksheet>'

const LISTS =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${MAIN}">` +
  `<sheetData><row r="1">${cell('A1', 'Red')}</row><row r="2">${cell('A2', 'Green')}</row>` +
  `<row r="3">${cell('A3', 'Blue')}</row></sheetData></worksheet>`

export async function buildExcelDvFixture(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '</Types>',
  )
  zip.file(
    '_rels/.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
  )
  zip.file(
    'xl/workbook.xml',
    `<workbook xmlns="${MAIN}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      '<sheets><sheet name="Home" sheetId="1" r:id="rId1"/><sheet name="Lists" sheetId="2" r:id="rId2"/></sheets>' +
      '<definedNames><definedName name="Fruit">Home!$T$1:$T$5</definedName></definedNames></workbook>',
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
      '</Relationships>',
  )
  zip.file('xl/worksheets/sheet1.xml', HOME)
  zip.file('xl/worksheets/sheet2.xml', LISTS)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
