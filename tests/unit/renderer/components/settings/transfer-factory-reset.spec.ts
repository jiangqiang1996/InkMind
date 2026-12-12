/**
 * 「备份与迁移」面板恢复出厂设置卡片的源级契约回归钉（口径同 design-system.spec /
 * panels-save-error-guard.spec：单测环境未注册 vue SFC 编译插件，面板无法挂载，以出厂源码与
 * 常量对账钉住行为契约）。
 *
 * 钉住的关键不变量：
 * - 两段式顺序纪律：confirm → factoryReset（清盘）→ localStorage.clear（全应用共享清空）→
 *   清草稿脏标记（让设置窗 beforeunload 守卫放行自动重启）→ factoryResetRestart（调度重启）→ 提示；
 *   顺序颠倒会让清理代码在窗口 destroy 之后才跑（永远不执行）或脏面板拦下重启；
 * - 文案与确认框全部消费 C().factoryReset.ui（面板不得回退硬编码中文）；
 * - 执行期间导出/导入/重置按钮互相禁用（清盘后重启在途时不得再发起其它数据操作）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import factory from '../../../../../defaults/constants.json'

const factoryConstants = factory as unknown as {
  factoryReset: { ui: Record<string, string>; restartDelayMs: number; workspaceAttachmentDirs: string[] }
}
const FR_UI = factoryConstants.factoryReset.ui

const repoRoot = resolve(__dirname, '..', '..', '..', '..', '..')
const panelPath = join(repoRoot, 'src', 'renderer', 'components', 'settings', 'TransferPanel.vue')

function panelSource(): string {
  return readFileSync(panelPath, 'utf-8')
}

function factoryResetHandler(source: string): string {
  const start = source.indexOf('async function handleFactoryReset')
  expect(start, 'handleFactoryReset 缺失').toBeGreaterThan(-1)
  const end = source.indexOf('async function handleImport', start)
  expect(end, 'handleFactoryReset 未在 handleImport 前收口').toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('恢复出厂设置：两段式顺序纪律与清理面', () => {
  it('confirm → 清盘 → 清 localStorage → 清脏标记 → 重启 → 提示，顺序不可颠倒', () => {
    const fn = factoryResetHandler(panelSource())
    const confirmAt = fn.indexOf('await confirm(')
    const applyAt = fn.indexOf('settings.factoryReset()')
    const clearAt = fn.indexOf('localStorage.clear()')
    const dirtyAt = fn.indexOf('setPanelDirty')
    const restartAt = fn.indexOf('settings.factoryResetRestart()')
    expect(confirmAt, '缺少确认门').toBeGreaterThan(-1)
    expect(applyAt).toBeGreaterThan(confirmAt)
    // localStorage 全应用共享（file:// 同源）：清空必须先于重启调度（重启 destroy 窗口不再触发脚本）
    expect(clearAt).toBeGreaterThan(applyAt)
    // 草稿脏标记清空先于重启：否则设置窗 beforeunload 守卫拦下自动重启
    expect(dirtyAt).toBeGreaterThan(clearAt)
    expect(restartAt).toBeGreaterThan(dirtyAt)
    // 提示区分生产态（即将重启）与测试态（已恢复）
    expect(fn).toContain('FR_UI.restarting')
    expect(fn).toContain('FR_UI.done')
  })

  it('确认框全部消费 FR_UI 常量（标题/正文/确认按钮），取消路径不触 IPC', () => {
    const fn = factoryResetHandler(panelSource())
    expect(fn).toContain('FR_UI.confirmTitle')
    expect(fn).toContain('FR_UI.confirmContent')
    expect(fn).toContain('FR_UI.confirmAction')
    expect(fn).toContain('if (!confirmed) return')
    // 取消早退发生在任何 IPC 调用之前
    expect(fn.indexOf('if (!confirmed) return')).toBeLessThan(fn.indexOf('settings.factoryReset()'))
  })

  it('模板卡片：错误色按钮 + testid + 执行态互斥（导出/导入/重置三按钮同一禁用条件）', () => {
    const source = panelSource()
    expect(source).toContain('data-testid="settings-factory-reset-btn"')
    expect(source).toContain('transfer-card-danger')
    expect(source).toContain('type="error"')
    expect(source).toContain(':loading="resetting"')
    // 三处按钮的禁用条件都并入 resetting（清盘后重启在途期间不得再发起导出/导入/重置）
    const disabledBindings = source.match(/:disabled="exporting \|\| importing \|\| resetting"/g) ?? []
    expect(disabledBindings.length).toBe(3)
  })
})

describe('恢复出厂设置：文案常量化（factoryReset.ui 三级键完整性）', () => {
  it('面板消费的每个 FR_UI.<键> 都存在于 defaults/constants.json factoryReset.ui', () => {
    const source = panelSource()
    const used = new Set<string>()
    for (const match of source.matchAll(/FR_UI\.([A-Za-z_$][\w$]*)/g)) used.add(match[1])
    expect(used.size, '面板未消费任何 FR_UI 键（文案可能回退硬编码）').toBeGreaterThan(0)
    for (const key of ['cardLabel', 'cardDesc', 'actionLabel', 'confirmTitle', 'confirmContent', 'confirmAction', 'restarting', 'done']) {
      expect(used.has(key), `面板未消费 FR_UI.${key}`).toBe(true)
    }
    const missing = [...used].filter(key => !(key in FR_UI))
    expect(missing, `factoryReset.ui 缺键：${missing.join('、')}`).toEqual([])
  })

  it('对话附件清除面配置齐备（工作空间相对目录，斜杠分隔）', () => {
    expect(Array.isArray(factoryConstants.factoryReset.workspaceAttachmentDirs)).toBe(true)
    expect(factoryConstants.factoryReset.workspaceAttachmentDirs).toContain('attachments')
    expect(factoryConstants.factoryReset.workspaceAttachmentDirs.every(rel => typeof rel === 'string' && rel.length > 0 && !rel.startsWith('/'))).toBe(true)
    expect(Number.isInteger(factoryConstants.factoryReset.restartDelayMs)).toBe(true)
    expect(factoryConstants.factoryReset.restartDelayMs).toBeGreaterThan(0)
  })
})
