/**
 * 真实模型 e2e（**真实模型车道**，经统一模型接缝）：外部小说导入全链在真实应用里跑通。
 *
 * 链路（与产品设计逐条对齐）：
 *   列表页「导入小说」弹窗选稿 →「确定导入」= 往全局助手发一句等价指令 →
 *   真实模型读技能 → import_novel 置备 → 读候选表写搬运计划 → import_place 程序逐字搬运
 *   → import_finish 收口 → 正文/设计层落盘、书名回写、列表卡片可进入。
 *
 * 模型来源（tests/helpers/model-preflight 单一真源）：环境注入的 provider 车道
 * （INKMIND_TEST_LLM_BASE_URL/_API_KEY/_MODEL_ID，模型必须是
 * 明确免费档）。provider 不可用即整组跳过并给出准确原因。凭据只经环境变量进入，本文件不读 real-model.env。
 *
 * 断言口径：三工具链真被调用（日志留痕）+ 四件产物落盘 + 原件保留来源目录结构 +
 * 正文逐行可在源稿逐字找到（禁止镀金的机械复核）+ 书名回写 + 导入态收口 + 列表卡片无「导入中」徽标。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { mockAppDialogs, restoreAppDialogs } from './helpers/native-dialogs'
import { importViaHeader } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'
import { readFactoryJson } from './fixtures/factory-json'
import { REAL_TEST_PROVIDER_ID, probeRealModel, resolveRealModelTarget, seedRealModelProvider, writeRealModelBindings } from '../helpers/model-preflight'

test.describe.configure({ mode: 'serial', retries: 1 })
test.setTimeout(900_000)

let session: ElectronSession
const target = await resolveRealModelTarget()

const CHAPTER_ONE = ['第1章 半夜的排位赛', '', '凌晨两点十七分，网吧里只剩林越一个人。', '他把手放回键盘上，指尖搭在键上，没按。'].join('\n')
const CHAPTER_TWO = ['第2章 笔记本', '', '殡仪馆在城西，挨着一条河。'].join('\n')
const DESIGN_DOC = '# 设定\n深夜网吧是这座城市最后的庇护所。\n'

test.beforeAll(async () => {
  if (!target) return
  session = await launchElectronSession('import-external-real')
  // 真实模型播种（与设置页落盘同源）：供应商条目 + 凭据（主进程真 safeStorage 密文）+ 绑定
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(agentDir, { recursive: true })
  await writeRealModelBindings(agentDir, target, { agentIds: ['novel-general'] })
  await seedRealModelProvider(agentDir, target, plain => mockAuthMap(session.app, REAL_TEST_PROVIDER_ID, plain).then(map => map[REAL_TEST_PROVIDER_ID]!))
})

test.afterAll(async () => {
  if (session) await closeElectronSession(session)
})

/** 正文内容归一（与搬运层回读校验同口径） */
function normalizedLines(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/﻿/g, '')
    .split('\n')
    .map(line => line.replace(/^[ 　\t]+/, '').replace(/[\s　]+$/, ''))
    .filter(line => line.trim() !== '')
}

/** 递归收集指定扩展名的文件（正文可按卷分子目录；与产品 countTxtFiles 的递归口径一致） */
async function collectFiles(root: string, ext: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) out.push(...await collectFiles(full, ext))
    else if (entry.name.endsWith(ext)) out.push(full)
  }
  return out
}

/** 工作空间下小说目录名快照（导入只认本轮新出现的那本，避免误判既有书） */
function listNovelDirs(): Promise<string[]> {
  return readdir(session.workspaceRoot).then(entries => entries.filter(entry => entry.startsWith('nv-')))
}

async function findNewNovelRoot(before: ReadonlySet<string>): Promise<string | null> {
  for (const entry of await readdir(session.workspaceRoot)) {
    if (!entry.startsWith('nv-') || before.has(entry)) continue
    const candidate = join(session.workspaceRoot, entry)
    if (existsSync(join(candidate, '资料库', '导入原稿', '清单.json'))) return candidate
  }
  return null
}

/** 目录树（相对路径，目录带尾斜杠）：失败取证用 */
async function listTree(root: string, base = root): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    const rel = relative(base, full).split(sep).join('/')
    if (entry.isDirectory()) {
      out.push(`${rel}/`)
      out.push(...await listTree(full, base))
    } else {
      out.push(rel)
    }
  }
  return out
}

/**
 * 取证留档：小说目录树 + 搬运校验 + 搬运计划。真实模型行为多变（可能漏字段、写错来源路径、
 * 忽略工具回报的逐条失败），失败时靠这份证据定位而不是靠猜；成功时也是人工复核的底稿。
 */
async function dumpImportEvidence(novelRoot: string, importDir: string): Promise<void> {
  const readJsonText = (name: string): Promise<string> =>
    readFile(join(importDir, name), 'utf-8').catch(() => '(缺失)')
  const evidence = [
    `小说目录=${novelRoot}`,
    '文件树:',
    ...await listTree(novelRoot),
    '',
    '搬运校验.json:',
    await readJsonText('搬运校验.json'),
    '',
    '搬运计划.json:',
    await readJsonText('搬运计划.json'),
  ].join('\n')
  console.log(`[import-external-real] 取证\n${evidence}`)
  await writeFile(join(e2eResultsRoot, 'import-external-real-evidence.txt'), evidence, 'utf-8').catch(() => undefined)
}

/**
 * 无人值守应答：真实模型在交互场景可能用问答卡征询（书名、搬运方案等，产品上是正常行为），
 * e2e 按「第一项 = 模型给的推荐项」自动应答；无选项的自由题填默认指令。
 * 返回本轮答掉的卡数（0 = 当时无卡）。问答卡挂在对话输入区下方的动作坞（ChatActionDock，两宿主同位）。
 */
async function answerQuestionCardsIfAny(page: Page): Promise<number> {
  let answered = 0
  for (let round = 0; round < 12; round += 1) {
    const card = page.locator('[data-testid="question-card"]').first()
    if (!(await card.isVisible().catch(() => false))) break
    const item = card.locator('.qcard-item').first()
    const option = item.locator('.qcard-option').first()
    if (await option.count()) {
      const input = option.locator('input')
      if (!(await input.isChecked().catch(() => false))) {
        await option.click({ timeout: 10_000 }).catch(() => undefined)
      }
    } else {
      await item.locator('.qcard-field-input').fill('按推荐方案执行')
    }
    const submit = card.locator('[data-testid="question-submit"]')
    if (await submit.isEnabled().catch(() => false)) {
      await submit.click({ timeout: 10_000 }).catch(() => undefined)
      await card.waitFor({ state: 'detached', timeout: 500 }).catch(() => undefined)
    }
    if (await card.count() === 0) {
      answered += 1
      continue
    }
    await page.waitForTimeout(50)
  }
  return answered
}

test('导入外部小说全链（真实模型）：弹窗确定 → 三工具链 → 正文与设计层落盘 → 收口后可进入', async () => {
  if (!target) {
    test.skip(true, '未解析到 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID 未注入）')
    return
  }
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
  if (isRateLimited(probe.reason)) return

  const { page, app } = session
  // 工具行标题真源（constants agents.toolLabels）：断言与走偏守卫共用，不手抄中文标签
  const toolLabels = (await readFactoryJson<{ agents: { toolLabels: Record<string, string> } }>('constants.json')).agents.toolLabels
  const externalDir = join(session.workspaceRoot, '外部导入原稿')
  await mkdir(join(externalDir, '稿', '第一卷'), { recursive: true })
  await writeFile(join(externalDir, '稿', '第一卷', 'chapter-01.txt'), `${CHAPTER_ONE}\n`, 'utf-8')
  await writeFile(join(externalDir, '稿', '第一卷', 'chapter-02.txt'), `${CHAPTER_TWO}\n`, 'utf-8')
  await writeFile(join(externalDir, '稿', '设定.md'), DESIGN_DOC, 'utf-8')

  await page.bringToFront()
  const cardsBefore = await page.locator('.novel-card').count()
  const novelsBefore = new Set(await listNovelDirs())
  try {
    await importViaHeader(page, 'external')
    const dialog = page.locator('[data-testid="import-dialog"]')
    await expect(dialog).toBeVisible()
    await mockAppDialogs(app, null, [join(externalDir, '稿')])
    await dialog.locator('[data-testid="import-dialog-pick-dirs-btn"]').click()
    await expect(dialog.locator('[data-testid="import-dialog-source-list"] .n-tag')).toHaveCount(1, { timeout: 20_000 })
    await dialog.locator('[data-testid="import-dialog-submit-btn"]').click()
    await expect(dialog).toBeHidden({ timeout: 20_000 })

    // 等价指令进对话（用户气泡），无确认卡
    const panel = page.locator('.ga-panel')
    if (!(await panel.isVisible().catch(() => false))) {
      await page.locator('.ga-fab').click()
      await expect(panel).toBeVisible()
    }
    await expect(panel.locator('.chat-message.user').last()).toContainText('小说到当前软件', { timeout: 20_000 })
    expect(await page.locator('.action-card').filter({ hasText: '导入' }).count()).toBe(0)
    // 回合启动（真实模型导入是分钟级：先钉住「在跑」，后面的收口判定才有意义）
    await expect(panel.locator('.abort-btn')).toHaveCount(1, { timeout: 60_000 })

    // 走偏守卫（真机实测：模型读不到置备产物时会「自救」——自行建书/写章节草稿，还撞上确认卡把回合挂住）：
    // 出现即立刻失败并给出准确原因，而不是干等产物轮询耗满 10 分钟才报超时；用例带 retries 会重跑这一轮。
    const strayLabels = [toolLabels.create_novel, toolLabels.chapter_begin, toolLabels.chapter_append, toolLabels.chapter_commit, toolLabels.chapter_write]
    const strayGuard = panel.locator('.tool-row').filter({ hasText: new RegExp(strayLabels.join('|')) })
    const strayReason = async (): Promise<string> => {
      if (await page.locator('.action-card').count()) return 'action-card-pending（模型走了需要确认的全局变更）'
      const rows = await strayGuard.allTextContents()
      return rows.length ? `stray-tool（${rows[0]?.slice(0, 60)}）` : ''
    }

    // 真实模型跑完三工具链：四件产物齐备（含模型写的搬运计划与程序写的搬运校验）。
    // 期间模型可能用问答卡征询 → 自动应答（按推荐项），不让无人值守的 e2e 阻塞在等待答复上。
    let novelRoot: string | null = null
    await expect.poll(async () => {
      await answerQuestionCardsIfAny(page)
      const stray = await strayReason()
      if (stray) return stray
      novelRoot = await findNewNovelRoot(novelsBefore)
      if (!novelRoot) return 'missing'
      const dir = join(novelRoot, '资料库', '导入原稿')
      return ['清单.json', '章节候选.json', '搬运计划.json', '搬运校验.json']
        .filter(name => !existsSync(join(dir, name)))
        .join(',') || 'ok'
    }, { timeout: 600_000, intervals: [3_000] }).toBe('ok')

    // 回合收口（收尾阶段模型可能再提一轮问）：继续应答直到运行态结束
    await expect.poll(async () => {
      await answerQuestionCardsIfAny(page)
      return panel.locator('.abort-btn').count()
    }, { timeout: 300_000, intervals: [2_000] }).toBe(0)
    const importDir = join(novelRoot!, '资料库', '导入原稿')
    // 取证留档：文件树 + 搬运校验 + 计划（真实模型行为多变，失败时靠证据定位）
    await dumpImportEvidence(novelRoot!, importDir)

    // 原件全量镜像保留来源目录结构
    expect(existsSync(join(importDir, '原件', '稿', '第一卷', 'chapter-01.txt'))).toBe(true)
    expect(existsSync(join(importDir, '原件', '稿', '设定.md'))).toBe(true)

    // 正文逐字复核（禁止镀金）：首行是宿主装配的标题行，其余段落逐行必须在源稿里逐字出现
    const bodyFiles = await collectFiles(join(novelRoot!, '正文'), '.txt')
    expect(bodyFiles.length).toBeGreaterThan(0)
    const sourceLines = normalizedLines(`${CHAPTER_ONE}\n${CHAPTER_TWO}\n`)
    for (const file of bodyFiles) {
      const lines = normalizedLines(await readFile(file, 'utf-8'))
      expect(lines[0]).toMatch(/^第\d+章 /)
      for (const line of lines.slice(1)) expect(sourceLines, `正文出现源稿里没有的行：${line}`).toContain(line)
    }
    // 设计稿逐字搬运（原文一字不改）：目标目录与文件名由模型裁决，按内容在全设计层里找
    const designFiles = await collectFiles(join(novelRoot!, '设计'), '.md')
    const designTexts = await Promise.all(designFiles.map(file => readFile(file, 'utf-8').catch(() => '')))
    expect(designTexts.some(text => text.includes('深夜网吧是这座城市最后的庇护所。')), `设计层未找到原稿设定（已落盘：${designFiles.join('、') || '无'}）`).toBe(true)

    // 书名回写 + 导入态收口：记录里书名不是占位名、导入态已清，列表卡片可见且无「导入中」徽标
    const placeholderName = (await readFactoryJson<{ novelImport: { placeholderName: string } }>('constants.json')).novelImport.placeholderName
    const records = JSON.parse(await readFile(session.configFile, 'utf-8')) as { novels?: Array<{ name: string; path?: string; importState?: string }> }
    const importedRecord = (records.novels ?? []).find(record => record.path && record.path.includes(novelRoot!.split(/[\\/]/).pop()!))
    expect(importedRecord, '导入小说未出现在记录里').toBeTruthy()
    expect(importedRecord!.name, '书名应已由模型回写').not.toBe(placeholderName)
    expect(importedRecord!.importState, '导入态应已收口').toBeUndefined()
    const listCard = page.locator('.novel-card').filter({ hasText: importedRecord!.name })
    await expect(listCard).toBeVisible({ timeout: 60_000 })
    expect(await page.locator('.novel-card').count()).toBe(cardsBefore + 1)
    await expect(listCard.locator('[data-testid^="novel-card-import-state-"]')).toHaveCount(0)
    await page.screenshot({ path: join(e2eResultsRoot, 'import-external-real-result.png') })

    // 三工具链在对话流里留痕（模型确实走了技能流程，而非绕开技能自行写文件）：
    // 工具行标题取 constants agents.toolLabels 真源（改文案不脱靶），不手抄中文标签
    for (const tool of ['import_novel', 'import_place', 'import_finish']) {
      await expect(panel.locator('.tool-row').filter({ hasText: toolLabels[tool] }), `对话流缺少 ${tool} 的工具行`).not.toHaveCount(0, { timeout: 30_000 })
    }
    // 落盘细节留档（人工复核用）
    await writeFile(
      join(e2eResultsRoot, 'import-external-real-report.txt'),
      [
        `车道=${target.lane} 模型=${target.modelId}`,
        `小说目录=${novelRoot}`,
        `正文=${bodyFiles.join('、')}`,
        `计划=${JSON.stringify(JSON.parse(await readFile(join(importDir, '搬运计划.json'), 'utf-8')), null, 2).slice(0, 1200)}`,
      ].join('\n'),
      'utf-8',
    ).catch(() => undefined)
  } finally {
    await restoreAppDialogs(app)
  }
})

/** 限流不是缺陷（免费额度/供应商限速）：按跳过处理 */
function isRateLimited(reason: string): boolean {
  const text = reason.toLowerCase()
  return text.includes('限流') || text.includes('rate limit') || text.includes('429')
}