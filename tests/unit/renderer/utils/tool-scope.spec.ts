// 工具绑定 × 作用域联动（renderer/utils/tool-scope）单测：
// 钉住设置页「保存全部配置」的两条口径——作用域先落盘、工具绑定按提交作用域裁剪。
import { describe, expect, it } from 'vitest'
import { pruneToolBindingsForScope } from '../../../../src/renderer/utils/tool-scope.js'

describe('pruneToolBindingsForScope', () => {
  it('作用域含 list（list/both）时列表页专用工具原样保留', () => {
    const bindings = ['read', 'write', 'create_novel', 'update_app_settings']
    expect(pruneToolBindingsForScope(bindings, 'both')).toEqual(bindings)
    expect(pruneToolBindingsForScope(bindings, 'list')).toEqual(bindings)
  })

  it('收窄到 novel 时移除列表页专用工具，普通工具保序保留', () => {
    // 与主进程 SETTINGS_TOOLBINDINGS_SAVE 的作用域硬闸同源（isListOnlyTool 单一真源）：
    // 不先裁剪就会带着隐藏的旧勾选提交，保存被拒后用户连取消勾选的入口都看不到
    expect(pruneToolBindingsForScope(
      ['read', 'create_novel', 'write', 'update_app_settings'],
      'novel',
    )).toEqual(['read', 'write'])
  })

  it('作用域缺省按 novel 处理（与设置页 scopeOf 缺省一致），不修改入参', () => {
    const bindings = ['read', 'create_novel']
    expect(pruneToolBindingsForScope(bindings, undefined)).toEqual(['read'])
    expect(bindings).toEqual(['read', 'create_novel'])
  })
})
