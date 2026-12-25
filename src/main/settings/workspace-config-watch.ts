// 工作空间配置目录监听（「磁盘配置改动立即生效」的收口点之一）。
//
// 技能 / 代理矩阵 / 自定义代理等配置存于工作空间 .inkmind/：外部编辑器或其它工具直接改盘时，
// 主进程监听目录变化并热更新——
// - skills/：技能目录缓存显式失效（官方注册表按 provider 缓存，in-app 变更走 onSkillsChanged，
//   外部改盘只有这里能唤醒）；
// - agents/：绑定表/作用域/自定义代理均为每次会话装配时直读（天然即时），这里只补渲染层刷新广播；
// - 其余（agent-presets.yml / settings.yaml / models.json 等）：装配期直读或各自已有热重载通道，不在此列。
// AGENTS.md 不在监听面内（工作空间根文件，由官方 agent-instructions 按读触发刷新）。
//
// 生命周期：引导完成后启动；工作空间迁移与系统唤醒后重启（Windows 跨睡眠常静默失效）；
// 进程退出停止。监听失败只留痕，绝不阻断启动（配置热更新是增强项，不是前置条件）。
import { statSync, watch, type FSWatcher } from 'node:fs'
import { longWatchPath } from '../fs/watch-path.js'
import { mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { invalidateSkillCatalog } from '../skills/skill-provider.js'
import { invalidateFlavorLexiconCache } from '../skills/body-inspect-context.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
interface WorkspaceConfigWatchHooks {
  /** 某变更域出现落盘（去抖合并后逐域调用一次） */
  onChanged: (kind: 'skills' | 'agents') => void
}

/** 逐域一个监听（不共享生命周期）：某个域句柄失效只收该域，
 *  另一个健康域的监听继续工作——此前任一域 error 会 stopWatcher() 关掉全部，
 *  幸存域从此静默失去热更新，直到下次唤醒/重启。 */
const watchers = new Map<'skills' | 'agents', FSWatcher>()
let watchedRoot: string | null = null
let hooks: WorkspaceConfigWatchHooks | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let pending = new Set<'skills' | 'agents'>()

/** 去抖落盘：合并窗口内的多次事件；技能域先失效目录缓存，再通知宿主广播 */
function flushChanges(): void {
  debounceTimer = null
  const kinds = pending
  pending = new Set()
  for (const kind of kinds) {
    if (kind === 'skills') {
      invalidateSkillCatalog()
      // 外部改动技能包（覆盖安装/停用清单变更）同样要让 AI 味词库缓存失效
      invalidateFlavorLexiconCache()
    }
    // agents 域含工具绑定、自定义代理与技能绑定：三者都参与技能可见性（依赖工具闸门/
    // 自定义代理技能集），外部改盘后目录缓存同样必须失效。
    if (kind === 'agents') invalidateSkillCatalog()
    try {
      hooks?.onChanged(kind)
    } catch (error) {
      writeLog('warn', 'main', `配置变更广播失败（不影响热更新） kind=${kind}: ${describeError(error)}`)
    }
  }
  if (kinds.size > 0) {
    writeLog('info', 'main', `工作空间配置热更新 domains=${[...kinds].join(',')}`)
  }
}

function stopWatcher(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  pending = new Set()
  for (const [kind, watcher] of watchers) {
    try {
      watcher.close()
    } catch (error) {
      writeLog('warn', 'main', `配置目录监听关闭失败 kind=${kind}: ${describeError(error)}`)
    }
  }
  watchers.clear()
  watchedRoot = null
}

/** 启动监听（幂等：同根已监听则补挂缺失域；根变化则重挂） */
export async function startWorkspaceConfigWatch(nextHooks: WorkspaceConfigWatchHooks): Promise<void> {
  hooks = nextHooks
  if (!C().workspaceWatch.enabled) return
  const root = await getWorkspaceRoot()
  if (!root) {
    // 工作空间未初始化/被清空时必须停掉旧根监听，否则残留 watcher 继续接收旧根事件
    stopWatcher()
    return
  }
  if (watchedRoot !== root) stopWatcher()
  const onEvent = (kind: 'skills' | 'agents'): void => {
    pending.add(kind)
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(flushChanges, C().workspaceWatch.debounceMs)
  }
  const arm = (kind: 'skills' | 'agents', dir: string): void => {
    if (watchers.has(kind)) return
    try {
      // FSEvents 启动是异步的。对比目录时间戳，补上刚开始监听时遗漏的新增/删除。
      const initial = process.platform === 'darwin' ? statSync(dir, { bigint: true }).mtimeNs : undefined
      let received = false
      const instance = watch(longWatchPath(dir), { recursive: true }, (event, file) => {
        // FSEvents 会补发建目录本身的 change；不要把它当作用户修改了另一个域。
        if (process.platform === 'darwin' && event === 'change' && file === basename(dir)) return
        if (watchers.get(kind) !== instance) return
        received = true
        onEvent(kind)
      })
      instance.on('error', error => {
        if (watchers.get(kind) !== instance) return
        writeLog('warn', 'main', `配置目录监听出错（该域热更新停止，重启应用可恢复） kind=${kind}: ${describeError(error)}`)
        // 只摘除失效的这个域：另一个健康域继续广播（下次启动/唤醒时再补挂）
        watchers.delete(kind)
        try {
          instance.close()
        } catch { /* 句柄已失效时 close 可能抛错：收口失败不影响其余域 */ }
        if (watchers.size === 0) watchedRoot = null
      })
      watchers.set(kind, instance)
      if (initial !== undefined) {
        const check = setTimeout(() => {
          if (received || watchers.get(kind) !== instance) return
          try {
            if (statSync(dir, { bigint: true }).mtimeNs !== initial) onEvent(kind)
          } catch {
            // 目录在启动中被移除，刷新使用者缓存。
            onEvent(kind)
          }
        }, C().workspaceWatch.debounceMs)
        check.unref()
      }
    } catch (error) {
      // 单个域目录缺失不阻断另一个域；下次启动/唤醒会重试（下面先补建目录再监听，正常不会走到这里）
      writeLog('warn', 'main', `配置目录监听启动失败（该域热更新不可用） kind=${kind} dir=${dir}: ${describeError(error)}`)
    }
  }
  // 只监听两个真正需要热更新的子树：.inkmind 下的 sessions/、workflow-runs/、history/、local/
  // 是会话/工作流/git 对象的高频写入面，递归监听整棵 .inkmind 会让每次流式输出与每次版本提交都进回调。
  // 目录不存在时先补建：首次保存前 skills/agents 也可能尚未落盘，缺失即放弃监听会让该域永久哑火。
  const inkDir = join(root, INKMIND_DIR)
  for (const [kind, dir] of [
    ['skills', join(inkDir, C().paths.skillsDir)],
    ['agents', join(inkDir, C().paths.agentDir)],
  ] as const) {
    try {
      await mkdir(dir, { recursive: true })
    } catch (error) {
      writeLog('warn', 'main', `配置目录监听前置建目录失败（该域热更新不可用） kind=${kind} dir=${dir}: ${describeError(error)}`)
      continue
    }
    arm(kind, dir)
  }
  if (watchers.size === 0) {
    stopWatcher()
    writeLog('warn', 'main', '配置目录监听未启动（技能与代理目录均不可监听，热更新不可用）')
    return
  }
  watchedRoot = root
  writeLog('info', 'main', `工作空间配置目录监听已启动 root=${inkDir} domains=${[...watchers.keys()].join(',')}`)
}

/** 停止监听（退出/迁移/唤醒重启前调用） */
export function stopWorkspaceConfigWatch(): void {
  stopWatcher()
}

/** 重启监听（工作空间迁移、系统唤醒后调用）：沿用最近一次注册的宿主回调 */
export async function restartWorkspaceConfigWatch(): Promise<void> {
  if (!hooks) return
  stopWatcher()
  await startWorkspaceConfigWatch(hooks)
}
