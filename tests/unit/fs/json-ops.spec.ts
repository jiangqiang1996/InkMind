/**
 * JSON 文件读写工具单元测试
 *
 * 覆盖设计用例：06-status-tracking SC1（status.json 读写基础）
 * 测试 readJson/writeJson 的正常路径、异常路径和边界值
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, writeFile, mkdir, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readJson, writeJson, writeTextAtomically } from '../../../src/main/fs/json-ops'
import { rmWithRetry } from '../../helpers/cleanup'

// 三个 describe 共享同一 tmpDir 生命周期（原为三份逐字重复样板，收敛到模块级）
let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'json-ops-test-'))
})

afterEach(async () => {
  await rmWithRetry(tmpDir)
})

describe('readJson', () => {

  it('正常读取合法 JSON 文件', async () => {
    const filePath = join(tmpDir, 'test.json')
    await writeFile(filePath, JSON.stringify({ key: '值' }), 'utf-8')
    const result = await readJson(filePath, {})
    expect(result).toEqual({ key: '值' })
  })

  it('文件不存在时返回默认值', async () => {
    const result = await readJson(join(tmpDir, '不存在.json'), { default: true })
    expect(result).toEqual({ default: true })
  })

  it('文件内容非法 JSON 时返回默认值', async () => {
    const filePath = join(tmpDir, 'bad.json')
    await writeFile(filePath, '这不是JSON', 'utf-8')
    const result = await readJson(filePath, { fallback: 1 })
    expect(result).toEqual({ fallback: 1 })
  })

  it('读取空文件时返回默认值', async () => {
    const filePath = join(tmpDir, 'empty.json')
    await writeFile(filePath, '', 'utf-8')
    const result = await readJson(filePath, null)
    expect(result).toBeNull()
  })
})

describe('writeJson', () => {

  it('正常写入 JSON 文件', async () => {
    const filePath = join(tmpDir, 'out.json')
    await writeJson(filePath, { name: '测试' })
    const raw = await readFile(filePath, 'utf-8')
    expect(JSON.parse(raw)).toEqual({ name: '测试' })
  })

  it('目标目录不存在时自动创建', async () => {
    const filePath = join(tmpDir, 'sub', 'deep', 'out.json')
    await writeJson(filePath, { deep: true })
    const raw = await readFile(filePath, 'utf-8')
    expect(JSON.parse(raw)).toEqual({ deep: true })
  })

  it('覆盖写入已有文件', async () => {
    const filePath = join(tmpDir, 'overwrite.json')
    await writeJson(filePath, { version: 1 })
    await writeJson(filePath, { version: 2 })
    const raw = await readFile(filePath, 'utf-8')
    expect(JSON.parse(raw)).toEqual({ version: 2 })
  })
})

describe('writeTextAtomically', () => {

  it('正常原子写入文件', async () => {
    const filePath = join(tmpDir, 'atomic.json')
    await writeTextAtomically(filePath, '{"key":"原子写入"}')
    const raw = await readFile(filePath, 'utf-8')
    expect(raw).toBe('{"key":"原子写入"}')
  })

  it('写入失败时清理临时文件', async () => {
    // 让目标路径指向已存在的目录：rename(文件, 目录) 在 Windows（EPERM）与
    // POSIX（EISDIR）上均失败，可确定性触发写入失败
    const conflictPath = join(tmpDir, 'existing-dir')
    await mkdir(conflictPath)
    await expect(writeTextAtomically(conflictPath, 'content')).rejects.toThrow()
    // 验证临时文件已被清理：不依赖 .tmp- 命名细节，精确比对目录残留条目
    // （合法条目仅用例预先创建的 existing-dir，写入目标即该目录本身）
    const entries = await readdir(tmpDir)
    expect(entries.sort()).toEqual(['existing-dir'])
  })
})
