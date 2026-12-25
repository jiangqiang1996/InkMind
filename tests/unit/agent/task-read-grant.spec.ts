import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import {
  clearTaskReadAuthorizationForNovel,
  clearTaskReadGrantState,
  consumeSelectionTicket,
  createMountedSelectionGrant,
  createTaskReadGrant,
  isContextPathApproved,
  issueContextSelectionTicket,
  issueNativeSelectionTicket,
  revokeTaskReadGrant,
} from '../../../src/main/agent/task-read-grant.js'
import { C } from '@shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const SENDER_ID = 71
const NOVEL_ID = 'novel-grant-test'

/** 授权面展示路径取 realpath 规范形态 + POSIX 分隔符（Windows 短名/长名差异据此归一） */
async function posixReal(path: string): Promise<string> {
  return (await realpath(path)).split(sep).join('/')
}

describe('TaskReadGrant 临时读取授权', () => {
  let root: string
  let workspace: string
  let external: string

  beforeEach(async () => {
    clearTaskReadGrantState()
    root = await mkdtemp(join(tmpdir(), 'inkmind-task-grant-'))
    workspace = join(root, 'workspace')
    external = join(root, 'external')
    await mkdir(join(workspace, '设计'), { recursive: true })
    await mkdir(external, { recursive: true })
    await writeFile(join(workspace, '设计', '矩阵外.md'), '工作空间矩阵外内容', 'utf8')
    await writeFile(join(external, '选中.txt'), '外部选中内容', 'utf8')
    await writeFile(join(external, '兄弟.txt'), '外部兄弟内容', 'utf8')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    clearTaskReadGrantState()
    await rmWithRetry(root)
  })

  it.runIf(process.platform === 'darwin')('接受 /tmp 系统入口，仍拒绝入口下的用户链接', async () => {
    const temp = await mkdtemp('/tmp/inkmind-alias-')
    try {
      const file = join(temp, '原稿.txt')
      await writeFile(file, '原稿内容')
      const input = { novelId: NOVEL_ID, senderId: SENDER_ID, cwd: workspace, files: [file] }
      const id = await issueNativeSelectionTicket(input)
      const grant = createTaskReadGrant('task-alias', consumeSelectionTicket(id, SENDER_ID, NOVEL_ID))
      const target = await grant.resolvePath(workspace, file)
      await expect(grant.readFileContent(target!)).resolves.toBe('原稿内容')
      const alias = join(temp, '链接.txt')
      await symlink(file, alias)
      await expect(grant.resolvePath(workspace, alias)).rejects.toThrow('符号链接')
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('工作空间矩阵外文件通过 context ticket 进入本轮 grant', async () => {
    const selectionId = await issueContextSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: ['设计/矩阵外.md'],
    })
    const selection = consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID)
    const grant = createTaskReadGrant('task-workspace', selection)
    const target = await grant.resolvePath(workspace, '设计/矩阵外.md')
    expect(target?.kind).toBe('file')
    await expect(grant.readFileContent(target!)).resolves.toBe('工作空间矩阵外内容')
    expect(await grant.readSelectedFiles()).toEqual([{ path: '设计/矩阵外.md', content: '工作空间矩阵外内容' }])
    revokeTaskReadGrant('task-workspace')
    await expect(grant.resolvePath(workspace, '设计/矩阵外.md')).resolves.toBeNull()
  })

  it('外部文件 ticket 绑定 sender/小说且只能消费一次', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
    })
    expect(() => consumeSelectionTicket(selectionId, SENDER_ID + 1, NOVEL_ID)).toThrow('不属于当前窗口')
    const selection = consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID)
    expect(() => consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID)).toThrow('无效或已过期')
    const grant = createTaskReadGrant('task-external', selection)
    await expect(grant.resolvePath(workspace, join(external, '选中.txt'))).resolves.toMatchObject({ kind: 'file' })
    await expect(grant.resolvePath(workspace, join(external, '兄弟.txt'))).resolves.toBeNull()
  })

  it('selection ticket 短时有效，过期后拒绝消费', async () => {
    const now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now)
    const selectionId = await issueContextSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: ['设计/矩阵外.md'],
    })
    nowSpy.mockReturnValue(now + 31_000)
    expect(() => consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID)).toThrow('无效或已过期')
    nowSpy.mockRestore()
  })

  it('外部目录挂载：目录与祖先按挂载时刻的实况列条目，子树内文件按需放行', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-directory', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const rootTarget = await grant.resolvePath(workspace, external)
    expect(rootTarget?.kind).toBe('directory')
    // 目录本身已授权，条目按挂载时刻的实况枚举（含未逐个选中的兄弟文件）
    await expect(grant.listDirectory(rootTarget!)).resolves.toBe(
      ['选中.txt', '兄弟.txt'].sort((a, b) => a.localeCompare(b, 'zh-CN')).join('\n'),
    )
    const parentTarget = await grant.resolvePath(workspace, root)
    expect(parentTarget?.kind).toBe('directory')
    await expect(grant.listDirectory(parentTarget!)).resolves.toBe('external/')
    // 子树内未逐个选中的文件也可按需读取（授权边界是目录，子项不持身份快照）
    const siblingTarget = await grant.resolvePath(workspace, join(external, '兄弟.txt'))
    expect(siblingTarget?.kind).toBe('file')
    await expect(grant.readFileContent(siblingTarget!)).resolves.toBe('外部兄弟内容')
  })

  it('目录授权不外溢：目录之外与挂载根之外的路径仍拒绝', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-directory-scope', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    await expect(grant.resolvePath(workspace, join(root, '未挂目录.txt'))).resolves.toBeNull()
    await expect(grant.resolvePath(workspace, join(external, '兄弟.txt'))).resolves.toMatchObject({ kind: 'file' })
  })

  it('挂载目录内新增文件不使根身份失效（目录身份不随子项增删漂移）', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-directory-grow', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const sibling = await grant.resolvePath(workspace, join(external, '兄弟.txt'))
    await expect(grant.readFileContent(sibling!)).resolves.toBe('外部兄弟内容')
    // 目录内新增文件会改变目录 mtime/size：根身份若把它们算进去，整棵授权会在此失效
    await writeFile(join(external, '后加.txt'), '后加内容', 'utf8')
    const added = await grant.resolvePath(workspace, join(external, '后加.txt'))
    await expect(grant.readFileContent(added!)).resolves.toBe('后加内容')
    // 根清单是挂载时刻的快照（设计如此）：这里只验证根身份复核不再因目录 mtime 漂移而失败
    const rootTarget = await grant.resolvePath(workspace, external)
    await expect(grant.listDirectory(rootTarget!)).resolves.toBe(['选中.txt', '兄弟.txt'].sort((a, b) => a.localeCompare(b, 'zh-CN')).join('\n'))
  })

  it('挂载目录被替换后：子树读取与清单一并失效（根身份复核）', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-directory-swap', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const moved = join(root, 'external-moved')
    await rename(external, moved)
    await mkdir(external, { recursive: true })
    await writeFile(join(external, '新文件.txt'), '替换后的内容', 'utf8')
    const target = await grant.resolvePath(workspace, join(external, '新文件.txt'))
    await expect(grant.readFileContent(target!)).rejects.toThrow('授权目录身份已变化')
    const rootTarget = await grant.resolvePath(workspace, external)
    await expect(grant.listDirectory(rootTarget!)).rejects.toThrow('授权目录身份已变化')
  })

  it('挂载目录的子目录：按读取时实况列条目，链接分量条目不列出', async () => {
    await mkdir(join(external, '子目录'), { recursive: true })
    await writeFile(join(external, '子目录', '深.txt'), '深内容', 'utf8')
    // 子目录内的链接条目（junction）不进清单：授权只覆盖根内真实子项
    try {
      await symlink(external, join(external, '子目录', '内链'), 'junction')
    } catch {
      return // 无 junction 权限的环境跳过链接分支
    }
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-subdir', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const subTarget = await grant.resolvePath(workspace, join(external, '子目录'))
    expect(subTarget?.kind).toBe('directory')
    await expect(grant.listDirectory(subTarget!)).resolves.toBe('深.txt')
  })

  it('挂载根的一级快照：链接条目不进快照（目录里一个坏条目不该让整次挂载失败）', async () => {
    // 独立目录：beforeEach 建好的 external 里已有两条常规文件，这里另起一个只放链接的目录
    const linkDir = join(root, 'link-dir')
    await mkdir(linkDir, { recursive: true })
    await writeFile(join(linkDir, '常规.txt'), '常规内容', 'utf8')
    try {
      await symlink(join(linkDir, '常规.txt'), join(linkDir, '内链'), 'file')
    } catch {
      return // 无创建链接权限的环境跳过链接分支
    }
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [linkDir],
    })
    const grant = createTaskReadGrant('task-root-link', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const target = await grant.resolvePath(workspace, linkDir)
    await expect(grant.listDirectory(target!)).resolves.toBe('常规.txt')
  })

  it('挂载根被换成非目录形态：目录读取按「授权目录已被替换」拒绝', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-dir-file', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    await rm(external, { recursive: true, force: true })
    await writeFile(external, '不再是目录', 'utf8')
    const rootTarget = await grant.resolvePath(workspace, external)
    await expect(grant.listDirectory(rootTarget!)).rejects.toThrow('授权目录已被替换')
  })

  it('防御臂：条目既不在快照内也不是目录子项时，读取与清单一律拒绝', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
    })
    const grant = createTaskReadGrant('task-forged', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const real = await grant.resolvePath(workspace, join(external, '选中.txt'))
    expect(real).toBeTruthy()
    // 伪造条目：形态合法但不在本任务快照内（resolvePath 是唯一入口，白盒直构覆盖该防御臂）
    const forgedEntry = { kind: 'file' as const, realPath: real!.realPath, identity: { key: 'forged' }, size: 8 }
    await expect(grant.readFileContent({ ...real!, entry: forgedEntry })).rejects.toThrow('授权文件读取失败')
    await expect(grant.readFileContent({ ...real!, realPath: external })).rejects.toThrow('授权文件读取失败')
    const forgedDir = { absPath: external, kind: 'directory' as const, realPath: external, normalizedRel: '..', entry: forgedEntry }
    await expect(grant.listDirectory(forgedDir)).rejects.toThrow('授权目录不属于当前任务')
  })

  it('挂载目录的一级条目快照上限：超出上限的条目不进快照', async () => {
    const manyDir = join(root, 'many')
    await mkdir(manyDir, { recursive: true })
    await writeFile(join(manyDir, '选中.txt'), '选中', 'utf8')
    for (let i = 0; i < C().limits.externalMountMaxDirEntries + 5; i++) {
      await writeFile(join(manyDir, `填充${i}.txt`), '填充', 'utf8')
    }
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(manyDir, '选中.txt')],
      directoryRoots: [manyDir],
    })
    const grant = createTaskReadGrant('task-directory-cap', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const target = await grant.resolvePath(workspace, manyDir)
    const names = (await grant.listDirectory(target!)).split('\n')
    // 逐个选中的文件恒在（按已选文件推导名字，不受枚举上限影响）；实读枚举的部分被上限截断
    expect(names).toContain('选中.txt')
    expect(names).toHaveLength(C().limits.externalMountMaxDirEntries)
  })

  it('窗口关闭清理未消费 ticket 并撤销 grant', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
    })
    const grant = createTaskReadGrant('task-window-close', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const pendingId = await issueContextSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: ['设计/矩阵外.md'],
    })
    clearTaskReadAuthorizationForNovel(NOVEL_ID)
    expect(grant.isActive()).toBe(false)
    expect(() => consumeSelectionTicket(pendingId, SENDER_ID, NOVEL_ID)).toThrow('无效或已过期')
  })

  it('选择确认后外部文件身份变化，context ticket 拒绝旧快照', async () => {
    await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
    })
    await writeFile(join(external, '选中.txt'), '确认后被替换', 'utf8')
    await expect(issueContextSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
    })).rejects.toThrow('身份已变化')
  })

  it('文件替换后读取 fail-closed', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
    })
    const grant = createTaskReadGrant('task-replace', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const replacement = join(external, '替换.txt')
    await rename(join(external, '选中.txt'), replacement)
    await writeFile(join(external, '选中.txt'), '替换后的内容', 'utf8')
    const target = await grant.resolvePath(workspace, join(external, '选中.txt'))
    await expect(grant.readFileContent(target!)).rejects.toThrow('身份')
  })

  it('符号链接选择被拒绝', async () => {
    const link = join(external, 'link.txt')
    try {
      await symlink(join(external, '选中.txt'), link, 'file')
    } catch {
      return
    }
    await expect(issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [link],
    })).rejects.toThrow('符号链接')
  })

  it('相对路径含 NTFS 备用数据流冒号：按「选择路径不得包含 NTFS 备用数据流」拒绝', async () => {
    // 冒号段会被 Windows 解释为宿主文件的隐藏数据流，绕开文件级审阅/锁定
    await expect(issueContextSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: ['设计/矩阵外.md:zone'],
    })).rejects.toThrow('选择路径不得包含 NTFS 备用数据流')
  })

  it.runIf(process.platform === 'win32')('绝对路径含 NTFS 备用数据流：守卫不因路径绝对而失效', async () => {
    // win32 绝对路径此前整条跳过冒号判定（`C:\目录\a.txt:stream` 可成票）；跳过盘符/UNC 前缀后其余段照查
    await expect(issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt') + ':zone'],
    })).rejects.toThrow('选择路径不得包含 NTFS 备用数据流')
  })

  it('native 选择含已不存在的文件：跳过该条目，其余照常成票（不整单失败）', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '不存在.txt'), join(external, '选中.txt')],
    })
    const grant = createTaskReadGrant('task-missing', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    // 缺失项不入授权面，存在的文件仍可读
    await expect(grant.resolvePath(workspace, join(external, '不存在.txt'))).resolves.toBeNull()
    await expect(grant.readSelectedFiles()).resolves.toEqual([
      { path: await posixReal(join(external, '选中.txt')), content: '外部选中内容' },
    ])
  })

  it('文件超出单文件大小上限：context 直接拒绝，native 跳过该条目继续成票', async () => {
    const oversized = join(external, '超大.bin')
    await writeFile(oversized, 'x'.repeat(C().limits.externalPickMaxFileSize + 1), 'utf8')
    try {
      // context 模式：静默截断会让模型拿到半截文件，直接拒绝
      await expect(issueContextSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [oversized],
      })).rejects.toThrow('选择文件超过大小上限')
      // native 模式：选择面板本就允许用户自行取舍，超限项不入授权面
      const selectionId = await issueNativeSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [oversized, join(external, '选中.txt')],
      })
      const grant = createTaskReadGrant('task-oversize', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
      await expect(grant.resolvePath(workspace, oversized)).resolves.toBeNull()
      await expect(grant.readSelectedFiles()).resolves.toEqual([
        { path: await posixReal(join(external, '选中.txt')), content: '外部选中内容' },
      ])
    } finally {
      await rm(oversized, { force: true })
    }
  })

  it('挂载目录内子项超单文件上限：读取前拒绝（挂载后出现的大文件不整读进内存）', async () => {
    const bigDir = join(root, 'big-dir')
    await mkdir(bigDir, { recursive: true })
    const huge = join(bigDir, '巨大日志.txt')
    await writeFile(huge, '', 'utf8')
    // 稀疏文件：只占位不实际写满，覆盖 size 闸门判定
    await truncate(huge, C().limits.externalPickMaxFileSize + 1)
    try {
      const selectionId = await issueNativeSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [],
        directoryRoots: [bigDir],
      })
      const grant = createTaskReadGrant('task-descendant-oversize', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
      const target = await grant.resolvePath(workspace, huge)
      expect(target?.kind).toBe('file')
      await expect(grant.readFileContent(target!)).rejects.toThrow('授权文件超过大小上限')
    } finally {
      await rm(bigDir, { recursive: true, force: true })
    }
  })

  it('外部文件的展示路径回退为绝对路径（无法表达为工作空间相对路径）', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
    })
    const grant = createTaskReadGrant('task-abs', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    // 外部文件无法表达为工作空间相对路径：展示口径回退绝对路径（POSIX 分隔符 + realpath 规范形态）
    await expect(grant.readSelectedFiles()).resolves.toEqual([
      { path: await posixReal(join(external, '选中.txt')), content: '外部选中内容' },
    ])
  })

  it('目录清单按 zh-CN 排序：多子项时排序回调生效', async () => {
    const extA = join(root, '外部甲')
    await mkdir(extA, { recursive: true })
    // 同一目录内两个子项：目录清单的排序回调才会被调用
    await writeFile(join(extA, '乙文件.txt'), '乙', 'utf8')
    await writeFile(join(extA, '甲文件.txt'), '甲', 'utf8')
    try {
      const selectionId = await issueNativeSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [join(extA, '甲文件.txt'), join(extA, '乙文件.txt')],
        directoryRoots: [extA],
      })
      const grant = createTaskReadGrant('task-sort', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
      const dirTarget = await grant.resolvePath(workspace, extA)
      expect(dirTarget?.kind).toBe('directory')
      // 目录清单按 zh-CN 排序：甲文件 在 乙文件 之前
      const names = (await grant.listDirectory(dirTarget!)).split('\n')
      expect(names).toEqual(['乙文件.txt', '甲文件.txt'].sort((a, b) => a.localeCompare(b, 'zh-CN')))
    } finally {
      await rm(extA, { recursive: true, force: true })
    }
  })

  it('祖先清单按 zh-CN 排序：同层多子目录时排序回调生效', async () => {
    const extA = join(root, '外部甲')
    const extB = join(root, '外部乙')
    await mkdir(extA, { recursive: true })
    await mkdir(extB, { recursive: true })
    await writeFile(join(extA, '甲.txt'), '甲', 'utf8')
    await writeFile(join(extB, '乙.txt'), '乙', 'utf8')
    try {
      const selectionId = await issueNativeSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [join(extA, '甲.txt'), join(extB, '乙.txt')],
        directoryRoots: [extA, extB],
      })
      const grant = createTaskReadGrant('task-ancestor-sort', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
      const rootTarget = await grant.resolvePath(workspace, root)
      expect(rootTarget?.kind).toBe('directory')
      const names = (await grant.listDirectory(rootTarget!)).split('\n')
      expect(names).toContain('外部甲/')
      expect(names).toContain('外部乙/')
      expect(names.indexOf('外部甲/')).toBeLessThan(names.indexOf('外部乙/'))
    } finally {
      await rm(extA, { recursive: true, force: true })
      await rm(extB, { recursive: true, force: true })
    }
  })

  it('context 选择未确认的外部目录：按「外部目录尚未由本窗口选择确认」拒绝', async () => {
    await expect(issueContextSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [external],
    })).rejects.toThrow('外部目录尚未由本窗口选择确认或身份已变化')
  })

  it('context 选择已确认目录的子目录：继承到祖先目录身份，但身份不匹配仍拒绝', async () => {
    const nested = join(external, '子目录')
    await mkdir(nested, { recursive: true })
    try {
      await issueNativeSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [join(external, '选中.txt')],
        directoryRoots: [external],
      })
      // 子目录落在已确认目录内（含容性命中），但它自身的身份不等于父目录身份 → 仍拒绝
      await expect(issueContextSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [],
        directoryRoots: [nested],
      })).rejects.toThrow('外部目录尚未由本窗口选择确认或身份已变化')
    } finally {
      await rm(nested, { recursive: true, force: true })
    }
  })

  it('context 选择已确认过的同一外部目录：身份逐字匹配即放行', async () => {
    await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
      directoryRoots: [external],
    })
    await expect(issueContextSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [external],
    })).resolves.toEqual(expect.any(String))
  })

  it('context 选择同窗口已确认之外的外部兄弟目录：按未确认拒绝（不跨目录继承）', async () => {
    const sibling = join(root, '兄弟目录')
    await mkdir(sibling, { recursive: true })
    try {
      await issueNativeSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [join(external, '选中.txt')],
        directoryRoots: [external],
      })
      await expect(issueContextSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: workspace,
        files: [],
        directoryRoots: [sibling],
      })).rejects.toThrow('外部目录尚未由本窗口选择确认或身份已变化')
    } finally {
      await rm(sibling, { recursive: true, force: true })
    }
  })

  it('resolvePath：路径不存在按 null 处理，路径含链接等真实 IO 故障原样上抛', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-io', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    // 目标不存在 → 授权面无此条目，按 null 处理
    await expect(grant.resolvePath(workspace, join(external, '不存在.txt'))).resolves.toBeNull()
    // 已确认目录下的链接条目：拒绝而非伪装成「不存在」
    // （链接指向真实目录且叶子文件存在，路径可解析——此时抛错不得被误判为 ENOENT）
    const realDir = join(external, '真实目录')
    const junction = join(external, '内链')
    await mkdir(realDir, { recursive: true })
    await writeFile(join(realDir, '文件.txt'), '真实内容', 'utf8')
    try {
      await symlink(realDir, junction, 'junction')
    } catch {
      await rm(realDir, { recursive: true, force: true })
      return
    }
    try {
      await expect(grant.resolvePath(workspace, join(junction, '文件.txt'))).rejects.toThrow('符号链接或 junction')
    } finally {
      await rm(junction, { force: true })
      await rm(realDir, { recursive: true, force: true })
    }
  })

  it('readSelectedFiles：单份挂载文件在注入前被替换时跳过该份，不让整轮上下文装配失败', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
    })
    // 票据签发后文件被改写：身份快照失配
    await writeFile(join(external, '选中.txt'), '注入前被替换', 'utf8')
    const grant = createTaskReadGrant('task-inject-skip', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    await expect(grant.readSelectedFiles()).resolves.toEqual([])
  })

  it('readSelectedDirectories：只给挂载目录的展示路径，不含目录内文件', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-dir-inject', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    await expect(grant.readSelectedDirectories()).resolves.toEqual([await posixReal(external)])
    grant.revoke('test')
    await expect(grant.readSelectedDirectories()).rejects.toThrow('临时读取授权已结束')
  })

  it('context 分档前的审批预检（零触盘）：原生选择登记的文件与目录内路径放行，未确认路径拒绝', async () => {
    await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
      directoryRoots: [external],
    })
    // 逐字命中原生选择登记的原始文件路径
    expect(isContextPathApproved(SENDER_ID, NOVEL_ID, join(external, '选中.txt'))).toBe(true)
    // 落在本窗口已确认目录内（尚未逐个登记的子项）同样算已审批
    expect(isContextPathApproved(SENDER_ID, NOVEL_ID, join(external, '兄弟.txt'))).toBe(true)
    // 已确认目录之外：预检拦下，stat 不会沦为未审批路径的存在性探测通道
    expect(isContextPathApproved(SENDER_ID, NOVEL_ID, join(root, '未确认.txt'))).toBe(false)
    // 审批按 sender + 小说分域：别的窗口/别的书域查不到本窗口的登记
    expect(isContextPathApproved(SENDER_ID + 1, NOVEL_ID, join(external, '选中.txt'))).toBe(false)
    expect(isContextPathApproved(SENDER_ID, `${NOVEL_ID}-别的书`, join(external, '选中.txt'))).toBe(false)
  })

  it('关窗清理授权后审批预检一并失效（原生登记不跨窗口存活）', async () => {
    await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
      directoryRoots: [external],
    })
    expect(isContextPathApproved(SENDER_ID, NOVEL_ID, join(external, '选中.txt'))).toBe(true)
    clearTaskReadAuthorizationForNovel(NOVEL_ID)
    expect(isContextPathApproved(SENDER_ID, NOVEL_ID, join(external, '选中.txt'))).toBe(false)
  })
})

describe('createMountedSelectionGrant（列表窗全局助手挂载授权）', () => {
  let root: string
  let workspace: string
  let external: string

  beforeEach(async () => {
    clearTaskReadGrantState()
    root = await mkdtemp(join(tmpdir(), 'inkmind-mounted-grant-'))
    workspace = join(root, 'workspace')
    external = join(root, 'external')
    await mkdir(workspace, { recursive: true })
    await mkdir(join(external, '子目录'), { recursive: true })
    await writeFile(join(external, '参考.md'), '外部参考内容', 'utf8')
    await writeFile(join(external, '子目录', '深.md'), '深目录内容', 'utf8')
  })

  afterEach(async () => {
    clearTaskReadGrantState()
    await rmWithRetry(root)
  })

  it('外部挂载路径按实盘形态分档：文件入内容注入、目录入清单，子树可按需读取', async () => {
    const grant = await createMountedSelectionGrant(
      'task-global',
      'global',
      workspace,
      [join(external, '参考.md'), external],
    )
    expect(grant).toBeDefined()
    await expect(grant!.readSelectedFiles()).resolves.toEqual([
      { path: await posixReal(join(external, '参考.md')), content: '外部参考内容' },
    ])
    await expect(grant!.readSelectedDirectories()).resolves.toEqual([await posixReal(external)])
    const dirTarget = await grant!.resolvePath(workspace, external)
    expect(dirTarget?.kind).toBe('directory')
    expect((await grant!.listDirectory(dirTarget!)).split('\n').sort((a, b) => a.localeCompare(b, 'zh-CN'))).toEqual(['参考.md', '子目录/'])
    const deep = await grant!.resolvePath(workspace, join(external, '子目录', '深.md'))
    await expect(grant!.readFileContent(deep!)).resolves.toBe('深目录内容')
  })

  it('挂载路径全部失效（消失/含链接）时不授予任何授权', async () => {
    await expect(createMountedSelectionGrant(
      'task-global-empty',
      'global',
      workspace,
      [join(external, '已消失.md')],
    )).resolves.toBeUndefined()
  })
})
