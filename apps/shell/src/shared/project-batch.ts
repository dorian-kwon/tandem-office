import type { EditorBoxReview } from '@genoffice/project-store/editor-run'
export type ProjectBatchItemState = 'waiting' | 'running' | 'saved' | 'failed' | 'stopped'
export interface ProjectBatchActivity {
  phase?: 'opening' | 'ocr' | 'translating' | 'saving'
  /** The editor checked this output for remaining source text after the last edit. */
  verified?: boolean
  /** File confirmed on disk by the editor after saving its edits. */
  savedOutput?: string
  /** null when the saved Word output could not be measured. */
  layoutReview?: EditorBoxReview | null
  operations?: number
  done?: number
  total?: number
}
export interface ProjectBatchItem extends ProjectBatchActivity {
  file: string
  state: ProjectBatchItemState
  output?: string
  reviewSamples?: { location: string; text: string }[]
  error?: string
}
export interface ProjectBatchSnapshot {
  id?: string
  messages?: ProjectBatchMessage[]
  dir: string
  running: boolean
  stopping: boolean
  items: ProjectBatchItem[]
}
export interface ProjectBatchStart {
  instructions?: string
  useWiki?: boolean
  dir: string
  files?: string[]
  retry?: boolean
  rerunBatchId?: string
}

export interface ProjectBatchSend {
  useWiki?: boolean
  dir: string
  batchId: string
  prompt: string
  files: string[]
}
export interface ProjectBatchMessage {
  id: string
  prompt: string
  reply?: string
  partialReply?: string
  targets: {
    file: string
    state: 'queued' | 'running' | 'done' | 'failed' | 'stopped'
    reply?: string
    error?: string
  }[]
}
