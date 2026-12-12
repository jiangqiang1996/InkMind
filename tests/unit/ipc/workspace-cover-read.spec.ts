/**
 * WORKSPACE_COVER_READ 单测（列表卡片封面位）
 * 覆盖：按 novelId 读取最新封面（base64 + mediaType + fileName）、未登记/不存在 id 拒绝、
 * 无封面/超限/读取失败返回可读原因、入参只有 id（无路径即无越权面）、目录由记录解析（伪造 id 取不到别的书）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, utimes } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { AppConstants } from '../../../src/shared/app-constants'
import type { NovelItem } from '../../../src/shared/types/index'
import { rmWithRetry } from '../../helpers/cleanup'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const FACTORY = JSON.parse(readFileSync(join(REPO_ROOT, 'defaults', 'constants.json'), 'utf-8')) as AppConstants

const h = vi.hoisted(() => ({
  workspaceRoot: '',
  configPath: '',
  copyToClipboard: vi.fn(),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  readFileFailFragment: '',
}))
const handlers = vi.hoisted(() => new Map<string, (event: unknown, data: unknown) => Promise<unknown>>())

/** readFile 失败注入：模拟「取片后、读取前文件被删除/占用」的真实窗口（其余调用原样透传） */
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) =>
      h.readFileFailFragment && String(args[0]).includes(h.readFileFailFragment)
        ? Promise.reject(new Error('ENOENT: 模拟读取失败'))
        : actual.readFile(...args),
  }
})

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (event: unknown, data: unknown) => Promise<unknown>) => handlers.set(channel, fn) },
  dialog: {
    showOpenDialog: (...args: unknown[]) => h.showOpenDialog(...args),
    showSaveDialog: (...args: unknown[]) => h.showSaveDialog(...args),
  },
  clipboard: { writeText: (text: string) => h.copyToClipboard(text) },
  Notification: class { show(): void {} },
  BrowserWindow: { fromWebContents: () => null },
}))

vi.mock('../../../src/main/fs/workspace-init.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init.js')>()
  return {
    ...actual,
    getWorkspaceRoot: async () => h.workspaceRoot,
    getAppConfigPath: () => h.configPath,
    adoptUnregisteredNovels: async () => ({ added: [] }),
  }
})

const COVER_DIR = FACTORY.imageGeneration.outputDir
type CoverResponse = { success: true; base64: string; mediaType: string; fileName: string; bytes: number } | { success: false; reason: string }

let workspaceRoot: string
let configDir: string

/** 把一本小说登记进 config.json（records 真源），并可选地写一张封面 */
async function registerNovel(id: string, name: string, cover?: { fileName: string; mtimeSeconds: number }): Promise<string> {
  const novelPath = join(workspaceRoot, id)
  await mkdir(join(novelPath, FACTORY.dirNames.mainText), { recursive: true })
  if (cover) {
    await mkdir(join(novelPath, COVER_DIR), { recursive: true })
    const file = join(novelPath, COVER_DIR, cover.fileName)
    await writeFile(file, 'FAKE-PNG-BYTES', 'utf-8')
    await utimes(file, cover.mtimeSeconds, cover.mtimeSeconds)
  }
  const records = JSON.parse(readFileSync(h.configPath, 'utf-8')) as { novels: NovelItem[] }
  records.novels.push({ id, name, path: novelPath, createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: null, chapterCount: 0 })
  await writeFile(h.configPath, JSON.stringify(records), 'utf-8')
  return novelPath
}

async function readCover(data: unknown): Promise<CoverResponse> {
  const handler = handlers.get(FACTORY.ipcChannels.WORKSPACE_COVER_READ)
  expect(handler, 'WORKSPACE_COVER_READ handler 未注册').toBeTruthy()
  return await handler!({}, data) as CoverResponse
}

beforeEach(async () => {
  handlers.clear()
  h.workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-cover-ipc-root-'))
  configDir = await mkdtemp(join(tmpdir(), 'inkmind-cover-ipc-config-'))
  h.configPath = join(configDir, 'config.json')
  await writeFile(h.configPath, JSON.stringify({ workspaceRoot: h.workspaceRoot, novels: [], uiPreferences: {} }), 'utf-8')
  workspaceRoot = h.workspaceRoot
  vi.resetModules()
  const shared = await import('../../../src/shared/app-config.js')
  shared.setAppConstants(FACTORY)
  const { registerWorkspaceIpc } = await import('../../../src/main/ipc/workspace.js')
  registerWorkspaceIpc({} as never)
})

afterEach(async () => {
  h.readFileFailFragment = ''
  vi.restoreAllMocks()
  await rmWithRetry(h.workspaceRoot)
  await rmWithRetry(configDir)
})

describe('workspace:cover-read', () => {
  it('返回最新封面的 base64 / mediaType / fileName', async () => {
    await registerNovel('nv-1', '有封面的书', { fileName: '封面-100.png', mtimeSeconds: 1_700_000_100 })
    await registerNovel('nv-2', '另一本', { fileName: '封面-900.png', mtimeSeconds: 1_700_000_900 })

    const result = await readCover({ novelId: 'nv-1' })
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.fileName).toBe('封面-100.png')
    expect(result.mediaType).toBe('image/png')
    expect(result.bytes).toBe(Buffer.byteLength('FAKE-PNG-BYTES'))
    expect(Buffer.from(result.base64, 'base64').toString('utf-8')).toBe('FAKE-PNG-BYTES')
  })

  it('无封面目录时返回可读原因（渲染层回落占位图）', async () => {
    await registerNovel('nv-3', '没封面的书')
    const result = await readCover({ novelId: 'nv-3' })
    expect(result).toEqual({ success: false, reason: '未找到封面图' })
  })

  it('记录在册但目录已被移走：返回可读原因而不是抛错（列表卡片此时也已消失）', async () => {
    const novelPath = await registerNovel('nv-moved', '目录被移走的书', { fileName: '封面-1.png', mtimeSeconds: 1_700_000_000 })
    await rmWithRetry(novelPath)
    const result = await readCover({ novelId: 'nv-moved' })
    expect(result).toEqual({ success: false, reason: '未找到封面图' })
  })

  it('未登记 / 不存在的 id：合法形态给可读原因，非法形态（含路径穿越）直接拒绝', async () => {
    await registerNovel('nv-4', '有封面的书', { fileName: '封面-1.png', mtimeSeconds: 1_700_000_000 })
    // 形态非法（空串 / 路径穿越）：与全文件其它 IPC 同口径抛中文错误（渲染层不会走到这条路径）
    for (const malformed of ['../nv-4', '..', '']) {
      await expect(readCover({ novelId: malformed }), `novelId=${JSON.stringify(malformed)} 不应通过`).rejects.toThrow(/无效的小说 ID/)
    }
    // 形态合法但未登记：返回可读原因（目录只由记录解析，伪造 id 取不到别的书）
    await expect(readCover({ novelId: 'nv-not-registered' })).resolves.toEqual({ success: false, reason: '小说不存在或已从列表移除' })
  })

  it('封面体积超限时不读盘并给出原因', async () => {
    const novelPath = await registerNovel('nv-5', '大封面', { fileName: '封面-big.png', mtimeSeconds: 1_700_000_000 })
    const bigFile = join(novelPath, COVER_DIR, '封面-big.png')
    await writeFile(bigFile, Buffer.alloc(FACTORY.imageGeneration.maxFileSizeBytes + 1, 0x41))
    const result = await readCover({ novelId: 'nv-5' })
    expect(result).toEqual({ success: false, reason: '封面文件超出读取上限' })
  })

  it('记录被篡改（路径在工作空间之外）时拒绝读取且不抛错（记录路径围栏同样生效）', async () => {
    // 越界记录：assertNovelPath 抛错 → handler 归类「小说不存在或已从列表移除」，绝不按该路径读盘
    const records = JSON.parse(readFileSync(h.configPath, 'utf-8')) as { novels: NovelItem[] }
    records.novels.push({
      id: 'nv-escape',
      name: '越界书',
      path: process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastOpenedAt: null,
      chapterCount: 0,
    })
    await writeFile(h.configPath, JSON.stringify(records), 'utf-8')
    const result = await readCover({ novelId: 'nv-escape' })
    expect(result).toEqual({ success: false, reason: '小说不存在或已从列表移除' })
  })

  it('取片后读取失败（文件消失/被占用）返回可读原因，不抛错', async () => {
    await registerNovel('nv-6', '读取失败的书', { fileName: '封面-vanish.png', mtimeSeconds: 1_700_000_000 })
    h.readFileFailFragment = '封面-vanish.png'
    const result = await readCover({ novelId: 'nv-6' })
    expect(result).toEqual({ success: false, reason: '封面文件不存在或已被移动' })
  })

  it('工作空间未配置时返回原因而不是抛错', async () => {
    const previous = h.workspaceRoot
    h.workspaceRoot = ''
    try {
      const result = await readCover({ novelId: 'nv-1' })
      expect(result).toEqual({ success: false, reason: '工作空间未初始化' })
    } finally {
      h.workspaceRoot = previous
    }
  })
})
