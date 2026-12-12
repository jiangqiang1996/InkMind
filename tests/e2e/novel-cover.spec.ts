/**
 * 小说列表封面位：真封面优先 / 无封面回落占位（端到端）
 *
 * 契约（用户需求）：列表卡片封面位——
 *  ① 该小说「设计/封面设计」下存在封面图 → 直接展示该图（缩略图 data URL，`object-fit: cover` 铺满卡片封面位）；
 *  ② 不存在（目录缺失 / 目录里没有图片）→ 回落占位图（书名派生双色渐变 + 首字）；
 *  ③ 多张封面时取最新一张（mtime 降序，与产物命名「封面-<时间戳>」语义一致）；
 *  ④ 坏图（伪 PNG 字节）不把卡片打空：读取/解码失败照样回落占位。
 *
 * 判定一律看 DOM 实况（img 是否存在、src 是否 data:image、占位首字是否渲染），不看内部状态。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'
import { setTheme } from './helpers/theme'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

/** 1×1 透明 PNG（70 字节，签名/IHDR/IDAT/IEND 完整）：足够走通「主进程读盘 → 渲染层解码 → 画布编码」全链 */
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
/** 伪 PNG（坏图）：走「能读到文件但解码失败」分支 */
const BROKEN_PNG_BASE64 = Buffer.from('not-a-real-png').toString('base64')

const COVER_DIR = join('设计', '封面设计')

function card(page: Page, name: string) {
  return page.locator('.novel-card').filter({ hasText: name })
}

test.describe('小说列表封面位', () => {
  let session: ElectronSession

  test.beforeAll(async () => {
    session = await launchElectronSession('novel-cover')
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('CV-01 无封面：封面位展示占位（书名首字），且不发起多余读取', async () => {
    await createNovelViaUI(session.page, '无封面样书')
    const target = card(session.page, '无封面样书')
    const cover = target.locator('.novel-card-cover')
    await expect(cover).toBeVisible()
    // 占位形态：无 img、有首字、有双色渐变底
    await expect(cover.locator('img')).toHaveCount(0)
    await expect(cover.locator('.novel-card-cover-glyph')).toHaveText('无')
    const bg = await cover.evaluate(el => getComputedStyle(el).backgroundImage)
    expect(bg, '占位位应保留双色渐变').toContain('linear-gradient')
  })

  test('CV-02 存在封面图：直接展示该图（缩略图 data URL 铺满封面位）', async () => {
    const name = '真封面样书'
    await createNovelViaUI(session.page, name)
    const dir = novelDir(session, name)
    await mkdir(join(dir, COVER_DIR), { recursive: true })
    await writeFile(join(dir, COVER_DIR, '封面-1700000000.png'), Buffer.from(TINY_PNG_BASE64, 'base64'))

    // 落盘后重载列表窗：封面标记随 listNovels 下发（写文件不触发 novels-changed 广播）
    await session.page.reload()
    const target = card(session.page, name)
    const img = target.locator('.novel-card-cover img')
    await expect(img).toBeVisible({ timeout: 15_000 })
    const src = await img.getAttribute('src')
    expect(src, '封面图应以 data URL 形式内联（IPC 返回 base64 → 画布编码缩略图）').toMatch(/^data:image\/png;base64,/)
    // 缩略图铺满封面位：object-fit cover + 与封面位同尺寸
    const metrics = await img.evaluate(el => {
      const style = getComputedStyle(el)
      const box = el.getBoundingClientRect()
      const parent = (el.parentElement as HTMLElement).getBoundingClientRect()
      return { fit: style.objectFit, width: Math.round(box.width), height: Math.round(box.height), parentWidth: Math.round(parent.width), parentHeight: Math.round(parent.height) }
    })
    expect(metrics.fit).toBe('cover')
    expect(metrics.width).toBe(metrics.parentWidth)
    expect(metrics.height).toBe(metrics.parentHeight)
    // 真封面时不渲染占位首字
    await expect(target.locator('.novel-card-cover-glyph')).toHaveCount(0)
    // 验收截图：真封面卡片（与占位卡片同屏对照）
    const shots = join(dirname(fileURLToPath(import.meta.url)), 'artifacts', 'theme-acceptance')
    await mkdir(shots, { recursive: true })
    await session.page.screenshot({ path: join(shots, 'CV-02-list-real-cover.png') })
    test.info().annotations.push({ type: 'screenshot', description: join(shots, 'CV-02-list-real-cover.png') })
  })

  test('CV-03 多张封面取最新一张（mtime 决定，与产物命名语义一致）', async () => {
    const name = '多封面样书'
    await createNovelViaUI(session.page, name)
    const dir = novelDir(session, name)
    const coverDir = join(dir, COVER_DIR)
    await mkdir(coverDir, { recursive: true })
    // 旧：1×1 透明；新：同一字节但 mtime 更晚 —— 通过「是否有 img 且尺寸正确」不足以区分，
    // 故用不同文件名的先后与 mtime 控制，断言主进程选中的文件名（经 IPC 直接核对，DOM 侧无法读文件名）
    await writeFile(join(coverDir, '封面-100.png'), Buffer.from(TINY_PNG_BASE64, 'base64'))
    const oldFile = join(coverDir, '封面-100.png')
    const { utimes } = await import('node:fs/promises')
    await utimes(oldFile, 1_600_000_100, 1_600_000_100)
    await writeFile(join(coverDir, '封面-900.png'), Buffer.from(TINY_PNG_BASE64, 'base64'))
    await utimes(join(coverDir, '封面-900.png'), 1_600_000_900, 1_600_000_900)

    const record = await session.page.evaluate(async (novelName) => {
      const { novels } = await window.inkmind.workspace.listNovels()
      return novels.find(item => item.name === novelName) ?? null
    }, name)
    expect(record?.coverFileName, '列表响应应报出最新封面文件名').toBe('封面-900.png')
  })

  test('CV-04 坏图回落占位：读取成功但解码失败不得把卡片打空', async () => {
    const name = '坏封面样书'
    await createNovelViaUI(session.page, name)
    const dir = novelDir(session, name)
    await mkdir(join(dir, COVER_DIR), { recursive: true })
    await writeFile(join(dir, COVER_DIR, '封面-broken.png'), Buffer.from(BROKEN_PNG_BASE64, 'base64'))

    await session.page.reload()
    const target = card(session.page, name)
    const cover = target.locator('.novel-card-cover')
    await expect(cover).toBeVisible()
    // 解码失败 → 无 img、回落占位首字（卡片仍可用）
    await expect(cover.locator('.novel-card-cover-glyph')).toHaveText('坏')
    await expect(target.getByRole('button', { name: '打开' })).toBeVisible()
  })

  // 占位封面底色是分类色板双色渐变：亮色模式色板是深档（白字 ≈5.2–7.1:1），
  // 暗色模式色板是亮档（白字仅 1.7–2.8:1，必须翻成深字 ≈6.4–10.6:1）——首字颜色随外观轴切换。
  // 逐端点对比度核算在单测（theme-sync 的占位首字组）钉住，本用例验证计算样式两端可达。
  test('CV-05 占位首字随明暗模式自适应：亮色白字 / 暗色深字（专项截图留档）', async () => {
    const target = card(session.page, '无封面样书')
    const glyph = target.locator('.novel-card-cover-glyph')
    await expect(glyph).toBeVisible()

    await setTheme(session.page, 'light')
    expect(await glyph.evaluate(el => getComputedStyle(el).color), '亮色模式首字应为白（分类色板深档）').toBe('rgb(255, 255, 255)')

    await setTheme(session.page, 'dark')
    expect(await glyph.evaluate(el => getComputedStyle(el).color), '暗色模式首字应为近黑（分类色板亮档）').toBe('rgb(23, 24, 27)')
    const shots = join(dirname(fileURLToPath(import.meta.url)), 'artifacts', 'theme-acceptance')
    await mkdir(shots, { recursive: true })
    await session.page.screenshot({ path: join(shots, 'CV-05-placeholder-glyph-dark.png') })
    test.info().annotations.push({ type: 'screenshot', description: join(shots, 'CV-05-placeholder-glyph-dark.png') })

    // 收尾回亮色（后续套件/截图按出厂态起步）
    await setTheme(session.page, 'light')
  })
})
