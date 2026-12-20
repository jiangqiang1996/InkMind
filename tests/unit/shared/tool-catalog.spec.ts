/**
 * 工具目录的作用域分层（src/shared/tool-catalog.ts 的列表页专用组）
 *
 * 覆盖：listOnlyToolGroups 读常量真源、isListOnlyTool 分组判定、filterToolsForDomain
 * 两个作用域的过滤与 fail-closed 语义（小说域剔除全局组，列表域原样放行）。
 */
import { describe, it, expect } from 'vitest'
import { C } from '../../../src/shared/app-config'
import {
  filterToolsForDomain,
  isListOnlyTool,
  listOnlyToolGroups,
  toolAllowedForDomain,
  toolGroupOf,
} from '../../../src/shared/tool-catalog'

describe('工具作用域分层（listOnlyToolGroups）', () => {
  it('未知领域（undefined）对全部工具放行', () => {
    expect(toolAllowedForDomain('read', undefined)).toBe(true)
    expect(toolAllowedForDomain('script', undefined)).toBe(true)
  })
  it('分组真源从 constants.agents.listOnlyToolGroups 读取', () => {
    expect(listOnlyToolGroups()).toEqual(C().agents.listOnlyToolGroups)
    expect(listOnlyToolGroups().length).toBeGreaterThan(0)
  })

  it('全局组工具判为列表页专用，其余分组一律否', () => {
    for (const name of ['create_novel', 'import_novel', 'list_novels', 'save_draft', 'update_app_settings', 'update_mcp_config', 'manage_skills']) {
      expect(toolGroupOf(name)).toBe('global')
      expect(isListOnlyTool(name)).toBe(true)
    }
    for (const name of ['read', 'write', 'chapter_write', 'delegate_task', 'web_search', 'mcp__files__*']) {
      expect(isListOnlyTool(name)).toBe(false)
    }
  })

  it('小说域剔除列表页专用工具（fail-closed：手改配置也拿不到）', () => {
    const allowed = ['read', 'write', 'create_novel', 'delegate_task', 'list_novels']
    expect(filterToolsForDomain(allowed, 'novel')).toEqual(['read', 'write', 'delegate_task'])
  })

  it('列表域原样放行（不过滤）', () => {
    const allowed = ['read', 'create_novel', 'import_novel']
    expect(filterToolsForDomain(allowed, 'list')).toEqual(allowed)
    // 返回副本：调用方改数组不影响入参
    const copy = filterToolsForDomain(allowed, 'list')
    copy.push('write')
    expect(allowed).toHaveLength(3)
  })
})
