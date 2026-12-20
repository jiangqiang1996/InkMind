// 大纲格式注册表（shared/outline-formats）：扩展名识别、域判定与新建向导候选项。
// 纯函数级用例即覆盖行为契约；本模块零 IO/零 DOM，故用 node 环境直接断言。
// 格式语法（.mind/.tl 的 JSON schema）在各自格式模块的单测里覆盖，本文件不涉解析。
import { describe, it, expect } from 'vitest'
import YAML from 'yaml'
import {
  outlineFormatOf,
  isOutlineGraphFormat,
  outlineExtensions,
  outlineFormatSpec,
  outlineSkeleton,
  isOutlineFormatDir,
  isScreenplayDir,
  isCharacterDesignDir,
  outlineFormatOptions,
  fileFormatKindOf,
  skeletonKindFor,
} from '@shared/outline-formats'
import type { OutlineFormatOption } from '@shared/outline-formats'
import { C, setAppConstants } from '@shared/app-config'

describe('outlineFormatOf', () => {
  it('登记扩展名映射到对应格式', () => {
    expect(outlineFormatOf('总纲.md')).toBe('markdown')
    expect(outlineFormatOf('0001-开端.mind')).toBe('mind')
    expect(outlineFormatOf('第二卷.tl')).toBe('timeline')
  })

  it('扩展名大小写不敏感', () => {
    expect(outlineFormatOf('A.MD')).toBe('markdown')
    expect(outlineFormatOf('B.Mind')).toBe('mind')
    expect(outlineFormatOf('C.TL')).toBe('timeline')
  })

  it('未登记扩展名与 .markdown 一律兜底 markdown（无 unknownFormat）', () => {
    expect(outlineFormatOf('草稿.txt')).toBe('markdown')
    expect(outlineFormatOf('说明.markdown')).toBe('markdown')
    expect(outlineFormatOf('无扩展名')).toBe('markdown')
    expect(outlineFormatOf('')).toBe('markdown')
    expect(outlineFormatOf('.gitignore')).toBe('markdown')
  })
})

describe('isOutlineGraphFormat', () => {
  it('思维导图与时间轴为图编辑器格式，其余不是', () => {
    expect(isOutlineGraphFormat('a.mind')).toBe(true)
    expect(isOutlineGraphFormat('a.tl')).toBe(true)
    expect(isOutlineGraphFormat('a.md')).toBe(false)
    expect(isOutlineGraphFormat('a.txt')).toBe(false)
    expect(isOutlineGraphFormat('a.markdown')).toBe(false)
  })
})

describe('outlineExtensions / 规格与骨架', () => {
  it('扩展名列表固定顺序（含点小写）', () => {
    expect(outlineExtensions()).toEqual(['.md', '.mind', '.tl'])
  })

  it('规格取自 constants.outlineFormats', () => {
    expect(outlineFormatSpec('markdown').ext).toBe('.md')
    expect(outlineFormatSpec('mind').ext).toBe('.mind')
    expect(outlineFormatSpec('timeline').label).toBe('时间轴')
  })

  it('骨架为各格式可解析的初始内容（.mind/.tl 骨架是合法 JSON）', () => {
    expect(outlineSkeleton('markdown')).toBe('')
    const mind = JSON.parse(outlineSkeleton('mind')) as { version: number; title: string; children: unknown[] }
    expect(mind.version).toBe(1)
    expect(mind.title).toBe('')
    expect(Array.isArray(mind.children)).toBe(true)
    const timeline = JSON.parse(outlineSkeleton('timeline')) as { version: number; axis: string; items: unknown[] }
    expect(timeline.version).toBe(1)
    expect(timeline.axis).toBe('chapter')
    expect(Array.isArray(timeline.items)).toBe(true)
  })

  it('思维导图骨架的根标题由代码写入并保持 JSON 合法', () => {
    const filled = outlineSkeleton('mind', '林潜"测试')
    const mind = JSON.parse(filled) as { title: string }
    expect(mind.title).toBe('林潜"测试')
    expect(filled).not.toContain('{{name}}')
  })

  it('名字只作用于思维导图与角色卡：其余格式忽略 name 原样返回骨架', () => {
    expect(outlineSkeleton('markdown', '名称')).toBe('')
    expect(outlineSkeleton('timeline', '名称')).toBe(C().outlineFormats.timeline.skeleton)
  })

  it('骨架损坏（非 JSON）时原样返回，不抛错', () => {
    const original = C()
    const overridden = structuredClone(original)
    overridden.outlineFormats.mind.skeleton = 'not-json'
    setAppConstants(overridden)
    try {
      expect(outlineSkeleton('mind', '任意')).toBe('not-json')
    } finally {
      setAppConstants(original)
    }
  })
})

describe('fileFormatKindOf / skeletonKindFor', () => {
  it('登记扩展名反查格式种类；未登记扩展名与无扩展名返回 null', () => {
    expect(fileFormatKindOf('总纲.md')).toBe('markdown')
    expect(fileFormatKindOf('0001-开端.mind')).toBe('mind')
    expect(fileFormatKindOf('第二卷.tl')).toBe('timeline')
    expect(fileFormatKindOf('关系图.rel')).toBe('characterGraph')
    expect(fileFormatKindOf('正文.txt')).toBe('text')
    expect(fileFormatKindOf('设定.json')).toBeNull()
    expect(fileFormatKindOf('无扩展名')).toBeNull()
  })

  it('扩展名大小写不敏感', () => {
    expect(fileFormatKindOf('A.MD')).toBe('markdown')
    expect(fileFormatKindOf('B.Mind')).toBe('mind')
    expect(fileFormatKindOf('C.TL')).toBe('timeline')
  })

  it('骨架格式：所选格式后缀与最终名一致时以所选格式为准（角色卡 vs 普通 .md）', () => {
    expect(skeletonKindFor('林潜.md', 'characterCard')).toBe('characterCard')
    expect(skeletonKindFor('林潜.md', 'markdown')).toBe('markdown')
  })

  it('骨架格式：手写后缀与所选格式不同时以手写后缀为准', () => {
    expect(skeletonKindFor('时间线.tl', 'mind')).toBe('timeline')
    expect(skeletonKindFor('时间线.tl', 'text')).toBe('timeline')
    expect(skeletonKindFor('设定.json', 'markdown')).toBeNull()
    expect(skeletonKindFor('无扩展名', 'markdown')).toBeNull()
  })

  it('骨架格式：未选格式时按最终名后缀反查（手写后缀是唯一依据）', () => {
    expect(skeletonKindFor('关系图.rel')).toBe('characterGraph')
    expect(skeletonKindFor('导图.mind')).toBe('mind')
    expect(skeletonKindFor('时间线.tl')).toBe('timeline')
    expect(skeletonKindFor('正文.txt')).toBe('text')
    expect(skeletonKindFor('普通.md')).toBe('markdown')
    expect(skeletonKindFor('其它.json')).toBeNull()
    expect(skeletonKindFor('无扩展名')).toBeNull()
  })

  it('角色卡骨架的占位替换走 YAML 双引号转义（引号与反斜杠不破结构）', () => {
    const filled = outlineSkeleton('characterCard', '陆"沉\\丙')
    expect(filled).toContain('id: "陆\\"沉\\\\丙"')
    expect(filled).not.toContain('{{name}}')
  })

  it('角色卡骨架名字含 $& 与换行/控制字符时不触发替换模式、不注入新 YAML 行', () => {
    const name = '$& 陆"沉\\丙\n\t\u0007尾'
    const filled = outlineSkeleton('characterCard', name)
    expect(filled).toContain('id: "$& 陆\\"沉\\\\丙\\n\\t\\u0007尾"')
    expect(filled).not.toContain('陆\n')
    const frontmatter = filled.slice(filled.indexOf('---') + 3, filled.lastIndexOf('---'))
    const parsed = YAML.parse(frontmatter) as { id: string; name: string }
    expect(parsed.id).toBe(name)
    expect(parsed.name).toBe(name)
  })
})

describe('isOutlineFormatDir', () => {
  it('总纲/卷纲/章纲及其子目录（含反斜杠）为大纲域', () => {
    for (const path of ['总纲', '总纲/子目录', '卷纲', '卷纲/卷一', '章纲', '章纲/x']) {
      expect(isOutlineFormatDir(path)).toBe(true)
    }
    for (const path of ['总纲\\子目录', '章纲\\x', '.\\卷纲\\子目录']) {
      expect(isOutlineFormatDir(path)).toBe(true)
    }
  })

  it('非大纲域、空串与 . 一律为 false', () => {
    for (const path of ['资料库', '设计/世界观', '正文', '', '.']) {
      expect(isOutlineFormatDir(path)).toBe(false)
    }
  })
})

describe('isScreenplayDir', () => {
  const d = C().dirNames

  it('集纲/正文/伏笔及其子目录（含反斜杠与点前缀）为剧本顶层内容目录', () => {
    for (const path of [
      d.screenplayOutline,
      `${d.screenplayOutline}/子目录`,
      d.screenplayBody,
      `${d.screenplayBody}/第一集`,
      d.foreshadow,
      `${d.foreshadow}/线索`,
    ]) {
      expect(isScreenplayDir(path), path).toBe(true)
    }
    for (const path of [
      `${d.screenplayOutline}\\子目录`,
      `.\\${d.screenplayBody}\\第一集`,
      `./${d.foreshadow}\\线索`,
    ]) {
      expect(isScreenplayDir(path), path).toBe(true)
    }
  })

  it('非剧本顶层内容目录、空串与 . 一律为 false', () => {
    for (const path of [d.mainOutline, d.volumeOutline, d.chapterOutline, '资料库', '设计', '', '.', '正文x']) {
      expect(isScreenplayDir(path), path).toBe(false)
    }
  })
})

describe('outlineFormatOptions', () => {
  it('大纲域返回三格式候选项（顺序/扩展名/展示名取 constants）', () => {
    const options = outlineFormatOptions('总纲/子目录')
    expect(options).toHaveLength(3)
    const formats = C().outlineFormats
    expect(options).toEqual<OutlineFormatOption[]>([
      { kind: 'markdown', label: formats.markdown.label, description: formats.markdown.description, ext: '.md' },
      { kind: 'mind', label: formats.mind.label, description: formats.mind.description, ext: '.mind' },
      { kind: 'timeline', label: formats.timeline.label, description: formats.timeline.description, ext: '.tl' },
    ])
    expect(options!.map(o => o.ext)).toEqual(['.md', '.mind', '.tl'])
  })

  it('正文/ 返回单一项纯文本 .txt（含子目录；取 constants）', () => {
    const formats = C().outlineFormats
    const expected: OutlineFormatOption[] = [{ kind: 'text', label: formats.text.label, description: formats.text.description, ext: '.txt' }]
    expect(outlineFormatOptions('正文')).toEqual<OutlineFormatOption[]>(expected)
    expect(outlineFormatOptions('正文/第一卷')).toEqual<OutlineFormatOption[]>(expected)
  })

  it('其余命名目录返回 [Markdown, 思维导图]（思维导图全域可用，不绑目录）', () => {
    const formats = C().outlineFormats
    const mdAndMind: OutlineFormatOption[] = [
      { kind: 'markdown', label: formats.markdown.label, description: formats.markdown.description, ext: '.md' },
      { kind: 'mind', label: formats.mind.label, description: formats.mind.description, ext: '.mind' },
    ]
    expect(outlineFormatOptions('资料库')).toEqual<OutlineFormatOption[]>(mdAndMind)
    expect(outlineFormatOptions('设计/世界观')).toEqual<OutlineFormatOption[]>(mdAndMind)
    expect(outlineFormatOptions('伏笔')).toEqual<OutlineFormatOption[]>(mdAndMind)
    expect(outlineFormatOptions('资料库/子目录')).toEqual<OutlineFormatOption[]>(mdAndMind)
  })

  it('根/空白目录同样返回 [Markdown, 思维导图]', () => {
    const formats = C().outlineFormats
    const mdAndMind: OutlineFormatOption[] = [
      { kind: 'markdown', label: formats.markdown.label, description: formats.markdown.description, ext: '.md' },
      { kind: 'mind', label: formats.mind.label, description: formats.mind.description, ext: '.mind' },
    ]
    expect(outlineFormatOptions('')).toEqual<OutlineFormatOption[]>(mdAndMind)
    expect(outlineFormatOptions('.')).toEqual<OutlineFormatOption[]>(mdAndMind)
  })

  it('剧本项目：剧本/（含子目录）推荐 .script，总纲/集纲等大纲域返回三格式，其余目录返回 [Markdown, 思维导图]', () => {
    const formats = C().outlineFormats
    const screenplay: OutlineFormatOption[] = [
      { kind: 'screenplay', label: formats.screenplay.label, description: formats.screenplay.description, ext: '.script' },
    ]
    const mdMindAndTimeline: OutlineFormatOption[] = [
      { kind: 'markdown', label: formats.markdown.label, description: formats.markdown.description, ext: '.md' },
      { kind: 'mind', label: formats.mind.label, description: formats.mind.description, ext: '.mind' },
      { kind: 'timeline', label: formats.timeline.label, description: formats.timeline.description, ext: '.tl' },
    ]
    const mdAndMind: OutlineFormatOption[] = [
      { kind: 'markdown', label: formats.markdown.label, description: formats.markdown.description, ext: '.md' },
      { kind: 'mind', label: formats.mind.label, description: formats.mind.description, ext: '.mind' },
    ]
    expect(outlineFormatOptions('剧本', 'screenplay')).toEqual<OutlineFormatOption[]>(screenplay)
    expect(outlineFormatOptions('剧本/第一集', 'screenplay')).toEqual<OutlineFormatOption[]>(screenplay)
    expect(outlineFormatOptions('正文', 'screenplay')).toEqual<OutlineFormatOption[]>(mdAndMind)
    expect(outlineFormatOptions('总纲/第一季', 'screenplay')).toEqual<OutlineFormatOption[]>(mdMindAndTimeline)
    expect(outlineFormatOptions('集纲', 'screenplay')).toEqual<OutlineFormatOption[]>(mdMindAndTimeline)
    expect(outlineFormatOptions('集纲/第1集', 'screenplay')).toEqual<OutlineFormatOption[]>(mdMindAndTimeline)
    expect(outlineFormatOptions('资料库', 'screenplay')).toEqual<OutlineFormatOption[]>(mdAndMind)
    expect(outlineFormatOptions('', 'screenplay')).toEqual<OutlineFormatOption[]>(mdAndMind)
    expect(outlineFormatOptions('.', 'screenplay')).toEqual<OutlineFormatOption[]>(mdAndMind)
  })
})

describe('角色设计域（角色卡 / 角色关系图）', () => {
  it('isCharacterDesignDir：角色设计目录与其子目录命中，其它不命中', () => {
    expect(isCharacterDesignDir('设计/角色设计')).toBe(true)
    expect(isCharacterDesignDir('设计/角色设计/主要人物')).toBe(true)
    expect(isCharacterDesignDir('设计\\角色设计\\主要人物')).toBe(true)
    expect(isCharacterDesignDir('设计/世界观')).toBe(false)
    expect(isCharacterDesignDir('设计')).toBe(false)
    expect(isCharacterDesignDir('角色设计')).toBe(false)
    expect(isCharacterDesignDir('资料库/角色设计')).toBe(false)
    expect(isCharacterDesignDir('')).toBe(false)
    expect(isCharacterDesignDir('.')).toBe(false)
  })

  it('角色设计域推荐 [角色卡, 思维导图, 角色关系图]（首项即默认选用；不重复给 Markdown 逃生口）', () => {
    const formats = C().outlineFormats
    const expected: OutlineFormatOption[] = [
      { kind: 'characterCard', label: formats.characterCard.label, description: formats.characterCard.description, ext: '.md' },
      { kind: 'mind', label: formats.mind.label, description: formats.mind.description, ext: '.mind' },
      { kind: 'characterGraph', label: formats.characterGraph.label, description: formats.characterGraph.description, ext: '.rel' },
    ]
    expect(outlineFormatOptions('设计/角色设计')).toEqual<OutlineFormatOption[]>(expected)
    expect(outlineFormatOptions('设计/角色设计/主要人物')).toEqual<OutlineFormatOption[]>(expected)
    expect(outlineFormatOptions('设计/角色设计/主要人物')!.map(option => option.ext)).toEqual(['.md', '.mind', '.rel'])
  })

  it('角色卡骨架：传入名字时写 id/name，未传时保留空值；关系图骨架为合法 JSON', () => {
    const withName = outlineSkeleton('characterCard', '陆沉')
    expect(withName).toContain('id: "陆沉"')
    expect(withName).toContain('name: "陆沉"')
    expect(withName).not.toContain('{{name}}')
    expect(outlineSkeleton('characterCard')).toContain('id: ""')
    const graph = JSON.parse(outlineSkeleton('characterGraph')) as { version: number }
    expect(graph.version).toBe(1)
  })

  it('规格来自 constants.outlineFormats（ext/label 钉住）', () => {
    expect(outlineFormatSpec('characterCard').ext).toBe('.md')
    expect(outlineFormatSpec('characterGraph').ext).toBe('.rel')
    expect(outlineFormatSpec('characterGraph').label).toBe('角色关系图')
  })
})
