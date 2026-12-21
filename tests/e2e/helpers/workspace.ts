import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

// 目录名单一来源：种子函数与目录断言清单共用，改名时不会两处分叉
// （独立于 defaults/constants.json 是 e2e 的刻意选择：期望值不与实现同源，避免同义反复）
// 新建小说的初始目录与篇幅无关：软件不按篇幅分支，卷纲等目录一律存在
const OUTLINE_DIR = '总纲'
const BODY_DIR = '正文'
export const NOVEL_DIRS = ['设计', OUTLINE_DIR, '卷纲', '章纲', BODY_DIR, '资料库']

/** 建书收敛窗口（同名卡片数 +1 的轮询上限）：全套件 115 个 spec 串行实测约 25–36 分钟（含 100+ 次
 *  Electron 会话冷启），主进程目录初始化与配置落盘在 Windows 杀毒/索引下会被显著放大（V8 覆盖率采样再翻倍）。
 *  这是收敛上限而非性能断言——放宽只影响真失败时的等待时长，不放宽成功路径的任何判定。 */
export const NOVEL_CREATE_TIMEOUT_MS = 120_000

/** 建书型 beforeAll / 用例的预算：Electron 冷启 + 建书收敛 + 种子落盘 + 工作台首帧门控。
 *  调用 createNovelViaUI 的作用域必须把 test.setTimeout 调到本值以上——用例预算小于建书收敛
 *  窗口时，用例会先于收敛被杀，失败信息指向通用 TimeoutError 而非真实契约。 */
export const NOVEL_SETUP_TIMEOUT_MS = 300_000

export type CreateKind = 'novel' | 'screenplay'

export async function createNovelViaUI(
  page: Page,
  name: string,
  options: { author?: string; kind?: CreateKind } = {},
): Promise<void> {
  const kind = options.kind ?? 'novel'
  // 同名书合法（卡片副标题靠作者名区分），故「同名卡片数 +1」才是本次创建落列表的信号；
  // 单看「同名卡片可见」在已有同名书时会立刻命中旧卡，把列表刷新慢判成创建失败
  const cards = page.locator('.novel-card').filter({ hasText: name })
  const before = await cards.count()
  // 置前台：naive-ui 弹窗的进出场过渡走 rAF，后台窗被 Chromium 节流时过渡会停在
  // `*-enter-active` 中间态，表现为「点完创建后对话框不消失」（串行整套件里前序会话
  // 的工作空间窗仍持焦点时必现）。建书是全 e2e 最常用的入口，统一在此置前台一次。
  await page.bringToFront()
  if (kind === 'screenplay') await page.locator('[data-testid="list-kind-tab-screenplay"]').click()
  await page.locator('.app-header').getByRole('button', { name: kind === 'screenplay' ? '新建剧本' : '新建小说' }).click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
  await expect(dialog).toBeVisible()
  // 弹窗进场过渡期间内容会被重渲染：等进场过渡收口后再操作，避免元素脱挂/受控输入被过渡态吞掉
  await expect(dialog).not.toHaveClass(/transition-enter/, { timeout: 10_000 }).catch(() => undefined)
  await page.waitForTimeout(400)
  if (kind === 'screenplay') await dialog.locator('.n-radio__label').filter({ hasText: /^剧本$/ }).click()
  const nameInput = dialog.getByPlaceholder('可选，留空稍后在工作台命名')
  await nameInput.fill(name)
  // 作者名留值（副标题区分面/author 落记录断言用）：placeholder 以「可选，留空」起首（全局默认动态文案兜底同款前缀）
  if (options.author !== undefined) await dialog.getByPlaceholder(/^可选，留空(将)?使用/).fill(options.author)
  // 提交前核对两字段均已进入受控状态：宿主满载/过渡残留时程序化 fill 偶发未落进 v-model，
  // 继续点创建会落下错误名称/丢失作者（同名区分断言随之假红）
  await expect(nameInput).toHaveValue(name, { timeout: 5_000 })
  if (options.author !== undefined) await expect(dialog.getByPlaceholder(/^可选，留空(将)?使用/)).toHaveValue(options.author, { timeout: 5_000 })
  await dialog.getByRole('button', { name: '创建' }).click()
  // 创建成功的可观察信号是「同名卡片数 +1」（事务已提交且列表已刷新）；naive-ui 弹窗的离场
  // 过渡走 rAF，长链路串行套件的重负载下偶发滞留——DOM 节点仍在但状态早已归位。把收敛口径
  // 绑在观感层上会让这类环境噪声冒充契约失败，故以卡片数为主信号，残留弹窗显式收口后不阻断后续用例。
  // V8 覆盖率采样会放大主进程目录初始化与配置落盘耗时；窗口真源 NOVEL_CREATE_TIMEOUT_MS
  await expect.poll(() => cards.count(), { timeout: NOVEL_CREATE_TIMEOUT_MS }).toBe(before + 1)
  // 先给离场过渡正常收口的机会；仍滞留再显式点取消，并等弹窗真正隐藏后才返回——
  // 残留的旧弹窗与下一次打开重叠会让后续 fill 命中旧 DOM 或写坏表单状态
  const hidden = await expect(dialog).toBeHidden({ timeout: 8_000 }).then(() => true).catch(() => false)
  if (!hidden && await dialog.isVisible().catch(() => false)) {
    console.warn('[e2e] 创建对话框离场过渡滞留，已显式收口（不影响创建结果）')
    await dialog.getByRole('button', { name: '取消' }).click({ timeout: 5_000 }).catch(() => undefined)
    await expect(dialog).toBeHidden({ timeout: 15_000 }).catch(() => undefined)
  }
}

/** 书号解耦：目录名 = 随机 ID，按展示名经 userData config.json 的 novels 记录反查目录（同名取首条）。
 *  记录真源 = getAppConfigPath()（e2e 会话独享 configDir/config.json），工作空间内不落记录副本。
 *  同步形态保留：大量用例在断言表达式内联调用，改异步会扩散到全部调用点 */
export interface NovelRecordSource {
  workspaceRoot: string
  configFile: string
}

export function novelDir(source: NovelRecordSource, name: string): string {
  let parsed: { novels?: Array<{ id: string; name: string; path?: string }> }
  try {
    parsed = JSON.parse(readFileSync(source.configFile, 'utf-8'))
  } catch (e) {
    throw new Error(`novelDir 读取小说记录失败（${source.configFile}）：${e instanceof Error ? e.message : String(e)}`)
  }
  const record = (parsed.novels ?? []).find(novel => novel.name === name)
  if (!record) throw new Error(`novelDir 未找到名为「${name}」的小说记录（${source.configFile}）`)
  // 记录缺 path（手工编辑 config.json、旧格式残留）时按主进程同口径兜底
  // （src/main/fs/novel-ops.ts）：join(undefined, …) 只会抛 "path argument must be of type string"，定位成本更高
  return typeof record.path === 'string' && record.path ? record.path : join(source.workspaceRoot, record.id)
}

/** 重开工作台窗口（同一本小说，返回新窗口的 Page）：窗口级 Pinia store 随窗口重建，
 *  档案索引/事实投影等「按需装载一次」的窗口缓存回到初态。
 *  事实治理逐项由作者发起（无自动触发），外部改盘后要观察「重新装载即反映磁盘实况」这条契约面
 *  走的就是本路径；同一窗口内没有对应的索引重载入口。 */
export async function reopenWorkspace(app: ElectronApplication, listPage: Page, name: string): Promise<Page> {
  const previous = app.windows().find(win => win.url().includes('/novel/'))
  if (previous) await previous.close()
  await listPage.bringToFront()
  const opening = app.waitForEvent('window', { timeout: 20_000 })
  await listPage.locator('.novel-card').filter({ hasText: name }).getByRole('button', { name: '打开' }).click()
  const workspace = await opening
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  return workspace
}

/** 新契约：新建小说初始目录一律为空（无种子文件）。依赖总纲文档的用例在打开工作台前自行落盘。
 *  返回写入的文件绝对路径。 */export async function seedOutlineFile(source: NovelRecordSource, novelName: string, content?: string): Promise<string> {
  const outlineDir = join(novelDir(source, novelName), OUTLINE_DIR)
  await mkdir(outlineDir, { recursive: true })
  const filePath = join(outlineDir, '00-总纲.md')
  await writeFile(filePath, content ?? `# ${novelName} - 总纲\n\n这是测试预置的总纲文档。`, 'utf-8')
  return filePath
}

/** 落盘正文章节文件（选区栏等「正文目录门控」功能的 e2e 前置），返回文件绝对路径。
 *  默认内容为三段叙事文本：足够非空选区触发选区栏。 */
export async function seedBodyChapter(source: NovelRecordSource, novelName: string, fileName: string, content?: string): Promise<string> {
  const bodyDir = join(novelDir(source, novelName), BODY_DIR)
  await mkdir(bodyDir, { recursive: true })
  const filePath = join(bodyDir, fileName)
  await writeFile(filePath, content ?? '第一段：夜色像墨汁一样浸透了整条街道。\n第二段：他独自走在回家的路上，心里想着白天发生的事情。\n第三段：风轻轻吹过，带来了远处桂花的香气。\n', 'utf-8')
  return filePath
}

export async function readJson<T>(filePath: string): Promise<T> {
  // 解析失败时包装路径上下文，便于测试失败定位
  try {
    return JSON.parse(await readFile(filePath, 'utf-8'))
  } catch (e) {
    throw new Error(`readJson 解析失败（${filePath}）: ${e instanceof Error ? e.message : String(e)}`)
  }
}

export async function readFileText(filePath: string): Promise<string> {
  return readFile(filePath, 'utf-8')
}

/**
 * 走列表页头部「导入小说」入口导入。
 *
 * 头部只保留一枚导入按钮，来源（墨灵小说包 / 外部小说稿件）在下拉里选——
 * 此前是两枚并排的同权重按钮，两个「导入」并列时用户无从判断该点哪个。
 * 需要导入的用例统一经本 helper，入口形态变了只改这一处。
 */
export async function importViaHeader(
  page: Page,
  source: 'package' | 'external',
): Promise<void> {
  await page.getByTestId('header-import-btn').click()
  const option = page.getByTestId(source === 'package' ? 'header-import-novel-btn' : 'header-import-external-btn')
  await expect(option).toBeVisible()
  await option.click()
  // 不阻塞等待下拉浮层退场：退场含过渡/调度，等待期间运行结果 toast 可能已过期，
  // 调用方需要在点击后第一时间断言 toast/对话框；浮层由组件 @clickoutside/状态同步收口。
}
