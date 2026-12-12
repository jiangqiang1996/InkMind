/**
 * 全局会话写/提案路径的小说归属解析契约（镜像 src/main/agent/novel-path.ts）：
 * - 小说域会话（sessionNovelId 存在）恒返回 null（路径本就小说相对，调用方原样使用）；
 * - 非法形态（非字符串 / 含 \0 / 绝对路径 / 空段 / '..' 越界段）恒未命中返回 null；
 * - 首段目录名反查记录：目录名形态非法（isValidNovelId 拒）或记录缺失 → null；
 * - 命中返回小说域三元组（cwd=记录 path、relPath 剥离首段并折叠 '.' 段、novelId=记录 id）；
 *   记录 path 缺失/不可信时 canonical 守卫抛中文错误（配置记录路径为唯一真源，无回退位置）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

let configPath = ''
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getAppConfigPath: () => configPath,
}))

import { resolveNovelTarget } from '../../../src/main/agent/novel-path'

const NOVEL_ID = `nv-${'a'.repeat(16)}`

describe('resolveNovelTarget 小说归属解析', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-novel-path-'))
    configPath = join(cwd, 'config.json')
  })

  afterEach(async () => {
    await rmWithRetry(cwd)
  })

  async function seedRecord(path?: string): Promise<void> {
    const record: Record<string, unknown> = { id: NOVEL_ID, name: '书甲' }
    if (path) record.path = path
    await writeFile(configPath, JSON.stringify({ novels: [record] }), 'utf-8')
  }

  it('小说域会话（sessionNovelId 存在）恒返回 null', async () => {
    await seedRecord()
    expect(await resolveNovelTarget(cwd, `${NOVEL_ID}/正文/x.md`, 'n-real')).toBeNull()
  })

  it('非法形态（非字符串 / 含 \\0 / 绝对路径 / 空段）返回 null', async () => {
    await seedRecord()
    expect(await resolveNovelTarget(cwd, `${NOVEL_ID}/\0x.md`, null)).toBeNull()
    expect(await resolveNovelTarget(cwd, join(cwd, 'x.md'), null)).toBeNull()
    expect(await resolveNovelTarget(cwd, 5 as never, null)).toBeNull()
    expect(await resolveNovelTarget(cwd, '', null)).toBeNull()
    expect(await resolveNovelTarget(cwd, './', null)).toBeNull()
  })

  it('.. 越界段恒未命中返回 null', async () => {
    await seedRecord()
    expect(await resolveNovelTarget(cwd, `${NOVEL_ID}/../x.md`, null)).toBeNull()
  })

  it('目录名形态非法或记录缺失返回 null', async () => {
    await seedRecord()
    expect(await resolveNovelTarget(cwd, `plain-dir/正文/x.md`, null)).toBeNull()
    expect(await resolveNovelTarget(cwd, `nv-${'b'.repeat(16)}/正文/x.md`, null)).toBeNull()
  })

  it('命中返回小说域三元组并折叠 . 段', async () => {
    const novelDir = join(cwd, NOVEL_ID)
    await mkdir(novelDir, { recursive: true })
    await seedRecord(novelDir)
    const resolved = await resolveNovelTarget(cwd, `${NOVEL_ID}/./正文/x.md`, null)
    expect(resolved).toEqual({ cwd: novelDir, relPath: '正文/x.md', novelId: NOVEL_ID })
  })

  it('大小写变体（Windows/macOS 同一物理目录）仍归入该书，不得落到工作空间级台账', async () => {
    if (process.platform !== 'win32' && process.platform !== 'darwin') return
    const novelDir = join(cwd, NOVEL_ID)
    await mkdir(novelDir, { recursive: true })
    await seedRecord(novelDir)
    const resolved = await resolveNovelTarget(cwd, `${NOVEL_ID.toUpperCase()}/正文/x.md`, null)
    expect(resolved).toEqual({ cwd: novelDir, relPath: '正文/x.md', novelId: NOVEL_ID })
  })

  it('记录缺 path 字段：canonical 守卫拒绝（不再回退工作空间根同名目录）', async () => {
    await seedRecord()
    // 一步到位重构后配置记录的 path 是唯一真源：缺失即路径身份不可信，
    // 回退拼 join(根, id) 会凭空认领一个未经校验的目录（含链接/别名风险）
    await expect(resolveNovelTarget(cwd, `${NOVEL_ID}/正文/x.md`, null)).rejects.toThrow('小说工作空间路径无效')
  })

  it('记录 path 指向工作空间根外：canonical 守卫拒绝且不返回三元组', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-novel-path-outside-'))
    try {
      await writeFile(configPath, JSON.stringify({
        novels: [{ id: NOVEL_ID, name: '书甲', path: join(outside, NOVEL_ID) }]
      }), 'utf-8')
      await expect(resolveNovelTarget(cwd, `${NOVEL_ID}/正文/x.md`, null))
        .rejects.toThrow('小说工作空间路径必须是全局工作空间根目录的直接子目录')
    } finally {
      await rmWithRetry(outside)
    }
  })
})
