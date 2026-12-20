/**
 * 受控目录清单单元测试 (shared/design-catalog.ts)
 *
 * 覆盖除 getCatalogTree 外的所有导出函数及其分支路径（getCatalogTree 由 design-catalog-tree.spec.ts 覆盖）。
 * 清单即软件认定的目录级别（顶层七项 + 设计下三项 + .inkmind 机器层），仅作「预设建议」消费：
 * 查询函数与 getTemplateDirectoryPaths 一律无参，不按篇幅分支（软件任何位置不得按篇幅分支）。
 */
import { describe, it, expect, afterEach } from 'vitest'
import {
  getCatalogChildren,
  getAllCatalogDescriptions,
  getCatalogTree,
  getTemplateDirectoryPaths,
} from '@shared/design-catalog'
import { C, setAppConstants } from '@shared/app-config'

// ============================================================
// getCatalogChildren
// ============================================================

describe('getCatalogChildren', () => {
  describe('根级别', () => {
    it('顶层清单恰为规格认定的七项（顺序同出厂常量）', () => {
      // toEqual 钉住完整集合与顺序：目录级别清单是固定契约，多一项、少一项或换序即失败
      expect(getCatalogChildren('.').map(c => c.name)).toEqual([
        '设计', '总纲', '卷纲', '章纲', '正文', '伏笔', '资料库',
      ])
    })

    it('返回全部顶层清单节点（直接返回数组）', () => {
      const children = getCatalogChildren('.')
      expect(children.length).toBeGreaterThan(0)
      const names = children.map(c => c.name)
      expect(names).toContain('设计')
      expect(names).toContain('总纲')
      expect(names).toContain('卷纲')
      expect(names).toContain('章纲')
      expect(names).toContain('正文')
      expect(names).toContain('资料库')
    })

    it('空字符串同根级别', () => {
      const children = getCatalogChildren('')
      expect(children.length).toBeGreaterThan(0)
    })
  })

  describe('设计/角色设计', () => {
    it('角色设计为扁平叶节点（无预设子目录）', () => {
      const children = getCatalogChildren('设计/角色设计')
      expect(children).toEqual([])
    })

    it('每个选项都有描述', () => {
      const children = getCatalogChildren('设计/角色设计')
      for (const child of children) {
        expect(child.description).toBeDefined()
        expect(typeof child.description).toBe('string')
      }
    })
  })

  describe('设计', () => {
    it('设计 下恰为软件认定的四个子目录（顺序同出厂常量）', () => {
      // 设计/ 之下的子目录集合由软件认定，其余子目录由作者自建，不进清单
      expect(getCatalogChildren('设计').map(c => c.name)).toEqual(['世界观', '角色设计', '封面设计', '发版介绍'])
    })
  })

  describe('设计/世界观', () => {
    it('世界观为叶节点（内部布局由作者决定，清单不预设子目录）', () => {
      expect(getCatalogChildren('设计/世界观')).toEqual([])
    })
  })

  describe('叶目录', () => {
    it('设计/角色设计/自定义 返回空数组', () => {
      expect(getCatalogChildren('设计/角色设计/自定义')).toEqual([])
    })
  })

  describe('不存在路径', () => {
    it('不存在的路径返回空数组', () => {
      expect(getCatalogChildren('不存在/路径')).toEqual([])
    })

    it('非法路径（含 .. 段）返回空数组而非顶层清单', () => {
      // 归一化判定为非法与「合法根路径 ''」语义分离：不得把遍历路径误当根级别返回全量顶层节点
      expect(getCatalogChildren('设计/../逃逸')).toEqual([])
      expect(getCatalogChildren('..')).toEqual([])
    })
  })

  describe('无子节点的目录', () => {
    it('封面设计 (无 children)', () => {
      expect(getCatalogChildren('设计/封面设计')).toEqual([])
    })
  })
})

// ============================================================
// getAllCatalogDescriptions
// ============================================================

describe('getAllCatalogDescriptions', () => {
  it('返回所有有描述的目录', () => {
    const result = getAllCatalogDescriptions()
    expect(result['设计']).toBe('小说创作设计（世界观/角色/封面/发版）')
    expect(result['正文']).toBe('章节正文（.txt，文件名 NNNN-标题）')
    expect(result['总纲']).toBe('全书跨度规划（全部文件计入）')
    expect(result['卷纲']).toBe('片段跨度规划（一卷一个条目，条目名与卷子目录同名）')
    expect(result['设计/世界观']).toBe('世界观设定目录，内部布局由作者决定')
  })

  it('深层目录有描述', () => {
    const result = getAllCatalogDescriptions()
    expect(result['设计/角色设计']).toBe('角色设计文档存放目录：一角色一篇 Markdown（可含元数据头部，关系写在卡片的 front matter），关系图以此为节点；也可放思维导图梳理人物脉络，内部布局由作者决定')
    expect(result['设计/封面设计']).toBe('封面图片生成所用提示词的依据，内部布局由作者决定')
    expect(result['设计/发版介绍']).toBe('面向读者的发版资料（书名、简介、分类标签、试读位置），内部布局由作者决定')
    expect(result['伏笔']).toBe('伏笔台账与伏笔资料，独立于三层规划，内部布局由作者决定')
  })

  it('描述映射覆盖清单全部节点且不含更深层级条目', () => {
    // 软件只认定两级目录（顶层 + 设计 下四项），映射里不得出现第三级路径
    const result = getAllCatalogDescriptions()
    expect(Object.keys(result).sort()).toEqual([
      '卷纲', '伏笔', '总纲', '正文', '章纲', '资料库',
      '设计', '设计/世界观', '设计/角色设计', '设计/封面设计', '设计/发版介绍',
    ].sort())
  })
})

// ============================================================
// getTemplateDirectoryPaths
// ============================================================

describe('getTemplateDirectoryPaths', () => {
  it('无参返回全部顶层 autoCreate 目录（顺序同清单）', () => {
    // toEqual 钉住完整集合与顺序：子目录（设计/世界观、设计/角色设计、设计/封面设计、设计/发版介绍）
    // 与顶层 伏笔 均无 autoCreate，多返回任何一项即失败
    expect(getTemplateDirectoryPaths()).toEqual([
      '设计', '总纲', '卷纲', '章纲', '正文', '资料库',
    ])
  })
})

// ============================================================
// 清单注入（工作空间覆盖形态）与防御分支
// ============================================================

describe('注入清单（模拟工作空间覆盖）', () => {
  const original = C()

  afterEach(() => {
    setAppConstants(original)
  })

  it('清单缺少设计/角色设计节点时子目录派生为空列表', () => {
    setAppConstants({ ...original, designCatalog: [] })
    expect(getCatalogChildren('设计/角色设计')).toEqual([])
  })

  it('节点缺省 description 时：子目录项/目录树归一为空串，描述映射跳过', () => {
    setAppConstants({ ...original, designCatalog: [{ name: '设定', children: [{ name: '子目' }] }] })
    expect(getCatalogChildren('设定')).toEqual([{ name: '子目', description: '' }])
    expect(getAllCatalogDescriptions()).toEqual({})
    expect(getCatalogTree()).toEqual([
      { path: '设定', depth: 0, description: '' },
      { path: '设定/子目', depth: 1, description: '' },
    ])
  })
})

describe('按作品类型过滤预设目录建议', () => {
  it('小说项目根建议含小说结构；剧本项目根与小说同构、没有顶层 剧本/ 且含集纲与视觉资产', () => {
    const novelRoot = getCatalogChildren('.', 'novel').map(item => item.name)
    expect(novelRoot).not.toContain('剧本')
    expect(novelRoot).not.toContain('集纲')
    expect(novelRoot).toContain('正文')
    expect(getCatalogChildren('剧本', 'novel')).toEqual([])
    expect(Object.keys(getAllCatalogDescriptions('novel')).some(key => key === '剧本' || key.startsWith('剧本/') || key === '集纲' || key.startsWith('集纲/'))).toBe(false)
    expect(getCatalogTree('novel').some(entry => entry.path === '剧本' || entry.path.startsWith('剧本/') || entry.path === '集纲')).toBe(false)

    const screenplayRoot = getCatalogChildren('.', 'screenplay').map(item => item.name)
    expect(screenplayRoot).toEqual(['设计', '总纲', '集纲', '剧本', '伏笔', '资料库'])
    expect(screenplayRoot).not.toContain('正文')
    expect(getCatalogChildren('设计', 'screenplay').map(item => item.name)).toEqual(['剧本设定', '角色设计', '视觉资产'])
    expect(getCatalogChildren('设计/视觉资产', 'screenplay').map(item => item.name)).toEqual(['角色', '场景', '道具'])
    expect(getCatalogChildren('剧本/正文', 'screenplay')).toEqual([])
    const screenplayDesc = getAllCatalogDescriptions('screenplay')
    expect(screenplayDesc['设计/剧本设定']).toBeTruthy()
    expect(screenplayDesc['设计/角色设计']).toBeTruthy()
    expect(screenplayDesc['设计/视觉资产']).toBeTruthy()
    expect(screenplayDesc['集纲']).toBeTruthy()
    expect(screenplayDesc['设计']).toBeTruthy()
    expect(screenplayDesc['剧本']).toBeTruthy()
    expect(screenplayDesc['正文']).toBeUndefined()
    expect(getCatalogTree('screenplay').map(entry => entry.path)).toEqual([
      '设计', '设计/剧本设定', '设计/角色设计', '设计/视觉资产',
      '设计/视觉资产/角色', '设计/视觉资产/场景', '设计/视觉资产/道具',
      '总纲', '集纲', '剧本', '伏笔', '资料库',
    ])
  })
})
