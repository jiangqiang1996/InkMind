/**
 * 新建条目对话框纯派生单测（src/renderer/utils/create-entry.ts）
 *
 * 覆盖：目标位置文案（根目录 / 一级 / 多级 / 反斜杠 / 尾斜杠）与命名示例的四条目录分支
 * （正文 / 角色设计域 / 大纲域 / 通用目录）。这两条派生原先留在组件里，渲染层无组件单测基建，
 * 分支一改只能靠 e2e 间接覆盖——抽出成纯函数后逐分支钉死。
 */
import { describe, it, expect } from 'vitest'
import { createEntryNamePlaceholder, createEntryPositionText } from '@renderer/utils/create-entry'
import { C } from '@shared/app-config'

describe('createEntryPositionText', () => {
  it('根目录（空串 / "." / 全斜杠）显示小说根目录', () => {
    const root = C().ui.createEntry.rootPositionLabel
    expect(createEntryPositionText('')).toBe(root)
    expect(createEntryPositionText('.')).toBe(root)
    expect(createEntryPositionText('/')).toBe(root)
  })

  it('一级目录显示目录名并补尾斜杠', () => {
    expect(createEntryPositionText('正文')).toBe('正文/')
  })

  it('多级目录原样显示（不裁层级）', () => {
    expect(createEntryPositionText('设计/角色设计/主要人物')).toBe('设计/角色设计/主要人物/')
  })

  it('反斜杠归一为正斜杠、尾斜杠不重复', () => {
    expect(createEntryPositionText('设计\\角色设计')).toBe('设计/角色设计/')
    expect(createEntryPositionText('设计/角色设计/')).toBe('设计/角色设计/')
  })
})

describe('createEntryNamePlaceholder', () => {
  const ui = C().ui.createEntry

  it('正文目录给章节名示例（含子目录）', () => {
    expect(createEntryNamePlaceholder('正文')).toBe(ui.namePlaceholderBody)
    expect(createEntryNamePlaceholder('正文/第一卷')).toBe(ui.namePlaceholderBody)
  })

  it('角色设计域给角色名示例（含子目录）', () => {
    expect(createEntryNamePlaceholder('设计/角色设计')).toBe(ui.namePlaceholderCharacter)
    expect(createEntryNamePlaceholder('设计/角色设计/主要人物')).toBe(ui.namePlaceholderCharacter)
  })

  it('大纲域给大纲名示例（三层规划 + 子目录）', () => {
    expect(createEntryNamePlaceholder('总纲')).toBe(ui.namePlaceholderOutline)
    expect(createEntryNamePlaceholder('卷纲/第一卷')).toBe(ui.namePlaceholderOutline)
    expect(createEntryNamePlaceholder('章纲/第一卷')).toBe(ui.namePlaceholderOutline)
  })

  it('其余目录（含根目录）给通用文件名示例', () => {
    expect(createEntryNamePlaceholder('资料库')).toBe(ui.namePlaceholderDefault)
    expect(createEntryNamePlaceholder('设计/世界观')).toBe(ui.namePlaceholderDefault)
    expect(createEntryNamePlaceholder('伏笔')).toBe(ui.namePlaceholderDefault)
    expect(createEntryNamePlaceholder('')).toBe(ui.namePlaceholderDefault)
    expect(createEntryNamePlaceholder('.')).toBe(ui.namePlaceholderDefault)
  })

  it('反斜杠路径同样命中对应分支', () => {
    expect(createEntryNamePlaceholder('设计\\角色设计')).toBe(ui.namePlaceholderCharacter)
    expect(createEntryNamePlaceholder('正文\\第一卷')).toBe(ui.namePlaceholderBody)
  })

  it('剧本正文目录（与小说同用顶层 正文/）按项目类型给集名示例', () => {
    expect(createEntryNamePlaceholder('正文', 'screenplay')).toBe(ui.namePlaceholderScript)
    expect(createEntryNamePlaceholder('正文/第一季', 'screenplay')).toBe(ui.namePlaceholderScript)
    expect(createEntryNamePlaceholder('正文\\第一季', 'screenplay')).toBe(ui.namePlaceholderScript)
    expect(createEntryNamePlaceholder('正文', 'novel')).toBe(ui.namePlaceholderBody)
    expect(createEntryNamePlaceholder('集纲', 'screenplay')).toBe(ui.namePlaceholderOutline)
    expect(createEntryNamePlaceholder('设计/剧本设定', 'screenplay')).toBe(ui.namePlaceholderDefault)
    expect(createEntryNamePlaceholder('剧本\\正文')).toBe(ui.namePlaceholderDefault)
    expect(createEntryNamePlaceholder('剧本')).toBe(ui.namePlaceholderDefault)
  })
})
