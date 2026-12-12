// 跨进程控制文件：原子投递、abort 优先、锁内单次消费、损坏与缺失降级
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { requestPipelineControl, takePipelineControl } from '../../../src/main/pipeline/control.js'
import { withExclusiveFileLock } from '../../../src/main/pipeline/start-lock.js'
import { runDir } from '../../../src/main/pipeline/records.js'

let cwd: string
const controlPath = (runId = 'r1'): string => join(runDir(cwd, runId), 'control.json')
const guardPath = (runId = 'r1'): string => `${controlPath(runId)}.guard`

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-pipeline-control-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('pipeline control', () => {
  it('投递后只消费一次：pause 带模式，第二次为空', () => {
    expect(requestPipelineControl(cwd, 'r1', 'pause', 'force')).toBe(true)
    expect(takePipelineControl(cwd, 'r1')).toMatchObject({ action: 'pause', mode: 'force' })
    expect(takePipelineControl(cwd, 'r1')).toBeNull()
  })

  it('abort 不带模式；不存在的运行返回 null', () => {
    expect(requestPipelineControl(cwd, 'r1', 'abort')).toBe(true)
    expect(takePipelineControl(cwd, 'r1')).toMatchObject({ action: 'abort' })
    expect(takePipelineControl(cwd, 'missing')).toBeNull()
  })

  it('并发 pause/abort 合并时 abort 始终优先', () => {
    expect(requestPipelineControl(cwd, 'r1', 'abort')).toBe(true)
    expect(requestPipelineControl(cwd, 'r1', 'pause', 'force')).toBe(true)
    expect(takePipelineControl(cwd, 'r1')?.action).toBe('abort')

    expect(requestPipelineControl(cwd, 'r1', 'pause', 'graceful')).toBe(true)
    expect(requestPipelineControl(cwd, 'r1', 'abort')).toBe(true)
    expect(requestPipelineControl(cwd, 'r1', 'pause', 'force')).toBe(true)
    expect(takePipelineControl(cwd, 'r1')?.action).toBe('abort')
  })

  it('已有 abort 时的新请求刷新时间戳，不会被下一轮当遗留意图丢弃', async () => {
    await mkdir(runDir(cwd, 'r1'), { recursive: true })
    const oldAt = '2026-01-01T00:00:00.000Z'
    await writeFile(controlPath(), JSON.stringify({ action: 'abort', at: oldAt }), 'utf-8')
    expect(requestPipelineControl(cwd, 'r1', 'pause', 'force')).toBe(true)
    const raw = JSON.parse(await readFile(controlPath(), 'utf-8')) as { action: string; at: string }
    expect(raw.action).toBe('abort')
    expect(Date.parse(raw.at)).toBeGreaterThan(Date.parse(oldAt))
  })

  it('后到的 abort 保留自己的时间戳，不被旧 pause 覆盖', () => {
    expect(requestPipelineControl(cwd, 'r1', 'pause')).toBe(true)
    expect(requestPipelineControl(cwd, 'r1', 'abort')).toBe(true)
    const control = takePipelineControl(cwd, 'r1')
    expect(control?.action).toBe('abort')
    expect(Number.isFinite(Date.parse(control!.at))).toBe(true)
  })

  it.each([
    ['{ not json', '损坏 JSON'],
    [JSON.stringify({ action: 'abort' }), '缺失 at'],
    [JSON.stringify({ action: 'pause', at: 'not-a-date' }), '非法 at'],
    [JSON.stringify({ action: 'abort', at: '0' }), '非 ISO at'],
    [JSON.stringify({ action: 'unknown', at: new Date().toISOString() }), '未知动作'],
    ['null', '空对象'],
  ])('损坏意图按无控制处理并删除：%s（%s）', async (raw) => {
    await mkdir(runDir(cwd, 'r1'), { recursive: true })
    await writeFile(controlPath(), raw, 'utf-8')
    expect(takePipelineControl(cwd, 'r1')).toBeNull()
    await expect(readFile(controlPath(), 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('消费与投递都在内核锁内，竞争进程不能插队或误删新意图', async () => {
    expect(requestPipelineControl(cwd, 'r1', 'pause')).toBe(true)
    const result = withExclusiveFileLock(guardPath(), () => ({
      taken: takePipelineControl(cwd, 'r1'),
      requested: requestPipelineControl(cwd, 'r1', 'abort'),
    }))
    expect(result.acquired).toBe(true)
    if (result.acquired) expect(result.value).toEqual({ taken: null, requested: false })
    expect(takePipelineControl(cwd, 'r1')?.action).toBe('pause')
  })

  it('控制路径不可写时投递返回 false（目录被文件占位）', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'pipeline-runs'), '占位', 'utf-8')
    expect(requestPipelineControl(cwd, 'r1', 'abort')).toBe(false)
  })

  it('控制文件是目录时读取/删除失败均降级为无控制', async () => {
    await mkdir(controlPath(), { recursive: true })
    expect(takePipelineControl(cwd, 'r1')).toBeNull()
  })
})
