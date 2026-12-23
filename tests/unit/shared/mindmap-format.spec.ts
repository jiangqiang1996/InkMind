// 思维导图 JSON 格式（shared/mindmap-format）：解析/校验/序列化/节点变更纯函数。
import { describe, it, expect } from 'vitest'
import {
  addMindChild,
  addMindParent,
  addMindSibling,
  countMindNodes,
  createMindmapDocument,
  createMindmapNode,
  locateMindNode,
  mindNodeAt,
  mindPathOf,
  moveMindSibling,
  moveMindSubtree,
  parseMindmap,
  removeMindSubtree,
  serializeMindmap,
  updateMindNode,
  type MindmapDocument,
} from '@shared/mindmap-format'

/** 测试用文档：根 → 甲（正文，子：甲一） / 乙 */
function sampleDoc(): MindmapDocument {
  return {
    version: 1,
    title: '根',
    body: '',
    children: [
      { title: '甲', body: '甲正文', children: [{ title: '甲一', body: '', children: [] }] },
      { title: '乙', body: '', children: [] },
    ],
  }
}

describe('createMindmapNode / createMindmapDocument', () => {
  it('新建节点仅标题；新建文档根标题默认空串', () => {
    expect(createMindmapNode('X')).toEqual({ title: 'X', body: '', children: [] })
    expect(createMindmapDocument()).toEqual({ version: 1, title: '', body: '', children: [] })
    expect(createMindmapDocument('根').title).toBe('根')
  })
})

describe('parseMindmap', () => {
  it('合法文档解析为规范化模型（省略字段补默认值）', () => {
    const result = parseMindmap('{"version":1,"title":"根","children":[{"title":"甲","body":"正文"}]}')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.doc).toEqual({
        version: 1,
        title: '根',
        body: '',
        children: [{ title: '甲', body: '正文', children: [] }],
      })
    }
  })

  it('语法错误返回行列信息', () => {
    const result = parseMindmap('{')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors[0]).toContain('JSON 语法错误')
  })

  it('根不是对象 / version 缺失 / 字段类型错误逐项报错', () => {
    expect(parseMindmap('[1]')).toEqual({ ok: false, errors: ['根必须是 JSON 对象'] })
    const missing = parseMindmap('{"title":"x"}')
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.errors).toContain('version 必须为 1')
    const bad = parseMindmap('{"version":1,"title":1,"body":2,"children":{}}')
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.errors).toContain('根：title 必须是字符串')
      expect(bad.errors).toContain('根：body 必须是字符串')
      expect(bad.errors).toContain('根：children 必须是数组')
    }
  })

  it('子节点非对象 / 子节点字段错误带路径标签', () => {
    const result = parseMindmap('{"version":1,"title":"根","children":[1,{"title":2,"children":[3]}]}')
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toContain('根/1：节点必须是对象')
      expect(result.errors).toContain('根/2：title 必须是字符串')
      expect(result.errors).toContain('根/2/1：节点必须是对象')
    }
  })

  it('超深嵌套报错（防递归栈溢出）', () => {
    let deep: Record<string, unknown> = { title: '叶' }
    for (let index = 0; index < 70; index += 1) deep = { title: `n${index}`, children: [deep] }
    const result = parseMindmap(JSON.stringify({ version: 1, title: '根', children: [deep] }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors.some(message => message.includes('嵌套超过'))).toBe(true)
  })

  it('错误清单截断上限（最多 8 条）', () => {
    const children = Array.from({ length: 12 }, () => 1)
    const result = parseMindmap(JSON.stringify({ version: 1, title: '根', children }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors).toHaveLength(8)
  })
})

describe('serializeMindmap', () => {
  it('固定键序 + 2 空格缩进 + 尾换行；空 body/children 省略', () => {
    const text = serializeMindmap(sampleDoc())
    expect(text).toBe([
      '{',
      '  "version": 1,',
      '  "title": "根",',
      '  "children": [',
      '    {',
      '      "title": "甲",',
      '      "body": "甲正文",',
      '      "children": [',
      '        {',
      '          "title": "甲一"',
      '        }',
      '      ]',
      '    },',
      '    {',
      '      "title": "乙"',
      '    }',
      '  ]',
      '}',
      '',
    ].join('\n'))
  })

  it('空文档序列化仅 version/title', () => {
    expect(serializeMindmap(createMindmapDocument(''))).toBe('{\n  "version": 1,\n  "title": ""\n}\n')
  })

  it('parse→serialize→parse 往返稳定', () => {
    const text = serializeMindmap(sampleDoc())
    const reparsed = parseMindmap(text)
    expect(reparsed.ok).toBe(true)
    if (reparsed.ok) expect(serializeMindmap(reparsed.doc)).toBe(text)
  })
})

describe('节点定位与遍历', () => {
  it('locateMindNode：根为 []（父 null、下标 -1）；可定位任意层级', () => {
    const doc = sampleDoc()
    expect(locateMindNode(doc, [])).toEqual({ node: doc, parent: null, index: -1 })
    const located = locateMindNode(doc, [0, 0])
    expect(located?.node.title).toBe('甲一')
    expect(located?.parent?.title).toBe('甲')
    expect(located?.index).toBe(0)
  })

  it('locateMindNode：中间层越界与末层越界均为 null', () => {
    const doc = sampleDoc()
    expect(locateMindNode(doc, [5, 0])).toBeNull()
    expect(locateMindNode(doc, [0, 3])).toBeNull()
    expect(locateMindNode(doc, [9])).toBeNull()
  })

  it('mindNodeAt 快捷取节点：命中/越界', () => {
    const doc = sampleDoc()
    expect(mindNodeAt(doc, [1])?.title).toBe('乙')
    expect(mindNodeAt(doc, [4])).toBeNull()
  })

  it('countMindNodes 统计全部节点（含根）', () => {
    expect(countMindNodes(sampleDoc())).toBe(4)
    expect(countMindNodes(createMindmapDocument(''))).toBe(1)
  })
})

describe('节点变更', () => {
  it('addMindChild：追加并返回新路径；父路径越界返回 null', () => {
    const doc = sampleDoc()
    expect(addMindChild(doc, [1], '乙一')).toEqual([1, 0])
    expect(doc.children[1].children.map(node => node.title)).toEqual(['乙一'])
    expect(addMindChild(doc, [], '丙')).toEqual([2])
    expect(addMindChild(doc, [9], 'x')).toBeNull()
  })

  it('addMindSibling：插入其后；根无兄弟返回 null', () => {
    const doc = sampleDoc()
    expect(addMindSibling(doc, [0], '甲后')).toEqual([1])
    expect(doc.children.map(node => node.title)).toEqual(['甲', '甲后', '乙'])
    expect(addMindSibling(doc, [], 'x')).toBeNull()
    expect(addMindSibling(doc, [9], 'x')).toBeNull()
  })

  it('addMindParent：原节点连同子树成为新上级的唯一子节点，同级顺序不变；根无上级返回 null', () => {
    const doc = sampleDoc()
    expect(addMindParent(doc, [1], '乙上级')).toEqual([1])
    expect(doc.children.map(node => node.title)).toEqual(['甲', '乙上级'])
    expect(doc.children[1].children.map(node => node.title)).toEqual(['乙'])
    // 深层节点：原节点整体下沉一层，子树结构保留
    expect(addMindParent(doc, [0, 0], '甲一上级')).toEqual([0, 0])
    expect(doc.children[0].children[0].title).toBe('甲一上级')
    expect(doc.children[0].children[0].children.map(node => node.title)).toEqual(['甲一'])
    expect(doc.children[0].children[0].children[0].children).toHaveLength(0)
    // 根与越界路径无上级
    expect(addMindParent(doc, [], 'x')).toBeNull()
    expect(addMindParent(doc, [9], 'x')).toBeNull()
  })

  it('写侧深度守卫：链式追加到读侧上限后拒绝更深一层，产物始终可被解析', () => {
    const doc: MindmapDocument = createMindmapDocument('根')
    let path: number[] = []
    let added = 0
    for (;;) {
      const next = addMindChild(doc, path, `第${added + 1}层`)
      if (next === null) break
      path = next
      added += 1
      if (added > 100) throw new Error('深度守卫未生效：无限追加')
    }
    expect(added).toBeGreaterThan(0)
    // 守卫拒绝的正是「读侧打不开」的那一层：当前文档必须仍然可解析
    expect(parseMindmap(serializeMindmap(doc)).ok).toBe(true)
    // 旁支与已到上限的位置：插上级 / 移动子树同样拒绝
    expect(addMindParent(doc, path, '上级')).toBeNull()
    const side = addMindChild(doc, [], '旁支')!
    expect(moveMindSubtree(doc, side, path)).toBeNull()
  })

  it('updateMindNode：只写传入字段；越界返回 false', () => {
    const doc = sampleDoc()
    expect(updateMindNode(doc, [0], { title: '甲改', body: '新正文' })).toBe(true)
    expect(doc.children[0]).toMatchObject({ title: '甲改', body: '新正文' })
    expect(updateMindNode(doc, [0], { title: '只改标题' })).toBe(true)
    expect(doc.children[0].body).toBe('新正文')
    expect(updateMindNode(doc, [9], { title: 'x' })).toBe(false)
  })

  it('removeMindSubtree：删除整棵子树；根不可删', () => {
    const doc = sampleDoc()
    expect(removeMindSubtree(doc, [0])).toBe(true)
    expect(doc.children.map(node => node.title)).toEqual(['乙'])
    expect(removeMindSubtree(doc, [])).toBe(false)
    expect(removeMindSubtree(doc, [9])).toBe(false)
  })

  it('mindPathOf：按节点引用反查索引路径', () => {
    const doc = sampleDoc()
    expect(mindPathOf(doc, doc.children[0].children[0])).toEqual([0, 0])
    expect(mindPathOf(doc, doc)).toEqual([])
    expect(mindPathOf(doc, createMindmapNode('外来'))).toBeNull()
  })

  it('moveMindSubtree：换父为最后子节点并返回新路径；根/越界/自环拒绝', () => {
    const doc = sampleDoc()
    // 甲一 → 乙 下
    expect(moveMindSubtree(doc, [0, 0], [1])).toEqual([1, 0])
    expect(doc.children[0].children).toHaveLength(0)
    expect(doc.children[1].children[0].title).toBe('甲一')
    // 乙 → 根（追加到根末尾）
    expect(moveMindSubtree(doc, [1], [])).toEqual([1])
    expect(doc.children.map(node => node.title)).toEqual(['甲', '乙'])
    // 拒绝：根移动 / 目标为自身或后代 / 目标不存在 / from 越界
    expect(moveMindSubtree(doc, [], [1])).toBeNull()
    expect(moveMindSubtree(doc, [0], [0, 0])).toBeNull()
    expect(moveMindSubtree(doc, [0], [0])).toBeNull()
    expect(moveMindSubtree(doc, [0], [9])).toBeNull()
    expect(moveMindSubtree(doc, [9], [0])).toBeNull()
  })

  it('moveMindSibling：同级上下重排并返回新路径；越界与根返回 null', () => {
    const doc = sampleDoc()
    expect(moveMindSibling(doc, [0], 1)).toEqual([1])
    expect(doc.children.map(node => node.title)).toEqual(['乙', '甲'])
    expect(moveMindSibling(doc, [1], -1)).toEqual([0])
    expect(doc.children.map(node => node.title)).toEqual(['甲', '乙'])
    expect(moveMindSibling(doc, [0], -1)).toBeNull()
    expect(moveMindSibling(doc, [1], 1)).toBeNull()
    expect(moveMindSibling(doc, [], 1)).toBeNull()
    expect(moveMindSibling(doc, [9], 1)).toBeNull()
  })
})
