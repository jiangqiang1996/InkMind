/**
 * 技能脚本声明型路径参数的权限域执法（AGENTS.md §3 权限约束「技能脚本的参数路径同样受读写范围约束」）
 *
 * 三层执法各自的职责：
 * 1. 绑定门控（dsh-tools guard）：技能未绑定 → 脚本不可执行；
 * 2. 工作空间围栏（skill-script-runner normalizePathArgument）：声明型路径不得越出会话 cwd；
 * 3. 代理权限矩阵（authorizePathArg → checkPathPermission）：声明型路径不得越出代理读写范围。
 *
 * 本文件只钉第 3 层的形态契约：
 * - 位置参数与 indices 按 read 裁决，pathOptions（--out 之类）按 write 裁决；
 * - 授权回调逐条收到「归一化相对路径 + 模式」，越权抛错时子进程不启动（拒绝发生在 fork 之前）；
 * - 未声明为路径的参数不参与静态判定（脚本内部 I/O 不可静态分析，边界在 defaults/AGENTS.md 明示）；
 * - 回调抛错一律以 SkillScriptBoundaryError 面孔留给上层，dsh-tools 据此转 EAGENT_PERM。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  runSkillScript,
  SkillScriptBoundaryError,
  type ScriptChildLike,
  type ScriptFork,
} from '../../../src/main/agent/skill-script-runner.js'
import { rmWithRetry } from '../../helpers/cleanup'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tmpdir()), getAppPath: vi.fn(() => tmpdir()) },
  safeStorage: { isEncryptionAvailable: () => false },
}))

interface Fixture {
  root: string
  cwd: string
  scriptPath: string
}

function fakeChild(): ScriptChildLike {
  const child = new EventEmitter() as unknown as ScriptChildLike & { stdout: EventEmitter; stderr: EventEmitter }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => true
  return child
}

/** 造技能包：声明 scripts/run.mjs，并备好正文与总纲两个目录（用于区分读/写范围） */
async function createFixture(manifest: Record<string, unknown>): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'inkmind-skill-perm-'))
  const cwd = join(root, 'workspace')
  const skillDir = join(cwd, '.inkmind', 'skills', 'demo')
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(cwd, '总纲'), { recursive: true })
  await mkdir(join(skillDir, 'scripts'), { recursive: true })
  await writeFile(join(cwd, '正文', '第一章.txt'), '第一章 起点\n　　甲。\n', 'utf-8')
  await writeFile(join(cwd, '总纲', '00-总纲.md'), '# 总纲\n', 'utf-8')
  const scriptPath = join(skillDir, 'scripts', 'run.mjs')
  await writeFile(scriptPath, 'console.log("ok")', 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), '测试技能', 'utf-8')
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify(manifest), 'utf-8')
  return { root, cwd, scriptPath }
}

/** 跑一次脚本：授权回调记录裁决请求，越权时抛 SkillScriptBoundaryError；fork 桩记录是否启动 */
function runWithAuth(
  fixture: Fixture,
  args: string[],
  authorizePathArg: (relativePath: string, mode: 'read' | 'write') => void,
): { forked: string[][]; requests: Array<[string, string]> } {
  const forked: string[][] = []
  const requests: Array<[string, string]> = []
  const child = fakeChild()
  const fork: ScriptFork = (_modulePath, forwarded) => {
    forked.push(forwarded)
    return child
  }
  const promise = runSkillScript({
    scriptPath: fixture.scriptPath,
    args,
    cwd: fixture.cwd,
    timeoutMs: 1000,
    maxOutputBytes: 1024,
    authorizePathArg: (relativePath, mode) => {
      requests.push([relativePath, mode])
      authorizePathArg(relativePath, mode)
    },
    fork,
  })
  promise.then(() => finish(child), () => finish(child))
  return { forked, requests }
}

function finish(child: ScriptChildLike): void {
  const emitter = child as unknown as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }
  emitter.emit('exit', 0)
  emitter.stdout.emit('end')
  emitter.stderr.emit('end')
}

const POSITIONAL = { id: 'demo', scripts: [{ path: 'scripts/run.mjs', pathArgs: { positionals: true } }] }
const WITH_OUT = {
  id: 'demo',
  scripts: [{
    path: 'scripts/run.mjs',
    pathArgs: { positionals: true, pathOptions: ['--out'], scalarOptions: ['--mode'], scalarOptionArity: { '--mode': 1 } },
  }],
}
const NO_PATH_ARGS = { id: 'demo', scripts: [{ path: 'scripts/run.mjs' }] }

const fixtures: string[] = []
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(root => rmWithRetry(root)))
  vi.restoreAllMocks()
})

describe('声明型路径参数的权限裁决请求', () => {
  it('位置参数按 read 裁决，路径回传归一化相对路径', async () => {
    const fixture = await createFixture(POSITIONAL)
    fixtures.push(fixture.root)
    const seen: Array<[string, string]> = []
    runWithAuth(fixture, [join(fixture.cwd, '正文', '第一章.txt')], (rel, mode) => seen.push([rel, mode]))
    expect(seen).toEqual([['正文/第一章.txt', 'read']])
  })

  it('--out 路径选项按 write 裁决，--mode 标量选项不参与判定', async () => {
    const fixture = await createFixture(WITH_OUT)
    fixtures.push(fixture.root)
    const seen: Array<[string, string]> = []
    const run = runWithAuth(
      fixture,
      [
        join(fixture.cwd, '正文', '第一章.txt'),
        '--mode',
        'quick',
        '--out',
        join(fixture.cwd, '总纲', '00-总纲.md'),
      ],
      (rel, mode) => seen.push([rel, mode]),
    )
    expect(seen).toEqual([
      ['正文/第一章.txt', 'read'],
      ['总纲/00-总纲.md', 'write'],
    ])
    // 标量选项 --mode 及其值既不改写也不请求授权
    expect(run.forked[0]).toEqual([
      '正文/第一章.txt',
      '--mode',
      'quick',
      '--out',
      '总纲/00-总纲.md',
    ])
  })

  it('--out=<路径> 内联形态按 write 裁决', async () => {
    const fixture = await createFixture(WITH_OUT)
    fixtures.push(fixture.root)
    const seen: Array<[string, string]> = []
    runWithAuth(fixture, [`--out=${join(fixture.cwd, '总纲', '00-总纲.md')}`], (rel, mode) => seen.push([rel, mode]))
    expect(seen).toEqual([['总纲/00-总纲.md', 'write']])
  })

  it('清单未声明 pathArgs：脚本照常执行，授权回调不被调用', async () => {
    const fixture = await createFixture(NO_PATH_ARGS)
    fixtures.push(fixture.root)
    const seen: Array<[string, string]> = []
    const run = runWithAuth(fixture, ['--anything', 'x.txt'], (rel, mode) => seen.push([rel, mode]))
    expect(seen).toEqual([])
    expect(run.forked).toHaveLength(1)
  })

  it('indices 形态按下标裁决（首个位置参数不是路径时不参与）', async () => {
    const fixture = await createFixture({
      id: 'demo',
      scripts: [{ path: 'scripts/run.mjs', pathArgs: { indices: [1] } }],
    })
    fixtures.push(fixture.root)
    const seen: Array<[string, string]> = []
    runWithAuth(fixture, ['scan', join(fixture.cwd, '正文', '第一章.txt')], (rel, mode) => seen.push([rel, mode]))
    expect(seen).toEqual([['正文/第一章.txt', 'read']])
  })
})

describe('越权拒绝发生在子进程启动之前', () => {
  it('授权回调抛错：拒绝执行且 fork 从未被调用', async () => {
    const fixture = await createFixture(POSITIONAL)
    fixtures.push(fixture.root)
    const run = runWithAuth(fixture, [join(fixture.cwd, '总纲', '00-总纲.md')], () => {
      throw new SkillScriptBoundaryError('无权限读取该路径: 总纲/00-总纲.md')
    })
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled())
    expect(run.forked).toHaveLength(0)
    expect(warnSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')).toContain('拒绝执行')
  })

  it('工作空间围栏先于权限矩阵：路径越出 cwd 时回调根本不被调用', async () => {
    const fixture = await createFixture(POSITIONAL)
    fixtures.push(fixture.root)
    const outside = join(fixture.root, 'outside.txt')
    await writeFile(outside, '外部文件', 'utf-8')
    const seen: Array<[string, string]> = []
    const run = runWithAuth(fixture, [outside], (rel, mode) => seen.push([rel, mode]))
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled())
    expect(seen).toEqual([])
    expect(run.forked).toHaveLength(0)
  })
})
