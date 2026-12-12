/**
 * 08-error-scenarios E2E 测试 - 错误场景与边界情况
 *
 * 覆盖: 无效工作空间路径、网络错误、文件操作错误、设置验证错误
 * 设计文档: designs/inkmind-2026-08-20/modules/07-settings/
 * 分辨率: 2K (2560x1440) - 固定 PC 布局
 */

import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

import { join } from 'node:path'

let ctx: ElectronSession
let settingsPage: Page | undefined
let errorWorkspace: Page | undefined

async function openSettingsPage(): Promise<Page> {
  if (settingsPage && !settingsPage.isClosed()) return settingsPage
  const opened = ctx.app.waitForEvent('window')
  await ctx.page.locator('[data-testid="settings-btn"]').first().click()
  settingsPage = await opened
  await expect(settingsPage.locator('.settings-layout')).toBeVisible({ timeout: 10_000 })
  return settingsPage
}

async function ensureErrorWorkspace(): Promise<Page> {
  if (errorWorkspace && !errorWorkspace.isClosed()) return errorWorkspace
  // 冷工作空间首次建书 + 打开工作台：预算按 helpers/workspace 的建书型作用域口径，
  // 否则建书收敛窗口还没走完用例就被默认 60s 杀掉
  test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)
  const novelName = '错误测试小说'
  const card = ctx.page.locator('.novel-card').filter({ hasText: novelName })
  if (await card.count() === 0) await createNovelViaUI(ctx.page, novelName)
  const opened = ctx.app.waitForEvent('window')
  await card.getByRole('button', { name: '打开' }).click()
  errorWorkspace = await opened
  await expect(errorWorkspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  return errorWorkspace
}

test.beforeAll(async () => {
  ctx = await launchElectronSession('08-error')
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
})

// ==================== TC-08-SC1: 无效工作空间路径处理 ====================

test.describe('TC-08-SC1: 无效工作空间路径处理', () => {

  test('SC1-001: migrate 传入不存在的路径应抛出错误', async () => {
    // preload 契约恒暴露该接口：直接调用，桥回归时让用例红（条件 skip 会静默假绿）
    const nonexistentPath = join(ctx.workspaceRoot, 'non-existent-dir-' + Date.now())
    const result = await ctx.page.evaluate(async (toPath) => {
      try {
        await window.inkmind.settings.workspaceMigrate({ toPath })
        return { threw: false }
      } catch (e: unknown) {
        return { threw: true, message: e instanceof Error ? e.message : String(e) }
      }
    }, nonexistentPath)
    // 应抛出错误（路径不存在 / 权限不足 / 工作空间不可写）
    expect(result.threw).toBe(true)
  })

  test('SC1-002: migrate 传入空路径应被拒绝', async () => {
    // preload 契约恒暴露该接口：直接调用，桥回归时让用例红（条件 skip 会静默假绿）
    const result = await ctx.page.evaluate(async () => {
      try {
        await window.inkmind.settings.workspaceMigrate({ toPath: '' })
        return { threw: false }
      } catch (e: unknown) {
        return { threw: true, message: e instanceof Error ? e.message : String(e) }
      }
    })
    expect(result.threw).toBe(true)
  })

  test('SC1-003: settings.workspaceGet 返回会话工作空间路径', async () => {
    const result = await ctx.page.evaluate(async () => {
      const { path } = await window.inkmind.settings.workspaceGet()
      return { path }
    })
    // launchElectronSession 已保证工作空间初始化完成，workspaceGet 应返回该路径
    expect(result.path).toBe(ctx.workspaceRoot)
  })

  test('SC1-004: 设置窗口可打开且显示全局工作空间面板', async () => {
    const settings = await openSettingsPage()
    await expect(settings.locator('.workspace-panel')).toBeVisible()
  })
})

// ==================== TC-08-SC2: 网络错误模拟 ====================
test.describe('TC-08-SC2: 网络错误模拟', () => {


  test('SC2-001: providerSave 传入无效 Base URL 应被验证拒绝', async () => {
    const result = await ctx.page.evaluate(async (): Promise<{ error?: string }> => {
      try {
        await window.inkmind.settings.providerSave({
          name: 'InvalidURLProvider',
          apiKey: 'sk-test-key',
          baseUrl: 'not-a-valid-url',
          api: 'openai-completions',
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    // validateProvider 对无法解析的 URL 抛 '请输入合法 URL'
    expect(result.error).toBeDefined()
    expect(result.error).toContain('请输入合法 URL')
  })

  test('SC2-002: providerSave 传入未知 API 类型应被处理', async () => {
    const result = await ctx.page.evaluate(async (): Promise<{ error?: string }> => {
      try {
        await window.inkmind.settings.providerSave({
          name: 'UnknownAPIProvider',
          apiKey: 'sk-test-key',
          baseUrl: 'https://api.unknown.example/v1',
          api: 'unknown-custom-api',
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    // validateProvider 按 API_TYPES 白名单校验拒绝未知类型
    expect(result.error).toBeDefined()
    expect(result.error).toContain('API 类型无效')
  })

  test('SC2-003: modelDiscover 对不存在的 providerId 返回错误', async () => {
    const result = await ctx.page.evaluate(async (): Promise<{ error?: string }> => {
      try {
        await window.inkmind.settings.modelDiscover({
          providerId: 'non-existent-id-' + Date.now(),
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    // 未知供应商直接抛 '供应商不存在'
    expect(result.error).toBeDefined()
    expect(result.error).toContain('供应商不存在')
  })

  test('SC2-004: apiKeyStatus 全局查询不依赖供应商且从不抛错', async () => {
    const result = await ctx.page.evaluate(async (): Promise<{ error?: string; storageAvailable?: boolean }> => {
      try {
        const { storageAvailable } = await window.inkmind.settings.apiKeyStatus()
        return { storageAvailable }
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    expect(result.error).toBeUndefined()
    // 通道只报告全局 safeStorage 可用性（供应商面板明文存储警示的数据源），布尔形态必须稳定
    expect(typeof result.storageAvailable).toBe('boolean')
  })
})

// ==================== TC-08-SC3: 文件操作错误对话框 ====================

test.describe('TC-08-SC3: 文件操作错误处理', () => {

  test('SC3-001: readFile 对不存在的文件路径抛出错误', async () => {
    // editor IPC 以发送窗口定位小说（getNovelCwdByEvent），必须用小说窗口调用；
    // 相对路径才能真正触发文件不存在（绝对路径会先被 requireRelativePath 拒绝）
    const workspace = await ensureErrorWorkspace()
    const result = await workspace.evaluate(async (): Promise<{ error?: string }> => {
      try {
        await window.inkmind.editor.readFile('正文/non-existent-file-' + Date.now() + '.md')
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    expect(result.error).toBeDefined()
    expect(typeof result.error).toBe('string')
    // 钉住中文归一文案（file-ops.readFile 对 ENOENT 归一）：原生英文错误不得直达渲染层，
    // 桥接层回归抛 TypeError 时不得冒充业务错误通过（与 SC2/SC4 钉住具体消息的口径一致）
    expect(result.error).toContain('文件不存在或已被移动')
  })

  test('SC3-002: createEntry 重复创建同名文件应失败', async () => {
    const workspace = await ensureErrorWorkspace()
    // 唯一文件名保证幂等（CI retries 下不残留冲突）；新契约名字原样落盘（不再按目录收敛扩展名）
    const baseName = 'test-duplicate-' + Date.now()

    const createResult = await workspace.evaluate(async (name): Promise<{ error?: string }> => {
      try {
        await window.inkmind.editor.createEntry({
          parentPath: '正文',
          name,
          type: 'file',
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }, baseName + '.md')
    expect(createResult.error).toBeUndefined()

    // 第二次创建同名文件应失败
    const dupResult = await workspace.evaluate(async (name): Promise<{ error?: string }> => {
      try {
        await window.inkmind.editor.createEntry({
          parentPath: '正文',
          name,
          type: 'file',
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }, baseName + '.md')
    expect(dupResult.error).toBeDefined()
    expect(typeof dupResult.error).toBe('string')
    // 钉住重复创建的专属错误（file-ops.ts『该路径已存在同名文件/目录』），排除 TypeError 形态
    expect(dupResult.error).toContain('已存在')

    // 清理：名字原样落盘，创建用什么名字就删什么名字
    await workspace.evaluate(async (path) => {
      await window.inkmind.editor.deleteEntry({ path }).catch(() => undefined)
    }, `正文/${baseName}.md`)
  })

  test('SC3-003: deleteEntry 对不存在的路径抛出错误', async () => {
    const workspace = await ensureErrorWorkspace()
    const result = await workspace.evaluate(async (): Promise<{ error?: string }> => {
      try {
        await window.inkmind.editor.deleteEntry({
          path: '正文/non-existent-file-' + Date.now() + '.md',
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    expect(result.error).toBeDefined()
    expect(typeof result.error).toBe('string')
    // 钉住实现的专属错误文案（file-ops.ts『路径不存在或不可访问』），排除 TypeError 形态
    expect(result.error).toContain('路径不存在或不可访问')
  })

  test('SC3-004: renameEntry 对不存在的路径抛出错误', async () => {
    const workspace = await ensureErrorWorkspace()
    const result = await workspace.evaluate(async (): Promise<{ error?: string }> => {
      try {
        await window.inkmind.editor.renameEntry({
          oldPath: '正文/non-existent-file-' + Date.now() + '.md',
          newName: 'renamed.md',
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    expect(result.error).toBeDefined()
    expect(typeof result.error).toBe('string')
    // 钉住实现的专属错误文案（file-ops.ts renameEntry『路径不存在或不可访问』），排除 TypeError 形态；
    // 原生 ENOENT 英文消息不得直达渲染端（renameEntry 头注契约），故断言中文归一文案
    expect(result.error).toContain('路径不存在或不可访问')
  })

})

// ==================== TC-08-SC4: 设置验证错误 ====================

test.describe('TC-08-SC4: 设置验证错误', () => {

  test('SC4-001: 设置页导航到供应商面板，空名称禁止提交', async () => {
    const settings = await openSettingsPage()
    await settings.getByText('供应商配置', { exact: true }).click()
    await expect(settings.locator('.settings-content')).toBeVisible()

    // 顺序硬断言：任一 UI 元素缺失即显式失败，而非条件守卫下零断言静默通过
    const addBtn = settings.getByRole('button', { name: '添加供应商' })
    await expect(addBtn).toBeVisible()
    await addBtn.click()
    const modal = settings.locator('.n-modal').filter({ hasText: '添加供应商' }).first()
    await expect(modal).toBeVisible()
    // 空表单提交：被表单校验拦截，弹窗保持打开
    await modal.getByRole('button', { name: '保存' }).click()
    await expect(modal).toBeVisible({ timeout: 5_000 })
  })

  test('SC4-002: providerSave 缺少名称和 API Key 应被拒绝', async () => {
    // 通过 API 直接测试：保存空名称的供应商
    const result = await ctx.page.evaluate(async (): Promise<{ error?: string }> => {
      try {
        await window.inkmind.settings.providerSave({
          name: '',
          apiKey: '',
          baseUrl: 'https://api.example.com/v1',
          api: 'openai-completions',
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    // 空名称必须被拒绝（validateProvider：请输入供应商名称），不允许条件守卫静默通过
    expect(result.error).toBeDefined()
    expect(result.error).toContain('请输入供应商名称')
  })

  test('SC4-003: providerSave 非法 Base URL 格式应被拒绝', async () => {
    const result = await ctx.page.evaluate(async (): Promise<{ error?: string }> => {
      try {
        await window.inkmind.settings.providerSave({
          name: 'BadURL',
          apiKey: 'sk-test',
          baseUrl: 'ftp://invalid-protocol.example',
          api: 'openai-completions',
        })
        return {}
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    // 非 http/https 协议必须被拒绝（validateProvider：请输入合法 URL）
    expect(result.error).toBeDefined()
    expect(result.error).toContain('请输入合法 URL')
  })

  test('SC4-004: providerDelete 删除不存在的供应商应返回错误', async () => {
    const result = await ctx.page.evaluate(async (): Promise<{ error?: string; success?: boolean }> => {
      try {
        const r = await window.inkmind.settings.providerDelete({ id: 'non-existent-id-' + Date.now() })
        return { success: r.success }
      } catch (e: unknown) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    })
    // 实现契约：不存在的供应商抛 '供应商不存在'；若改为返回 { success: false } 形态同样接受
    if (result.error !== undefined) {
      expect(result.error).toContain('供应商不存在')
    } else {
      expect(result.success).toBe(false)
    }
  })
})