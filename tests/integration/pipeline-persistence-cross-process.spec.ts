// 流水线持久化的真实跨进程契约：命名信号量/flock 排他、control.json 原子发布与 abort 优先。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { requestPipelineControl, takePipelineControl } from '../../src/main/pipeline/control.js'
import { acquirePipelineStartLock, readPipelineStartLock, releasePipelineStartLock } from '../../src/main/pipeline/start-lock.js'
import { C } from '../../src/shared/app-config.js'

const CHILD_SCRIPT = String.raw`
import { createServer } from 'vite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const [mode, cwd, runId, action] = process.argv.slice(1)
const server = await createServer({
  root: process.cwd(),
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  server: { middlewareMode: true, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  ssr: { noExternal: ['electron'] },
  resolve: {
    alias: {
      '@main': join(process.cwd(), 'src/main'),
      '@renderer': join(process.cwd(), 'src/renderer'),
      '@shared': join(process.cwd(), 'src/shared'),
    },
  },
  plugins: [{
    name: 'electron-stub',
    enforce: 'pre',
    resolveId(id) { return id === 'electron' ? '\0electron-stub' : null },
    load(id) {
      if (id !== '\0electron-stub') return null
      return "export const app = { getPath: () => process.cwd(), isPackaged: false }; export default { app }"
    },
  }],
})
try {
  const constants = JSON.parse(readFileSync(join(process.cwd(), 'defaults/constants.json'), 'utf8'))
  const appConfig = await server.ssrLoadModule('/src/shared/app-config.ts')
  appConfig.setAppConstants(constants)
  if (mode === 'hold') {
    const lock = await server.ssrLoadModule('/src/main/pipeline/start-lock.ts')
    const acquired = lock.acquirePipelineStartLock(cwd, runId)
    console.log('RESULT ' + JSON.stringify({ acquired, lock: lock.readPipelineStartLock(cwd) }))
    await new Promise(resolve => process.stdin.once('data', resolve))
    lock.releasePipelineStartLock(cwd, runId)
    console.log('RESULT ' + JSON.stringify({ released: true }))
  } else {
    const control = await server.ssrLoadModule('/src/main/pipeline/control.ts')
    console.log('RESULT ' + JSON.stringify({ ready: true }))
    await new Promise(resolve => process.stdin.once('data', resolve))
    const requested = control.requestPipelineControl(cwd, runId, action, action === 'pause' ? 'force' : undefined)
    await new Promise(resolve => setTimeout(resolve, 150))
    const path = join(cwd, '.inkmind', constants.paths.pipelineRunsDir, runId, 'control.json')
    let parseErrors = 0
    for (let index = 0; index < 1000; index += 1) {
      try {
        JSON.parse(readFileSync(path, 'utf8'))
      } catch (error) {
        if (error?.code !== 'ENOENT') parseErrors += 1
      }
    }
    console.log('RESULT ' + JSON.stringify({ requested, parseErrors }))
  }
} finally {
  await server.close()
}
`

interface ChildResult {
  child: ChildProcessWithoutNullStreams
  ready: Promise<Record<string, unknown>>
  done: Promise<Record<string, unknown>>
}

function launch(mode: 'hold' | 'control', cwd: string, runId: string, action?: 'pause' | 'abort'): ChildResult {
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT, mode, cwd, runId, ...(action ? [action] : [])], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  let settled = false
  let resolveReady!: (value: Record<string, unknown>) => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    stdout += chunk
    if (settled || !stdout.includes('\n')) return
    const line = stdout.split('\n').find(item => item.startsWith('RESULT '))?.trim()
    if (!line) return
    settled = true
    try { resolveReady(JSON.parse(line.slice('RESULT '.length)) as Record<string, unknown>) } catch (error) { rejectReady(error as Error) }
  })
  child.stderr.on('data', chunk => { stderr += chunk })
  const done = new Promise<Record<string, unknown>>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => {
      if (!settled) {
        rejectReady(new Error(`子进程提前退出：${code}\n${stderr}`))
        return
      }
      if (code !== 0) {
        reject(new Error(`子进程退出 ${code}\n${stderr}`))
        return
      }
      const line = stdout.trim().split('\n').filter(item => item.startsWith('RESULT ')).at(-1)
      try { resolve(JSON.parse(line?.slice('RESULT '.length) ?? '{}') as Record<string, unknown>) } catch (error) { reject(error as Error) }
    })
  })
  void done.catch(() => undefined)
  return { child, ready, done }
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时`)), 20_000)
    void promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-pipeline-cross-process-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('流水线持久化跨进程互斥', () => {
  it('另一进程持锁时拒绝抢占与残留释放，进程退出后自动接管', async () => {
    const holder = launch('hold', cwd, 'r-child')
    try {
      const ready = await withTimeout(holder.ready, '等待锁持有者')
      expect(ready.acquired).toBe(true)
      expect(acquirePipelineStartLock(cwd, 'r-parent')).toBe(false)
      releasePipelineStartLock(cwd, 'r-child')
      expect(readPipelineStartLock(cwd)).toMatchObject({ runId: 'r-child' })
      holder.child.stdin.end('release\n')
      expect(await withTimeout(holder.done, '等待锁释放')).toEqual({ released: true })
      expect(acquirePipelineStartLock(cwd, 'r-parent')).toBe(true)
      releasePipelineStartLock(cwd, 'r-parent')
    } finally {
      holder.child.kill()
    }
  }, 60_000)

  it('多进程并发投递不产生半截 JSON，最终控制意图必为 abort', async () => {
    const runId = 'r-control'
    const actions = ['pause', 'abort', 'pause', 'abort', 'pause', 'abort'] as const
    const children = actions.map(action => launch('control', cwd, runId, action))
    try {
      await withTimeout(Promise.all(children.map(child => child.ready)), '等待控制进程就绪')
      for (const child of children) child.child.stdin.end('go\n')
      const results = await withTimeout(Promise.all(children.map(child => child.done)), '等待控制意图落盘')
      expect(results.every(result => result.parseErrors === 0)).toBe(true)
      expect(results.some((result, index) => actions[index] === 'abort' && result.requested === true)).toBe(true)
      expect(takePipelineControl(cwd, runId)?.action).toBe('abort')
      expect(requestPipelineControl(cwd, runId, 'pause')).toBe(true)
      expect(JSON.parse(await readFile(join(cwd, '.inkmind', C().paths.pipelineRunsDir, runId, 'control.json'), 'utf8'))).toMatchObject({ action: 'pause' })
    } finally {
      for (const child of children) child.child.kill()
    }
  }, 60_000)
})
