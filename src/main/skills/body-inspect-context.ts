// 正文体检的宿主侧上下文（工作流判定与宿主 inspect_body 工具共用同一份）
//
// 纯函数求值面在 `shared/body-inspect.ts`（格式 / 字数 / AI 味三个模式），
// 本模块只负责把纯函数需要的两项外部数据装配好：
//   1. AI 味词库 —— 技能包内的冻结内容（`de-ai-flavor/references/AI特征词库.md`，
//      路径真源 `constants.bodyInspect.aiFlavorLexiconPath`），含启用门控与缓存；
//   2. 繁简字表 —— 捆绑数据文件读一次，供繁体占比候选项使用。
//
// 词库解析单源在 `parseFlavorLexicon`。启用门控的语义：
//
//   1. 启用门控：技能被用户停用即按不可用处理（「技能可见性与跨技能命名」边界）。停用只停「系统注入该技能的
//      指令与资源」，宿主自带的只读体检不该被连带停掉，但也不能偷偷拿停用技能的词库出结论——
//      故两条消费路（工作流 ai-flavor 判定 / 宿主 inspect_body 工具）统一按不可用放行并留痕。
//   2. 路径解析：词库路径形态恒为 `skills/<技能id>/<包内相对路径>`，经技能目录解析取真实盘面。
//   3. 缓存：按词库路径缓存一次解析结果（并发读者单飞）；技能装卸或停用切换后必须清缓存。
//
// 独立成模块而不是挂在工具里：宿主工具（main/agent/dsh-tools.ts）与技能脚本共用同一份实现。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseFlavorLexicon } from '../../shared/body-inspect.js'
import { isSafePathSegment, isSafeRelativePath } from '../../shared/rel-path.js'
interface CheckBodyLexiconResolution {
  available: boolean
  lexicon?: import('../../shared/body-inspect.js').FlavorLexicon
}
import { C } from '../../shared/app-config.js'
import { readBundledChineseVariantPairs } from '../fs/builtin-defaults.js'
import { resolveSkillDir, resolveSkillEnableState } from './skills-manager.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
const lexiconCache = new Map<string, Promise<CheckBodyLexiconResolution>>()

/**
 * 词库预解析（按词库路径缓存一次）。判定与体检的求值函数都是同步纯函数，
 * 故解析在此一次性 await 完再注入；读不到一律按「不可用」并留痕，绝不抛给调用方。
 */
export async function resolveFlavorLexicons(
  agentDir: string,
  paths: readonly string[],
): Promise<ReadonlyMap<string, CheckBodyLexiconResolution>> {
  const unique = [...new Set(paths)]
  const entries = await Promise.all(unique.map(async path => {
    // 缓存键含工作空间配置根：迁移后同一相对路径指向新根，只用路径会把旧工作空间的词库带过来
    const cacheKey = `${agentDir}\u0000${path}`
    let pending = lexiconCache.get(cacheKey)
    if (!pending) {
      pending = loadFlavorLexicon(agentDir, path).catch((error: unknown) => {
        writeLog('warn', 'skills', `flavor_lexicon_unavailable path=${path} detail=${describeError(error)}`)
        return { available: false }
      })
      lexiconCache.set(cacheKey, pending)
    }
    return [path, await pending] as const
  }))
  return new Map(entries)
}

/** 词库路径清缓存（技能装卸 / 停用切换后必须重解析，否则停用期间已缓存的词库会继续放行）。 */
export function invalidateFlavorLexiconCache(): void {
  lexiconCache.clear()
}

async function loadFlavorLexicon(agentDir: string, lexiconPath: string): Promise<CheckBodyLexiconResolution> {
  // 词库路径恒为出厂常量（形态 skills/<技能id>/<包内相对路径>），非该形态直接判不可用。
  // 两段都按共享词法守卫校验：skillId 是单段、relative 是包内相对路径——
  // '..'（配置键可被 update_app_settings 改写）会把 join 变成越出技能包的任意文件读取
  const segments = lexiconPath.replace(/\\/g, '/').split('/')
  if (segments.length < 3 || segments[0] !== 'skills') return { available: false }
  const skillId = segments[1]!
  const relative = segments.slice(2).join('/')
  if (!isSafePathSegment(skillId) || !isSafeRelativePath(relative)) return { available: false }
  const state = await resolveSkillEnableState(agentDir, skillId)
  if (state?.state !== 'on') return { available: false }
  const dir = await resolveSkillDir(agentDir, skillId)
  if (!dir) return { available: false }
  const markdown = await readFile(join(dir, relative), 'utf-8')
  return { available: true, lexicon: parseFlavorLexicon(markdown) }
}

// ── 繁简字表 ─────────────────────────────────────────────────────────

let traditionalCharsPromise: Promise<ReadonlySet<string>> | undefined

/** 繁体字集合（出厂数据文件 → 集合；读取失败按空集合降级，只影响「繁体占比」候选项）。 */
export function traditionalCharSet(): Promise<ReadonlySet<string>> {
  traditionalCharsPromise ??= readBundledChineseVariantPairs(C().bodyInspect.variantPairsFile)
    .then(pairs => {
      const set = new Set<string>()
      const chars = Array.from(pairs)
      for (let i = 0; i + 1 < chars.length; i += 2) set.add(chars[i])
      return set as ReadonlySet<string>
    })
    .catch((error: unknown) => {
      writeLog('warn', 'skills', `variant_pairs_unavailable detail=${describeError(error)}`)
      return new Set<string>() as ReadonlySet<string>
    })
  return traditionalCharsPromise
}
