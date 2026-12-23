// 正文体检宿主侧上下文（main/skills/body-inspect-context.ts）单元契约
//
// 两条取数面各自 fail-soft，任何一条读不到都只降级并留痕、绝不掀翻工作流判定或对话自检：
//   1. AI 味词库：路径形态不合法 / 技能被停用 / 单文件形态技能 / 文件缺失 → available:false
//   2. 繁简字表：出厂数据文件读不到 → 空集合（只影响「繁体占比」候选项）
// 判定侧的处置（不可用按通过放行）由本模块与 dsh-tools 体检用例覆盖。
// 本份只钉取数面的判定与留痕。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../../helpers/cleanup'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => tmpdir(), getAppPath: () => process.cwd() },
}))

vi.mock('../../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))

import {
  invalidateFlavorLexiconCache,
  resolveFlavorLexicons,
} from '../../../../src/main/skills/body-inspect-context.js'
import { writeLog } from '../../../../src/main/logger.js'
import { C } from '../../../../src/shared/app-config.js'

const SKILL_ID = 'de-ai-flavor'
const LEXICON_PATH = C().bodyInspect.aiFlavorLexiconPath
/** 词库路径形态恒为 skills/<技能id>/<包内相对路径>，包内相对路径取后两段 */
const LEXICON_RELATIVE = LEXICON_PATH.split('/').slice(2).join('/')

let cwd = ''
let agentDir = ''

beforeEach(async () => {
  vi.clearAllMocks()
  invalidateFlavorLexiconCache()
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-body-inspect-ctx-'))
  agentDir = join(cwd, C().paths.agentDir)
  // 绑定文件：未停用即启用态（启用闸门读它）
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ disabled: [] }), 'utf-8')
})

afterEach(async () => {
  invalidateFlavorLexiconCache()
  await rmWithRetry(cwd)
})

/** 铺一个目录形态的技能包（SKILL.md 是「已安装」的判据） */
async function installSkillDir(skillId: string): Promise<void> {
  await mkdir(join(agentDir, 'skills', skillId, 'references'), { recursive: true })
  await writeFile(join(agentDir, 'skills', skillId, 'SKILL.md'), [
    '---',
    `name: ${skillId}`,
    'description: 测试夹具技能',
    '---',
    '',
    '测试夹具。',
    '',
  ].join('\n'), 'utf-8')
}

describe('AI 味词库取数面', () => {
  it('路径不是 skills/<技能id>/<包内相对路径> 形态：直接判不可用（不猜、不去任意路径找文件）', async () => {
    for (const bad of ['词库.md', 'data/词库.md', '其它/词库/x.md', `skills/${SKILL_ID}`]) {
      const resolved = await resolveFlavorLexicons(agentDir, [bad])
      expect(resolved.get(bad), bad).toEqual({ available: false })
    }
  })

  it('包内相对路径含 .. 段：判不可用（不得越出技能包读任意文件）', async () => {
    await installSkillDir(SKILL_ID)
    // 技能包之外的文件：若校验只看首段 skills/<id>，join 会顺着 .. 读到它
    await writeFile(join(cwd, 'secret.md'), '## 一、命中即候选\n\n|词条|改写建议|\n|---|---|\n|不禁让人|改成具体动作|\n', 'utf-8')
    const escapePath = `skills/${SKILL_ID}/../../../secret.md`
    const resolved = await resolveFlavorLexicons(agentDir, [escapePath])
    expect(resolved.get(escapePath)).toEqual({ available: false })
  })

  it('技能未安装：判不可用并留痕（不抛给调用方）', async () => {
    const resolved = await resolveFlavorLexicons(agentDir, [LEXICON_PATH])
    expect(resolved.get(LEXICON_PATH)).toEqual({ available: false })
  })

  it('技能被用户显式停用：判不可用（停用技能的词库不许偷偷出结论）', async () => {
    await installSkillDir(SKILL_ID)
    await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ disabled: [SKILL_ID] }), 'utf-8')
    const resolved = await resolveFlavorLexicons(agentDir, [LEXICON_PATH])
    expect(resolved.get(LEXICON_PATH)).toEqual({ available: false })
  })

  it('技能是单文件形态（无包内 references）：判不可用并留痕（词库无处可读）', async () => {
    // 单文件形态仍算「已安装」（启用态为 on），但没有可读的包内词库 —— 这里必须按不可用放行
    await mkdir(join(agentDir, 'skills'), { recursive: true })
    await writeFile(join(agentDir, 'skills', `${SKILL_ID}.md`), [
      '---',
      `name: ${SKILL_ID}`,
      'description: 单文件形态夹具',
      '---',
      '',
      '正文。',
      '',
    ].join('\n'), 'utf-8')
    const resolved = await resolveFlavorLexicons(agentDir, [LEXICON_PATH])
    expect(resolved.get(LEXICON_PATH)).toEqual({ available: false })
  })

  it('目录形态技能可读但词库文件缺失：读失败按不可用并留痕', async () => {
    await installSkillDir(SKILL_ID)
    const resolved = await resolveFlavorLexicons(agentDir, [LEXICON_PATH])
    expect(resolved.get(LEXICON_PATH)).toEqual({ available: false })
    expect(writeLog).toHaveBeenCalledWith('warn', 'skills', expect.stringContaining('flavor_lexicon_unavailable'))
  })

  it('词库可读时给出解析结果，并按路径去重（同路径只解析一次）', async () => {
    await installSkillDir(SKILL_ID)
    await writeFile(join(agentDir, 'skills', SKILL_ID, LEXICON_RELATIVE), [
      '<!-- scan-config: { "hitsPer1000Max": 3, "maxIssuesPerFile": 50 } -->',
      '',
      '## 一、命中即候选',
      '',
      '|词条|改写建议|',
      '|---|---|',
      '|不禁让人|改成具体动作|',
      '',
      '## 二、频控词',
      '',
      '|词条|每章上限|改写建议|',
      '|---|---|---|',
      '|缓缓|3|换个动词|',
    ].join('\n'), 'utf-8')

    const resolved = await resolveFlavorLexicons(agentDir, [LEXICON_PATH, LEXICON_PATH])
    expect(resolved.size).toBe(1)
    const entry = resolved.get(LEXICON_PATH)!
    expect(entry.available).toBe(true)
    expect(entry.lexicon!.phrases).toEqual([{ word: '不禁让人', suggestion: '改成具体动作' }])
    expect(entry.lexicon!.frequent).toEqual([{ word: '缓缓', max: 3, suggestion: '换个动词' }])
  })

  it('停用切换后清缓存即按新启用态重解析；不同工作空间根不共享缓存', async () => {
    await installSkillDir(SKILL_ID)
    await writeFile(join(agentDir, 'skills', SKILL_ID, LEXICON_RELATIVE), [
      '<!-- scan-config: { "hitsPer1000Max": 3, "maxIssuesPerFile": 50 } -->',
      '',
      '## 一、命中即候选',
      '',
      '|词条|改写建议|',
      '|---|---|',
      '|不禁让人|改成具体动作|',
    ].join('\n'), 'utf-8')
    expect((await resolveFlavorLexicons(agentDir, [LEXICON_PATH])).get(LEXICON_PATH)?.available).toBe(true)

    // 停用：未清缓存时仍命中旧结果（这正是「停用后工作流仍出结论」的成因）
    await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ disabled: [SKILL_ID] }), 'utf-8')
    expect((await resolveFlavorLexicons(agentDir, [LEXICON_PATH])).get(LEXICON_PATH)?.available).toBe(true)
    invalidateFlavorLexiconCache()
    expect((await resolveFlavorLexicons(agentDir, [LEXICON_PATH])).get(LEXICON_PATH)?.available).toBe(false)

    // 迁移到全新工作空间根：同一相对路径不得复用旧根的词库
    const otherRoot = await mkdtemp(join(tmpdir(), 'inkmind-flavor-other-'))
    try {
      expect((await resolveFlavorLexicons(otherRoot, [LEXICON_PATH])).get(LEXICON_PATH)?.available).toBe(false)
    } finally {
      await rmWithRetry(otherRoot)
    }
  })
})

describe('繁简字表降级', () => {
  // 字表读取是模块级单例缓存（同一进程只读一次），故降级路径取全新模块实例，
  // 否则本文件里任何一次成功读取都会把失败路径挡在缓存后面（成功路径由本文件上方正常读取用例覆盖）。
  it('出厂字形对照文件读不到：降级为空集合并留痕（只影响繁体占比候选项，不掀翻体检）', async () => {
    vi.resetModules()
    // 重置后 app-config 是新实例，须重新填充出厂常量（取旧实例的冻结快照）
    const shared = await import('../../../../src/shared/app-config.js')
    shared.setAppConstants(C())
    const backup = shared.C().bodyInspect.variantPairsFile
    shared.C().bodyInspect.variantPairsFile = 'data/不存在的字形对照.json'
    try {
      const fresh = await import('../../../../src/main/skills/body-inspect-context.js')
      const log = await import('../../../../src/main/logger.js')
      const set = await fresh.traditionalCharSet()
      expect(set.size).toBe(0)
      expect(log.writeLog).toHaveBeenCalledWith('warn', 'skills', expect.stringContaining('variant_pairs_unavailable'))
    } finally {
      shared.C().bodyInspect.variantPairsFile = backup
    }
  })
})
