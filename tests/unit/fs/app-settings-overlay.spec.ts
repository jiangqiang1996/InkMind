// 设置覆盖层统一实现（app-settings-overlay）单测：校验/严格读取/深合并/错误分支
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

const h = vi.hoisted(() => ({
  root: null as string | null,
  reload: vi.fn(),
  writeLog: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/fake/userData' },
  ipcMain: { handle: vi.fn(), removeAllListeners: vi.fn(), on: vi.fn() },
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: async () => h.root,
  getAppConfigPath: () => '/fake/config.json',
}))
vi.mock('../../../src/main/app-config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/app-config.js')>()
  return { ...actual, reloadAppConstants: h.reload }
})
vi.mock('../../../src/main/logger.js', () => ({ writeLog: h.writeLog }))

import { C } from '../../../src/shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { applyAppSettingsOverlay, validateAppSettingsPatch } from '../../../src/main/fs/app-settings-overlay'

let dir: string
let overlayPath: string

beforeEach(async () => {
  vi.clearAllMocks()
  dir = await mkdtemp(join(tmpdir(), 'inkmind-overlay-'))
  h.root = dir
  await mkdir(join(dir, INKMIND_DIR), { recursive: true })
  overlayPath = join(dir, INKMIND_DIR, 'constants.json')
})

afterEach(async () => {
  h.root = null
  await rmWithRetry(dir)
})

describe('validateAppSettingsPatch', () => {
  it('拒绝非对象/空对象/非法键/危险段/受保护键/未知键/数组路径/形态不符', () => {
    expect(() => validateAppSettingsPatch(null)).toThrow('patch 必须是 JSON 对象')
    expect(() => validateAppSettingsPatch([])).toThrow('patch 必须是 JSON 对象')
    expect(() => validateAppSettingsPatch({})).toThrow('patch 不能为空')
    expect(() => validateAppSettingsPatch({ '   ': 1 })).toThrow('键路径无效')
    expect(() => validateAppSettingsPatch({ 'ui..commandPaletteMaxResults': 1 })).toThrow('键路径无效')
    expect(() => validateAppSettingsPatch({ 'ui.__proto__.x': 1 })).toThrow('危险段')
    expect(() => validateAppSettingsPatch({ 'app.untitledNovelName': 'x' })).toThrow('属受保护配置')
    // 键先 trim 再比对受保护清单（前导空格不得绕过）
    expect(() => validateAppSettingsPatch({ ' app.untitledNovelName': 'x' })).toThrow('键 app.untitledNovelName 属受保护配置')
    // 装载期安全锚点（顶级段不在 protectedConfigKeys 也拒绝）
    expect(() => validateAppSettingsPatch({ 'writing.writingPolicyInstruction': 'x' })).toThrow('属受保护配置')
    expect(() => validateAppSettingsPatch({ 'writing': { writingPolicyInstruction: 'x' } })).toThrow('属受保护配置')
    // 值对象内嵌危险键（含数组元素）与装载期锚点
    const dangerousObject = JSON.parse('{"theme":{"__proto__":{"polluted":true}}}') as Record<string, unknown>
    expect(() => validateAppSettingsPatch(dangerousObject)).toThrow('theme.__proto__ 含危险段')
    const dangerousArray = { 'theme.palettes': [JSON.parse('{"constructor":{"x":1}}')] }
    expect(() => validateAppSettingsPatch(dangerousArray)).toThrow('theme.palettes[0].constructor 含危险段')
    const nestedDangerous = { theme: { palettes: [JSON.parse('{"prototype":{"x":1}}')] } }
    expect(() => validateAppSettingsPatch(nestedDangerous)).toThrow('theme.palettes[0].prototype 含危险段')
    expect(() => validateAppSettingsPatch({ 'ui.notARealKey': 1 })).toThrow('键不存在')
    expect(() => validateAppSettingsPatch({ 'theme.palettes.0': 'x' })).toThrow('键路径穿过数组元素')
    expect(() => validateAppSettingsPatch({ 'ui.commandPaletteMaxResults': 'bad' })).toThrow('新值形态与当前配置不符')
  })

  it('合法 patch 返回 trim 后的键；数组值内的普通元素放行', () => {
    expect(validateAppSettingsPatch({ ' ui.commandPaletteMaxResults ': 60 })).toEqual({ 'ui.commandPaletteMaxResults': 60 })
    expect(validateAppSettingsPatch({ 'theme.palettes': ['ink'] })).toEqual({ 'theme.palettes': ['ink'] })
  })
})

describe('applyAppSettingsOverlay', () => {
  it('覆盖层缺失时创建并写盘、重载常量', async () => {
    const result = await applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 })
    expect(result.keys).toEqual(['ui.commandPaletteMaxResults'])
    expect(result.overlayPath).toBe(overlayPath)
    expect(JSON.parse(await readFile(overlayPath, 'utf-8'))).toEqual({ ui: { commandPaletteMaxResults: 60 } })
    expect(h.reload).toHaveBeenCalledTimes(1)
  })

  it('覆盖层为空文件/纯空白时按空对象起步', async () => {
    await writeFile(overlayPath, '  \n', 'utf-8')
    await applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 })
    expect(JSON.parse(await readFile(overlayPath, 'utf-8'))).toEqual({ ui: { commandPaletteMaxResults: 60 } })
  })

  it('对象值递归深合并（保留覆盖层兄弟键）并保留既有顶层键', async () => {
    await writeFile(overlayPath, JSON.stringify({
      misc: { keep: 1 },
      ui: { commandPaletteMaxResults: 10, createEntry: { fileNameLabel: '旧名', dirNameLabel: '保留' } },
    }), 'utf-8')
    await applyAppSettingsOverlay({ ui: { commandPaletteMaxResults: 60, createEntry: { fileNameLabel: '新名' } } })
    expect(JSON.parse(await readFile(overlayPath, 'utf-8'))).toEqual({
      misc: { keep: 1 },
      ui: { commandPaletteMaxResults: 60, createEntry: { fileNameLabel: '新名', dirNameLabel: '保留' } },
    })
  })

  it('工作空间未初始化拒绝写入', async () => {
    h.root = null
    await expect(applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 })).rejects.toThrow(C().uiMessages.workspaceNotReady)
  })

  it('覆盖层 JSON 损坏：备份 .bak 后拒绝覆盖；备份失败如实报备份失败', async () => {
    await writeFile(overlayPath, '{broken', 'utf-8')
    await expect(applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 }))
      .rejects.toThrow(C().globalAssistant.settingsOverlayCorrupt)
    expect(await readFile(overlayPath, 'utf-8')).toBe('{broken')
    expect(await readFile(`${overlayPath}.bak`, 'utf-8')).toBe('{broken')
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('已备份至'))

    // .bak 被目录占据：备份写入失败
    await rmBackup(overlayPath)
    await mkdir(`${overlayPath}.bak`, { recursive: true })
    await expect(applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 }))
      .rejects.toThrow(C().globalAssistant.settingsOverlayBackupFailed)
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('损坏且备份失败'))
  })

  it('覆盖层形状非法（null/数组）：备份后拒绝；备份失败如实上报', async () => {
    await writeFile(overlayPath, '[]', 'utf-8')
    await expect(applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 }))
      .rejects.toThrow(C().globalAssistant.settingsOverlayShapeInvalid)
    expect(await readFile(`${overlayPath}.bak`, 'utf-8')).toBe('[]')
    await rmBackup(overlayPath)
    await mkdir(`${overlayPath}.bak`, { recursive: true })
    await expect(applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 }))
      .rejects.toThrow(C().globalAssistant.settingsOverlayBackupFailed)
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('形状非法且备份失败'))
  })

  it('覆盖层读取失败（非 ENOENT）：直接拒绝且不备份', async () => {
    // 覆盖层路径被目录占据：readFile 抛 EISDIR/EPERM 等
    await mkdir(overlayPath, { recursive: true })
    await expect(applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 }))
      .rejects.toThrow(C().globalAssistant.settingsOverlayCorrupt)
    expect(existsSync(`${overlayPath}.bak`)).toBe(false)
  })

  it('深写入遇到中间段非对象：拒绝破坏结构', async () => {
    await writeFile(overlayPath, JSON.stringify({ ui: 'str' }), 'utf-8')
    await expect(applyAppSettingsOverlay({ 'ui.commandPaletteMaxResults': 60 }))
      .rejects.toThrow('设置键路径冲突（ui 不是对象）')
  })
})

async function rmBackup(path: string): Promise<void> {
  await rm(`${path}.bak`, { recursive: true, force: true })
}
