/**
 * 集成测试：未登记小说目录只经用户显式「扫描工作空间」入库（真实文件系统）。
 *
 * 场景：工作空间里存在小说目录、配置里却没有对应记录——要么是用户此前删除时选了「仅移除列表」
 * （目录与文件保留），要么是换机器 / 重装 / 配置重建。列表登记只认用户显式动作：
 *   ① 启动（initWorkspace）与迁移（migrateWorkspace）都不得自动收编：删除即删除，
 *      用户「不在这本书的列表里」的裁决不被任何后台动作推翻（重启不复活）；
 *   ② 显式扫描（adoptUnregisteredNovels）即识别入库，展示名取小说根 AGENTS.md 一级标题；
 *   ③ 重复扫描幂等零重复、零新增时零写盘；
 *   ④ 目录里文件被清空（只剩目录结构）照样识别；
 *   ⑤ 无关目录、保留目录绝不进列表。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'

const appState = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => appState.path), requestSingleInstanceLock: vi.fn(() => true), getVersion: vi.fn(() => '0.3.0') },
}))

import {
  initWorkspace,
  migrateWorkspace,
  readAppConfig,
  writeAppConfig,
  getAppConfigPath,
  adoptUnregisteredNovels,
} from '../../src/main/fs/workspace-init.js'
import { createNovel, deleteNovel, listNovels, upsertNovelRecord } from '../../src/main/fs/novel-ops.js'
import { C } from '../../src/shared/app-config.js'

let userData: string
let tmpRoot: string
/** 目标工作空间根（存着未登记的小说目录） */
let workspaceRoot: string

const { prefix, randomBytes: hexBytes } = C().app.novelDirId
/** 造一个符合出厂书号形态的目录名 */
function novelDirId(seed: string): string {
  return `${prefix}${seed.repeat(hexBytes).slice(0, hexBytes * 2)}`
}

/** 在工作空间根下造一本「旧书」：书号目录名 + 小说目录结构 + 一级标题（展示名真源） */
async function makeLegacyNovel(dirName: string, title: string, opts: { withFiles?: boolean } = {}): Promise<string> {
  const dir = join(workspaceRoot, dirName)
  for (const sub of [C().dirNames.design, C().dirNames.mainOutline, C().dirNames.mainText, C().dirNames.material]) {
    await mkdir(join(dir, sub), { recursive: true })
  }
  if (opts.withFiles !== false) {
    await writeFile(join(dir, C().paths.workspaceInstructionsFile), `# ${title}\n\n本文件为小说工作空间级代理指令。`, 'utf-8')
    await writeFile(join(dir, C().dirNames.mainText, '第一章.txt'), '旧书正文内容', 'utf-8')
  }
  return dir
}

beforeEach(async () => {
  userData = await mkdtemp(join(tmpdir(), 'inkmind-int-adopt-user-'))
  tmpRoot = await mkdtemp(join(tmpdir(), 'inkmind-int-adopt-ws-'))
  workspaceRoot = join(tmpRoot, '旧工作空间')
  appState.path = userData
})

afterEach(async () => {
  await rmWithRetry(userData)
  await rmWithRetry(tmpRoot)
})

describe('未登记小说目录：扫描入库，启动/迁移不自动收编', () => {
  it('扫描即识别入库，可直接进小说列表', async () => {
    const a = await makeLegacyNovel(novelDirId('a'), '退役后我还在打排位')
    const b = await makeLegacyNovel(novelDirId('b'), '第二本旧书')
    // 干扰项：保留目录 + 与小说结构无关的普通目录，两者都不得进列表
    // （判据是「书号形态 或 小说目录结构」：普通目录两者皆无即不收；
    //  反过来，用户自建的目录里若真有 正文/ 这类顶层结构，按结构判据它就是一本小说）
    await mkdir(join(workspaceRoot, C().paths.logsDir), { recursive: true })
    await mkdir(join(workspaceRoot, '素材备份', '子目录'), { recursive: true })
    await writeFile(join(workspaceRoot, '素材备份', 'note.txt'), '与小说无关', 'utf-8')
    await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })

    const adopted = await adoptUnregisteredNovels(workspaceRoot)

    expect(adopted.map(item => item.id).sort()).toEqual([basename(a), basename(b)].sort())
    const listed = await listNovels(workspaceRoot, getAppConfigPath())
    const ids = listed.map(item => item.id).sort()
    expect(ids).toEqual([basename(a), basename(b)].sort())
    // 展示名取小说根 AGENTS.md 一级标题
    expect(listed.find(item => item.id === basename(a))?.name).toBe('退役后我还在打排位')
    expect(listed.find(item => item.id === basename(b))?.name).toBe('第二本旧书')
    // 保留目录与无关目录都没被当小说
    expect(ids).not.toContain(C().paths.logsDir)
    expect(ids).not.toContain('素材备份')
  })

  it('启动不收编：配置里没有记录时重启多次也不会把旧书塞回列表', async () => {
    const dirName = novelDirId('d')
    await makeLegacyNovel(dirName, '记录丢失的书')
    await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })

    await initWorkspace()
    await initWorkspace()

    const config = await readAppConfig()
    expect(config.novels).toEqual([])
    expect(await listNovels(workspaceRoot, getAppConfigPath())).toEqual([])
  })

  it('迁移不收编：目标根下的旧书不进列表（迁移只搬运已在列表里的书）', async () => {
    await makeLegacyNovel(novelDirId('9'), '目标根里的旧书')
    await writeAppConfig({ workspaceRoot: null, novels: [], uiPreferences: {} })

    await migrateWorkspace(null, workspaceRoot)

    const config = await readAppConfig()
    expect(config.workspaceRoot).toBe(workspaceRoot)
    expect(config.novels).toEqual([])
  })

  it('删除小说不删文件 → 重启不复活 → 扫描才回到列表（用户报告的问题闭环）', async () => {
    await mkdir(workspaceRoot, { recursive: true })
    await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })
    // 走应用真实建书/删除通道，保证下面两步操作的是同一份 config.json
    const novel = await createNovel(workspaceRoot, { name: '仅移除列表的书' }, getAppConfigPath())
    await writeFile(join(novel.path, C().dirNames.mainText, '第一章.txt'), '正文仍在', 'utf-8')

    // 仅移除列表：目录与文件保留，配置记录摘除
    await deleteNovel(workspaceRoot, novel.id, false, getAppConfigPath())
    expect(await listNovels(workspaceRoot, getAppConfigPath())).toEqual([])

    // 重启（两次）：不复活
    await initWorkspace()
    await initWorkspace()
    expect((await readAppConfig()).novels).toEqual([])
    expect(await listNovels(workspaceRoot, getAppConfigPath())).toEqual([])

    // 用户显式扫描：重新登记，磁盘内容未动
    const adopted = await adoptUnregisteredNovels(workspaceRoot)
    expect(adopted.map(item => item.id)).toEqual([novel.id])
    expect(await readFile(join(novel.path, C().dirNames.mainText, '第一章.txt'), 'utf-8')).toBe('正文仍在')
    const listed = await listNovels(workspaceRoot, getAppConfigPath())
    expect(listed.map(item => item.name)).toEqual([novel.name])
    expect(listed[0].chapterCount).toBe(1)
  }, 60_000)

  it('目录内文件被清空（只剩目录结构）照样识别', async () => {
    const bare = await makeLegacyNovel(novelDirId('c'), '清空过的书', { withFiles: false })
    await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })

    const adopted = await adoptUnregisteredNovels(workspaceRoot)

    expect(adopted.map(item => item.id)).toEqual([basename(bare)])
    // 无 AGENTS.md → 展示名回退出厂占位名，不报错、不丢条目
    expect(adopted[0].name).toBe(C().app.untitledNovelName)
  })

  it('幂等：重复扫描不产生重复条目', async () => {
    const dirName = novelDirId('e')
    await makeLegacyNovel(dirName, '幂等书')
    await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })

    await adoptUnregisteredNovels(workspaceRoot)
    await adoptUnregisteredNovels(workspaceRoot)

    const config = await readAppConfig()
    expect(config.novels.filter(item => item.id === dirName)).toHaveLength(1)
  })

  it('无新增时不产生多余写盘（配置 mtime 不动）', async () => {
    await makeLegacyNovel(novelDirId('f'), '无新增的书')
    await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })
    await adoptUnregisteredNovels(workspaceRoot)
    // 固化一次 mtime 与内容，随后重复扫描
    const before = await stat(getAppConfigPath())
    const beforeRaw = await readFile(getAppConfigPath(), 'utf-8')
    await new Promise(resolve => setTimeout(resolve, 30))

    await adoptUnregisteredNovels(workspaceRoot)

    const after = await stat(getAppConfigPath())
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(await readFile(getAppConfigPath(), 'utf-8')).toBe(beforeRaw)
  })

  it('子目录名（书号）与小说名不一致：照原样登记，不改名不拒绝（同名书也各占一条）', async () => {
    // 两本目录名是随机书号、展示名同为「测试」：id 锚定目录、name 取自书内一级标题，
    // 二者不一致是常态（书号解耦：目录名终身随机 ID，name 可后改且允许重名）
    const dirA = await makeLegacyNovel(novelDirId('1'), '测试')
    const dirB = await makeLegacyNovel(novelDirId('2'), '测试')
    expect(basename(dirA)).not.toBe('测试')
    await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })

    await adoptUnregisteredNovels(workspaceRoot)

    const listed = await listNovels(workspaceRoot, getAppConfigPath())
    // 目录名一字未改，登记的是目录名本身
    expect(listed.map(item => item.id).sort()).toEqual([basename(dirA), basename(dirB)].sort())
    // 两本都进列表，重复展示名互不覆盖
    expect(listed.filter(item => item.name === '测试')).toHaveLength(2)
    expect(listed.every(item => item.path === join(workspaceRoot, item.id))).toBe(true)
  })

  it('已登记的书不会被扫描重复计数（注册表是唯一裁决）', async () => {
    await mkdir(workspaceRoot, { recursive: true })
    await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })
    const novel = await createNovel(workspaceRoot, { name: '注册表里的书' }, getAppConfigPath())
    await upsertNovelRecord(novel, getAppConfigPath())

    const adopted = await adoptUnregisteredNovels(workspaceRoot)

    expect(adopted).toEqual([])
    expect((await listNovels(workspaceRoot, getAppConfigPath())).map(item => item.id)).toEqual([novel.id])
  })
})