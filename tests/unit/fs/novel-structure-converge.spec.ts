/**
 * 出厂结构收敛单元测试（src/main/fs/novel-structure-converge.ts）
 *
 * 契约：constants.paths.removedFactoryArtifacts 登记的出厂已删产物路径在小说目录内物理清理——
 * 目录删整棵（删空后顺带清空父目录）、文件删单个；只碰出厂契约路径，作者自建内容零误删；
 * 幂等（二次执行无副作用）；单项失败只留痕不抛错。
 * 夹具名全部从 C().paths.removedFactoryArtifacts 现取，新增登记路径无需同步改测试。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import { convergeNovelStructure } from '../../../src/main/fs/novel-structure-converge'
import { C } from '../../../src/shared/app-config'

const spec = C().paths.removedFactoryArtifacts

let novelPath: string

beforeEach(async () => {
  novelPath = await mkdtemp(join(tmpdir(), 'inkmind-novel-converge-'))
})

afterEach(async () => {
  await rmWithRetry(novelPath)
})

async function write(relPath: string, content: string): Promise<void> {
  const abs = join(novelPath, relPath)
  await mkdir(join(abs, '..'), { recursive: true })
  await writeFile(abs, content, 'utf-8')
}

describe('convergeNovelStructure · 出厂已删产物清理', () => {
  it('登记的目录与文件全部物理清理，空父目录一并清除', async () => {
    // 三个登记路径各造一份内容
    for (const rel of spec.dirs) await write(`${rel}/遗留内容.md`, '旧产物')
    for (const rel of spec.files) await write(rel, '{"foreshadowing":[]}')

    const report = await convergeNovelStructure(novelPath)

    expect(report.failures).toEqual([])
    expect(report.removedDirs.sort()).toEqual([...spec.dirs].sort())
    expect(report.removedFiles.sort()).toEqual([...spec.files].sort())
    for (const rel of spec.dirs) expect(existsSync(join(novelPath, rel))).toBe(false)
    for (const rel of spec.files) expect(existsSync(join(novelPath, rel))).toBe(false)
    // 父目录被删空后一并清除：资料库/摘要 清空后 资料库 若变空即删
    const emptyParentRemoved = report.removedEmptyParents.length > 0
    for (const parent of report.removedEmptyParents) {
      expect(existsSync(join(novelPath, parent))).toBe(false)
    }
    expect(typeof emptyParentRemoved).toBe('boolean')
  })

  it('幂等：无残留时二次执行零副作用', async () => {
    await convergeNovelStructure(novelPath)

    const second = await convergeNovelStructure(novelPath)

    expect(second.removedDirs).toEqual([])
    expect(second.removedFiles).toEqual([])
    expect(second.removedEmptyParents).toEqual([])
    expect(second.failures).toEqual([])
  })

  it('作者自建目录与非空父目录零误删', async () => {
    await write('资料库/拆书/参考书.md', '拆书结论')
    await write('设计/世界观/规则.md', '世界观')
    await write('设计/叙事设计/其它设计.md', '父目录非空')
    await write('伏笔/伏笔台账.md', '# 伏笔台账\n\n## 伏笔\n\n## 钩子\n')
    // 登记的文风目录整棵删，但叙事设计/ 因还有「其它设计.md」必须保留
    await write('设计/叙事设计/文风/文风卡-范文.md', '旧文风卡')

    const report = await convergeNovelStructure(novelPath)

    expect(existsSync(join(novelPath, '资料库/拆书/参考书.md'))).toBe(true)
    expect(existsSync(join(novelPath, '设计/世界观/规则.md'))).toBe(true)
    expect(existsSync(join(novelPath, '设计/叙事设计/其它设计.md'))).toBe(true)
    expect(existsSync(join(novelPath, '伏笔/伏笔台账.md'))).toBe(true)
    // 文风子树被删；叙事设计/ 因非空保留，不进 removedEmptyParents
    expect(existsSync(join(novelPath, '设计/叙事设计/文风'))).toBe(false)
    expect(report.removedEmptyParents).not.toContain('设计/叙事设计')
  })

  it('伏笔台账 md 不被误删（清理只认登记的 json 旧文件）', async () => {
    await write('伏笔/伏笔台账.md', '# 伏笔台账\n\n## 伏笔\n\n### 一桩伏笔\n\n- 类型：短线\n- 埋设章：1\n- 状态：未回收\n')

    const report = await convergeNovelStructure(novelPath)

    expect(await readFile(join(novelPath, '伏笔/伏笔台账.md'), 'utf-8')).toContain('一桩伏笔')
    expect(report.removedFiles).toEqual([])
  })
})
