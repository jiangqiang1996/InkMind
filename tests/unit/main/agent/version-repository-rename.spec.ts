// version-repository 路径重命名台账回归（V-1 闭环）：git 提交元数据不可改写，重命名/移动后
// 历史条目经 versions.json 台账映射到新路径——「恢复此版本」写新路径、列表/差异同口径，
// 且台账跨实例持久；重命名后在旧路径新建的文件不受映射影响（时间戳过滤）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, access, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VersionRepository } from '../../../../src/main/agent/version-repository.js'
import { rmWithRetry } from '../../../helpers/cleanup'

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

let cwd: string
let repository: VersionRepository
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-version-rename-'))
  repository = new VersionRepository(cwd, '小说')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(cwd)
})

describe('路径重命名台账', () => {
  it('文件重命名后历史条目迁移到新路径，恢复写新路径且跨实例持久', async () => {
    await mkdir(join(cwd, '正文'))
    await repository.write({ filePath: '正文/第一章.txt', content: '旧稿\n', source: 'ai' })
    const second = await repository.write({ filePath: '正文/第一章.txt', content: '新稿\n', source: 'user' })
    const rule = await repository.recordRename('正文/第一章.txt', '正文/第一章-定稿.txt')
    // 台账只记映射，磁盘重命名由 file-ops renameEntry 完成（IPC 链路），测试内等价模拟
    await rename(join(cwd, '正文/第一章.txt'), join(cwd, '正文/第一章-定稿.txt'))
    expect(rule).toMatchObject({ from: '正文/第一章.txt', to: '正文/第一章-定稿.txt' })

    const items = (await repository.listVersions()).items
    expect(items.map(item => item.filePath)).toEqual(['正文/第一章-定稿.txt', '正文/第一章-定稿.txt'])

    // 恢复「新稿」版本之前的状态：内容写新路径，旧路径不得复活
    await repository.rollbackVersion(second!.versionId, true)
    // 恢复的第一版是 source='ai' 的装配态（落盘 chokepoint，见 shared/body-format）
    expect(await readFile(join(cwd, '正文/第一章-定稿.txt'), 'utf-8')).toBe('旧稿\n\n')
    await expect(access(join(cwd, '正文/第一章.txt'))).rejects.toThrow()

    // 新实例从 versions.json 读台账：映射不依赖内存态
    const reopened = new VersionRepository(cwd, '小说')
    expect((await reopened.listVersions()).items.every(item => item.filePath === '正文/第一章-定稿.txt')).toBe(true)
  })

  it('两个实例并发登记重命名：后写者并入磁盘台账，不覆盖前者', async () => {
    await mkdir(join(cwd, '正文'))
    await repository.write({ filePath: '正文/甲.txt', content: '甲\n', source: 'ai' })
    await repository.write({ filePath: '正文/乙.txt', content: '乙\n', source: 'ai' })
    const other = new VersionRepository(cwd, '小说')
    // 先让另一实例完成装载（内存台账为空）；重命名不产生提交，之后它的 HEAD 快速路径不会重读台账
    await other.listVersions()
    await repository.recordRename('正文/甲.txt', '正文/甲改.txt')
    await other.recordRename('正文/乙.txt', '正文/乙改.txt')

    const reopened = new VersionRepository(cwd, '小说')
    const paths = (await reopened.listVersions()).items.map(item => item.filePath)
    expect(paths).toContain('正文/甲改.txt')
    expect(paths).toContain('正文/乙改.txt')
  })

  it('目录重命名映射子树全部历史条目', async () => {
    await mkdir(join(cwd, '设计/角色设计'), { recursive: true })
    await repository.write({ filePath: '设计/角色设计/主角.json', content: '{"v":1}', source: 'ai' })
    await repository.write({ filePath: '设计/角色设计/反派.json', content: '{"v":1}', source: 'ai' })
    await repository.recordRename('设计/角色设计', '设计/人物档案')

    const paths = (await repository.listVersions()).items.map(item => item.filePath).sort()
    expect(paths).toEqual(['设计/人物档案/主角.json', '设计/人物档案/反派.json'])
    const reopened = new VersionRepository(cwd, '小说')
    expect((await reopened.listVersions()).items.map(item => item.filePath).sort()).toEqual(paths)
  })

  it('重命名后在旧路径新建的文件不受映射影响，链式重命名单跳可解', async () => {
    await mkdir(join(cwd, '正文'))
    await repository.write({ filePath: '正文/序章.txt', content: '序\n', source: 'ai' })
    await repository.recordRename('正文/序章.txt', '正文/引子.txt')
    // 旧路径新建同名文件：其历史条目保持旧路径（时间戳晚于规则时刻）
    await repository.write({ filePath: '正文/序章.txt', content: '新序\n', source: 'user' })
    await repository.recordRename('正文/引子.txt', '正文/开篇.txt')

    const byPath = new Map<string, string[]>()
    for (const item of (await repository.listVersions()).items) {
      byPath.set(item.filePath, [...(byPath.get(item.filePath) ?? []), item.source])
    }
    expect(byPath.get('正文/开篇.txt')).toEqual(['ai'])
    expect(byPath.get('正文/序章.txt')).toEqual(['user'])
  })
})
