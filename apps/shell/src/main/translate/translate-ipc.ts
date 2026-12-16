import type { TranslationWikiCategories } from '@genoffice/project-store'
import type {
  ProjectBatchSend,
  ProjectBatchStart,
  ProjectBatchSnapshot,
} from '../../shared/project-batch'
import {
  ProjectBatchQueue,
  type ProjectBatchEditorRequest,
  type BatchConversation,
} from './project-batch'
import { runBatchMedia, type ProjectBatchMediaDeps } from './project-batch-media'
import { ROUTED_EXTENSIONS } from '../app-routing'
import type { WikiFinalResult } from '../../shared/translate-api'
import { projectFinalOutputs } from './project-final-outputs'
import { isAdHocDir } from './adhoc-dirs'
import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { IpcMain } from 'electron'
import {
  addGlossary,
  addReference,
  addSource,
  createProject,
  makeFolder,
  DEFAULT_GLOSSARY_LIMIT,
  DEFAULT_REFERENCE_CHARS,
  EDITABLE_SOURCE_EXTENSIONS,
  IMAGE_SOURCE_EXTENSIONS,
  loadProject,
  NotAProjectError,
  parseProjectFile,
  projectStatus,
  readConvertedReference,
  referenceStatuses,
  refreshReferences,
  removeGlossary,
  removeProject,
  removeReference,
  removeSource,
  saveProject,
  adoptOutputAsSource,
  verifySource,
  withProjectLock,
  type ProjectFile,
  type ReferenceConverter,
} from '@genoffice/translate-project'
import { convertReference } from './reference-convert'
import { checkOcrPopupResult, type OcrPopupResult } from '../../shared/ocr-popup'
import { createPictureInfo } from './picture-info'
import { placeNewFile, temporaryPath } from './output-file'
import { PickAllowlist } from './pick-allowlist'
import { createOcrService, type OcrService, type OcrServiceDeps } from './ocr'
import { buildTranslationInstructions, REFERENCE_FENCE_CHARS } from './context-injection'
import { INSTRUCTIONS_LIMIT_CHARS } from '../projects/context'
import { classifyWikiDocument } from './wiki-classification'
import {
  createNonEditableService,
  type NonEditableDeps,
  type NonEditableService,
} from './non-editable'
import {
  isResultOf,
  latestResult,
  rememberWorkingOutput,
  openTranslation,
  openTranslationResult,
  openPair,
  prepareTranslationCopy,
  plainFileName,
  type TranslationViewDeps,
} from './open-translation'
import { exportTranslation, type ExportTranslationDeps } from './export-translation'
import { normalizeProjectName } from '../../shared/project-name'
import {
  forgetRecentDocument,
  lastOpenedOutput,
  listRecentDocuments,
  recordRecentDocument,
} from './recent-documents'
import type { TranslationProjectLink } from './project-link'
import {
  readTranslationProjects,
  readTranslationSystemPrompt,
  writeTranslationProjects,
  writeTranslationSystemPrompt,
} from '../app-settings'
import {
  TRANSLATE_CHANNELS,
  toTranslateIpcError,
  TranslateIpcError,
  type TranslateApi,
  type ProjectDocumentRequest,
  type TranslateAddMaterialArgs,
  type TranslateExportArgs,
  type TranslateExportResult,
  type TranslateAdoptedProject,
  type TranslateCreateArgs,
  type TranslateMakeFolderArgs,
  type TranslateInstructions,
  type TranslateInstructionsForArgs,
  type TranslateMaterialKind,
  type TranslateOcrPageImageArgs,
  type TranslatePictureInfo,
  type TranslateOcrPrepareArgs,
  type TranslateOcrStartArgs,
  type TranslateOcrWriteArgs,
  type TranslateOpenTranslationArgs,
  type TranslateOpenResultAnswer,
  type TranslateOpenResultArgs,
  type TranslateOpenTranslationResult,
  type TranslatePdfPrepareArgs,
  type TranslatePdfStoreArgs,
  type TranslatePdfWriteArgs,
  type TranslateSetSourceKindArgs,
  type TranslatePickedMaterials,
  type TranslatePickedParentDir,
  type TranslateProjectListEntry,
  type TranslateRecentDocument,
  type TranslateReferenceStatus,
  type TranslateReferenceText,
  type TranslateReferenceTextArgs,
  type TranslateRemoveArgs,
  type TranslateRenameArgs,
  type TranslateRelocateArgs,
  type TranslateRemoveMaterialArgs,
  type TranslateSetPaneHiddenArgs,
  type TranslateUpdateSettingsArgs,
} from '../../shared/translate-api'

/**
 * The translation tool's project handlers (channels in `shared/translate-api.ts`).
 * They are plain functions over injected dependencies so tests run without
 * Electron; `registerTranslateIpc` only wires them to `ipcMain`.
 *
 * A renderer never gets arbitrary-path access: every handler that takes a
 * `dir` first checks it against the registered list in app-settings.json.
 */

export interface TranslateIpcDeps {
  openWordBox?: (
    tabId: string,
    target: import('@genoffice/project-store/editor-run').WordBoxTarget,
    text: string,
  ) => Promise<void>
  lookupWikiCategories?: (categories: TranslationWikiCategories) => Promise<{ text: string }>
  learnFinalPaths?: (
    paths: string[],
    project?: {
      projectDir: string
      sourceHashes: Record<string, string>
      outputNames: Record<string, string>
    },
  ) => Promise<WikiFinalResult[]>
  convertBatchWorkbook?: (sourcePath: string, outputPath: string) => Promise<void>
  runBatchChat?: (request: {
    dir: string
    owner: number
    batchId: string
    items: import('../../shared/project-batch').ProjectBatchItem[]
    prompt: string
    instructions: string
    signal: AbortSignal
    conversation: BatchConversation
    onText(text: string): void
    onMutated(file: string): void
    resolveOutput(file: string): Promise<string>
    useWiki?: boolean
  }) => Promise<string>
  runBatchEditor?: (request: ProjectBatchEditorRequest) => Promise<void>
  batchChanged?: (state: ProjectBatchSnapshot) => void
  batchImagePreview?: (source: string) => Promise<string>
  batchMedia?: ProjectBatchMediaDeps
  runEditorRequest?: (
    output: string,
    prompt: string,
    signal: AbortSignal,
    useWiki?: boolean,
    batchConversation?: BatchConversation,
  ) => Promise<string>
  maintainWiki?: TranslateApi['maintainWiki']
  wikiReferenceDirectory?: () => Promise<string>
  wiki?: Pick<TranslateApi, 'openWiki' | 'resumeWiki'>
  /** path of userData/app-settings.json (read per call: userData is final only after ready) */
  settingsPath: () => string
  now: () => number
  /** the native open dialog (injected so tests run without Electron) */
  showOpenDialog: (
    options: OpenDialogOptions,
  ) => Promise<{ canceled: boolean; filePaths: string[] }>
  /**
   * The OCR provider a new project starts with: the subscription the person is
   * actually connected to. Absent: Claude (the project file's own default).
   */
  defaultOcrProvider?: () => 'claude' | 'chatgpt'
  /** override for the allowlist token generator (tests) */
  newToken?: () => string
  /** the shell's tabs for the translation view; absent where there is no tab strip */
  view?: TranslationViewDeps
  /** lists translation folders as project folders (decision 0088); absent: they are not */
  projects?: TranslationProjectLink
  /** page rendering and the .docx conversion for OCR (main/translate/ocr.ts); absent: no OCR */
  ocr?: OcrServiceDeps
  /** the OCR popup (sender id) was dismissed: the asking AI panel stops showing "waiting" */
  onOcrPopupClosed?: (senderId: number) => void
  /** the OCR popup (sender id) finished reading: its text goes to the asking AI panel */
  onOcrPopupResult?: (senderId: number, result: OcrPopupResult) => void
  /** the save dialog, the editor's unsaved state and Documents folder for exporting a translation */
  exportTranslation?: ExportTranslationDeps
  /**
   * scan detection, the PDF's tree, the result store and the translated-PDF
   * writer (main/translate/non-editable.ts); absent: PDF sources are not
   * checked for scans and a text PDF cannot be translated
   */
  nonEditable?: NonEditableDeps
  /**
   * whether any open tab or window (split panes, the read-only source tab and
   * detached windows included) shows a file under `dir`; a project folder is
   * never deleted while it does. Absent: nothing is open (tests).
   */
  isPathOpen?: (dir: string) => boolean
  /**
   * a reference file as markdown for the keyword index; absent: file-parse's reader
   * (reference-convert.ts). Tests inject one.
   */
  convertReference?: ReferenceConverter
}

/** the converted text the detail screen shows at most (a whole book is far shorter) */
export const REFERENCE_VIEW_MAX_CHARS = 2_000_000

/** the longest request text the glossary entries are picked by (a batch is far shorter) */
export const INSTRUCTIONS_TEXT_LIMIT = 400_000

export interface OpenDialogOptions {
  defaultPath?: string
  title?: string
  properties: ('openFile' | 'openDirectory' | 'multiSelections' | 'createDirectory')[]
  filters?: { name: string; extensions: string[] }[]
}

/** what the add-source dialog offers: the types `classifySource` accepts, nothing else */
export const SOURCE_DIALOG_EXTENSIONS: readonly string[] = [
  ...EDITABLE_SOURCE_EXTENSIONS,
  'pdf',
  ...IMAGE_SOURCE_EXTENSIONS,
]

const FILTERS: Record<TranslateMaterialKind, { name: string; extensions: string[] }[]> = {
  source: [{ name: 'Documents', extensions: [...SOURCE_DIALOG_EXTENSIONS] }],
  reference: [{ name: 'All files', extensions: ['*'] }],
  glossary: [{ name: 'Glossary', extensions: ['csv', 'txt', 'xlsx'] }],
}

const SETTINGS_KEYS = [
  'useWiki',
  'projectPrompt',
  'ocr',
  'writingStyle',
  'choices',
  'sourceLang',
  'targetLang',
]

/** Longest custom writing-style instruction the renderer may save */
export const WRITING_STYLE_CUSTOM_MAX = 500

const KINDS: readonly TranslateMaterialKind[] = ['source', 'reference', 'glossary']

function fold(path: string): string {
  const full = resolve(path)
  return process.platform === 'win32' ? full.toLowerCase() : full
}

/** A trimmed, non-empty display name without control characters (shared rule). */
function validDisplayName(value: unknown): string {
  const name = normalizeProjectName(value)
  if (name === null)
    throw new TranslateIpcError('INVALID_ARGUMENT', 'the project name is not valid')
  return name
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '')
    throw new TranslateIpcError('INVALID_ARGUMENT', `${what} must be a non-empty string`)
  return value
}

function requireKind(value: unknown): TranslateMaterialKind {
  const kind = KINDS.find((k) => k === value)
  if (!kind) throw new TranslateIpcError('INVALID_ARGUMENT', 'unknown material kind')
  return kind
}

export function createTranslateHandlers(deps: TranslateIpcDeps) {
  const raw = createRawHandlers(deps)
  return {
    batchOpenResult: guard(raw.batchOpenResult),
    batchStart: guard(raw.batchStart),
    batchSend: guard(raw.batchSend),
    batchStop: guard(raw.batchStop),
    batchStatus: guard(raw.batchStatus),
    list: guard(raw.list),
    recent: guard(raw.recent),
    adoptOutputAsSource: guard(raw.adoptOutputAsSource),
    forgetRecent: guard(raw.forgetRecent),
    create: guard(raw.create),
    remove: guard(raw.remove),
    getSystemPrompt: guard(raw.getSystemPrompt),
    setSystemPrompt: guard(raw.setSystemPrompt),
    getProject: guard(raw.getProject),
    updateSettings: guard(raw.updateSettings),
    rename: guard(raw.rename),
    addWikiReferences: guard(raw.addWikiReferences),
    learnProjectFinals: guard(raw.learnProjectFinals),
    addMaterial: guard(raw.addMaterial),
    removeMaterial: guard(raw.removeMaterial),
    pickMaterials: guard(raw.pickMaterials),
    pickParentDir: guard(raw.pickParentDir),
    makeFolder: guard(raw.makeFolder),
    openTranslation: guard(raw.openTranslation),
    runDocumentRequest: guard(raw.runDocumentRequest),
    setPaneHidden: guard(raw.setPaneHidden),
    ocrPrepare: guard(raw.ocrPrepare),
    ocrStart: guard(raw.ocrStart),
    ocrPageImage: guard(raw.ocrPageImage),
    ocrPreview: guard(raw.ocrPreview),
    ocrPreviewLarge: guard(raw.ocrPreviewLarge),
    ocrRecommend: guard(raw.ocrRecommend),
    ocrWrite: guard(raw.ocrWrite),
    ocrRelease: guard(raw.ocrRelease),
    ocrPopupClosed: guard(raw.ocrPopupClosed),
    ocrPopupResult: guard(raw.ocrPopupResult),
    exportTranslation: guard(raw.exportTranslation),
    ocrForgetOwner: guard(raw.ocrForgetOwner),
    instructionsFor: guard(raw.instructionsFor),
    pdfPrepare: guard(raw.pdfPrepare),
    pdfStore: guard(raw.pdfStore),
    pdfWrite: guard(raw.pdfWrite),
    pdfRelease: guard(raw.pdfRelease),
    openResult: guard(raw.openResult),
    setSourceKind: guard(raw.setSourceKind),
    pickExisting: guard(raw.pickExisting),
    relocate: guard(raw.relocate),
    referenceStatus: guard(raw.referenceStatus),
    referenceText: guard(raw.referenceText),
    pictureInfo: guard(raw.pictureInfo),
  }
}

/** Run a handler so any failure leaves as a TranslateIpcError with a stable code. */
function guard<A extends unknown[], R>(fn: (...a: A) => Promise<R>): (...a: A) => Promise<R> {
  return async (...a) => {
    try {
      return await fn(...a)
    } catch (err) {
      throw toTranslateIpcError(err)
    }
  }
}

function createRawHandlers(deps: TranslateIpcDeps) {
  const batch = new ProjectBatchQueue((state) => deps.batchChanged?.(state))
  const projectLearning = new Map<string, Promise<WikiFinalResult[]>>()
  const materialPicks = new PickAllowlist<TranslateMaterialKind>(deps.now, deps.newToken)
  const parentPicks = new PickAllowlist<null>(deps.now, deps.newToken)
  const newToken = deps.newToken ?? (() => randomUUID())
  const convert: ReferenceConverter = deps.convertReference ?? convertReference
  const ocrService: OcrService | null = deps.ocr
    ? createOcrService(deps.ocr, deps.now, newToken)
    : null

  const pictures = createPictureInfo()

  const nonEditableService: NonEditableService | null = deps.nonEditable
    ? createNonEditableService(deps.nonEditable, deps.now, newToken)
    : null

  function nonEditable(): NonEditableService {
    if (!nonEditableService)
      throw new TranslateIpcError('TRANSLATE_FAILED', 'PDF translation is not available here')
    return nonEditableService
  }

  async function instructionsForRequest(
    dir: string,
    text: string,
    pdfToken?: string,
    useWiki?: boolean,
    batchInstructions?: string,
  ) {
    const options = {
      settingsPath: deps.settingsPath(),
      convertReference: convert,
      useWiki,
      batchInstructions,
    }
    const lookup = deps.lookupWikiCategories
    if (!pdfToken || !lookup || useWiki === false)
      return buildTranslationInstructions(dir, text, options)
    if ((await loadProject(dir)).useWiki === false)
      return buildTranslationInstructions(dir, text, { ...options, useWiki: false })
    const built = await buildTranslationInstructions(dir, text, options)
    if (built.cut) return built
    const room =
      Math.min(
        DEFAULT_REFERENCE_CHARS,
        INSTRUCTIONS_LIMIT_CHARS - built.text.length - REFERENCE_FENCE_CHARS - 2,
      ) -
      built.referencesText.length -
      (built.referencesText ? 2 : 0)
    if (room <= 0) return built
    const matches = await nonEditable().pdfWikiExamples(dir, pdfToken, async (file, overview) => {
      // Use the same source-only overview the engine saved for resume. Keep document
      // metadata labels in its sample intact and expose headings as classification evidence.
      const sample = overview
        .replace(/^Excerpt, p\d+: /gm, '')
        .replace(/^Headings: (.+)$/gm, (_line, headings: string) =>
          headings
            .split(' | ')
            .map((heading) => 'Title: ' + heading.replace(/^p\d+ /, ''))
            .join('\n'),
        )
      const { documentType, industry, institution, style } = classifyWikiDocument(file, sample)
      const categories = {
        ...(documentType && documentType !== 'unclassified' && { documentType }),
        ...(industry && { industry }),
        ...(institution && { institution }),
        ...(style && { style }),
      }
      return Object.keys(categories).length ? (await lookup(categories)).text : ''
    })
    // A person may turn the wiki off while the local index is being read.
    if ((await loadProject(dir)).useWiki === false)
      return buildTranslationInstructions(dir, text, { ...options, useWiki: false })
    const addition = matches
      .slice(0, room)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd()
    return addition
      ? { ...built, referencesText: [built.referencesText, addition].filter(Boolean).join('\n\n') }
      : built
  }

  /** a listed source, its PDF kind resolved (scan detection) where that is available */
  async function sourceEntry(dir: string, file: string) {
    const project = await loadProject(dir)
    const listed = project.sources.find((s) => s.file === file)
    if (!listed) throw new TranslateIpcError('NOT_LISTED', 'this document is not in the project')
    // An established translated PDF is already editable. Detect scans only when
    // creating a result; a short source page must not divert a resumed edit into OCR.
    if (listed.kind === 'pdf') {
      const lastOpened = lastOpenedOutput(deps.settingsPath(), dir, file)
      if (await latestResult(dir, listed, project.targetLang, { lastOpened, knownOnly: true }))
        return { project, entry: listed }
    }
    const entry = nonEditableService ? await nonEditableService.resolveKind(dir, listed) : listed
    return { project, entry }
  }

  async function convertProjectWorkbook(
    sourcePath: string,
    outputFolder: string,
    file: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (!deps.convertBatchWorkbook)
      throw new TranslateIpcError('OPEN_FAILED', 'The Excel converter is unavailable.')
    const tmp = temporaryPath(outputFolder, '.xlsx')
    try {
      await deps.convertBatchWorkbook(sourcePath, tmp)
      signal.throwIfAborted()
      // Include the source extension: report.xls and report.xlsx may belong to the same project.
      return join(outputFolder, await placeNewFile(outputFolder, file, '.xlsx', tmp))
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined)
    }
  }

  function ocr(): OcrService {
    if (!ocrService) throw new TranslateIpcError('OCR_FAILED', 'OCR is not available here')
    return ocrService
  }

  /** The stored spelling of `dir`, or a rejection when it is not a registered project. */
  function registeredDir(dir: unknown): string {
    // a private OCR project the app made for one document (the sheets AI's picture OCR)
    if (isAdHocDir(dir)) return dir as string
    if (typeof dir === 'string' && isAbsolute(dir)) {
      const entry = readTranslationProjects(deps.settingsPath()).find(
        (e) => fold(e.dir) === fold(dir),
      )
      if (entry) return entry.dir
    }
    throw new TranslateIpcError(
      'NOT_REGISTERED',
      'this folder is not a registered translation project',
    )
  }

  function viewDeps(): TranslationViewDeps {
    if (!deps.view) throw new TranslateIpcError('OPEN_FAILED', 'there is no window to open it in')
    return deps.view
  }

  /**
   * List a registered translation folder as a project folder once. An entry marked
   * `listed` is never listed again: the person may have removed it from the project
   * list since. A folder that could not be listed (refused, foreign content) stays
   * unmarked. Failures never fail the caller: the translation project works either way.
   * Answers whether the folder is (now or already) marked listed; true when there is
   * no project list here at all.
   */
  async function listOnce(dir: string): Promise<boolean> {
    const link = deps.projects
    if (!link) return true
    try {
      const path = deps.settingsPath()
      const entry = readTranslationProjects(path).find((e) => fold(e.dir) === fold(dir))
      if (!entry) return false
      if (entry.listed) return true
      if ((await link.ensureListed(dir)) === null) return false
      writeTranslationProjects(
        path,
        readTranslationProjects(path).map((e) =>
          fold(e.dir) === fold(dir) ? { ...e, listed: true as const } : e,
        ),
      )
      return true
    } catch {
      // the folder stays unlisted; the AI panels then carry no translation context
      return false
    }
  }

  /** a folder the person picked in the main-opened dialog, or null when cancelled */
  async function pickFolder(): Promise<string | null> {
    const res = await deps.showOpenDialog({ properties: ['openDirectory'] })
    const dir = res.filePaths[0]
    if (res.canceled || !dir || !isAbsolute(dir)) return null
    return dir
  }

  /**
   * Register a picked folder that already holds a translation project
   * (moved, copied, or made on another PC), replacing the entry `replacing`
   * when given. It is listed as a project folder through the same rules as a
   * new project (`listOnce`): a folder with AI instructions or memory from
   * elsewhere is not trusted here and stays off the project list.
   */
  async function adopt(picked: string, replacing?: string): Promise<TranslateAdoptedProject> {
    if ((await projectStatus(picked)) !== 'ok') throw new NotAProjectError(picked)
    const project = await loadProject(picked)
    const path = deps.settingsPath()
    const current = readTranslationProjects(path)
    const existing = current.find((e) => fold(e.dir) === fold(picked))
    const rest = current.filter(
      (e) =>
        fold(e.dir) !== fold(picked) &&
        (replacing === undefined || fold(e.dir) !== fold(replacing)),
    )
    // the same folder picked again keeps its entry (and its `listed` mark)
    writeTranslationProjects(path, [
      ...rest,
      existing ? { ...existing, lastOpened: deps.now() } : { dir: picked, lastOpened: deps.now() },
    ])
    if (replacing !== undefined && fold(replacing) !== fold(picked)) {
      try {
        await deps.projects?.unlist(replacing)
      } catch {
        // the old path stays on the project list; the person can remove it there
      }
    }
    const dir = existing?.dir ?? picked
    return { dir, name: project.name, contextLinked: await listOnce(dir) }
  }

  /** remember an opened document; an unwritable settings file must not fail the open */
  function noteRecent(dir: string, file: string, output: string): void {
    try {
      recordRecentDocument(deps.settingsPath(), { dir, file, output }, deps.now())
    } catch {
      // the open succeeded; only the recent list misses it
    }
  }

  function touch(dir: string): void {
    const path = deps.settingsPath()
    const projects = readTranslationProjects(path).map((e) =>
      fold(e.dir) === fold(dir) ? { ...e, lastOpened: deps.now() } : e,
    )
    writeTranslationProjects(path, projects)
  }

  async function existingOutputPath(outputDir: string, name: string) {
    if (!plainFileName(name)) throw new TranslateIpcError('INVALID_ARGUMENT', 'invalid output name')
    const path = join(outputDir, name)
    const info = await lstat(path)
    if (!(await lstat(outputDir)).isDirectory() || !info.isFile() || info.nlink > 1)
      throw new TranslateIpcError('OPEN_FAILED', 'The result is not a separate project file.')
    return path
  }

  async function resolveRequestOutput(
    dir: string,
    file: string,
    signal: AbortSignal,
    savedOutput?: string,
  ) {
    if (!plainFileName(file)) throw new TranslateIpcError('INVALID_ARGUMENT', 'invalid file')
    const { project, entry } = await sourceEntry(dir, file)
    if ((await verifySource(dir, entry)) !== 'ok')
      throw new TranslateIpcError(
        'SOURCE_CHANGED',
        'check the original source before running the editor',
      )
    await listOnce(dir)
    signal.throwIfAborted()
    const workbook =
      entry.kind === 'editable' && ['.xls', '.tsv'].includes(extname(file).toLowerCase())
    const outputDir = join(dir, 'output')
    const prior =
      savedOutput ??
      (entry.kind !== 'editable' ||
      workbook ||
      entry.workingOutput?.targetLang === project.targetLang
        ? await latestResult(dir, entry, project.targetLang)
        : null)
    let output: string
    if (prior) {
      output = await existingOutputPath(outputDir, prior)
    } else if (entry.kind === 'image' || entry.kind === 'scan') {
      throw new TranslateIpcError('UNSUPPORTED_SOURCE', 'read this source with project OCR first')
    } else if (workbook) {
      const sourceDir = join(dir, 'source')
      const source = join(sourceDir, file)
      if (
        !(await lstat(sourceDir)).isDirectory() ||
        !(await lstat(outputDir)).isDirectory() ||
        !(await lstat(source)).isFile()
      )
        throw new TranslateIpcError('OPEN_FAILED', 'the workbook is not a local project file')
      output = await convertProjectWorkbook(source, outputDir, file, signal)
    } else {
      output = await prepareTranslationCopy(dir, file)
    }
    signal.throwIfAborted()
    return output
  }

  async function runDocumentRequest(
    args: Omit<ProjectDocumentRequest, 'requestId'>,
    signal: AbortSignal,
  ): Promise<string> {
    const dir = registeredDir(args?.dir)
    const file = requireString(args?.file, 'file')
    const prompt = requireString(args?.prompt, 'prompt')
    if (!prompt.trim() || !deps.runEditorRequest)
      throw new TranslateIpcError('INVALID_ARGUMENT', 'invalid editor request')
    const output = await resolveRequestOutput(dir, file, signal)
    return args.useWiki === false
      ? deps.runEditorRequest(output, prompt, signal, false)
      : deps.runEditorRequest(output, prompt, signal)
  }

  return {
    async batchOpenResult(args: Parameters<TranslateApi['batchOpenResult']>[0]) {
      const dir = registeredDir(args?.dir)
      const snapshot = batch.status(dir)
      const item = snapshot?.items.find(({ file }) => file === args.file)
      if (
        !snapshot?.id ||
        snapshot.id !== args.batchId ||
        !item ||
        (item.state !== 'saved' && item.state !== 'failed') ||
        !item.output
      )
        throw new TranslateIpcError('INVALID_ARGUMENT', 'Choose a saved result from this batch.')
      const project = await loadProject(dir)
      const entry = project.sources.find((source) => source.file === item.file)
      if (!entry || !plainFileName(entry.file))
        throw new TranslateIpcError('NOT_LISTED', 'The source is no longer in the project.')
      const sourceDir = join(dir, 'source')
      const source = join(sourceDir, entry.file)
      if (!(await lstat(sourceDir)).isDirectory() || !(await lstat(source)).isFile())
        throw new TranslateIpcError('SOURCE_MISSING', 'The original project file is missing.')
      const output = await existingOutputPath(join(dir, 'output'), item.output)
      const sample =
        args.layoutIndex === undefined ? undefined : item.layoutReview?.samples[args.layoutIndex]
      if (
        args.layoutIndex !== undefined &&
        (!Number.isSafeInteger(args.layoutIndex) ||
          !sample?.target ||
          !deps.openWordBox ||
          extname(output).toLowerCase() !== '.docx')
      )
        throw new TranslateIpcError('INVALID_ARGUMENT', 'Choose a text box from this result.')
      let left = source
      if (entry.kind === 'image') {
        if (
          !deps.batchImagePreview ||
          !IMAGE_SOURCE_EXTENSIONS.some((ext) => '.' + ext === extname(source).toLowerCase())
        )
          throw new TranslateIpcError('UNSUPPORTED_SOURCE', 'The source image cannot be previewed.')
        left = await deps.batchImagePreview(source)
      }
      const { outputTabId } = await openPair(left, output, viewDeps())
      noteRecent(dir, entry.file, item.output)
      if (sample?.target) await deps.openWordBox!(outputTabId, sample.target, sample.text)
    },
    async batchStatus(dir: string) {
      return batch.status(registeredDir(dir))
    },
    async batchStop(dir: string) {
      batch.stop(registeredDir(dir))
    },
    async batchSend(args: ProjectBatchSend, owner: number) {
      const dir = registeredDir(args?.dir)
      return batch.sendUnified(
        { ...args, dir },
        owner,
        async (items, prompt, conversation, signal, onText, onMutated) => {
          if (!deps.runBatchChat) throw new Error('The project batch assistant is unavailable.')
          const built = await instructionsForRequest(
            dir,
            prompt,
            undefined,
            args.useWiki,
            batch.instructions(dir),
          )
          const project = await loadProject(dir)
          return deps.runBatchChat({
            dir,
            owner,
            batchId: args.batchId,
            onText,
            onMutated,
            prompt,
            conversation,
            items,
            signal,
            instructions: [built.text, built.referencesText].filter(Boolean).join('\n\n'),
            ...(args.useWiki === false || project.useWiki === false ? { useWiki: false } : {}),
            resolveOutput: async (file) => {
              const item = items.find((item) => item.file === file)
              if (!item) throw new TranslateIpcError('INVALID_ARGUMENT', 'Choose a batch file.')
              return resolveRequestOutput(dir, file, signal, item.output)
            },
          })
        },
      )
    },
    async batchStart(args: ProjectBatchStart, owner: number) {
      const dir = registeredDir(args?.dir)
      const project = await loadProject(dir)
      const listed = new Set(project.sources.map((entry) => entry.file))
      const files = args.files === undefined ? [...listed] : args.files
      if (
        !Array.isArray(files) ||
        !files.length ||
        files.length > listed.size ||
        !files.every((file) => typeof file === 'string' && plainFileName(file) && listed.has(file))
      ) {
        throw new TranslateIpcError('INVALID_ARGUMENT', 'Choose documents from this project.')
      }
      await listOnce(dir)
      const approved = new Set<string>()
      return batch.start(
        dir,
        files,
        owner,
        async (file, signal, report) => {
          // Resolve symlinked material before scan detection or a converter reads it.
          const sourceFolder = join(dir, 'source'),
            outputFolder = join(dir, 'output')
          const sourcePath = join(sourceFolder, file)
          await mkdir(outputFolder, { recursive: true })
          if (
            !(await lstat(sourceFolder)).isDirectory() ||
            !(await lstat(outputFolder)).isDirectory() ||
            !(await lstat(sourcePath)).isFile()
          )
            throw new TranslateIpcError(
              'OPEN_FAILED',
              'The source or output is outside the project.',
            )
          const { project: current, entry } = await sourceEntry(dir, file)
          if (
            current.targetLang !== project.targetLang ||
            current.sourceLang !== project.sourceLang
          )
            throw new TranslateIpcError(
              'INVALID_ARGUMENT',
              'The project languages changed during translation.',
            )
          const integrity = await verifySource(dir, entry)
          if (integrity === 'missing')
            throw new TranslateIpcError('SOURCE_MISSING', 'The source copy is missing.')
          if (integrity === 'changed')
            throw new TranslateIpcError(
              'SOURCE_CHANGED',
              'Check the changed source before translation.',
            )
          signal.throwIfAborted()
          let outputPath: string
          const workbook =
            entry.kind === 'editable' && ['.xls', '.tsv'].includes(extname(file).toLowerCase())
          const lastOpened = lastOpenedOutput(deps.settingsPath(), dir, file)
          const prior =
            (lastOpened !== undefined && lastOpened !== file) ||
            entry.kind !== 'editable' ||
            workbook ||
            entry.workingOutput?.targetLang === current.targetLang
              ? await latestResult(dir, entry, current.targetLang, { lastOpened, knownOnly: true })
              : null
          if (prior) {
            outputPath = await existingOutputPath(outputFolder, prior)
          } else if (workbook) {
            outputPath = await convertProjectWorkbook(sourcePath, outputFolder, file, signal)
          } else if (entry.kind === 'editable') {
            outputPath = await prepareTranslationCopy(dir, file)
          } else {
            const media = deps.batchMedia
            if (!media)
              throw new TranslateIpcError(
                'TRANSLATE_FAILED',
                'PDF and OCR translation are unavailable.',
              )
            const output = await runBatchMedia({
              dir,
              project: current,
              source: entry,
              owner,
              signal,
              progress: (done, total, verified) =>
                report({
                  phase: entry.kind === 'pdf' ? 'translating' : 'ocr',
                  done,
                  total,
                  ...(verified && { verified }),
                }),
              media,
              confirm: async (kind, route, count) => {
                signal.throwIfAborted()
                const key = JSON.stringify([kind, route])
                if (approved.has(key)) return true
                const yes = await media.confirm({ kind, route, count, file, total: files.length })
                if (yes) approved.add(key)
                else batch.stop(dir)
                return yes && !signal.aborted
              },
              pdf: () => ({
                prepare: (d, f) => nonEditable().pdfPrepare(d, f, owner),
                store: (t, request) => nonEditable().pdfStore(t, request),
                write: (t, bilingual) => {
                  report({ phase: 'saving' })
                  return nonEditable().pdfWrite(t, bilingual)
                },
                release: (t) => nonEditable().pdfRelease(t),
                instructions: async (d, text, pdfToken) => {
                  const built = await instructionsForRequest(
                    d,
                    text,
                    pdfToken,
                    args.useWiki,
                    batch.instructions(dir),
                  )
                  return {
                    prompts: built.promptText,
                    material: built.materialText,
                    references: built.referencesText,
                  }
                },
              }),
              ocr: () => ({
                prepare: (d, names) => ocr().prepare(d, names, owner),
                start: (t, pages) => ocr().start(t, pages),
                pageImage: (t, index) => ocr().pageImage(t, index),
                write: (t, pages, placement) => ocr().write(t, pages, placement),
                release: (t) => ocr().release(t),
              }),
            })
            if (output.kind === 'saved') {
              await rememberWorkingOutput(dir, entry, current.targetLang, output.name)
              noteRecent(dir, file, output.name)
              return output.name
            }
            outputPath = output.path
          }
          signal.throwIfAborted()
          if (!deps.runBatchEditor)
            throw new TranslateIpcError('OPEN_FAILED', 'No document editor is available.')
          await rememberWorkingOutput(dir, entry, current.targetLang, basename(outputPath))
          const built = await instructionsForRequest(
            dir,
            file,
            undefined,
            args.useWiki,
            batch.instructions(dir),
          )
          const state = batch.status(dir)!
          await deps.runBatchEditor({
            owner,
            batchId: state.id!,
            instructions: [built.text, built.referencesText].filter(Boolean).join('\n\n'),
            conversation: (state.messages ?? [])
              .filter((m) => m.reply)
              .slice(-4)
              .map((m) => ({ prompt: m.prompt.slice(0, 2000), reply: m.reply!.slice(0, 2000) })),
            ...(current.choices
              ? {
                  choices: {
                    ...(current.choices.outputMode
                      ? { outputMode: current.choices.outputMode }
                      : {}),
                    ...(current.choices.bilingual ? { bilingual: current.choices.bilingual } : {}),
                  },
                }
              : {}),
            ...(args.useWiki === false || current.useWiki === false ? { useWiki: false } : {}),
            dir,
            file,
            outputPath,
            sourceLang: project.sourceLang,
            targetLang: project.targetLang,
            signal,
            report,
          })
          noteRecent(dir, file, basename(outputPath))
          return basename(outputPath)
        },
        args.retry === true && args.files !== undefined,
        args.rerunBatchId,
        args.instructions,
      )
    },
    async list(): Promise<TranslateProjectListEntry[]> {
      const out: TranslateProjectListEntry[] = []
      for (const entry of readTranslationProjects(deps.settingsPath())) {
        let status: TranslateProjectListEntry['status']
        let name = basename(entry.dir)
        let sourceLang = ''
        let targetLang = ''
        let sourceCount = 0
        let referenceCount = 0
        try {
          status = await projectStatus(entry.dir)
          if (status === 'ok') {
            const project = await loadProject(entry.dir)
            name = project.name
            sourceLang = project.sourceLang
            targetLang = project.targetLang
            sourceCount = project.sources.length
            referenceCount = project.references.length
          }
        } catch {
          status = 'invalid'
        }
        out.push({
          dir: entry.dir,
          name,
          status,
          sourceLang,
          targetLang,
          lastOpened: entry.lastOpened,
          sourceCount,
          referenceCount,
        })
      }
      return out
    },

    async create(args: TranslateCreateArgs): Promise<{ dir: string }> {
      // only a folder the person picked in the dialog is accepted as the parent
      const parentToken = requireString(args?.parentToken, 'parentToken')
      const parentDir = parentPicks.path(parentToken, 0)
      if (!parentDir)
        throw new TranslateIpcError(
          'NOT_REGISTERED',
          'the parent folder was not picked (or the pick expired)',
        )
      const name = requireString(args.name, 'name')
      const sourceLang = requireString(args.sourceLang, 'sourceLang')
      const targetLang = requireString(args.targetLang, 'targetLang')
      const { dir } = await createProject(
        parentDir,
        name,
        sourceLang,
        targetLang,
        deps.defaultOcrProvider ? { kind: 'ai', provider: deps.defaultOcrProvider() } : undefined,
      )
      const path = deps.settingsPath()
      try {
        const rest = readTranslationProjects(path).filter((e) => fold(e.dir) !== fold(dir))
        writeTranslationProjects(path, [...rest, { dir, lastOpened: deps.now() }])
      } catch (err) {
        // the folder this call just made is not registered: remove it so a retry with the
        // same name does not meet PROJECT_EXISTS. Best effort; the first failure is reported.
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        throw err
      }
      parentPicks.consume(parentToken, 0)
      // the app just made this folder at the person's request: list it as a project
      // folder so the AI panels carry its context
      await listOnce(dir)
      return { dir }
    },

    async remove(args: TranslateRemoveArgs): Promise<void> {
      const dir = registeredDir(args?.dir)
      // deleting under an open tab loses its unsaved edits, and a later save would make
      // files again in a half-deleted folder: the tabs are closed first
      if (batch.busy(dir)) throw new TranslateIpcError('TRANSLATE_BUSY', 'Translation is running.')
      if (args.deleteFolder === true && deps.isPathOpen?.(dir))
        throw new TranslateIpcError(
          'PROJECT_IN_USE',
          'documents of this project are open; close them before deleting the folder',
        )
      const dropEntry = () => {
        batch.forget(dir)
        const path = deps.settingsPath()
        writeTranslationProjects(
          path,
          readTranslationProjects(path).filter((e) => fold(e.dir) !== fold(dir)),
        )
      }
      // the folder leaves the project list too, before it may be deleted (while its path
      // still resolves); its trust record stays, as with "Remove from list". A failure
      // there does not keep the translation entry.
      try {
        await deps.projects?.unlist(dir)
      } catch {
        // the project list keeps the folder; the person can remove it there
      }
      if (args.deleteFolder !== true) return dropEntry()
      // removeProject refuses a folder without a valid project file; that and
      // a vanished folder still drop the entry so it never gets stuck
      await withProjectLock(dir, async () => {
        try {
          await removeProject(dir, { deleteFolder: true })
        } catch (err) {
          if (!(err instanceof NotAProjectError)) {
            dropEntry()
            throw err
          }
        }
        dropEntry()
      })
    },

    async getSystemPrompt(): Promise<string> {
      return readTranslationSystemPrompt(deps.settingsPath())
    },

    async setSystemPrompt(text: string): Promise<void> {
      if (typeof text !== 'string')
        throw new TranslateIpcError('INVALID_ARGUMENT', 'the system prompt must be a string')
      writeTranslationSystemPrompt(deps.settingsPath(), text)
    },

    async getProject(dir: string): Promise<ProjectFile> {
      const registered = registeredDir(dir)
      const project = await loadProject(registered)
      try {
        touch(registered)
      } catch {
        // an unwritable settings file must not fail a read that succeeded
      }
      return project
    },

    async updateSettings(args: TranslateUpdateSettingsArgs): Promise<ProjectFile> {
      const dir = registeredDir(args?.dir)
      const patch: unknown = args.patch
      if (typeof patch !== 'object' || patch === null || Array.isArray(patch))
        throw new TranslateIpcError('INVALID_ARGUMENT', 'patch must be an object')
      const keys = Object.keys(patch)
      const unknown = keys.find((k) => !SETTINGS_KEYS.includes(k))
      if (unknown) throw new TranslateIpcError('INVALID_ARGUMENT', `cannot change "${unknown}"`)
      const fields = patch as Record<string, unknown>
      for (const key of ['projectPrompt', 'sourceLang', 'targetLang']) {
        const v = fields[key]
        if (v === undefined) continue
        if (typeof v !== 'string' || (key !== 'projectPrompt' && v === ''))
          throw new TranslateIpcError('INVALID_ARGUMENT', `${key} is not valid`)
      }
      if ('useWiki' in fields && typeof fields.useWiki !== 'boolean')
        throw new TranslateIpcError('INVALID_ARGUMENT', 'useWiki must be a boolean')
      const style = fields.writingStyle
      if (
        style !== undefined &&
        typeof style === 'object' &&
        style !== null &&
        typeof (style as { custom?: unknown }).custom === 'string' &&
        (style as { custom: string }).custom.length > WRITING_STYLE_CUSTOM_MAX
      )
        throw new TranslateIpcError('INVALID_ARGUMENT', 'writingStyle.custom is too long')
      // the kept answers replace the stored set as a whole: a reset sends the set without one item
      const choices = fields.choices
      if (
        choices !== undefined &&
        (typeof choices !== 'object' || choices === null || Array.isArray(choices))
      )
        throw new TranslateIpcError('INVALID_ARGUMENT', 'choices must be an object')
      // read-modify-write under the project lock so a concurrent material change survives
      return withProjectLock(dir, async () => {
        const current = await loadProject(dir)
        const merged = { ...current }
        for (const key of keys) (merged as Record<string, unknown>)[key] = fields[key]
        // an empty set is no field at all: the parser drops it, the merge must not keep the old one
        if (choices !== undefined && Object.keys(choices).length === 0) delete merged.choices
        let checked: ProjectFile
        try {
          // the same parser that reads project.json validates the new ocr value
          checked = parseProjectFile(JSON.stringify(merged))
        } catch {
          throw new TranslateIpcError('INVALID_ARGUMENT', 'the settings are not valid')
        }
        await saveProject(dir, checked)
        return checked
      })
    },

    async rename(args: TranslateRenameArgs): Promise<ProjectFile> {
      const dir = registeredDir(args?.dir)
      const name = validDisplayName(args.name)
      return withProjectLock(dir, async () => {
        const current = await loadProject(dir)
        const next = { ...current, name }
        await saveProject(dir, next)
        return next
      })
    },

    async learnProjectFinals(dirArg: string): Promise<WikiFinalResult[]> {
      const dir = registeredDir(dirArg)
      const learn = deps.learnFinalPaths
      if (isAdHocDir(dir) || !learn)
        throw new TranslateIpcError('INVALID_ARGUMENT', 'Project learning is unavailable.')
      if (batch.busy(dir))
        throw new TranslateIpcError('TRANSLATE_BUSY', 'A project translation is still running.')
      const key = fold(dir)
      const active = projectLearning.get(key)
      if (active) return active

      const task = (async () => {
        const project = await loadProject(dir)
        const projectDir = await realpath(dir)
        const { paths, outputNames } = await projectFinalOutputs(projectDir, project)
        if (!paths.length) return []
        const sourceHashes = Object.fromEntries(
          project.sources.map(({ file, sha256 }) => [file, sha256]),
        )
        return learn(paths, { projectDir, sourceHashes, outputNames })
      })().finally(() => projectLearning.delete(key))
      projectLearning.set(key, task)
      return task
    },

    async addWikiReferences(dirArg: string): Promise<ProjectFile | null> {
      const dir = registeredDir(dirArg)
      if (!deps.wikiReferenceDirectory)
        throw new TranslateIpcError('INVALID_ARGUMENT', 'translation wiki is unavailable')
      const notes = await realpath(await deps.wikiReferenceDirectory())
      const picked = await deps.showOpenDialog({
        defaultPath: notes,
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      })
      if (picked.canceled || picked.filePaths.length === 0) return null
      const paths = new Map<string, BigIntStats>()
      for (const path of picked.filePaths) {
        const info = await lstat(path, { bigint: true }).catch(() => null)
        if (
          !isAbsolute(path) ||
          extname(path).toLowerCase() !== '.md' ||
          !info?.isFile() ||
          info.nlink !== 1n
        )
          throw new TranslateIpcError('INVALID_ARGUMENT', 'select a note in the translation wiki')
        const actual = await realpath(path)
        if (fold(dirname(actual)) !== fold(notes))
          throw new TranslateIpcError('INVALID_ARGUMENT', 'select a note in the translation wiki')
        paths.set(actual, info)
      }
      registeredDir(dir)
      const refs = join(dir, 'references')
      if (
        !(await lstat(refs)).isDirectory() ||
        fold(await realpath(refs)) !== fold(join(await realpath(dir), 'references'))
      )
        throw new TranslateIpcError('INVALID_ARGUMENT', 'invalid reference folder')
      let project = await loadProject(dir)
      for (const [path, selected] of paths) {
        const handle = await open(
          path,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        )
        try {
          const current = await handle.stat({ bigint: true })
          if (
            !current.isFile() ||
            current.nlink !== 1n ||
            current.dev !== selected.dev ||
            current.ino !== selected.ino
          )
            throw new TranslateIpcError('INVALID_ARGUMENT', 'the selected wiki note changed')
          project = await addReference(dir, path, { wikiExample: true, sourceHandle: handle })
        } finally {
          await handle.close()
        }
      }
      await refreshReferences(dir, convert)
      return project
    },

    async addMaterial(args: TranslateAddMaterialArgs): Promise<ProjectFile> {
      const dir = registeredDir(args?.dir)
      const kind = requireKind(args.kind)
      const token = requireString(args.token, 'token')
      // only a file the person picked, for this same kind, is ever copied
      const path =
        materialPicks.meta(token) === kind ? materialPicks.path(token, args.index) : undefined
      if (!path)
        throw new TranslateIpcError(
          'NOT_REGISTERED',
          'the file was not picked (or the pick expired or was already used)',
        )
      const info = await stat(path).catch(() => null)
      if (!info?.isFile())
        throw new TranslateIpcError('INVALID_ARGUMENT', 'the chosen file does not exist')
      const next =
        kind === 'source'
          ? await addSource(dir, path)
          : kind === 'reference'
            ? await addReference(dir, path, { convert })
            : await addGlossary(dir, path)
      materialPicks.consume(token, args.index)
      return next
    },

    async pickMaterials(kindArg: TranslateMaterialKind): Promise<TranslatePickedMaterials | null> {
      const kind = requireKind(kindArg)
      const res = await deps.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        filters: FILTERS[kind],
      })
      const paths = res.filePaths.filter((p) => isAbsolute(p))
      if (res.canceled || paths.length === 0) return null
      return { token: materialPicks.add(kind, paths), names: paths.map((p) => basename(p)) }
    },

    async pickParentDir(): Promise<TranslatePickedParentDir | null> {
      const res = await deps.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
      const dir = res.filePaths[0]
      if (res.canceled || !dir || !isAbsolute(dir)) return null
      return { token: parentPicks.add(null, [dir]), dir }
    },

    async makeFolder(args: TranslateMakeFolderArgs): Promise<TranslatePickedParentDir> {
      // only inside a folder the person picked in the dialog (or made here from one)
      const parentToken = requireString(args?.parentToken, 'parentToken')
      const parentDir = parentPicks.path(parentToken, 0)
      if (!parentDir)
        throw new TranslateIpcError(
          'NOT_REGISTERED',
          'the parent folder was not picked (or the pick expired)',
        )
      const dir = await makeFolder(parentDir, requireString(args.name, 'name'))
      return { token: parentPicks.add(null, [dir]), dir }
    },

    runDocumentRequest,

    async openTranslation(
      args: TranslateOpenTranslationArgs,
    ): Promise<TranslateOpenTranslationResult> {
      const dir = registeredDir(args?.dir)
      const file = requireString(args.file, 'file')
      const view = viewDeps()
      // the source entry (and its hash) comes from project.json, never from the renderer;
      // a PDF is checked for a scan the first time (recorded in project.json)
      const { project, entry } = await sourceEntry(dir, file)
      // a project made before listing existed (or whose listing failed) is listed now, once
      await listOnce(dir)
      const result = await openTranslation(dir, entry, view, {
        ocr: project.ocr,
        targetLang: project.targetLang,
      })
      if (result.flow === 'edit') {
        if (result.output)
          await rememberWorkingOutput(dir, entry, project.targetLang, result.output)
        noteRecent(dir, entry.file, result.output ?? entry.file)
      }
      return result
    },

    async openResult(args: TranslateOpenResultArgs): Promise<TranslateOpenResultAnswer> {
      const dir = registeredDir(args?.dir)
      const file = requireString(args.file, 'file')
      const view = viewDeps()
      const { project, entry } = await sourceEntry(dir, file)
      const answer = await openTranslationResult(dir, entry, args.output, view, project.targetLang)
      // openTranslationResult accepted `output`, so it is a plain file name here
      if (typeof args.output === 'string') {
        await rememberWorkingOutput(dir, entry, project.targetLang, args.output)
        noteRecent(dir, entry.file, args.output)
      }
      return answer
    },

    async recent(): Promise<TranslateRecentDocument[]> {
      return listRecentDocuments(deps.settingsPath())
    },

    /** The translation becomes the original: copied into source/, its hash recorded. */
    async adoptOutputAsSource(args: { dir: string; file: string }): Promise<void> {
      const dir = registeredDir(args?.dir)
      const file = requireString(args.file, 'file')
      if (!plainFileName(file)) throw new TranslateIpcError('INVALID_ARGUMENT', 'bad file name')
      await withProjectLock(dir, async () => {
        const current = await loadProject(dir)
        const entry = current.sources.find((src) => src.file === file)
        if (!entry || entry.kind !== 'editable')
          throw new TranslateIpcError('INVALID_ARGUMENT', 'not an editable source of the project')
        if ((await verifySource(dir, entry)) !== 'missing')
          throw new TranslateIpcError('INVALID_ARGUMENT', 'the original is not missing')
        const sha256 = await adoptOutputAsSource(dir, file)
        await saveProject(dir, {
          ...current,
          sources: current.sources.map((src) => (src.file === file ? { ...src, sha256 } : src)),
        })
      })
    },

    /** Only the list entry goes; the project and its files are never touched. */
    async forgetRecent(args: { dir: string; file: string }): Promise<void> {
      if (typeof args?.dir !== 'string' || typeof args?.file !== 'string') return
      forgetRecentDocument(deps.settingsPath(), { dir: args.dir, file: args.file })
    },

    async setSourceKind(args: TranslateSetSourceKindArgs): Promise<ProjectFile> {
      const dir = registeredDir(args?.dir)
      return nonEditable().setKind(dir, args.file, args.kind)
    },

    async instructionsFor(args: TranslateInstructionsForArgs): Promise<TranslateInstructions> {
      const dir = registeredDir(args?.dir)
      const text = args.text
      if (typeof text !== 'string' || text.length > INSTRUCTIONS_TEXT_LIMIT)
        throw new TranslateIpcError('INVALID_ARGUMENT', 'the request text is not valid')
      const settingsPath = deps.settingsPath()
      const built = await instructionsForRequest(dir, text, args.pdfToken)
      const project = await loadProject(dir)
      const statuses = await referenceStatuses(dir).catch(() => ({}) as Record<string, string>)
      return {
        prompts: built.promptText,
        material: built.materialText,
        references: built.referencesText,
        summary: {
          systemPrompt: readTranslationSystemPrompt(settingsPath).trim() !== '',
          projectPrompt: project.projectPrompt.trim() !== '',
          glossaryTotal: built.glossaryTotal,
          glossaryLimit: DEFAULT_GLOSSARY_LIMIT,
          referenceNames: [...project.references],
          referenceConverted: project.references.filter((r) => statuses[r] === 'converted').length,
        },
      }
    },

    async referenceStatus(dirArg: string): Promise<Record<string, TranslateReferenceStatus>> {
      const dir = registeredDir(dirArg)
      return refreshReferences(dir, convert)
    },

    async referenceText(args: TranslateReferenceTextArgs): Promise<TranslateReferenceText> {
      const dir = registeredDir(args?.dir)
      const file = requireString(args.file, 'file')
      const project = await loadProject(dir)
      const text = project.references.includes(file)
        ? await readConvertedReference(dir, file)
        : null
      if (text === null)
        throw new TranslateIpcError('NOT_LISTED', 'this reference has no converted text')
      const truncated = text.length > REFERENCE_VIEW_MAX_CHARS
      return { text: truncated ? text.slice(0, REFERENCE_VIEW_MAX_CHARS) : text, truncated }
    },

    /** read-only: picture counts from the zip's central directory, never sent anywhere */
    async pictureInfo(dirArg: string): Promise<TranslatePictureInfo[]> {
      const dir = registeredDir(dirArg)
      const project = await loadProject(dir)
      return pictures.forProject(dir, project)
    },

    async pickExisting(): Promise<TranslateAdoptedProject | null> {
      const picked = await pickFolder()
      return picked === null ? null : adopt(picked)
    },

    async relocate(args: TranslateRelocateArgs): Promise<TranslateAdoptedProject | null> {
      const dir = registeredDir(args?.dir)
      const picked = await pickFolder()
      return picked === null ? null : adopt(picked, dir)
    },

    /** `owner`: the webContents id that asks; its translations end when it goes */
    async pdfPrepare(args: TranslatePdfPrepareArgs, owner?: number) {
      const service = nonEditable()
      const dir = registeredDir(args?.dir)
      return service.pdfPrepare(dir, args.file, owner)
    },

    async pdfStore(args: TranslatePdfStoreArgs) {
      return nonEditable().pdfStore(args?.token, args?.request)
    },

    async pdfWrite(args: TranslatePdfWriteArgs) {
      return nonEditable().pdfWrite(args?.token, args?.bilingual)
    },

    async pdfRelease(token: string): Promise<void> {
      return nonEditable().pdfRelease(token)
    },

    async setPaneHidden(args: TranslateSetPaneHiddenArgs): Promise<void> {
      const side = args?.side
      if (side !== 'left' && side !== 'right')
        throw new TranslateIpcError('INVALID_ARGUMENT', 'side must be left or right')
      if (typeof args.hidden !== 'boolean')
        throw new TranslateIpcError('INVALID_ARGUMENT', 'hidden must be true or false')
      if (!viewDeps().setPaneHidden(side, args.hidden))
        throw new TranslateIpcError('INVALID_ARGUMENT', 'no translation view is shown')
    },

    /** `owner`: the webContents id that asks; its listings end when it goes (ocrForgetOwner) */
    async ocrPrepare(args: TranslateOcrPrepareArgs, owner?: number) {
      const service = ocr()
      const dir = registeredDir(args?.dir)
      return service.prepare(dir, args.files, owner)
    },

    async ocrForgetOwner(owner: number): Promise<void> {
      batch.stopOwner(owner)
      ocrService?.forgetOwner(owner)
      nonEditableService?.forgetOwner(owner)
    },

    async ocrStart(args: TranslateOcrStartArgs): Promise<void> {
      return ocr().start(args?.token, args?.pages)
    },

    async ocrPageImage(args: TranslateOcrPageImageArgs) {
      return ocr().pageImage(args?.token, args?.index)
    },

    async ocrPreview(args: TranslateOcrPageImageArgs) {
      return ocr().preview(args?.token, args?.index)
    },

    async ocrPreviewLarge(args: TranslateOcrPageImageArgs) {
      return ocr().previewLarge(args?.token, args?.index)
    },

    async ocrWrite(args: TranslateOcrWriteArgs) {
      return ocr().write(args?.token, args?.pages, args?.placement)
    },

    async ocrRecommend(args: TranslateOcrStartArgs) {
      return ocr().recommend(args?.token, args?.pages)
    },

    async exportTranslation(args: TranslateExportArgs): Promise<TranslateExportResult> {
      const exporter = deps.exportTranslation
      if (!exporter) throw new TranslateIpcError('OPEN_FAILED', 'exporting is not available here')
      if (args && 'outputPath' in args) {
        // a translation tab's own output file: main finds the project and the source from its path
        const outputPath = requireString(args.outputPath, 'outputPath')
        const name = basename(outputPath)
        if (
          !isAbsolute(outputPath) ||
          !plainFileName(name) ||
          basename(dirname(outputPath)) !== 'output'
        )
          throw new TranslateIpcError('INVALID_ARGUMENT', 'this is not a translation output file')
        const dir = registeredDir(dirname(dirname(outputPath)))
        const project = await loadProject(dir)
        const listed = project.sources.find((s) => s.file === name)
        const resolved = listed
          ? await sourceEntry(dir, listed.file)
          : await (async () => {
              for (const s of project.sources) {
                const r = await sourceEntry(dir, s.file)
                if (isResultOf(r.entry, name, project.targetLang)) return r
              }
              return null
            })()
        if (!resolved)
          throw new TranslateIpcError('NOT_LISTED', 'no source of the project made this file')
        return exportTranslation(dir, resolved.entry, name, project.targetLang, exporter)
      }
      const dir = registeredDir(args?.dir)
      const file = requireString(args.file, 'file')
      const { project, entry } = await sourceEntry(dir, file)
      return exportTranslation(dir, entry, args.output, project.targetLang, exporter)
    },

    async ocrPopupClosed(senderId: number): Promise<void> {
      deps.onOcrPopupClosed?.(senderId)
    },

    async ocrPopupResult(senderId: number, result: unknown): Promise<void> {
      deps.onOcrPopupResult?.(senderId, checkOcrPopupResult(result))
    },

    async ocrRelease(token: string): Promise<void> {
      return ocr().release(token)
    },

    async removeMaterial(args: TranslateRemoveMaterialArgs): Promise<ProjectFile> {
      const dir = registeredDir(args?.dir)
      const kind = requireKind(args.kind)
      const file = requireString(args.file, 'file')
      if (kind === 'source' && batch.busy(dir))
        throw new TranslateIpcError(
          'TRANSLATE_BUSY',
          'Stop the translation before removing its source.',
        )
      if (kind === 'source') return removeSource(dir, file)
      if (kind === 'reference') return removeReference(dir, file, { convert })
      return removeGlossary(dir, file)
    },
  }
}

/** the part of a webContents the OCR channels watch */
export interface OcrSender {
  id: number
  once(event: 'destroyed', listener: () => void): unknown
  on(event: 'render-process-gone', listener: () => void): unknown
}

/** the part of an IPC event the sender check reads */
interface TranslateIpcEvent {
  sender: unknown
}

/**
 * Register the `translate:` channels. Every channel answers only the shell
 * window (the home screen, its translation dialogs and the tab strip, as the
 * `mcp-servers:*` settings channels do): `isShellSender` is false for an
 * editor tab, the manual tab or any other window, and the call is refused
 * before the handler runs.
 */
export function registerTranslateIpc(
  ipc: Pick<IpcMain, 'handle'>,
  deps: TranslateIpcDeps,
  isShellSender: (sender: unknown) => boolean,
  isWikiSender = isShellSender,
): void {
  const h = createTranslateHandlers(deps)
  const handle = (
    channel: string,
    answer: (event: TranslateIpcEvent, ...args: never[]) => unknown,
    allowed = isShellSender,
  ): void => {
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!allowed(event.sender))
        return Promise.reject(
          new TranslateIpcError('INVALID_ARGUMENT', 'this window cannot use the translation tool'),
        )
      return answer(event, ...(args as never[]))
    })
  }
  // an OCR listing or run belongs to the window that made it: closing or crashing that
  // window ends it at once instead of after the idle expiry
  const documentRuns = new Map<number, { id: string; controller: AbortController }>()
  const watched = new Set<number>()
  const watchOcrSender = (sender: OcrSender): number => {
    const id = sender.id
    if (!watched.has(id)) {
      watched.add(id)
      const stopEditor = () => documentRuns.get(id)?.controller.abort()
      sender.once('destroyed', () => {
        stopEditor()
        watched.delete(id)
        void h.ocrForgetOwner(id)
      })
      sender.on('render-process-gone', () => {
        stopEditor()
        void h.ocrForgetOwner(id)
      })
    }
    return id
  }
  let learning: Promise<WikiFinalResult[]> | undefined
  handle(
    TRANSLATE_CHANNELS.learnFinals,
    (_event, ...args) => {
      if (args.length || !deps.learnFinalPaths)
        throw new TranslateIpcError('INVALID_ARGUMENT', 'invalid finished-document import')
      const learn = deps.learnFinalPaths
      learning ??= (async () => {
        const extensions = Object.values(ROUTED_EXTENSIONS).flat()
        const picked = await deps.showOpenDialog({
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: extensions.map((ext) => ext.toUpperCase()).join(', '), extensions }],
        })
        if (picked.canceled || !picked.filePaths.length) return []
        return learn([...new Set(picked.filePaths)])
      })().finally(() => {
        learning = undefined
      })
      return learning
    },
    isWikiSender,
  )
  handle(
    TRANSLATE_CHANNELS.learnProjectFinals,
    (_e, dir: string, ...extra) => {
      if (extra.length)
        throw new TranslateIpcError('INVALID_ARGUMENT', 'Expected a translation project folder.')
      return h.learnProjectFinals(dir)
    },
    isWikiSender,
  )
  handle(
    TRANSLATE_CHANNELS.addWikiReferences,
    (_e, dir: string) => h.addWikiReferences(dir),
    isWikiSender,
  )
  handle(
    TRANSLATE_CHANNELS.maintainWiki,
    async (_event, action: unknown, ...extra) => {
      if (extra.length || (action !== 'initialize' && action !== 'repair') || !deps.maintainWiki)
        throw new TranslateIpcError('INVALID_ARGUMENT', 'invalid translation wiki action')
      await deps.maintainWiki(action)
    },
    isWikiSender,
  )
  for (const action of ['openWiki', 'resumeWiki'] as const) {
    handle(
      TRANSLATE_CHANNELS[action],
      async (_event, ...args) => {
        if (args.length || !deps.wiki)
          throw new TranslateIpcError('INVALID_ARGUMENT', 'invalid translation wiki request')
        return deps.wiki[action]()
      },
      isWikiSender,
    )
  }
  handle(
    TRANSLATE_CHANNELS.batchStart,
    (e, args: ProjectBatchStart) => h.batchStart(args, watchOcrSender(e.sender as OcrSender)),
    isWikiSender,
  )
  handle(
    TRANSLATE_CHANNELS.batchSend,
    (e, args: ProjectBatchSend) => h.batchSend(args, watchOcrSender(e.sender as OcrSender)),
    isWikiSender,
  )
  handle(
    TRANSLATE_CHANNELS.batchOpenResult,
    (_e, args: Parameters<TranslateApi['batchOpenResult']>[0]) => h.batchOpenResult(args),
  )
  handle(TRANSLATE_CHANNELS.batchStatus, (_e, dir: string) => h.batchStatus(dir), isWikiSender)
  handle(TRANSLATE_CHANNELS.batchStop, (_e, dir: string) => h.batchStop(dir), isWikiSender)
  handle(TRANSLATE_CHANNELS.list, () => h.list())
  handle(TRANSLATE_CHANNELS.recent, () => h.recent())
  handle(TRANSLATE_CHANNELS.adoptOutputAsSource, (_e, args: { dir: string; file: string }) =>
    h.adoptOutputAsSource(args),
  )
  handle(TRANSLATE_CHANNELS.forgetRecent, (_e, args: { dir: string; file: string }) =>
    h.forgetRecent(args),
  )
  handle(TRANSLATE_CHANNELS.create, (_e, args: TranslateCreateArgs) => h.create(args))
  handle(TRANSLATE_CHANNELS.remove, (_e, args: TranslateRemoveArgs) => h.remove(args))
  handle(TRANSLATE_CHANNELS.getSystemPrompt, () => h.getSystemPrompt())
  handle(TRANSLATE_CHANNELS.setSystemPrompt, (_e, text: string) => h.setSystemPrompt(text))
  handle(TRANSLATE_CHANNELS.getProject, (_e, dir: string) => h.getProject(dir))
  handle(TRANSLATE_CHANNELS.updateSettings, (_e, args: TranslateUpdateSettingsArgs) =>
    h.updateSettings(args),
  )
  handle(TRANSLATE_CHANNELS.rename, (_e, args: TranslateRenameArgs) => h.rename(args))
  handle(TRANSLATE_CHANNELS.addMaterial, (_e, args: TranslateAddMaterialArgs) =>
    h.addMaterial(args),
  )
  handle(TRANSLATE_CHANNELS.removeMaterial, (_e, args: TranslateRemoveMaterialArgs) =>
    h.removeMaterial(args),
  )
  handle(TRANSLATE_CHANNELS.pickMaterials, (_e, kind: TranslateMaterialKind) =>
    h.pickMaterials(kind),
  )
  handle(TRANSLATE_CHANNELS.pickParentDir, () => h.pickParentDir())
  handle(TRANSLATE_CHANNELS.makeFolder, (_e, args: TranslateMakeFolderArgs) => h.makeFolder(args))
  handle(TRANSLATE_CHANNELS.runDocumentRequest, async (event, args: ProjectDocumentRequest) => {
    const owner = watchOcrSender(event.sender as OcrSender)
    if (!args || typeof args.requestId !== 'string' || !args.requestId || documentRuns.has(owner))
      throw new TranslateIpcError(
        'INVALID_ARGUMENT',
        'another document request is running or the request is invalid',
      )
    const controller = new AbortController()
    documentRuns.set(owner, { id: args.requestId, controller })
    try {
      return await h.runDocumentRequest(args, controller.signal)
    } finally {
      documentRuns.delete(owner)
    }
  })
  handle(TRANSLATE_CHANNELS.cancelDocumentRequest, (event, requestId: string) => {
    const run = documentRuns.get((event.sender as OcrSender).id)
    if (run && run.id === requestId) run.controller.abort()
  })
  handle(TRANSLATE_CHANNELS.openTranslation, (_e, args: TranslateOpenTranslationArgs) =>
    h.openTranslation(args),
  )
  handle(TRANSLATE_CHANNELS.setPaneHidden, (_e, args: TranslateSetPaneHiddenArgs) =>
    h.setPaneHidden(args),
  )
  handle(TRANSLATE_CHANNELS.ocrPrepare, (e, args: TranslateOcrPrepareArgs) =>
    h.ocrPrepare(args, watchOcrSender(e.sender as unknown as OcrSender)),
  )
  handle(TRANSLATE_CHANNELS.ocrStart, (_e, args: TranslateOcrStartArgs) => h.ocrStart(args))
  handle(TRANSLATE_CHANNELS.ocrPageImage, (_e, args: TranslateOcrPageImageArgs) =>
    h.ocrPageImage(args),
  )
  handle(TRANSLATE_CHANNELS.ocrPreview, (_e, args: TranslateOcrPageImageArgs) => h.ocrPreview(args))
  handle(TRANSLATE_CHANNELS.ocrPreviewLarge, (_e, args: TranslateOcrPageImageArgs) =>
    h.ocrPreviewLarge(args),
  )
  handle(TRANSLATE_CHANNELS.ocrWrite, (_e, args: TranslateOcrWriteArgs) => h.ocrWrite(args))
  handle(TRANSLATE_CHANNELS.ocrRecommend, (_e, args: TranslateOcrStartArgs) => h.ocrRecommend(args))
  handle(TRANSLATE_CHANNELS.ocrRelease, (_e, token: string) => h.ocrRelease(token))
  handle(TRANSLATE_CHANNELS.ocrPopupClosed, (e) => h.ocrPopupClosed((e.sender as OcrSender).id))
  handle(TRANSLATE_CHANNELS.ocrPopupResult, (e, result: unknown) =>
    h.ocrPopupResult((e.sender as OcrSender).id, result),
  )
  handle(TRANSLATE_CHANNELS.exportTranslation, (_e, args: TranslateExportArgs) =>
    h.exportTranslation(args),
  )
  handle(TRANSLATE_CHANNELS.instructionsFor, (_e, args: TranslateInstructionsForArgs) =>
    h.instructionsFor(args),
  )
  handle(TRANSLATE_CHANNELS.pdfPrepare, (e, args: TranslatePdfPrepareArgs) =>
    h.pdfPrepare(args, watchOcrSender(e.sender as unknown as OcrSender)),
  )
  handle(TRANSLATE_CHANNELS.pdfStore, (_e, args: TranslatePdfStoreArgs) => h.pdfStore(args))
  handle(TRANSLATE_CHANNELS.pdfWrite, (_e, args: TranslatePdfWriteArgs) => h.pdfWrite(args))
  handle(TRANSLATE_CHANNELS.pdfRelease, (_e, token: string) => h.pdfRelease(token))
  handle(TRANSLATE_CHANNELS.openResult, (_e, args: TranslateOpenResultArgs) => h.openResult(args))
  handle(TRANSLATE_CHANNELS.setSourceKind, (_e, args: TranslateSetSourceKindArgs) =>
    h.setSourceKind(args),
  )
  handle(TRANSLATE_CHANNELS.pickExisting, () => h.pickExisting())
  handle(TRANSLATE_CHANNELS.relocate, (_e, args: TranslateRelocateArgs) => h.relocate(args))
  handle(TRANSLATE_CHANNELS.referenceStatus, (_e, dir: string) => h.referenceStatus(dir))
  handle(TRANSLATE_CHANNELS.referenceText, (_e, args: TranslateReferenceTextArgs) =>
    h.referenceText(args),
  )
  handle(TRANSLATE_CHANNELS.pictureInfo, (_e, dir: string) => h.pictureInfo(dir))
}
