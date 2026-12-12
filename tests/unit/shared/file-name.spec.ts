/**
 * 文件名形态工具单测（src/shared/file-name.ts）
 * 覆盖：常规扩展名（含点、小写）、无扩展名、隐藏文件不当作扩展名、去扩展名保留主干。
 * 使用方（章号解析 / 章纲↔正文映射 / 大纲格式 / 角色关系图）共用同一口径。
 */
import { describe, it, expect } from 'vitest'
import { fileExtension, stripFileExtension } from '@shared/file-name'

describe('fileExtension', () => {
  it('返回含点的小写扩展名', () => {
    expect(fileExtension('0001-开端.MD')).toBe('.md')
    expect(fileExtension('图.mind')).toBe('.mind')
  })

  it('无扩展名返回空串', () => {
    expect(fileExtension('README')).toBe('')
  })

  it('隐藏文件（点在首位）不视为带扩展名', () => {
    expect(fileExtension('.env')).toBe('')
  })
})

describe('stripFileExtension', () => {
  it('去掉末段扩展名', () => {
    expect(stripFileExtension('0001-开端.md')).toBe('0001-开端')
    expect(stripFileExtension('a.b.txt')).toBe('a.b')
  })

  it('无扩展名与隐藏文件原样返回', () => {
    expect(stripFileExtension('README')).toBe('README')
    expect(stripFileExtension('.env')).toBe('.env')
  })
})
