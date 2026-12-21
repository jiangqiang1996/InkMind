/**
 * 真实模型 E2E：技能脚本执行链路（run_skill_script）闭环验证。
 *
 * 回归目标：技能脚本运行器曾因子进程管道 settle 条件永不齐备恒触发超时（60s 中文报错），
 * 修复后以真实模型会话验证——写作代理（绑定 plot-threads 技能）按指令调用 run_skill_script
 * 执行 scripts/ledger-check.mjs，工具行进入成功终态且输出为脚本 JSON（含 exitCode=0 与
 * stdout 台账对账结果），全程无「超时」报错。模型走环境注入的 OpenAI 兼容 provider 目标，
 * provider 不可用时整组跳过。
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { dismissAgentSwitchConfirm } from './helpers/agent-switch-confirm'
import { createNovelViaUI, novelDir } from './helpers/workspace'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig } from './helpers/real-model'
import { allowApprovalIfAsked } from './helpers/approval'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'
import { waitForProcessRowVisible } from './helpers/chat-process'
let AGENT: FactoryAgentLabels

/** 环境注入的 provider 目标；未配置时整组跳过。 */
let realModel: RealModelTarget | null = null

test.describe.configure({ mode: 'serial', retries: 2 })
test.setTimeout(240_000)

const NOVEL = '技能脚本真实模型验证'
const CHAPTER_REL = '正文/第一章.txt'

let session: ElectronSession
let page: Page

/** 打开代理下拉并选择指定代理（naive-ui 虚拟滚动：归位顶部后步进，同 real-chat-panel 口径） */
async function selectAgent(ws: Page, agentLabel: string) {
  const select = ws.locator('.workspace-panel.open .agent-select')
  const option = ws.locator('.n-base-select-option').filter({ hasText: agentLabel }).first()
  for (let attempt = 0; attempt < 3; attempt++) {
    await select.click()
    await ws.waitForTimeout(300)
    await ws.evaluate(() => {
      const el = document.querySelector('.n-base-select-menu .v-vl') as HTMLElement | null
      if (el) el.scrollTop = 0
    })
    await ws.waitForTimeout(120)
    for (let step = 0; step < 16; step++) {
      if (await option.isVisible().catch(() => false)) break
      const scrolled = await ws.evaluate(() => {
        const menu = document.querySelector('.n-base-select-menu')
        if (!menu) return false
        const el = (menu.querySelector('.v-vl') ?? menu) as HTMLElement
        if (el.scrollHeight <= el.clientHeight) return false
        const before = el.scrollTop
        el.scrollBy(0, 100)
        return el.scrollTop !== before
      })
      if (!scrolled) break
      await ws.waitForTimeout(120)
    }
    if (await option.isVisible().catch(() => false)) {
      if (await option.click({ timeout: 5_000 }).then(() => true).catch(() => false)) {
        // 切换代理二次确认（有历史时弹框）：确认后继续，否则后续 chat-empty 断言卡死
        await dismissAgentSwitchConfirm(ws)
        return
      }
    }
    await ws.keyboard.press('Escape')
    await ws.waitForTimeout(200)
  }
  throw new Error(`代理下拉中未找到选项「${agentLabel}」`)
}

// 文件级预检：解析环境注入的 provider 目标；未配置时整组跳过。
// 未配置时整组跳过（provider 恢复后自动恢复执行）
test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')
})
// 逐用例预检：e2e 全量跨数十分钟，通道可能中途限流/下线（文件级预检覆盖不到）；
// 不可用窗内逐用例 skip，流式劣化交由用例级超时与既有重试模式兜底
test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test.beforeAll(async () => {
  session = await launchElectronSession('real-skill-script')
  await createNovelViaUI(session.page, NOVEL)
  const cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '正文'), { recursive: true })
  await writeFile(join(cwd, CHAPTER_REL), '夜色像墨汁一样浸透了整条街道。\n他独自走在回家的路上。\n', 'utf-8')
  // 真实模型夹具：绑定 + （provider 车道）models.json 供应商条目与 auth.json 真密文凭据
  if (realModel) await seedRealModelConfig(session, realModel, { agentIds: ['novel-writer'] })

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
})

test('SKILL-SCRIPT-01: 写作代理调用 run_skill_script 执行格式检查脚本——成功终态且输出含脚本 JSON', async () => {
  const panel = page.locator('.workspace-panel.open')
  await expect(panel).toBeVisible()
  await selectAgent(page, AGENT['novel-writer'])
  await expect(panel.locator('.agent-select')).toContainText(AGENT['novel-writer'])

  await panel.locator('.chat-textarea textarea').fill(
    '请使用 run_skill_script 工具执行 plot-threads 技能包内的 scripts/ledger-check.mjs 脚本，参数为 正文/第一章.txt。执行完成后把工具返回的 JSON 原样贴给我，不要做其他事情。',
  )
  await panel.locator('.send-btn').click()
  // run_skill_script 在默认 workspace-write 档下需要一次人工批准；先闭环审批，
  // 再等工具行终态（否则「等用户批准」会被 180s 终态等待误判成脚本卡死）。
  await allowApprovalIfAsked(panel)

  // 工具行进入成功终态（running→ok；超时/失败会落 error 态并在摘要含「超时」）
  const toolRow = panel.locator('.tool-row').filter({ hasText: '执行技能脚本' }).first()
  await waitForProcessRowVisible(toolRow, panel, 120_000)
  await expect(toolRow).toHaveAttribute('data-state', 'ok', { timeout: 180_000 })

  // 展开工具行核对输出：runner 结果 JSON { exitCode, stdout, stderr }，stdout 为技能脚本自身的 JSON。
  // exitCode 只断言字段存在、不断言 0：脚本是「体检」语义，结论（issues 是否为空）取决于模型写出的
  // 正文与台账内容，钉成 0 会让用例随模型文风抖动假红；本用例的契约是脚本执行链路闭环（上一行已钉成功终态）。
  await toolRow.locator('.disclosure-row').click()
  const out = panel.locator('.tool-row .io-section.out .io-text').first()
  await expect(out).toContainText('"exitCode":')
  // 嵌套键在 runner JSON 里以转义引号出现（stdout 是字符串），故按裸词匹配脚本自身的 JSON 键
  await expect(out).toContainText('ledgerPath')
  expect(await out.innerText()).not.toContain('超时')
})
test.afterAll(async () => {
  await closeElectronSession(session)
})
