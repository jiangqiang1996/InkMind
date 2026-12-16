/**
 * 跨类型参考资料复制边界（src/main/fs/project-reference.ts 补充）：
 * - 源作品缺少 剧本/ 目录时跳过（lstat 失败不抛）；
 * - 来源产物超过 512MB 体积上限时整次复制拒绝（防一次建书把磁盘/内存撑爆）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { C } from '../../../src/shared/app-config.js'
import { copySourceProjectReference } from '../../../src/main/fs/project-reference.js'
import { rmWithRetry } from '../../helpers/cleanup.js'

let workRoot: string

beforeEach(async () => {
  workRoot = await mkdtemp(join(tmpdir(), 'inkmind-project-ref-extra-'))
})

afterEach(async () => {
  await rmWithRetry(workRoot)
})

describe('copySourceProjectReference 边界', () => {
  it('源剧本项目缺少 剧本/ 目录时跳过复制并正常写来源说明', async () => {
    const sourcePath = join(workRoot, 'source')
    const targetPath = join(workRoot, 'target')
    await mkdir(sourcePath, { recursive: true })
    await mkdir(targetPath, { recursive: true })
    const result = await copySourceProjectReference({
      sourcePath,
      targetPath,
      sourceKind: 'screenplay',
      sourceName: '缺失剧本目录',
      sourceId: 'src-1',
      targetKind: 'novel',
    })
    expect(result).toEqual({ targetDir: '资料库/来源剧本', copiedFiles: 0, copiedBytes: 0 })
  })

  it('来源文件体积超过上限（512MB）时拒绝复制', async () => {
    const sourcePath = join(workRoot, 'source')
    const targetPath = join(workRoot, 'target')
    const bodyDir = join(sourcePath, C().dirNames.mainText)
    await mkdir(bodyDir, { recursive: true })
    await mkdir(targetPath, { recursive: true })
    const huge = join(bodyDir, '0001-超大.txt')
    await writeFile(huge, '', 'utf-8')
    await truncate(huge, 512 * 1024 * 1024 + 1)
    await expect(copySourceProjectReference({
      sourcePath,
      targetPath,
      sourceKind: 'novel',
      sourceName: '体积超限',
      sourceId: 'src-2',
      targetKind: 'screenplay',
    })).rejects.toThrow('来源作品参考文件数量或体积超出限制，无法复制到资料库')
  })
})
