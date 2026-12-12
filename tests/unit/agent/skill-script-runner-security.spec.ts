/**
 * 技能脚本执行边界回归：清单声明、realpath 包边界、cwd 参数路径与普通标量透传。
 * 这些用例直接走生产 runSkillScript；fork 注入只替代子进程，便于断言 spawn 前校验。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runSkillScript, SkillScriptBoundaryError, type ScriptChildLike, type ScriptFork } from '../../../src/main/agent/skill-script-runner.js'
import { rmWithRetry } from '../../helpers/cleanup'

interface Fixture {
  root: string
  cwd: string
  skillDir: string
  scriptPath: string
}

function fakeChild(): ScriptChildLike {
  const child = new EventEmitter() as unknown as ScriptChildLike & { stdout: EventEmitter; stderr: EventEmitter }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => true
  return child
}

function finish(child: ScriptChildLike): void {
  const emitter = child as unknown as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }
  emitter.emit('exit', 0)
  emitter.stdout.emit('end')
  emitter.stderr.emit('end')
}

let fixture: Fixture

async function createFixture(manifest: Record<string, unknown>): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'inkmind-skill-boundary-'))
  const cwd = join(root, 'workspace')
  const skillDir = join(cwd, '.inkmind', 'skills', 'demo')
  const scriptPath = join(skillDir, 'scripts', 'run.mjs')
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(skillDir, 'scripts'), { recursive: true })
  await writeFile(join(cwd, '正文', '第一章.txt'), '正文', 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), '测试技能', 'utf-8')
  await writeFile(scriptPath, 'console.log("ok")', 'utf-8')
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify(manifest), 'utf-8')
  return { root, cwd, skillDir, scriptPath }
}

function runWithCapture(path: string, args: string[], cwd: string, captured: string[][]): Promise<unknown> {
  const child = fakeChild()
  const fork: ScriptFork = (_modulePath, forwarded) => {
    captured.push(forwarded)
    return child
  }
  const promise = runSkillScript({ scriptPath: path, args, cwd, timeoutMs: 1000, maxOutputBytes: 1024, fork })
  finish(child)
  return promise
}

beforeEach(async () => {
  fixture = await createFixture({
    id: 'demo',
    name: '测试技能',
    scripts: [{ path: 'scripts/run.mjs', pathArgs: [0] }],
  })
})

afterEach(async () => {
  await rmWithRetry(fixture.root)
})

describe('runSkillScript 技能脚本边界', () => {
  it('规范化 cwd 内路径并保留普通标量参数', async () => {
    const captured: string[][] = []
    const run = runWithCapture(fixture.scriptPath, [join(fixture.cwd, '正文', '第一章.txt'), 'https://example.test/reference'], fixture.cwd, captured)
    await expect(run).resolves.toMatchObject({ exitCode: 0 })
    expect(captured[0]).toEqual(['正文/第一章.txt', 'https://example.test/reference'])
  })

  it('拒绝 ..、cwd 外绝对路径与 realpath 越界的目录链接', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-skill-outside-'))
    try {
      await writeFile(join(outside, 'secret.txt'), 'secret', 'utf-8')
      const link = join(fixture.cwd, 'escape')
      await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
      const danglingTarget = join(outside, 'gone')
      await mkdir(danglingTarget, { recursive: true })
      const dangling = join(fixture.cwd, 'dangling')
      await symlink(danglingTarget, dangling, process.platform === 'win32' ? 'junction' : 'dir')
      await rm(danglingTarget, { recursive: true, force: true })
      for (const args of [
        ['正文/../secret.txt'],
        [join(outside, 'secret.txt')],
        [join('escape', 'secret.txt')],
        ['dangling'],
      ]) {
        const captured: string[][] = []
        await expect(runWithCapture(fixture.scriptPath, args, fixture.cwd, captured)).rejects.toBeInstanceOf(SkillScriptBoundaryError)
        expect(captured).toHaveLength(0)
      }
    } finally {
      await rmWithRetry(outside)
    }
  })

  it('拒绝技能包内未声明的实际脚本', async () => {
    const undeclared = join(fixture.skillDir, 'scripts', 'undeclared.mjs')
    await writeFile(undeclared, 'console.log(1)', 'utf-8')
    const captured: string[][] = []
    await expect(runWithCapture(undeclared, [], fixture.cwd, captured)).rejects.toThrow(/未在技能包清单中声明/)
    expect(captured).toHaveLength(0)
  })

  it('按声明跳过多值普通标量选项，不把数值误当路径', async () => {
    const scalar = await createFixture({
      id: 'scalar',
      scripts: [{
        path: 'scripts/run.mjs',
        pathArgs: { positionals: true, scalarOptions: ['--range'], scalarOptionArity: { '--range': 2 } },
      }],
    })
    try {
      const captured: string[][] = []
      await expect(runWithCapture(scalar.scriptPath, ['正文/第一章.txt', '--range', '3000', '200'], scalar.cwd, captured)).resolves.toMatchObject({ exitCode: 0 })
      expect(captured[0]).toEqual(['正文/第一章.txt', '--range', '3000', '200'])
    } finally {
      await rmWithRetry(scalar.root)
    }
  })

  it('无路径声明的包内实际脚本可用，命令标量与 URL 不被路径守卫误拦', async () => {
    const plain = await createFixture({ id: 'plain', scripts: [{ path: 'scripts/run.mjs' }] })
    try {
      const captured: string[][] = []
      await expect(runWithCapture(plain.scriptPath, ['--mode', 'fast', 'https://example.test/a'], plain.cwd, captured)).resolves.toMatchObject({ exitCode: 0 })
      expect(captured[0]).toEqual(['--mode', 'fast', 'https://example.test/a'])
    } finally {
      await rmWithRetry(plain.root)
    }
  })

  it('日志记录 skill、脚本与规范化路径', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runWithCapture(fixture.scriptPath, ['正文/第一章.txt'], fixture.cwd, [])
      const lines = log.mock.calls.map(call => String(call[0]))
      expect(lines.some(line => line.includes('skill=demo') && line.includes('normalizedPathArgs=') && line.includes('正文/第一章.txt'))).toBe(true)
    } finally {
      log.mockRestore()
    }
  })
})
