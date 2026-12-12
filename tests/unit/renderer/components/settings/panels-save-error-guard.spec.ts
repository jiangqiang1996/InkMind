/**
 * 设置面板「保存失败常驻提示 + 错误态写禁用」回归钉（源级断言，口径同 design-system.spec：
 * 单测环境未注册 vue SFC 编译插件，面板无法挂载，故以出厂源码/常量对账钉住行为契约）。
 *
 * 背景（真实回归，数据丢失级）：saveError alert 独立于 loading/error/列表三分支渲染，
 * 其「重试保存」按钮曾只绑 :loading 不绑错误态禁用——保存失败后若发生加载失败，
 * persisted-config 把 store 内存降级为内置默认表并重建草稿，此时重试保存仍可点击，
 * store.save(默认表) 成功即把磁盘上的用户自定义配置整表覆盖为内置默认。
 * 契约：两面板 saveError alert 内的重试保存按钮必须带 :disabled="Boolean(store.error)"
 * （与工具栏「错误态禁用全部写操作」注释同一口径）。
 *
 * 另钉 AgentSuggestionsPanel 文案常量化（修复项：全部 UI 文案经 C().agentSuggestions.ui 消费）：
 * - 面板消费的每个 AS_UI.<键> 都存在于出厂 constants.json（三级键；constants-completeness.spec 只查二级）
 * - 面板源码（去注释后）不再残留含中文的引号字面量——业务文案一律走常量，缺键/回退硬编码即失败
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import factory from '../../../../../defaults/constants.json'

// 出厂常量文件即形状真源（JSON import 无类型，按既有 constants-completeness.spec 同口径收窄）
const factoryConstants = factory as unknown as { agentSuggestions: { ui: Record<string, string> } }
const AGENT_SUGGESTIONS_UI = factoryConstants.agentSuggestions.ui

const repoRoot = resolve(__dirname, '..', '..', '..', '..', '..')
const panelsDir = join(repoRoot, 'src', 'renderer', 'components', 'settings')

function panelSource(name: 'AgentSuggestionsPanel.vue' | 'SelectionActionsPanel.vue'): string {
  return readFileSync(join(panelsDir, name), 'utf-8')
}

/** 截取 saveError 常驻 alert 块（v-if="saveError" 起到该 alert 闭合止），避免误匹配工具栏保存钮 */
function saveErrorAlertBlock(source: string): string {
  const start = source.indexOf('v-if="saveError"')
  expect(start, 'saveError 常驻 alert 缺失').toBeGreaterThan(-1)
  const end = source.indexOf('</n-alert>', start)
  expect(end, 'saveError alert 未闭合').toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('保存失败重试按钮错误态禁用（防默认表覆盖用户配置的数据丢失回归）', () => {
  it.each(['AgentSuggestionsPanel.vue', 'SelectionActionsPanel.vue'] as const)(
    '%s 的 saveError alert 重试保存按钮带 :disabled="Boolean(store.error)"',
    name => {
      const block = saveErrorAlertBlock(panelSource(name))
      // 重试按钮须同时具备错误态禁用与保存中 loading（缺一即回归）
      expect(block).toContain('@click="handleSave"')
      expect(block).toContain(':disabled="Boolean(store.error)"')
      expect(block).toContain(':loading="store.saving"')
    })

  it('AgentSuggestionsPanel 恢复默认走 saveError 常驻槽：save 前清槽、失败分支写入 takeSaveError（与孪生面板同口径）', () => {
    const source = panelSource('AgentSuggestionsPanel.vue')
    const start = source.indexOf('async function resetActiveToDefaults')
    expect(start, 'resetActiveToDefaults 缺失').toBeGreaterThan(-1)
    const fn = source.slice(start, source.indexOf('async function handleSave', start))
    const clearAt = fn.indexOf('saveError.value = null')
    expect(clearAt, 'save 前未清除陈旧 saveError（成功分支会留陈旧重试按钮）').toBeGreaterThan(-1)
    expect(clearAt, 'saveError 清除必须发生在 store.save 之前').toBeLessThan(fn.indexOf('store.save('))
    expect(fn, '失败分支未把错误写入 saveError 常驻槽（只剩瞬时 toast）').toContain('saveError.value = takeSaveError(')
  })
})

describe('AgentSuggestionsPanel 文案常量化（agentSuggestions.ui 三级键完整性）', () => {
  it('面板消费的每个 AS_UI.<键> 都存在于 defaults/constants.json agentSuggestions.ui', () => {
    const source = panelSource('AgentSuggestionsPanel.vue')
    const used = new Set<string>()
    for (const match of source.matchAll(/AS_UI\.([A-Za-z_$][\w$]*)/g)) used.add(match[1])
    expect(used.size, '面板未消费任何 AS_UI 键（文案可能回退硬编码）').toBeGreaterThan(0)
    const missing = [...used].filter(key => !(key in AGENT_SUGGESTIONS_UI))
    expect(missing, `agentSuggestions.ui 缺失键：${missing.join(', ')}`).toEqual([])
  })

  it('面板源码（去注释后）不残留含中文的引号字面量（业务文案一律经 C() 消费）', () => {
    const source = panelSource('AgentSuggestionsPanel.vue')
    // 剥离 HTML 注释、块注释与整行 // 注释：注释里的中文说明属文档，不在硬编码禁令范围
    const code = source
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter(line => !line.trimStart().startsWith('//'))
      .join('\n')
    const literals = [...code.matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)]
      .map(match => match[1] ?? match[2])
      .filter(text => /[\u4e00-\u9fff]/.test(text))
    expect(literals, `以下业务文案仍被硬编码：${literals.join('、')}`).toEqual([])
  })
})
