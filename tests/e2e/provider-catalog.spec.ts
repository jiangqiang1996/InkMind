/**
 * 官方目录供应商（catalog）E2E：设置页「添加供应商」→ 左栏目录清单选中条目 → 右栏身份块+凭据 → 只读模型卡。
 *
 * 覆盖：provider-catalog.ts 实时目录 IPC（settings:provider:catalog）、ProviderFormDialog 主从布局
 * （清单常驻可见、条目元信息内联、未选中时右栏为空态指引）、目录模式字段收敛（隐藏名称/协议/高级区，
 * 端点与附加环境值按目录声明出现）、未保存草稿关闭守卫、ProviderCard「官方目录」徽标与只读模型区。
 * 全链路不依赖真实网络与 Key（目录清单来自内置 pi-ai，保存仅写工作空间 models.json）。
 */
import { test, expect, type Page } from '@playwright/test'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import {
  closeElectronSession,
  e2eResultsRoot,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'

test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

const CATALOG_NAME = 'OpenRouter'
/** 目录条目的 id（供应商卡按 id 定位用；与展示名同名但语义不同） */
const CATALOG_ID = 'openrouter'
const API_KEY = 'sk-e2e-catalog'

let session: ElectronSession
let settings: Page | undefined

async function openSettings(): Promise<Page> {
  if (settings && !settings.isClosed()) return settings
  const opened = session.app.waitForEvent('window', { timeout: 15_000 }).catch((error: unknown) => {
    throw new Error(`设置窗口事件未触发: ${error instanceof Error ? error.message : String(error)}`)
  })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
  return settings
}

async function gotoProviderPanel(win: Page): Promise<void> {
  await win.locator('.settings-nav-item').filter({ hasText: /^供应商配置$/ }).click()
  await expect(win.locator('.settings-nav-item.active')).toHaveText('供应商配置')
}

/** 左栏目录条目（按名称定位，首个即匹配项） */
function catalogItem(modal: ReturnType<Page['locator']>, name: string) {
  return modal.locator('.catalog-item').filter({ hasText: name }).first()
}

/** 清单首个可添加条目（目录实时清单随版本漂移，用例不按名称硬编码） */
function firstAvailableItem(modal: ReturnType<Page['locator']>) {
  return modal.locator('.catalog-item:not([disabled])').first()
}

async function pickCatalog(modal: ReturnType<Page['locator']>, keyword: string, name: string): Promise<void> {
  await modal.locator('.catalog-search input').fill(keyword)
  await catalogItem(modal, name).click()
  await expect(modal.locator('.identity-name')).toHaveText(name)
}

function catalogCard(win: Page) {
  // 按卡片 testid 定位，避免模型名中的厂商串造成同名误匹配
  // （上游目录含 openrouter/… 形态的模型），按文本过滤会命中多张卡 → strict mode 违规
  return win.locator(`[data-testid="provider-card-${CATALOG_ID}"]`)
}

test.beforeAll(async () => {
  session = await launchElectronSession('provider-catalog')
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.describe('官方目录供应商接入', () => {
  test('PC-01: 目录清单常驻 + 条目元信息内联 → 选中后仅身份块与凭据字段', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    await win.getByRole('button', { name: '添加供应商' }).click()
    const modal = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    await expect(modal).toBeVisible({ timeout: 10_000 })

    // 接入方式与目录清单块可见；常见供应商一键填写已退役（弹窗内无预设块）
    await expect(modal.locator('.provider-presets')).toHaveCount(0)
    await expect(modal.locator('.provider-source')).toBeVisible()
    await expect(modal.locator('.catalog-pane')).toBeVisible()
    // 目录模式默认空态：未选中条目时右栏给指引、不渲染任何字段（不会误落自定义表单），保存给同一指引
    await expect(modal.locator('.detail-empty')).toContainText('请先从左侧官方目录中选择供应商')
    await expect(modal.getByPlaceholder('请输入 API Key')).toHaveCount(0)
    await modal.getByRole('button', { name: '保存' }).click()
    await expect(win.locator('.n-message').filter({ hasText: '请先从左侧官方目录中选择供应商' })).toBeVisible({ timeout: 10_000 })
    await expect(modal).toBeVisible()

    // 仅 OAuth 的不可用条目（openai-codex）不出现在清单里
    await modal.locator('.catalog-search input').fill('Codex')
    await expect(modal.locator('.catalog-item')).toHaveCount(0)
    await expect(modal.locator('.catalog-empty')).toHaveText('没有匹配的供应商，换个关键词试试')

    // 条目元信息内联：模型数 + 是否要 Key（选中前即可判断要填什么）
    await modal.locator('.catalog-search input').fill(CATALOG_NAME)
    await expect(catalogItem(modal, CATALOG_NAME)).toContainText('个模型')
    await expect(catalogItem(modal, CATALOG_NAME)).toContainText('需 Key')

    await catalogItem(modal, CATALOG_NAME).click()
    // 官方内置表单只保留必要项：名称为身份行（无输入框），API 类型 / 请求头 /
    // 容量覆盖 / 高级配置 / 附加环境值（OpenRouter 未声明）不渲染；
    // 端点恒可自定义，占位符 = 目录官方端点，留空即继承
    await expect(modal.locator('.identity-name')).toHaveText(CATALOG_NAME)
    await expect(modal.locator('.provider-identity')).toContainText('标识')
    // 名称字段不渲染（exact 定位：目录搜索框占位含「供应商名称」子串）
    await expect(modal.getByPlaceholder('供应商名称', { exact: true })).toHaveCount(0)
    const labels = (await modal.locator('.n-form-item').allInnerTexts()).join('\n')
    for (const hidden of ['名称', 'API 类型', '请求头', '模型容量覆盖', '高级配置', '附加环境值']) {
      expect(labels).not.toContain(hidden)
    }
    const baseUrlInput = modal.locator('.n-form-item').filter({ hasText: 'Base URL' }).locator('input')
    await expect(baseUrlInput).toBeVisible()
    await expect(baseUrlInput).toHaveAttribute('placeholder', /^https:\/\//)
    // Key 字段可见且为创建态必填占位（目录声明 keySupported 且非 keyOptional）
    await expect(modal.getByPlaceholder('请输入 API Key')).toHaveValue('')
    await modal.screenshot({ path: join(e2eResultsRoot, 'provider-catalog', '目录接入.png') })

    // 关闭表单：serial 模式下同一设置窗口供后续用例复用，遗留模态会遮挡导航
    await modal.getByRole('button', { name: '取消' }).click()
    await expect(modal).toBeHidden({ timeout: 10_000 })
  })

  test('PC-02: 保存目录条目 → 只读模型卡（徽标/无地址行/无维护入口）', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    await win.getByRole('button', { name: '添加供应商' }).click()
    const modal = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    await pickCatalog(modal, CATALOG_NAME, CATALOG_NAME)
    const apiKeyInput = modal.getByPlaceholder('请输入 API Key')
    await apiKeyInput.fill(API_KEY)
    await expect(apiKeyInput).toHaveValue(API_KEY)
    await modal.getByRole('button', { name: '保存' }).click()
    await expect(modal).toBeHidden({ timeout: 15_000 })

    const card = catalogCard(win)
    await expect(card).toBeVisible({ timeout: 15_000 })
    await expect(card.locator('.n-tag').filter({ hasText: '官方目录' })).toBeVisible()
    await expect(card.locator('.n-tag').filter({ hasText: '已配置' })).toBeVisible()
    const inkmindDir = join(session.workspaceRoot, '.inkmind')
    const paths = await win.evaluate(() => ({
      modelsFile: window.inkmindConstants!.paths.modelsFile,
      localDir: window.inkmindConstants!.paths.localDir,
      authFile: window.inkmindConstants!.paths.authFile,
    }))
    const models = JSON.parse(await readFile(join(inkmindDir, paths.modelsFile), 'utf-8')) as { providers: Array<{ id: string; catalog?: boolean }> }
    expect(models.providers).toContainEqual(expect.objectContaining({ id: CATALOG_ID, catalog: true }))
    const auth = JSON.parse(await readFile(join(inkmindDir, paths.localDir, paths.authFile), 'utf-8')) as Record<string, string>
    expect(auth[CATALOG_ID]).toEqual(expect.any(String))
    expect(auth[CATALOG_ID].length).toBeGreaterThan(0)
    expect(auth[CATALOG_ID]).not.toBe(API_KEY)
    // 目录卡不渲染地址行、测试连接与添加模型入口
    await expect(card.locator('.provider-card-url')).toHaveCount(0)
    await expect(card.getByRole('button', { name: '测试连接' })).toHaveCount(0)
    await expect(card.getByRole('button', { name: '添加模型' })).toHaveCount(0)
    // 模型只读：模型标签出现且无单模型编辑按钮
    await card.locator('.model-tag').first().waitFor({ state: 'visible', timeout: 30_000 })
    await expect(card.locator('.model-edit')).toHaveCount(0)
    await expect(card.locator('.model-tag').filter({ hasText: 'claude' }).first()).toBeVisible({ timeout: 30_000 })

    // 目录清单联动刷新：再次打开弹窗，已添加条目在清单中标注并禁用（不可重复添加）
    await win.getByRole('button', { name: '添加供应商' }).click()
    const again = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    await again.locator('.catalog-search input').fill(CATALOG_NAME)
    await expect(catalogItem(again, CATALOG_NAME)).toContainText('已添加')
    await expect(catalogItem(again, CATALOG_NAME)).toBeDisabled()
    await again.getByRole('button', { name: '取消' }).click()
    await expect(again).toBeHidden({ timeout: 10_000 })
  })

  test('PC-03: 端点在目录模式下恒可自定义（Azure 必填 / 其余留空继承官方端点），环境值按声明预填', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    await win.getByRole('button', { name: '添加供应商' }).click()
    const modal = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    const baseUrlInput = modal.locator('.n-form-item').filter({ hasText: 'Base URL' }).locator('input')
    const baseUrlHint = modal.getByText('留空使用官方端点；填写后将按自定义地址请求。')
    // requiresBaseUrl（Azure）：端点输入展示且必填，不出现「留空使用官方端点」提示
    await pickCatalog(modal, 'Azure', 'Azure')
    await expect(baseUrlInput).toBeVisible()
    await expect(baseUrlHint).toHaveCount(0)

    // 换选 Cloudflare AI Gateway：端点仍可自定义（提示留空即继承官方端点），
    // 环境值分区出现且字段名已预填，值留空待填
    await pickCatalog(modal, 'Cloudflare AI Gateway', 'Cloudflare AI Gateway')
    await expect(baseUrlInput).toBeVisible()
    await expect(baseUrlHint).toBeVisible()
    await expect(modal.getByPlaceholder('环境变量名称，例如 CLOUDFLARE_ACCOUNT_ID').first()).toHaveValue('CLOUDFLARE_ACCOUNT_ID')
    await expect(modal.getByPlaceholder('环境变量名称，例如 CLOUDFLARE_ACCOUNT_ID').nth(1)).toHaveValue('CLOUDFLARE_GATEWAY_ID')

    // 留空合法；填写非法地址时内联报错，清空后错误消失
    await baseUrlInput.fill('not-a-url')
    await baseUrlInput.blur()
    await expect(modal.getByText('请输入合法 URL')).toBeVisible()
    await baseUrlInput.fill('')
    await baseUrlInput.blur()
    await expect(modal.getByText('请输入合法 URL')).toHaveCount(0)

    await modal.getByRole('button', { name: '取消' }).click()
    await expect(modal).toBeHidden({ timeout: 10_000 })
  })

  test('PC-04: Key 可留空目录不填 Key 保存成功，卡片显示「免 Key」而非「未配置」', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    await win.getByRole('button', { name: '添加供应商' }).click()
    const modal = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    // 清单内联标注「免 Key」与「2 项环境值」，选中后环境字段名预填（AWS_PROFILE / AWS_REGION），Key 留空直接保存
    await modal.locator('.catalog-search input').fill('Amazon Bedrock')
    await expect(catalogItem(modal, 'Amazon Bedrock')).toContainText('免 Key')
    await expect(catalogItem(modal, 'Amazon Bedrock')).toContainText('2 项环境值')
    await catalogItem(modal, 'Amazon Bedrock').click()
    await expect(modal.getByPlaceholder('环境变量名称，例如 CLOUDFLARE_ACCOUNT_ID').first()).toHaveValue('AWS_PROFILE')
    await modal.getByRole('button', { name: '保存' }).click()
    await expect(modal).toBeHidden({ timeout: 15_000 })

    const card = win.locator('.provider-card').filter({ hasText: 'Amazon Bedrock' })
    await expect(card).toBeVisible({ timeout: 15_000 })
    await expect(card.locator('.n-tag').filter({ hasText: '免 Key' })).toBeVisible()
    await expect(card.locator('.n-tag').filter({ hasText: '未配置' })).toHaveCount(0)
  })

  test('PC-05: 选中条目不算改动，填了凭据才走未保存确认（Esc 关闭路径）', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    await win.getByRole('button', { name: '添加供应商' }).click()
    const modal = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    await expect(firstAvailableItem(modal)).toBeVisible({ timeout: 10_000 })
    await firstAvailableItem(modal).click()

    // 仅选中目录条目属导航而非输入：Esc 直接关闭，不弹未保存确认
    await win.keyboard.press('Escape')
    await expect(modal).toBeHidden({ timeout: 10_000 })

    // 重新打开并填入凭据：此时意外关闭才追问，避免已填 Key 被无声丢弃
    await win.getByRole('button', { name: '添加供应商' }).click()
    const again = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    await expect(firstAvailableItem(again)).toBeVisible({ timeout: 10_000 })
    await firstAvailableItem(again).click()
    await again.getByPlaceholder('请输入 API Key').fill('sk-draft')
    await win.keyboard.press('Escape')
    const confirmBox = win.locator('.n-dialog').filter({ hasText: '有未保存的修改' })
    await expect(confirmBox).toBeVisible({ timeout: 10_000 })
    // 选择「取消」→ 弹窗维持打开且输入不丢
    await confirmBox.getByRole('button', { name: '取消' }).click()
    await expect(confirmBox).toBeHidden({ timeout: 10_000 })
    await expect(again).toBeVisible()
    await expect(again.getByPlaceholder('请输入 API Key')).toHaveValue('sk-draft')
    // 显式取消即用户表明丢弃意图，不再追问
    await again.getByRole('button', { name: '取消' }).click()
    await expect(again).toBeHidden({ timeout: 10_000 })
  })

  test('PC-06: 编辑目录条目 → 清单不出现、身份只读、Key 留空不修改既有凭据', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    const card = catalogCard(win)
    await card.getByRole('button', { name: '编辑' }).click()
    const modal = win.locator('.n-modal').filter({ hasText: '编辑供应商' })
    await expect(modal).toBeVisible({ timeout: 10_000 })
    // 编辑既有条目无需再选目录：清单左栏收起，身份块只读展示名称与目录标识
    await expect(modal.locator('.catalog-pane')).toHaveCount(0)
    await expect(modal.locator('.identity-name')).toHaveText(CATALOG_NAME)
    await expect(modal.locator('.provider-identity')).toContainText('openrouter')
    await expect(modal.getByPlaceholder('供应商名称', { exact: true })).toHaveCount(0)
    await expect(modal.locator('.provider-identity .n-tag').filter({ hasText: '官方目录' })).toBeVisible()
    // 目录条目无高级区；既有 Key 徽标 + 留空 = 不修改
    await expect(modal.locator('.advanced-collapse')).toHaveCount(0)
    await expect(modal.getByText('已配置', { exact: true })).toBeVisible()
    await modal.getByRole('button', { name: '保存' }).click()
    await expect(modal).toBeHidden({ timeout: 15_000 })
    await expect(card.locator('.n-tag').filter({ hasText: '已配置' })).toBeVisible()
  })
})