import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test, type ElectronApplication } from '@playwright/test'
import type { WebContentsView } from 'electron'
import { closeAndSaveVideo, launchShell } from './helpers'

function visibleDocument(app: ElectronApplication) {
  return app.evaluate(async ({ BrowserWindow }) => {
    const views = BrowserWindow.getAllWindows()[0].contentView.children as WebContentsView[]
    const view = views.find((v) => v.getVisible() && v.webContents?.getURL().includes('://docs/'))
    if (!view || view.webContents.isCrashed()) return null
    return {
      id: view.webContents.id,
      text: await view.webContents.executeJavaScript(
        "document.querySelector('.ProseMirror')?.textContent",
      ),
    }
  })
}

test('closing an unresponsive Word tab keeps the other documents visible with their edits', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'tandem-close-docs-'))
  const files = ['first.docx', 'second.docx', 'third.docx'].map((name) => join(folder, name))
  await Promise.all(
    files.map((path) => copyFile(resolve(__dirname, '../fixtures/generated/simple.docx'), path)),
  )
  const launched = await launchShell({
    onboardingSeen: true,
    hideUpdateWindows: true,
    videoDir: 'close-other-docs',
  })
  const { app, page } = launched
  try {
    const ids: number[] = []
    for (const path of files) {
      await page.evaluate((p) => window.aiOffice.openPath(p), path)
      await expect
        .poll(async () => {
          const doc = await visibleDocument(app)
          return doc && !ids.includes(doc.id) && doc.text?.includes('第一段')
        })
        .toBe(true)
      ids.push((await visibleDocument(app))!.id)
    }
    // Keep a real unsaved edit on the first document. A reload would lose it.
    await app.evaluate(async ({ webContents }, id) => {
      await webContents.fromId(id)!.executeJavaScript(`(() => {
        const editor = document.querySelector('.ProseMirror')
        editor.focus()
        document.execCommand('insertText', false, 'close-survivor')
      })()`)
    }, ids[0])

    // Suppress only the third document's close-check reply and exercise the
    // same native warning as a busy renderer, without stalling the test host.
    await app.evaluate(({ webContents, dialog }, id) => {
      const wc = webContents.fromId(id)!
      const send = wc.send.bind(wc)
      wc.send = (channel, ...args) => {
        if (channel !== 'docs:close-check') send(channel, ...args)
      }
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = args.at(-1) as Electron.MessageBoxOptions
        ;(globalThis as { closeWarning?: string }).closeWarning = options.message
        return { response: 0, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
    }, ids[2])
    const tabs = await page.evaluate(() => window.aiOfficeTabs.list())
    const docs = tabs.filter((t) => t.kind === 'docs')
    expect(docs).toHaveLength(3)
    await page.evaluate((id) => window.aiOfficeTabs.close(id), docs[2].id)
    expect(
      await app.evaluate(() => (globalThis as { closeWarning?: string }).closeWarning),
    ).toContain('not responding')
    await expect
      .poll(() => visibleDocument(app))
      .toMatchObject({ id: ids[1], text: expect.stringContaining('第一段') })
    await page.evaluate((id) => window.aiOfficeTabs.activate(id), docs[0].id)
    await expect
      .poll(() => visibleDocument(app))
      .toMatchObject({ id: ids[0], text: expect.stringContaining('close-survivor') })
  } finally {
    await closeAndSaveVideo(launched, 'close-other-docs')
    await rm(folder, { recursive: true, force: true })
  }
})
