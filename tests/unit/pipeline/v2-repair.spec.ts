// Pipeline 2.0 一次质量修复指令：硬门禁缺陷 + 目标文件现状 + 工具路径
import { describe, expect, it } from 'vitest'
import { buildRepairInstruction } from '../../../src/main/pipeline/repair.js'

describe('buildRepairInstruction', () => {
  it('正文目标给出章节事务工具与当前磁盘内容', () => {
    const text = buildRepairInstruction({
      goal: '写第一章',
      defects: [{ path: '正文/0001-开端.txt', line: 7, subject: 'ascii-quote', excerpt: '他说"走吧"', suggestion: '改为中文引号' }],
      files: [{ path: '正文/0001-开端.txt', exists: true, content: '第1章 开端\n\n　　他说"走吧"。\n' }],
    })
    expect(text).toContain('文件：正文/0001-开端.txt')
    expect(text).toContain('第 7 行')
    expect(text).toContain('chapter_patch')
    expect(text).toContain('chapter_write')
    expect(text).toContain('他说"走吧"')
    expect(text).toContain('不能只在回复里声称已修复')
  })

  it('缺失产物提示必须先创建', () => {
    const text = buildRepairInstruction({
      goal: '写摘要',
      defects: [{ subject: 'missing', excerpt: '资料库/摘要.md', suggestion: '落盘后再判定' }],
      files: [{ path: '资料库/摘要.md', exists: false }],
    })
    expect(text).toContain('当前不存在')
    expect(text).toContain('write')
  })

  it('混合正文与普通产物按文件分别给出章节事务和 write/edit 提示', () => {
    const text = buildRepairInstruction({
      goal: '修复正文与台账',
      defects: [
        { path: '正文/0001-开端.txt', subject: 'body-format', suggestion: '修正正文格式' },
        { path: '伏笔/伏笔台账.md', subject: 'no-placeholder', suggestion: '删除占位' },
      ],
      files: [
        { path: '正文/0001-开端.txt', exists: true, content: '正文' },
        { path: '伏笔/伏笔台账.md', exists: true, content: 'TODO' },
      ],
    })
    expect(text).toContain('chapter_patch')
    expect(text).toContain('chapter_write')
    expect(text).toContain('用 write 覆盖或 edit 定向修补')
    expect(text).toContain('正文/0001-开端.txt')
    expect(text).toContain('伏笔/伏笔台账.md')
  })

  it('目录型缺失产物只指示在目录内创建合格文件，不把目录当文件写', () => {
    const text = buildRepairInstruction({
      goal: '补全世界观',
      defects: [{ path: '设计/世界观/', subject: 'missing', suggestion: '目录至少一个文件' }],
      files: [{ path: '设计/世界观/', exists: false }],
    })
    expect(text).toContain('目录内创建')
    expect(text).not.toContain('创建该文件')
    expect(text).not.toContain('用 write 覆盖')
  })

  it.each([
    ['body-canonical', 1],
    ['body-canonical', 2],
    ['blank-line-in-body', 5],
    ['body-canonical-line-ending', 1],
  ] as const)('正文结构缺陷 %s（第 %s 行）直接 chapter_write，不误导 chapter_patch', (subject, line) => {
    const text = buildRepairInstruction({
      goal: '修复正文结构',
      defects: [{ path: '正文/0001-开端.txt', subject, line, suggestion: '按正文格式修复' }],
      files: [{ path: '正文/0001-开端.txt', exists: true, content: '错误结构' }],
    })
    expect(text).toContain('chapter_write')
    expect(text).not.toContain('chapter_patch')
  })

  it('普通文件不给章节事务工具提示', () => {
    const text = buildRepairInstruction({
      goal: '写摘要',
      defects: [{ subject: 'no-placeholder', suggestion: '删掉占位' }],
      files: [{ path: '资料库/摘要.md', exists: true, content: 'TODO' }],
    })
    expect(text).not.toContain('chapter_patch')
    expect(text).toContain('edit')
  })
})
