import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import git from 'isomorphic-git'
import { C } from '../../../src/shared/app-config.js'
import type { RenameApplyRequest, RenameApplyResponse, RenameScanResponse } from '../../../src/shared/types/rename.js'
import type { RenameConfig } from '../../../src/shared/app-constants.js'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { getVersionRepository, releaseVersionRepository } from '../../../src/main/agent/version-repository.js'
import { evictStatusStoreCache, StatusStore } from '../../../src/main/fs/status-store.js'
import { evictWordCountCache } from '../../../src/main/fs/file-ops.js'
import { registerRenameIpc } from '../../../src/main/ipc/rename.js'
import { renameOperations } from '../../../src/main/fs/rename-ops.js'
import { rmWithRetry } from '../../helpers/cleanup'

const handlers = vi.hoisted(() => new Map<string, (event: unknown, data: unknown) => Promise<unknown>>())
vi.mock('electron', () => ({
  app: { getAppPath: () => process.cwd() },
  ipcMain: { handle: (channel: string, handler: (event: unknown, data: unknown) => Promise<unknown>) => handlers.set(channel, handler) },
}))

let root: string
let cwd: string
let other: string
const filePath = '正文/第一章.txt'
const sender = { id: 1, isDestroyed: () => false }
const otherSender = { id: 2, isDestroyed: () => false }
let authorized = true
const send = vi.fn()
let config: RenameConfig
/** 通知接收方可用性：false 时 getWebContents 返回 null（窗口已关），用于钉住通知失败回退文案 */
let receiverAvailable = true

async function scan(from = sender): Promise<Extract<RenameScanResponse, { success: true }>> {
  const result = await handlers.get(C().ipcChannels.RENAME_SCAN)!({ sender: from }, { oldName: '阿青' }) as RenameScanResponse
  if (!result.success) throw new Error(result.reason)
  return result
}
async function apply(data: RenameApplyRequest, from = sender): Promise<RenameApplyResponse> {
  return await handlers.get(C().ipcChannels.RENAME_APPLY)!({ sender: from }, data) as RenameApplyResponse
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-rename-'))
  cwd = join(root, '小说甲')
  other = join(root, '小说乙')
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(other, '正文'), { recursive: true })
  await writeFile(join(cwd, filePath), '阿青遇见阿青\r\n阿青归来。', 'utf8')
  await writeFile(join(other, filePath), '阿青的另一部小说', 'utf8')
  config = structuredClone(C().rename)
  authorized = true
  receiverAvailable = true
  send.mockClear()
  handlers.clear()
  registerRenameIpc({
    getNovelCwdByEvent: (event: { sender: typeof sender }) => authorized ? event.sender === sender ? cwd : event.sender === otherSender ? other : null : null,
    getNovelIdByWebContents: (webContents: typeof sender) => authorized ? webContents === sender ? '小说甲' : webContents === otherSender ? '小说乙' : null : null,
    getWebContents: () => receiverAvailable ? { send, isDestroyed: () => false } : null,
  } as unknown as WindowManager)
})

afterEach(async () => {
  vi.restoreAllMocks()
  C().rename = config
  for (const [path, id] of [[cwd, '小说甲'], [other, '小说乙']]) {
    releaseVersionRepository(await realpath(path), id)
    evictStatusStoreCache(path)
    evictWordCountCache(path)
  }
  await rmWithRetry(root)
})

describe('改名确认的真实文件安全闭环', () => {
  it('同一行每个命中可独立排除，字面美元符号只写一次并保留可回滚版本', async () => {
    const preview = await scan()
    const repeated = await scan()
    expect(preview.hits.map(hit => hit.id)).toEqual(repeated.hits.map(hit => hit.id))
    expect(preview.hits.map(hit => [hit.line, hit.column])).toEqual([[1, 1], [1, 5], [2, 1]])
    const replacement = "$&$$$`$'"
    const result = await apply({ scanId: preview.scanId, newName: replacement, confirmed: true, excludedHitIds: [preview.hits[1].id] })
    expect(result).toMatchObject({ success: true, count: 1, replacements: 2, results: [{ status: 'written', replacements: 2 }] })
    const next = `${replacement}遇见阿青\r\n${replacement}归来。`
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe(next)
    const repository = getVersionRepository(await realpath(cwd), '小说甲')
    const versions = (await repository.listVersions({ filePath })).items
    expect(versions).toHaveLength(1)
    expect(await repository.getVersionDiff(versions[0].versionId)).toMatchObject({ beforeContent: '阿青遇见阿青\r\n阿青归来。', afterContent: next })
    expect(send).toHaveBeenCalledWith(C().ipcChannels.AGENT_FILE_CHANGE, expect.objectContaining({ filePath, versionId: versions[0].versionId }))
    expect(await apply({ scanId: preview.scanId, newName: '重放', confirmed: true })).toMatchObject({ success: false })
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe(next)
    expect((await repository.rollbackVersion(versions[0].versionId)).success).toBe(true)
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('阿青遇见阿青\r\n阿青归来。')
  })

  it('未确认、伪造选择、跨小说和无授权窗口均不能消费或修改扫描结果', async () => {
    const preview = await scan()
    const input = { scanId: preview.scanId, newName: '阿红', confirmed: true }
    expect(await apply({ ...input, confirmed: false })).toMatchObject({ success: false })
    expect(await apply({ ...input, excludedHitIds: ['../../外部.txt:1'] })).toMatchObject({ success: false })
    expect(await apply(input, otherSender)).toMatchObject({ success: false })
    authorized = false
    expect(await apply(input)).toMatchObject({ success: false })
    authorized = true
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('阿青遇见阿青\r\n阿青归来。')
    expect(await readFile(join(other, filePath), 'utf8')).toBe('阿青的另一部小说')
    expect(await apply(input)).toMatchObject({ success: true, count: 1 })
  })

  it('过期和真实截断快照拒绝写入，恰好达到命中上限不误判截断', async () => {
    const expired = await scan()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAt)
    expect(await apply({ scanId: expired.scanId, newName: '阿红', confirmed: true })).toMatchObject({ success: false })
    clock.mockRestore()
    C().rename.maxHits = 2
    const truncated = await scan()
    expect(truncated.truncated).toBe(true)
    expect(await apply({ scanId: truncated.scanId, newName: '阿红', confirmed: true })).toMatchObject({ success: false })
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('阿青遇见阿青\r\n阿青归来。')
    C().rename.maxHits = 3
    expect((await scan()).truncated).toBe(false)
  })

  it('确认后新增锁定和文件漂移分别报告，其他获准文件仍独立写入', async () => {
    const driftPath = '正文/第二章.txt'
    const writablePath = '正文/第三章.txt'
    await writeFile(join(cwd, driftPath), '阿青原稿')
    await writeFile(join(cwd, writablePath), '阿青新稿')
    const preview = await scan()
    const store = await StatusStore.load(cwd)
    store.setStatus(filePath, 'file', 'locked')
    await store.save(cwd)
    await writeFile(join(cwd, driftPath), '作者改好的阿青稿')
    const result = await apply({ scanId: preview.scanId, newName: '阿红', confirmed: true })
    expect(result).toMatchObject({ success: true, count: 1, replacements: 1 })
    if (!result.success) throw new Error(result.reason)
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ filePath, status: 'skipped', reason: C().rename.messages.locked }),
      expect.objectContaining({ filePath: driftPath, status: 'skipped', reason: C().rename.messages.drifted }),
    ]))
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('阿青遇见阿青\r\n阿青归来。')
    expect(await readFile(join(cwd, driftPath), 'utf8')).toBe('作者改好的阿青稿')
    expect(await readFile(join(cwd, writablePath), 'utf8')).toBe('阿红新稿')
  })

  it('目录链接从扫描排除，扫描后将正文换成外部目录链接也不会修改外部文件', async () => {
    await symlink(other, join(cwd, '外部链接'), 'junction')
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'secret.txt'), '阿青内部配置')
    await writeFile(join(cwd, '图片.png'), '阿青非文本')
    const preview = await scan()
    expect(new Set(preview.hits.map(hit => hit.filePath))).toEqual(new Set([filePath]))
    await rename(join(cwd, '正文'), join(cwd, '正文原件'))
    await symlink(join(other, '正文'), join(cwd, '正文'), 'junction')
    const result = await apply({ scanId: preview.scanId, newName: '阿红', confirmed: true })
    expect(result).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped' }] })
    expect(await readFile(join(other, filePath), 'utf8')).toBe('阿青的另一部小说')
    expect(await readFile(join(cwd, '正文原件/第一章.txt'), 'utf8')).toBe('阿青遇见阿青\r\n阿青归来。')
    expect(await readFile(join(cwd, '.inkmind/secret.txt'), 'utf8')).toBe('阿青内部配置')
  })

  it('写入队列前发生漂移由版本 CAS 阻止，不覆盖新稿且不伪造版本', async () => {
    const preview = await scan()
    const repository = getVersionRepository(await realpath(cwd), '小说甲')
    const original = repository.write.bind(repository)
    vi.spyOn(repository, 'write').mockImplementationOnce(async input => {
      await writeFile(join(cwd, filePath), '并发作者的阿青稿')
      return original(input)
    })
    expect(await apply({ scanId: preview.scanId, newName: '阿红', confirmed: true })).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.drifted }] })
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('并发作者的阿青稿')
    expect((await repository.listVersions()).items).toEqual([])
  })

  it('历史提交失败如实报告已写入且消费快照，不能误报未写或重复执行', async () => {
    const preview = await scan()
    const repository = getVersionRepository(await realpath(cwd), '小说甲')
    await repository.initialize()
    vi.spyOn(git, 'commit').mockRejectedValueOnce(new Error('模拟历史提交不可写'))
    const input = { scanId: preview.scanId, newName: '阿红', confirmed: true }
    expect(await apply(input)).toMatchObject({ success: true, count: 1, replacements: 3, results: [{ status: 'writtenWithoutHistory' }] })
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('阿红遇见阿红\r\n阿红归来。')
    expect(await apply(input)).toMatchObject({ success: false })
  })

  it('扫描内部异常：如实回报 Error.message（不误报未授权）', async () => {
    vi.spyOn(renameOperations, 'scan').mockRejectedValueOnce(new Error('扫描器崩了'))
    const result = await handlers.get(C().ipcChannels.RENAME_SCAN)!({ sender }, { oldName: '阿青' }) as RenameScanResponse
    expect(result).toEqual({ success: false, reason: '扫描器崩了' })
  })

  it('确认内部异常：如实回报 Error.message；非 Error 抛出值退化为通用失败文案', async () => {
    vi.spyOn(renameOperations, 'apply').mockRejectedValueOnce(new Error('写入器崩了'))
    expect(await apply({ scanId: 'any', newName: '阿红', confirmed: true })).toEqual({ success: false, reason: '写入器崩了' })
    vi.spyOn(renameOperations, 'apply').mockRejectedValueOnce('磁盘炸了')
    expect(await apply({ scanId: 'any', newName: '阿红', confirmed: true })).toEqual({ success: false, reason: C().rename.messages.genericFailure })
  })

  it('通知接收方不可用：写入仍完成，结果标注通知失败原因', async () => {
    const preview = await scan()
    receiverAvailable = false
    const result = await apply({ scanId: preview.scanId, newName: '阿红', confirmed: true })
    expect(result).toMatchObject({ success: true, count: 1 })
    if (!result.success) throw new Error(result.reason)
    expect(result.results[0]).toMatchObject({ status: 'written', reason: C().rename.messages.notificationFailed })
    expect(send).not.toHaveBeenCalled()
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('阿红遇见阿红\r\n阿红归来。')
  })
})
