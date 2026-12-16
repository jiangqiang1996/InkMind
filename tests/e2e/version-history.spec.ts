import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { appPath, closeElectronSession, launchElectronSession, projectRoot, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir } from './helpers/workspace'
import { expandVersionDrawer } from './helpers/editor-nav'

const novelName = '版本历史界面验证'
const filePath = '正文/版本样章.txt'
let session: ElectronSession | undefined

test.setTimeout(180_000)
test.afterEach(async ({}, testInfo) => {
  if (session) {
    if (testInfo.status !== testInfo.expectedStatus) {
      for (const [index, page] of session.app.windows().entries()) {
        await page.screenshot({ path: testInfo.outputPath(`failure-${index}.png`) }).catch(() => undefined)
      }
    }
    await testInfo.attach('renderer-console.json', { body: JSON.stringify(session.consoleErrors, null, 2), contentType: 'application/json' })
    // 失败时仍可能停留在未保存确认框；仅销毁本用例的隔离应用窗口。
    await session.app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.destroy()
    }).catch(() => undefined)
  }
  await closeElectronSession(session)
  session = undefined
})

async function openWorkspace(): Promise<Page> {
  if (!session) throw new Error('会话尚未启动')
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  const page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
  await setViewport(session.app, page, { width: 1600, height: 1000 })
  return page
}

/** 底栏两态：常态折叠（44px 摘要条），版本列表/分页/节点按钮只在展开态可见。
 *  展开口径已收敛到共享助手 `expandVersionDrawer`（tests/e2e/helpers/editor-nav.ts），本文件只做转发别名。 */
const expandHistoryDrawer = expandVersionDrawer

async function restartApplication() {
  if (!session) throw new Error('会话尚未启动')
  await session.app.close()
  // 与 launchElectronSession 同源：仓库根经 helper 定位（不依赖 process.cwd），钉死设备缩放，透传 V8 覆盖率
  const coverageEnv = process.env.INKMIND_COVERAGE_DIR
    ? { NODE_V8_COVERAGE: process.env.INKMIND_COVERAGE_DIR }
    : {}
  session.app = await electron.launch({
    args: [appPath, `--user-data-dir=${session.configDir}`, '--force-device-scale-factor=1'],
    cwd: projectRoot,
    env: { ...process.env, NODE_ENV: 'test', ...coverageEnv },
    // 与 launchElectronSession 同口径：启动停滞有界（云桌面瞬态回环挂死），失败交 retries 恢复
    timeout: 60_000,
  })
  const audit = (page: Page) => {
    page.on('console', message => { if (message.type() === 'error') session?.consoleErrors.push(message.text()) })
    page.on('pageerror', error => { session?.consoleErrors.push(error.message) })
  }
  session.app.on('window', audit)
  session.page = await session.app.firstWindow({ timeout: 60_000 })
  audit(session.page)
  // 与 launchElectronSession 同口径：file:// 同源 localStorage 跨运行共享，重启后同样清空
  await session.page.evaluate(() => localStorage.clear()).catch(() => undefined)
  await expect(session.page.locator('.novel-card').filter({ hasText: novelName })).toBeVisible()
  await setViewport(session.app, session.page, { width: 1600, height: 1000 })
}

test('写入直写进版本链、筛选与历史恢复闭环、进程重启恢复构成完整链路', async ({}, testInfo) => {
  // 本用例自身串起 50+ 次版本写入、两次历史恢复、进程重启与关闭取消链，
  // 实测整段约 2.5–3 分钟：沿用文件级 180s 会在事务仍正常推进时被全局超时先杀，
  // 报出与契约无关的超时错误。故按用例级放宽到 480s。
  test.setTimeout(480_000)
  session = await launchElectronSession('version-history')
  await createNovelViaUI(session.page, novelName)
  const cwd = novelDir(session, novelName)
  const original = Array.from({ length: 90 }, (_, index) => `第${index + 1}行：原稿片段，人物沿着山路向前走。${index === 20 ? '这是用于检查横向滚动的长句。'.repeat(60) : ''}`).join('\n')
  await writeFile(join(cwd, filePath), original, 'utf8')
  let workspace = await openWorkspace()
  const history = workspace.getByRole('region', { name: '版本历史' })
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  await workspace.locator(`.file-tree-node[data-tree-path="${filePath}"]`).click()
  const dialog = workspace.locator('.n-dialog').filter({ hasText: '恢复历史版本' })
  // 基线版本链：AI 写入一律直写并同样进版本链（标 ai 来源），此处用 IPC 直写铺 51 版用户来源
  await workspace.evaluate(async ({ filePath, original }) => {
    for (let index = 0; index < 51; index++) {
      await window.inkmind.editor.writeFile({ filePath, content: `${original}\n用户保存第${index}版` })
    }
    await window.inkmind.editor.writeFile({ filePath: '正文/其他文件.txt', content: '另一个文件的版本' })
  }, { filePath, original })
  const baseline = `${original}\n用户保存第50版`
  // 底栏两态：常态折叠（摘要条），版本列表与分页按钮在展开态才可见——先展开再断言分页
  await expandHistoryDrawer(workspace)
  await expect(history.getByRole('button', { name: '加载更早版本' })).toBeVisible()
  await history.getByRole('button', { name: '加载更早版本' }).click()
  // 本文件 51 版（每次 IPC 保存都改内容；种子原稿经 node:fs 直写磁盘，不进版本链）
  // + 另一文件 1 版 = 52
  await expect(history.locator('.version-node')).toHaveCount(52)
  // 左栏变更文件列表（服务端全量统计）：点击文件行锁定右栏到该文件。
  // 文件筛选是服务端过滤：点击即重取「筛选后第一页」并丢弃此前未筛选的累积页（pageSize=50），
  // 故必须等筛选页落地再把分页翻到底，时间线末节点才是链首 v0（其前内容 = 种子原稿）。
  await history.locator('.version-file-row').filter({ hasText: '版本样章.txt' }).click()
  await expect(history.locator('.version-node')).toHaveCount(50)
  const loadMore = history.getByRole('button', { name: '加载更早版本' })
  await expect(loadMore).toBeVisible()
  await loadMore.click()
  await expect(loadMore).toBeHidden({ timeout: 15_000 })
  await expect(history.locator('.version-node')).toHaveCount(51)
  const targetVersionId = await history.locator('.version-node').last().getAttribute('data-version-id')
  expect(targetVersionId).toBeTruthy()
  await history.locator(`.version-node[data-version-id="${targetVersionId}"]`).getByRole('button', { name: '查看差异', exact: true }).click()
  const surface = workspace.locator('.version-diff-surface')
  await expect(surface.locator('.cm-content')).toHaveCount(2)
  await surface.getByRole('button', { name: '版本改动', exact: true }).click()
  await expect(surface.locator('.cm-content[contenteditable="false"]')).toHaveCount(2)
  await surface.getByRole('button', { name: '恢复预览', exact: true }).click()
  await expect(surface.locator('.cm-content[contenteditable="false"]')).toHaveCount(1)
  await testInfo.attach('version-idea-diff.png', { body: await workspace.screenshot(), contentType: 'image/png' })
  // 编辑恢复目标：未保存的编辑只留在对比框内，保存才写盘
  await surface.locator('.cm-content').last().click()
  await workspace.keyboard.press('Control+End')
  await workspace.keyboard.press('Enter')
  await workspace.keyboard.insertText('恢复时补的一句。')
  // 恢复目标取链首（最早的「用户保存第0版」），恢复它落回的是**该次写入前**的内容（即种子原稿），续写在其末尾：
  const restoreBase = original
  const editedTarget = `${restoreBase}\n恢复时补的一句。`
  // 标签内保存：取消保留对比标签与右栏草稿；确认后以编辑后的恢复目标落盘并关闭对比标签
  await surface.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toBeHidden()
  await surface.getByRole('button', { name: '保存', exact: true }).click()
  await dialog.getByRole('button', { name: '恢复', exact: true }).click()
  await expect(surface).toBeHidden({ timeout: 10_000 })
  await expect.poll(() => readFile(join(cwd, filePath), 'utf8')).toBe(editedTarget)
  const restored = await workspace.evaluate(async () => (await window.inkmind.agent.listVersions()).items)
  // 版本链跨文件同库存储：全局序会被其他文件的版本条目插入，断言须先按目标文件筛选
  // （恢复的保护版本与回滚版本都落在该文件子序的前两位）
  const fileVersions = restored.filter(item => item.filePath === filePath)
  expect(fileVersions.slice(0, 2).map(item => item.source)).toEqual(['rollback', 'user'])
  expect(await workspace.evaluate(async versionId => (await window.inkmind.agent.getVersionDiff({ versionId })).afterContent, fileVersions[0].versionId)).toBe(editedTarget)
  expect(await workspace.evaluate(async versionId => (await window.inkmind.agent.getVersionDiff({ versionId })).afterContent, fileVersions[1].versionId)).toBe(baseline)
  // 恢复回滚版本：回到回滚写入前内容（即恢复前内容），编辑器同步刷新
  await history.getByLabel('版本来源筛选').selectOption('rollback')
  // 筛选切换经服务端分页重新拉取并重渲染：必须等列表渲染出「回滚」来源节点再点恢复。
  // 节点数断言无法区分档位，须按来源徽标钉住渲染确已换档——
  // 否则点击会命中上一档残留的节点，把文件恢复成错误内容。
  await expect(history.locator('.version-source[data-source="rollback"]')).toHaveCount(1)
  await expect(history.locator('.version-node')).toHaveCount(1)
  await history.getByRole('button', { name: '恢复此版本', exact: true }).click()
  await dialog.getByRole('button', { name: '恢复', exact: true }).click()
  await expect(surface).toBeHidden({ timeout: 10_000 })
  await expect.poll(() => readFile(join(cwd, filePath), 'utf8'), { timeout: 30_000 }).toBe(baseline)
  // CodeMirror 视口虚拟化：末行标记须先滚动到文末才进入 DOM，再断言编辑器已刷新为恢复内容
  await workspace.locator('.canvas-codemirror .cm-content').click()
  await workspace.keyboard.press('Control+End')
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText('用户保存第50版')
  const latest = await workspace.evaluate(async () => (await window.inkmind.agent.listVersions()).items[0].versionId)

  await restartApplication()
  workspace = await openWorkspace()
  // 重启后渲染层回到默认折叠态（偏好按会话内用户开合持久化）：先展开再与版本节点交互
  await expandHistoryDrawer(workspace)
  expect(await workspace.evaluate(async () => (await window.inkmind.agent.listVersions()).items[0].versionId)).toBe(latest)
  expect(await workspace.evaluate(async versionId => (await window.inkmind.agent.getVersionDiff({ versionId })).afterContent, fileVersions[1].versionId)).toBe(baseline)
  await workspace.locator(`.version-node[data-version-id="${latest}"]`).getByRole('button', { name: '查看当前版本' }).click()
  await workspace.locator('.canvas-codemirror .cm-content').click()
  await workspace.keyboard.press('Control+End')
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText('用户保存第50版')

  // Electron 自行取消 beforeunload；观测协议事件，保留自定义保存对话框的交互。
  workspace.on('dialog', dialog => { console.info('[Electron 退出事件]', dialog.type()) })
  await workspace.locator('.canvas-codemirror .cm-content').click()
  await workspace.keyboard.press('Control+End')
  await workspace.keyboard.press('Enter')
  await workspace.keyboard.insertText('取消关闭后自动保存落盘的一段')
  await workspace.evaluate(() => window.close())
  const unsaved = workspace.locator('.n-dialog').filter({ hasText: '存在未保存修改' })
  await expect(unsaved).toBeVisible()
  await unsaved.locator('.n-base-close').click()
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  // 等待离场过渡彻底移除节点：否则二次触发保存对话框时 strict 定位会同时命中离场与进场两个实例
  await expect(unsaved).toBeHidden()
  // 取消关闭的新契约：cancelPending 清掉的防抖排程经 rescheduleDirtySaves 恢复，
  // 缓冲在防抖窗口后自动落盘并产生新用户版本（旧行为排程静默死亡、内容滞留内存直至下次键入）
  const afterCancel = `${baseline}\n取消关闭后自动保存落盘的一段`
  await expect.poll(() => readFile(join(cwd, filePath), 'utf8')).toBe(afterCancel)
  const resumedVersion = await workspace.evaluate(async () => (await window.inkmind.agent.listVersions()).items[0].versionId)
  expect(resumedVersion).not.toBe(latest)
  // 放弃路径：自动保存落盘后的新缓冲立即关闭（prepareCloseTabs 取消在途排程），
  // 「放弃修改」只回滚未落盘部分，磁盘与版本头保持取消关闭后的自动保存结果
  await workspace.locator('.canvas-codemirror .cm-content').click()
  await workspace.keyboard.press('Control+End')
  await workspace.keyboard.insertText('这段缓冲将被放弃')
  await workspace.evaluate(() => window.close())
  await expect(unsaved).toBeVisible()
  const closed = workspace.waitForEvent('close')
  await unsaved.getByRole('button', { name: '放弃修改', exact: true }).click()
  await closed
  expect(await readFile(join(cwd, filePath), 'utf8')).toBe(afterCancel)
  workspace = await openWorkspace()
  expect(await workspace.evaluate(async () => (await window.inkmind.agent.listVersions()).items[0].versionId)).toBe(resumedVersion)
  // 底栏两态：折叠显示摘要条（含真实版本数）、展开显示列表、折叠入口常驻。
  // 不假设新窗口的初始开合态（偏好按会话跨窗口持久化，本用例早前已手动展开过）
  const collapseBtn = workspace.locator('.timeline-collapse')
  const summaryBar = workspace.locator('.timeline-summary')
  if ((await collapseBtn.getAttribute('aria-expanded')) === 'false') await collapseBtn.click()
  await expect(workspace.locator('.timeline-body')).toBeVisible()
  await expect(workspace.locator('.version-node').first()).toBeVisible()
  await collapseBtn.click()
  await expect(collapseBtn).toHaveAttribute('aria-expanded', 'false')
  await expect(workspace.locator('.timeline-body')).toBeHidden()
  await expect(summaryBar).toBeVisible()
  await expect(summaryBar).toContainText('个版本')
  await expect(collapseBtn).toBeVisible()
  // 展开态供后续拖拽用例使用
  await collapseBtn.click()
  await expect(workspace.locator('.timeline-body')).toBeVisible()
  // 顶缘手柄拖拽调高：上拖增量精确生效；拖到窗口顶也被钳在视口一半，编辑区保留其余可见高度；高度落盘
  const timeline = workspace.locator('.workspace-timeline')
  const handle = workspace.locator('.resize-handle--top')
  const before = (await timeline.boundingBox())!
  const handleBox = (await handle.boundingBox())!
  const gripX = handleBox.x + handleBox.width / 2
  const gripY = handleBox.y + handleBox.height / 2
  await workspace.mouse.move(gripX, gripY)
  await workspace.mouse.down()
  await workspace.mouse.move(gripX, gripY - 160, { steps: 4 })
  await workspace.mouse.up()
  const grown = (await timeline.boundingBox())!
  // 上拖增量精确生效，但受 TIMELINE 上限（视口一半）钳制——矮视口宿主（setViewport 被工作区钳制）下
  // before+160 可能越过上限，断言与宿主同公式取 min，大屏/小屏宿主同一期望（应用钳制行为本身即被测契约）。
  // 视口经渲染器 innerHeight 读取：Electron _electron 窗口的 page.viewportSize() 未被 CDP 仿真
  // 托管，返回 null（setViewport 只物理改窗），非空断言会在该处炸成 TypeError
  const grownViewportHeight = await workspace.evaluate(() => window.innerHeight)
  const expectedGrown = Math.min(before.height + 160, Math.floor(grownViewportHeight / 2))
  expect(grown.height).toBeCloseTo(expectedGrown, 0)
  // 从新位置继续拖到窗口顶：高度钳制在视口一半（TIMELINE 上限），编辑区不被占满
  const grownHandle = (await handle.boundingBox())!
  await workspace.mouse.move(gripX, grownHandle.y + grownHandle.height / 2)
  await workspace.mouse.down()
  await workspace.mouse.move(gripX, 0, { steps: 4 })
  await workspace.mouse.up()
  const viewportHeight = await workspace.evaluate(() => window.innerHeight)
  const capped = (await timeline.boundingBox())!
  expect(capped.height).toBeLessThanOrEqual(Math.floor(viewportHeight / 2) + 1)
  const editorBox = (await workspace.locator('.workspace-body').boundingBox())!
  // 编辑区保底：底栏被钳在视口一半后，中栏仍余下「视口/2 − 顶栏与底栏自身的外围高度」。
  // 外围 = 2.0 顶栏 54 + 顶栏上边距 10 + 底栏外边距 12 + 边框/取整余量 → 容差取 80，
  // 把「顶栏高度/底栏留白」这类外壳改动与「编辑区被占满」区分开（后者会远低于该下限）
  expect(editorBox.height).toBeGreaterThanOrEqual(Math.floor(viewportHeight / 2) - 80)
  // 向下拖过下限同被钳制：底栏停在 TIMELINE_MIN_H（280px，与宿主常量同源）不再随拖拽收没
  const cappedHandle = (await handle.boundingBox())!
  await workspace.mouse.move(gripX, cappedHandle.y + cappedHandle.height / 2)
  await workspace.mouse.down()
  await workspace.mouse.move(gripX, viewportHeight, { steps: 4 })
  await workspace.mouse.up()
  const minBox = (await timeline.boundingBox())!
  expect(minBox.height).toBe(280)
  // 左栏拖拽下限同口径严格钳制：向缩小方向远拖停在最小宽（240，与 SIDEBAR_MIN_W 同源）
  const sidebar = workspace.locator('.workspace-sidebar')
  const leftHandle = workspace.locator('[data-testid="sidebar-resize-handle"]')
  const lh = (await leftHandle.boundingBox())!
  await workspace.mouse.move(lh.x + 2, lh.y + 200)
  await workspace.mouse.down()
  await workspace.mouse.move(0, lh.y + 200, { steps: 4 })
  await workspace.mouse.up()
  expect((await sidebar.boundingBox())!.width).toBe(240)
  // 高度持久化：重载同窗口按落盘值恢复（工作区窗口已开，不能复用 openWorkspace 的新窗口事件）
  await workspace.reload()
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  const reopened = (await workspace.locator('.workspace-timeline').boundingBox())!
  expect(reopened.height).toBeCloseTo(minBox.height, 0)
  await testInfo.attach('version-history-restarted.png', { body: await workspace.screenshot(), contentType: 'image/png' })

  // ── 文件被删除后「查看当前版本」：不报错，按空内容打开（版本记录不随删除消失、当前磁盘内容为空） ──
  // 删除走树内右键菜单全链（确认对话框 → 落盘 → 标签清理与树刷新）
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  const deletedNode = workspace.locator(`.file-tree-node[data-tree-path="${filePath}"]`)
  await expect(deletedNode).toBeVisible()
  await deletedNode.click({ button: 'right' })
  const removeMenu = workspace.locator('.tree-context-menu')
  await expect(removeMenu).toBeVisible()
  await removeMenu.getByRole('menuitem', { name: '删除', exact: true }).click()
  const removeDialog = workspace.locator('.n-dialog').filter({ hasText: '确认删除' })
  await removeDialog.getByRole('button', { name: '删除', exact: true }).click()
  await expect(deletedNode).toHaveCount(0, { timeout: 10_000 })
  expect(existsSync(join(cwd, filePath)), '删除应已落盘（磁盘上没有该文件）').toBe(false)
  // 时间线仍列出该文件的版本（删除只动磁盘，不动版本库）：当前版本节点仍提供「查看当前版本」
  await expandHistoryDrawer(workspace)
  const currentAfterDelete = await workspace.evaluate(async path => (await window.inkmind.agent.listVersions({ filePath: path })).items[0]?.versionId, filePath)
  expect(currentAfterDelete).toBeTruthy()
  await workspace.locator(`.version-node[data-version-id="${currentAfterDelete}"]`).getByRole('button', { name: '查看当前版本' }).click()
  // 空内容文件标签打开并激活（旧行为：报错且不建标签）：面包屑钉住目标文件，正文空文档只显示占位提示
  // （CodeMirror placeholder 扩展仅在文档为空时渲染，可见即证明无任何正文文本）
  await expect(workspace.locator('.breadcrumb-file')).toHaveText('版本样章.txt')
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toBeVisible()
  await expect(workspace.locator('.canvas-codemirror .cm-placeholder')).toBeVisible()
  await expect(workspace.locator('.n-message').filter({ hasText: '打开文件失败' })).toHaveCount(0)
  await testInfo.attach('version-history-deleted-current.png', { body: await workspace.screenshot(), contentType: 'image/png' })
})
