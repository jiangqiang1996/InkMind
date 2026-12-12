/**
 * 工具下拉选项派生（renderer/utils/tool-options.ts）
 *
 * 两个宿主（内置代理配置面板与自定义代理面板）共用同一实现：两处若各写一份，
 * 改一处忘另一处就会出现「一处把 MCP 工具散进内建分组、一处整台单列」。
 * 本份钉住六条口径：
 * - **分组形态必须是 naive-ui 的 SelectGroupOption 契约**（`type: 'group'` + `children`）：
 *   这是本文件最要紧的一条。naive 判定分组只看 `option.type === 'group'`
 *   （其 select/src/utils.mjs 的 getIsGroup），子项从 `childrenField`（默认 `children`）取。
 *   早前产出的是 `{ label, options }`——分组对象被当成叶子选项，子项一个都不渲染，
 *   且叶子 value 恒为 undefined，于是「点任意一行都在勾选同一个 undefined」，
 *   用户报出的症状是「所有选项看起来只能选中一个，不管选哪一个都是同一个」。
 *   本组用例逐项钉住 type/children/value，naive 改契约时由类型检查与本份用例当场拦下；
 * - 每个叶子选项的 value 必须互异（多选去重与写回绑定清单都依赖它）；
 * - 内建工具按分组 id 归拢，label 拼成「工具名（展示名）」，展示名与工具名相同
 *   （第三方工具回落工具名本身）时不加括号尾巴；
 * - MCP 工具不进内建分组，其可见性由整台通配项单列裁决（工具清单随外部进程版本漂移，
 *   逐工具登记必失配）；
 * - 组名取主进程下发的分组 id → 中文组名映射，缺项回落组 id 本身。
 */
import { describe, expect, it } from 'vitest'
import { mcpServerLabel, toolSelectOptions } from '@renderer/utils/tool-options'
import type { ToolBindingMcpRow, ToolBindingToolRow } from '@shared/types/plan-features'

const GROUPS = { fs: '文件与目录', shell: '系统命令', web: '联网检索', mcp: '外部 MCP 服务器' }

function tool(overrides: Partial<ToolBindingToolRow> & { name: string }): ToolBindingToolRow {
  return { label: overrides.name, group: 'host', description: '说明', mcp: false, ...overrides }
}

function server(overrides: Partial<ToolBindingMcpRow> & { name: string }): ToolBindingMcpRow {
  return { wildcard: `mcp__${overrides.name}__*`, tools: [], connected: true, ...overrides }
}

/** 叶子选项（naive 的分组子项在 children 上；type 恒为 group 的那一层不是叶子） */
function leaves(groups: ReturnType<typeof toolSelectOptions>): string[] {
  return groups.flatMap(group => (group.children ?? []).map(child => String(child.value)))
}

describe('toolSelectOptions 的分组形态（naive-ui SelectGroupOption 契约）', () => {
  it('每组都带 type=group 与 children：缺任一项分组就被 naive 当成叶子选项（用户报出的多选失效真因）', () => {
    const groups = toolSelectOptions(
      [tool({ name: 'read', label: '读取文件', group: 'fs' }), tool({ name: 'write', label: '写入文件', group: 'fs' })],
      [server({ name: 'everything', tools: ['echo'] })],
      GROUPS,
    )

    for (const group of groups) {
      expect(group.type, '分组缺 type=group：naive 不会把它当分组').toBe('group')
      expect(Array.isArray(group.children), '分组缺 children：naive 取不到子项').toBe(true)
      // 不得残留旧的错误键名 options（那是本缺陷的形态来源，留着会让下一个人以为仍受支持）
      expect(Object.hasOwn(group, 'options')).toBe(false)
    }
  })

  it('同组多个工具都进 children 且 value 互异：多选去重与写回绑定清单都依赖它', () => {
    const groups = toolSelectOptions(
      [
        tool({ name: 'read', label: '读取文件', group: 'fs' }),
        tool({ name: 'write', label: '写入文件', group: 'fs' }),
        tool({ name: 'shell', label: '执行命令', group: 'fs' }),
      ],
      [],
      GROUPS,
    )

    expect(leaves(groups)).toEqual(['read', 'write', 'shell'])
    expect(new Set(leaves(groups)).size).toBe(3)
  })
})

describe('toolSelectOptions 的内建分组', () => {
  it('按分组 id 归拢，组名取下发的中文组名', () => {
    const groups = toolSelectOptions(
      [
        tool({ name: 'read', label: '读取文件', group: 'fs' }),
        tool({ name: 'chapter_begin', label: '开始章节草稿', group: 'shell' }),
      ],
      [],
      GROUPS,
    )
    expect(groups).toEqual([
      { type: 'group', label: '文件与目录', children: [{ label: 'read（读取文件）', value: 'read' }] },
      { type: 'group', label: '系统命令', children: [{ label: 'chapter_begin（开始章节草稿）', value: 'chapter_begin' }] },
    ])
  })

  it('展示名与工具名相同则不加括号尾巴（第三方工具回落工具名本身，不出现「x（x）」）', () => {
    const groups = toolSelectOptions([tool({ name: 'some_plugin_tool', label: 'some_plugin_tool', group: 'host' })], [], GROUPS)
    expect(groups[0].children).toEqual([{ label: 'some_plugin_tool', value: 'some_plugin_tool' }])
  })

  it('同组工具按目录给定顺序追加进同一组，组之间保持首次出现顺序', () => {
    const groups = toolSelectOptions(
      [
        tool({ name: 'read', label: '读取文件', group: 'fs' }),
        tool({ name: 'write', label: '写入文件', group: 'fs' }),
        tool({ name: 'run_skill_script', label: '运行技能脚本', group: 'fs' }),
      ],
      [],
      GROUPS,
    )
    expect(groups).toHaveLength(1)
    expect(leaves(groups)).toEqual(['read', 'write', 'run_skill_script'])
  })

  it('组名映射缺项时回落组 id 本身（面板不渲染空白组标题）', () => {
    const groups = toolSelectOptions([tool({ name: 'fresh_tool', label: '新工具', group: 'brand-new-group' })], [], GROUPS)
    expect(groups).toEqual([{ type: 'group', label: 'brand-new-group', children: [{ label: 'fresh_tool（新工具）', value: 'fresh_tool' }] }])
  })

  it('MCP 工具不进内建分组（可见性由整台通配项裁决，逐工具登记会随外部进程版本失配）', () => {
    const groups = toolSelectOptions(
      [
        tool({ name: 'read', label: '读取文件', group: 'fs' }),
        tool({ name: 'mcp__everything__echo', label: 'echo', group: 'fs', mcp: true, mcpServer: 'everything' }),
      ],
      [],
      GROUPS,
    )
    expect(groups).toHaveLength(1)
    expect(leaves(groups)).toEqual(['read'])
  })

  it('工具目录为空且无 MCP 服务器时返回空分组（不产出空壳选项组）', () => {
    expect(toolSelectOptions([], [], GROUPS)).toEqual([])
  })
})

describe('toolSelectOptions 的 MCP 整台通配列', () => {
  it('有 MCP 服务器时整列追加一组：组名取下发映射，选项 label 是服务器文案、value 是通配绑定项', () => {
    const groups = toolSelectOptions(
      [tool({ name: 'read', label: '读取文件', group: 'fs' })],
      [
        server({ name: 'everything', tools: ['echo', 'add', 'long_running_operation'] }),
        server({ name: 'offline-server', tools: [], connected: false }),
      ],
      GROUPS,
    )
    expect(groups).toHaveLength(2)
    expect(groups[1]).toEqual({
      type: 'group',
      label: '外部 MCP 服务器',
      children: [
        { label: 'everything（3 个工具）', value: 'mcp__everything__*' },
        { label: 'offline-server（未连接）', value: 'mcp__offline-server__*' },
      ],
    })
  })

  it('组名映射缺 mcp 项时回落英文组 id（面板不渲染空白组标题）', () => {
    const groups = toolSelectOptions([], [server({ name: 'everything', tools: ['echo'] })], { fs: '文件与目录' })
    expect(groups).toEqual([
      { type: 'group', label: 'mcp', children: [{ label: 'everything（1 个工具）', value: 'mcp__everything__*' }] },
    ])
  })

  it('只有 MCP 服务器而没有内建工具时，只出 MCP 一组', () => {
    const groups = toolSelectOptions([], [server({ name: 'everything', tools: ['echo'] })], GROUPS)
    expect(groups.map(group => group.label)).toEqual(['外部 MCP 服务器'])
  })
})

describe('mcpServerLabel 的服务器文案', () => {
  it('已连通按本次装载到的工具数如实标注', () => {
    expect(mcpServerLabel(server({ name: 'everything', tools: ['echo', 'add'] }))).toBe('everything（2 个工具）')
  })

  it('已连通但一个工具都没装载到如实报 0，不含糊成「未连接」', () => {
    expect(mcpServerLabel(server({ name: 'empty-server', tools: [], connected: true }))).toBe('empty-server（0 个工具）')
  })

  it('未连通标注「未连接」：勾选仍可保存，运行期工具集为空即不可见', () => {
    expect(mcpServerLabel(server({ name: 'offline-server', tools: [], connected: false }))).toBe('offline-server（未连接）')
    expect(mcpServerLabel(server({ name: 'offline-server', tools: ['stale'], connected: false }))).toBe('offline-server（未连接）')
  })
})