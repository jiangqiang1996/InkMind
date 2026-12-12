/**
 * 封面提示词文件判定单测（shared/cover-prompt-file）
 *
 * 契约：封面设计目录（imageGeneration.outputDir）下的 Markdown 文件 = 封面提示词文件，
 * 封面面板入口按钮只在这些文件上出现；同目录图片产物、目录外 Markdown 一律不算。
 */
import { describe, it, expect } from 'vitest'
import { isCoverPromptPath } from '@shared/cover-prompt-file'
import { C } from '@shared/app-config'

const COVER_DIR = C().imageGeneration.outputDir

describe('isCoverPromptPath', () => {
  it('封面目录下的 Markdown 文件是封面提示词文件', () => {
    expect(isCoverPromptPath(`${COVER_DIR}/封面提示词.md`)).toBe(true)
    expect(isCoverPromptPath(`${COVER_DIR}/变体A.md`)).toBe(true)
    // 反斜杠形态与首尾空白归一后同判
    expect(isCoverPromptPath(`${COVER_DIR}\\封面提示词.md`)).toBe(true)
    expect(isCoverPromptPath(`  ${COVER_DIR}/封面提示词.md  `)).toBe(true)
  })

  it('封面目录的子目录 Markdown 同判（技能按需分子目录存放）', () => {
    expect(isCoverPromptPath(`${COVER_DIR}/副版本/封面提示词.md`)).toBe(true)
  })

  it('同目录的图片产物不算提示词文件', () => {
    expect(isCoverPromptPath(`${COVER_DIR}/封面-1712345678901.png`)).toBe(false)
    expect(isCoverPromptPath(`${COVER_DIR}/封面-1712345678901-1.jpg`)).toBe(false)
  })

  it('目录外的 Markdown 一律不算（正文、总纲、设定等文件不出现封面入口）', () => {
    expect(isCoverPromptPath('正文/第一章.md')).toBe(false)
    expect(isCoverPromptPath('总纲/00-总纲.md')).toBe(false)
    expect(isCoverPromptPath('设计/世界观/核心设定.md')).toBe(false)
    expect(isCoverPromptPath('AGENTS.md')).toBe(false)
  })

  it('目录名前缀相同但不同目录不算（设计/封面设计资料/ 不命中）', () => {
    expect(isCoverPromptPath(`${COVER_DIR}资料/提示词.md`)).toBe(false)
  })

  it('目录自身、空串与非字符串入参返回 false', () => {
    expect(isCoverPromptPath(COVER_DIR)).toBe(false)
    expect(isCoverPromptPath('')).toBe(false)
    expect(isCoverPromptPath('   ')).toBe(false)
    expect(isCoverPromptPath(null)).toBe(false)
    expect(isCoverPromptPath(undefined)).toBe(false)
  })
})
