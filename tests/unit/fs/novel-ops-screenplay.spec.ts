/**
 * 剧本作品目录统计与种子文件幂等（src/main/fs/novel-ops.ts 补充）：
 * - listNovels 统计剧本项目 正文 下递归 .script 集数（含子目录）；
 * - 正文目录缺失/不可读时按 0 集降级；
 * - 播种剧本种子文件遇 EEXIST 保留既有内容、不中断建书。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { C } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup.js'

const fsHook = vi.hoisted(() => ({ seedTarget: '', seedMode: 'eexist' as 'eexist' | 'other' }))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: (async (path: Parameters<typeof actual.writeFile>[0], ...rest: unknown[]) => {
      if (fsHook.seedTarget && String(path).replace(/\\/g, '/').endsWith(fsHook.seedTarget)) {
        if (fsHook.seedMode === 'other') {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        }
        // 模拟种子文件已存在：先落一版既有内容，再按 flag wx 语义抛 EEXIST
        await actual.writeFile(path, '既有内容不被覆盖', 'utf-8')
        throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' })
      }
      return (actual.writeFile as (...args: unknown[]) => Promise<void>)(path, ...rest)
    }) as typeof actual.writeFile,
  }
})

import { createNovel, listNovels } from '../../../src/main/fs/novel-ops.js'

let workspaceRoot: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'novel-ops-screenplay-'))
  fsHook.seedTarget = ''
})

afterEach(async () => {
  fsHook.seedTarget = ''
  await rmWithRetry(workspaceRoot)
})

describe('novel-ops 剧本项目补充', () => {
  it('listNovels 递归统计 正文 下 .script 文件（缺失正文目录按 0 集降级）', async () => {
    const scriptRoot = join(workspaceRoot, '剧本书', C().dirNames.screenplayBody)
    await mkdir(join(scriptRoot, '第一卷'), { recursive: true })
    await writeFile(join(scriptRoot, '0001-开端.script'), '〔集〕第1集 开端\n', 'utf-8')
    await writeFile(join(scriptRoot, '第一卷', '0002-后续.script'), '〔集〕第2集 后续\n', 'utf-8')
    await writeFile(join(scriptRoot, '说明.txt'), '不算集数', 'utf-8')
    await mkdir(join(workspaceRoot, '空剧本'), { recursive: true })
    const recordsPath = join(workspaceRoot, 'records.json')
    await writeFile(recordsPath, JSON.stringify({
      novels: [
        {
          id: '剧本书', name: '剧本书', path: join(workspaceRoot, '剧本书'),
          kind: 'screenplay', createdAt: '2024-01-01T00:00:00.000Z', lastOpenedAt: null,
        },
        {
          id: '空剧本', name: '空剧本', path: join(workspaceRoot, '空剧本'),
          kind: 'screenplay', createdAt: '2024-01-02T00:00:00.000Z', lastOpenedAt: null,
        },
      ],
    }), 'utf-8')
    const novels = await listNovels(workspaceRoot, recordsPath)
    expect(novels.find(item => item.id === '剧本书')?.chapterCount).toBe(2)
    expect(novels.find(item => item.id === '空剧本')?.chapterCount).toBe(0)
  })

  it('新建剧本项目播种种子文件（设计/剧本设定、设计/角色设计、伏笔等）时遇 EEXIST 保留既有内容且建书成功', async () => {
    const settingsRel = `${C().dirNames.design}/${C().dirNames.screenplaySettingsDir}/${C().dirNames.screenplaySettingsFile}`
    fsHook.seedTarget = settingsRel
    const recordsPath = join(workspaceRoot, '.inkmind', 'novels.json')
    const novel = await createNovel(workspaceRoot, { name: '幂等剧本', kind: 'screenplay' }, recordsPath)
    expect(novel.kind).toBe('screenplay')
    const seedPath = join(novel.path, ...settingsRel.split('/'))
    await expect(readFile(seedPath, 'utf-8')).resolves.toBe('既有内容不被覆盖')
    // 其余种子文件照常落盘：角色表、连续性台账与新目录结构
    const characterRel = `${C().dirNames.design}/${C().dirNames.characterDesign}/${C().dirNames.screenplayCharacterFile}`
    await expect(readFile(join(novel.path, ...characterRel.split('/')), 'utf-8')).resolves.toBe(C().screenplay.characterTemplate)
    const continuityRel = `${C().dirNames.foreshadow}/${C().dirNames.screenplayContinuityFile}`
    await expect(readFile(join(novel.path, ...continuityRel.split('/')), 'utf-8')).resolves.toBe(C().screenplay.continuityTemplate)
    expect(await readFile(seedPath, 'utf-8')).toBe('既有内容不被覆盖')
    const instructions = await readFile(join(novel.path, C().paths.workspaceInstructionsFile), 'utf-8')
    expect(instructions).toContain('## 剧本格式与写入契约')
    expect(instructions).toContain('制作级正文自包含')
    expect(instructions).toContain('单集时长等可校验写作参数由应用管理的固定 JSON 配置决定')
    expect(instructions).toContain('get_writing_params')
    expect(instructions.split('## 目录结构').length - 1).toBe(1)
  })

  it('播种种子文件遇非 EEXIST 故障时向上抛出（建书失败，不装作成功）', async () => {
    const settingsRel = `${C().dirNames.design}/${C().dirNames.screenplaySettingsDir}/${C().dirNames.screenplaySettingsFile}`
    fsHook.seedTarget = settingsRel
    fsHook.seedMode = 'other'
    const recordsPath = join(workspaceRoot, '.inkmind', 'novels.json')
    await expect(createNovel(workspaceRoot, { name: '故障剧本', kind: 'screenplay' }, recordsPath))
      .rejects.toThrow('EACCES: permission denied')
  })
})
