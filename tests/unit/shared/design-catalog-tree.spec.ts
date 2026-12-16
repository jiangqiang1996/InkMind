/**
 * getCatalogTree 补充测试（src/shared/design-catalog.ts 目录树扁平化）
 *
 * 新契约：getCatalogTree() 无参，返回完整清单的扁平树（不按篇幅过滤），
 * 条目仅含 path/depth/description（无 leaf/seedFiles）。清单只认定两级目录。
 */
import { describe, it, expect } from 'vitest'
import { getCatalogTree } from '@shared/design-catalog'

describe('getCatalogTree', () => {
  it('条目仅含 path/depth/description 三字段', () => {
    const tree = getCatalogTree()
    const design = tree.find(entry => entry.path === '设计')!
    expect(Object.keys(design).sort()).toEqual(['depth', 'description', 'path'])
  })

  it('完整清单逐项在树中（含顶层 伏笔 与设计 下四项）', () => {
    const tree = getCatalogTree()
    const paths = tree.map(entry => entry.path)
    expect(paths).toEqual([
      '设计', '设计/世界观', '设计/角色设计', '设计/封面设计', '设计/发版介绍',
      '伏笔', '总纲', '卷纲', '章纲', '正文',
      '剧本', '剧本/大纲', '剧本/正文', '剧本/视觉资产',
      '资料库',
    ])
  })

  it('全部条目 description 为字符串（缺省归一为空串）', () => {
    // CatalogTreeEntry.description 归一为 string（渲染层据此决定是否拼接「—— 描述」）
    const tree = getCatalogTree()
    for (const entry of tree) {
      expect(typeof entry.description).toBe('string')
    }
  })

  it('父目录先于子目录出现（深度优先顺序）', () => {
    const tree = getCatalogTree()
    const paths = tree.map(entry => entry.path)
    expect(paths.indexOf('设计')).toBeLessThan(paths.indexOf('设计/角色设计'))
    // 清单只认定两级目录，设计 下三项之下无任何条目
    expect(paths.filter(path => path.startsWith('设计/角色设计/'))).toEqual([])
  })

  it('顶层节点深度为 0', () => {
    const tree = getCatalogTree()
    for (const name of ['设计', '总纲', '卷纲', '章纲', '正文', '资料库', '伏笔']) {
      const entry = tree.find(item => item.path === name)
      expect(entry, name).toBeDefined()
      expect(entry!.depth).toBe(0)
    }
  })

  it('子目录深度随层级递增', () => {
    const tree = getCatalogTree()
    const character = tree.find(entry => entry.path === '设计/角色设计')
    expect(character).toBeDefined()
    expect(character!.depth).toBe(1)
    expect(character!.description).toBe('角色设计文档存放目录：一角色一篇 Markdown（可含元数据头部，关系写在卡片的 front matter），关系图以此为节点；也可放思维导图梳理人物脉络，内部布局由作者决定')
  })
})
