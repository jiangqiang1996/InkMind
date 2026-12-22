/**
 * 出厂技能正文契约（跨技能命名禁令之外的各技能自有内容门禁）
 *
 * 每条断言只钉该技能自己的边界：
 * - de-ai-flavor：只讲怎么去 AI 味，触发条件写在 description（含文风呆板与排版异常），
 *   冻结词库文件存在且非空；核心口径承载平台作家课堂的文风呆板/排版判定项；
 * - write-body：四步流程在正文，正文不提任何模型腔概念（各司其职）；叙事工艺承载
 *   「动作外化情绪、对话推进情节、描写克制、用词通俗」四条文风要求；
 * - webnovel-style / consistency-guard / 工作空间指令文风基线：与上条同口径（商业化侧基准、
 *   只读审计与出厂骨架各守其位）；
 * - build-character：改名判断并入本技能（已下线独立的改名技能）；
 * - build-worldview / build-character / build-outline：最核心设定、核心人物完整设计（其余随剧情补建）、
 *   专名禁占位、设定层与规划层互不复述。
 *
 * 注：云端改写与第三方检测已移出技能形态（宿主内置工具 humanize_text / detect_ai_text，见 tests/unit/tools/ 与 constants builtinTools 段）。
 */
import { describe, it, expect } from 'vitest'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSkillFrontmatter } from '../../../src/shared/skill-frontmatter'
import { readBundledAgentPresets, readBundleText } from '../../../src/main/fs/builtin-defaults'
import { C } from '../../../src/shared/app-config'
import { parseAgentPresetsText } from '../../../src/main/fs/agent-presets-format'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const skillsDir = join(repoRoot, 'defaults', 'skills')

async function readSkill(id: string): Promise<{ fields: Record<string, string>; body: string; raw: string }> {
  const raw = (await readFile(join(skillsDir, id, 'SKILL.md'), 'utf-8')).replaceAll('\r\n', '\n')
  const { fields, body } = parseSkillFrontmatter(raw)
  return { fields, body, raw }
}

async function factorySkillIds(): Promise<string[]> {
  const ids: string[] = []
  for (const entry of await readdir(skillsDir)) {
    if ((await stat(join(skillsDir, entry))).isDirectory()) ids.push(entry)
  }
  return ids.sort()
}

/** 名单条目切分：顿号/逗号分隔，去掉反引号、加粗与空白 */
function splitListItems(text: string): string[] {
  return text
    .split(/[、,，]/)
    .map(item => item.replace(/[`*\s]/g, ''))
    .filter(item => item !== '')
}

/** 从文档正文取禁用字清单（禁用字小节的首行内联列表） */
function bannedCharsOf(text: string): string[] {
  const line = text.replaceAll('\r\n', '\n').split('\n').find(item => item.includes('禁用字（24 个'))
  if (!line) return []
  return splitListItems(line.slice(line.indexOf('：') + 1))
}

/** 从文档正文取禁用全名清单（支持单行内联与「女频/男频」分行两种写法） */
function bannedNamesOf(text: string): string[] {
  const lines = text.replaceAll('\r\n', '\n').split('\n')
  const start = lines.findIndex(line => line.includes('禁用全名（61 个'))
  if (start < 0) return []
  const names = splitListItems(lines[start].slice(lines[start].indexOf('：') + 1))
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]
    if (line.trim() === '') break
    // 续行只认「女频：…」「男频：…」这类标签行；一旦不是名单行就收尾
    const stripped = line.replace(/^[\s\-*]*/, '').replace(/^(女频|男频)[：:]\s*/, '')
    if (!stripped.includes('、')) break
    names.push(...splitListItems(stripped))
  }
  return names
}

/** 从包内脚本取数组常量（`export const NAME = [ ... ]` 的单引号字面量） */
function scriptConstOf(text: string, constName: string): string[] {
  const match = text.match(new RegExp(`export const ${constName} = \\[([\\s\\S]*?)\\]`))
  if (!match) return []
  return [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1])
}

function scriptCharsOf(text: string): string[] {
  return scriptConstOf(text, 'BANNED_CHARS')
}

function scriptNamesOf(text: string): string[] {
  return scriptConstOf(text, 'BANNED_NAMES')
}

/** 技能清单（不存在即空：清单只为承载 frontmatter 之外的字段——scripts/tools——而存在） */
async function manifest(id: string): Promise<{
  scripts?: Array<{ path: string; pathArgs?: unknown }>
  tools?: string[]
}> {
  try {
    return JSON.parse(await readFile(join(skillsDir, id, 'skill.json'), 'utf-8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

/** 声明了脚本的出厂技能（有清单且 scripts 非空） */
async function skillsWithScripts(): Promise<string[]> {
  const ids: string[] = []
  for (const id of await factorySkillIds()) {
    if ((await manifest(id)).scripts?.length) ids.push(id)
  }
  return ids
}

describe('de-ai-flavor 只讲怎么去 AI 味', () => {
  it('description 承载触发条件与产出形态', async () => {
    const { fields } = await readSkill('de-ai-flavor')
    // 触发条件写进 description（模型靠它自发加载）；不靠别的技能提到它。
    // 条件式触发：不是「每次正文变动都执行」，避免与正文创作技能抢默认动作。
    expect(fields.description).toContain('用户要求')
    expect(fields.description).toMatch(/命中密度超过阈值/)
    expect(fields.description).not.toContain('每当正文内容发生变动')
    // description 不是空壳：说清做什么与产出什么
    expect(fields.description.length).toBeGreaterThan(40)
  })

  it('正文含定位段、何时使用与自身边界节', async () => {
    const { body } = await readSkill('de-ai-flavor')
    expect(body).toContain('## 何时使用')
    // 边界节说清本技能管什么、不管什么，避免变成「什么都做一遍」的杂项
    expect(body).toMatch(/##\s*边界/)
  })

  it('特征词库文件存在且非空（冻结范围：词库本身不可改）', async () => {
    const words = await readFile(join(skillsDir, 'de-ai-flavor', 'references', 'AI特征词库.md'), 'utf-8')
    expect(words.trim().length).toBeGreaterThan(200)
    // 词库是词条清单形态：条目足够多才有判别力
    const entries = words.split('\n').filter(line => /^[-\d]|[、，；]/.test(line.trim())).length
    expect(entries).toBeGreaterThan(20)
  })

  it('正文引用词库走包内相对路径（技能包可整体搬迁）', async () => {
    const { body } = await readSkill('de-ai-flavor')
    const refs = [...body.matchAll(/references\/[^\s`）)）:：，。、]+/g)].map(match => match[0])
    expect(refs.length).toBeGreaterThan(0)
    for (const ref of refs) {
      // 绝对路径引用会随机器走：包外路径一律不得出现在出厂技能正文
      expect(ref.startsWith('references/'), `${ref} 应是包内相对引用`).toBe(true)
      expect((await stat(join(skillsDir, 'de-ai-flavor', ref))).isFile(), `${ref} 应存在`).toBe(true)
    }
  })

  it('核心口径承载文风呆板与排版异常判定项（平台作家课堂口径）', async () => {
    const { fields, body } = await readSkill('de-ai-flavor')
    // description 触发面覆盖文风呆板与排版异常
    expect(fields.description).toContain('描写用力过猛')
    expect(fields.description).toContain('句式过度工整')
    expect(fields.description).toContain('短对话堆砌')
    expect(fields.description).toContain('标点排版异常')
    // 描写用力过猛：形容词堆叠改具体反应，比喻只留最准的一个
    expect(body).toContain('描写用力过猛')
    expect(body).toContain('只留最准的一个')
    // 句式过度工整：固定关联词句式与清单式罗列，题材内形态（系统面板）豁免
    expect(body).toContain('不是……而是……')
    expect(body).toContain('系统面板')
    // 短对话堆砌与豁免形态（短信电话弹幕、众人口号）
    expect(body).toContain('短对话堆砌')
    expect(body).toContain('弹幕')
    // 排版与标点：破折号频控、说话人转换另起一段、段落长短失控、乱分行、全角标点统一
    expect(body).toContain('破折号')
    expect(body).toContain('另起一段')
    expect(body).toContain('段落过短')
    expect(body).toContain('段落过长')
    expect(body).toContain('乱分行')
    expect(body).toContain('统一中文全角')
  })
})

describe('技能脚本的跨技能边界（「技能可见性与跨技能命名」：脚本调用只执行本包内脚本）', () => {
  it('任一技能声明的脚本都在本包 scripts/ 下且文件真实存在', async () => {
    for (const id of await skillsWithScripts()) {
      for (const script of (await manifest(id)).scripts ?? []) {
        expect(script.path.startsWith('scripts/'), `${id} 的 ${script.path} 应在本包 scripts/ 下`).toBe(true)
        expect((await stat(join(skillsDir, id, script.path))).isFile(), `${id} 的 ${script.path} 应真实存在`).toBe(true)
      }
    }
  })

  it('任一技能声明的脚本都把接收路径声明为路径参数（否则不过权限域围栏）', async () => {
    for (const id of await skillsWithScripts()) {
      for (const script of (await manifest(id)).scripts ?? []) {
        expect(script.pathArgs, `${id} 的 ${script.path} 应声明 pathArgs`).toBeTruthy()
      }
    }
  })

  it('skill.json 只承载 frontmatter 之外的字段：有脚本/工具依赖才存在', async () => {
    for (const id of await factorySkillIds()) {
      const declared = await manifest(id)
      const hasScripts = (declared.scripts?.length ?? 0) > 0
      const hasTools = (declared.tools?.length ?? 0) > 0
      const exists = await readFile(join(skillsDir, id, 'skill.json'), 'utf-8').then(() => true, () => false)
      expect(exists, `${id} 无脚本、无工具依赖就不该有 skill.json`).toBe(hasScripts || hasTools)
    }
  })

  it('正文里点名的工具必须写进 skill.json（依赖闸门才覆盖得到）', async () => {
    // 依赖闸门只认 skill.json.tools：漏声明 = 用户收回该工具后技能仍可见，模型白白撞权限墙。
    // 取词面只认反引号包裹的工具名（避免把普通英文词当工具），并跳过「不要调 `x`」这类否定句。
    const bindings = JSON.parse(
      await readFile(join(repoRoot, 'defaults', 'agents', 'tool-bindings.json'), 'utf-8'),
    ) as { bindings: Record<string, string[]> }
    const knownTools = new Set(Object.values(bindings.bindings).flat())
    const negation = /不要(?:调|用|通过|借助)|禁止(?:调|用)|不得(?:调|用)/
    const failures: string[] = []
    for (const id of await factorySkillIds()) {
      const { body } = await readSkill(id)
      const declared = new Set((await manifest(id)).tools ?? [])
      for (const line of body.split('\n')) {
        if (negation.test(line)) continue
        for (const match of line.matchAll(/`([a-z][a-z0-9_]{1,})`/g)) {
          const tool = match[1]
          if (!knownTools.has(tool) || declared.has(tool)) continue
          failures.push(`${id}: 正文点名 ${tool} 但 skill.json.tools 未声明`)
        }
      }
    }
    expect(failures).toEqual([])
  })
})

describe('图格式选用判据按内容形态、不绑目录（三个领域技能 + 工作空间指令）', () => {
  it('大纲技能写明按内容形态选格式（分支层级 → 导图 / 时间先后 → 时间轴）', async () => {
    const { body } = await readSkill('build-outline')
    expect(body).toContain('文件格式怎么选')
    expect(body).toContain('内容形态')
    expect(body).toContain('思维导图')
    expect(body).toContain('时间轴')
    // 判据不得绑目录：不得出现「某目录用某格式」式的绑定表述
    expect(body).not.toContain('总纲目录使用')
    expect(body).not.toContain('在总纲/ 目录使用时间轴')
  })

  it('角色技能写明关系网用关系图、脉络用导图', async () => {
    const { body } = await readSkill('build-character')
    expect(body).toContain('关系与脉络用什么文件承载')
    expect(body).toContain('角色关系图')
    expect(body).toContain('思维导图')
  })

  it('世界观技能写明层级用导图、时间先后用时间轴', async () => {
    const { body } = await readSkill('build-worldview')
    expect(body).toContain('落盘格式')
    expect(body).toContain('思维导图')
    expect(body).toContain('时间轴')
  })

  it('工作空间指令的「文件格式」段按内容形态选图格式，不绑目录', async () => {
    const instructions = C().paths.workspaceInstructionsSeedTemplates.novel
    expect(instructions).toContain('选哪种看内容长什么样，不看它落在哪个目录')
    expect(instructions).toContain('思维导图 `.mind`')
    expect(instructions).toContain('时间轴 `.tl`')
    expect(instructions).toContain('角色关系图 `.rel`')
    // 目录绑定式 / UI 指引式表述不得回流（旧的「在「设计/角色设计」右键新建」一句）
    expect(instructions).not.toContain('右键新建')
  })
})

describe('build-worldview 只交付最核心设定并与规划分工', () => {
  it('description 承载触发条件与最核心交付口径', async () => {
    const { fields } = await readSkill('build-worldview')
    expect(fields.description).toContain('设计/世界观/')
    expect(fields.description).toContain('最核心')
  })

  it('正文含取舍三问、专名禁占位、随剧情补充与设定层边界', async () => {
    const { body } = await readSkill('build-worldview')
    expect(body).toContain('三问都答不上来')
    expect(body).toContain('禁止用字母、编号或「某」字占位')
    expect(body).toContain('剧情用到时再补')
    expect(body).toContain('职责边界')
    // 旧的面面俱到口径不得回流：按主题词典式拆分已退役
    expect(body).not.toContain('按主题拆成')
  })

  it('build-character 核心人物写透、其余随剧情补建', async () => {
    const { fields, body } = await readSkill('build-character')
    expect(fields.description).toContain('核心人物写透')
    expect(fields.description).toContain('其余随剧情补')
    expect(body).toContain('核心人物写透')
    expect(body).toContain('不必预先建文档')
    expect(body).toContain('其余角色随剧情补')
  })

  it('大纲技能写明与设定层的分工：引用不复述、各层只写增量', async () => {
    const { body } = await readSkill('build-outline')
    expect(body).toContain('不复述设定内容')
    expect(body).toContain('各层只写本层增量')
    // 层级结构由技能承载（agent-presets.yml 不定义大纲结构）：三层粒度与按需省略都在正文
    expect(body).toContain('总纲 = 全书主线')
    expect(body).toContain('卷纲 = 总纲里的一个阶段')
    expect(body).toContain('章纲 = 一章的规划')
    expect(body).toContain('层级可以省略')
    expect(body).toContain('短篇')
    // 上层只给方向、不预设章数；流程由技能承载：先问体量 → 推荐层级 → 按需创建
    expect(body).toContain('不预设卷数或章数')
    expect(body).toContain('推荐层级')
    expect(body).toContain('只写总纲')
    expect(body).toContain('总纲 + 章纲')
    expect(body).toContain('总纲 + 卷纲 + 章纲')
    // 支持定向修改既有大纲（可指定某一层或几层），改后仍守对应结构、不留修改痕迹
    expect(body).toContain('修改既有大纲')
    expect(body).toContain('新增额外的结构')
    expect(body).toContain('修订记录')
    // 大纲更新不保留变更记录（进度标记/修订说明一并禁止）
    expect(body).toContain('变更记录')
    expect(body).not.toContain('进行中')
  })

  it('工作空间指令：正文只留标题后一个空行，产物冲突按优先级裁决', async () => {
    const instructions = C().paths.workspaceInstructionsSeedTemplates.novel
    expect(instructions).toContain('段落之间不得出现任何空白行')
    expect(instructions).toContain('一方有、另一方未涉及不算冲突')
    expect(instructions).toContain('世界观设定 > 角色设定 > 总纲 > 卷纲 > 章纲 > 正文/伏笔')
    expect(instructions).toContain('第一章与第二章冲突以第一章为准')
  })

  it('出厂代理配置只立角色：专名禁占位在工作空间指令，世界观测重可判定与来源', async () => {
    const presets = parseAgentPresetsText(await readBundledAgentPresets())
    // 专名禁占位等环境契约只在工作空间指令（defaults/AGENTS.md）承载一份，base 不复述。
    // 真源取法：builtin-defaults 的捆绑目录解析（不写死相对路径）
    const instructions = await readBundleText(C().paths.workspaceInstructionsFile)
    expect(instructions).toContain('禁止用字母、编号或「某」字占位')
    expect(presets.base).not.toContain('「某」字占位')
    // 人设只承载身份与品味：世界观代理只留「含糊与自相矛盾」的品味判断，
    // 「可判定 / 边界与代价」这类方法条款归技能正文
    expect(presets.agents['novel-worldview']!.prefix).toContain('含糊与自相矛盾')
    expect(presets.agents['novel-worldview']!.prefix).not.toContain('边界与代价')
    // 人设只立身份/品味：流程与产物契约归技能正文，人设不再承载「来源标注」「核心人物补建」等流程口径
    expect(presets.agents['novel-worldview']!.prefix).not.toContain('标注来源')
    expect(presets.agents['novel-character']!.prefix).toContain('只写对小说叙事真正有用的角色事实')
    expect(presets.agents['novel-character']!.prefix).toContain('不写造型与服装清单')
    expect(presets.agents['novel-character']!.prefix).not.toContain('动机、缺陷')
    expect(presets.agents['novel-character']!.prefix).not.toContain('按需补建')
    // 大纲代理只立身份与品味：层级结构（总纲/卷纲/章纲）与写法由技能承载，人设不定义大纲结构
    expect(presets.agents['novel-outline']!.prefix).not.toContain('总纲')
    expect(presets.agents['novel-outline']!.prefix).not.toContain('卷纲')
    expect(presets.agents['novel-outline']!.prefix).not.toContain('章纲')
    // 内置人设只立角色：预估/推荐等做法归技能流程，人设不承载
    expect(presets.agents['novel-outline']!.prefix).not.toContain('预估')
    expect(presets.agents['novel-outline']!.prefix).not.toContain('推荐')
    // 产物粒度与层级约束归 AGENTS.md 与技能：人设不写「按粒度交付 / 规定章数或卷数」这类交付契约
    expect(presets.agents['novel-outline']!.prefix).not.toContain('按粒度交付')
    expect(presets.agents['novel-outline']!.prefix).not.toContain('规定章数')
    // 全局基础只写环境纪律，不出现「不定义你的身份」类身份声明
    expect(presets.base).not.toContain('不定义你的身份')
    expect(presets.base).not.toContain('身份与职责')
    // 不留痕口径归工作空间指令（全代理恒注入）单一承载：基础提示词不重复产物契约
    expect(presets.base).not.toContain('变更记录')
    expect(presets.base).not.toContain('修改痕迹')
    expect(instructions).toContain('最终成品形态')
    expect(instructions).toContain('变更记录')
    expect(instructions).toContain('修改痕迹')
  })
})

describe('正文代理提示词的语言硬边界', () => {
  it('人设只留品味判断：具体禁用词条归技能正文与冻结词库，人设不复述词表', async () => {
    const presets = parseAgentPresetsText(await readBundledAgentPresets())
    const writer = presets.agents['novel-writer']!.prefix
    // 人设留品味：容不下空泛总结与身体反应套话
    expect(writer).toContain('空泛总结词')
    expect(writer).toContain('身体反应套话')
    // 具体词条不再人设层承载（词库冻结，不能靠改词库对齐人设）
    expect(writer).not.toContain('难以言喻')
    expect(writer).not.toContain('指节泛白')
    expect(writer).not.toContain('心跳漏了一拍')
    expect(presets.base).not.toContain('指节泛白')
    // 全局基础只写环境纪律：不承载文风默认值
    expect(presets.base).not.toContain('不过度书面')
  })
})

describe('write-body 专注正文交付', () => {
  it('四步流程在正文：读纲与上下文 → 落笔 → 分段提交落盘 → 格式自检', async () => {
    const { body } = await readSkill('write-body')
    expect(body).toContain('## 工作流程')
    for (const step of ['读取当前章纲', '落笔', '正文写入契约', '自检']) expect(body).toContain(step)
  })

  it('正文写入契约声明整篇写入与分段车道，且禁 write 写正文', async () => {
    const { body } = await readSkill('write-body')
    for (const verb of ['chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort']) {
      expect(body, `正文写入契约应声明 ${verb}`).toContain(verb)
    }
    // 段落由宿主装配：技能不得让模型自己输出缩进/空行/标题行
    expect(body).toContain('不要自己加缩进')
    expect(body).toContain('blockers')
    expect(body).toContain('candidates')
  })

  it('叙事工艺承载动作外化情绪、对话推进、描写克制与用词通俗四条文风要求', async () => {
    const { body } = await readSkill('write-body')
    // 情绪外化：喜怒哀乐靠动作与对白，不靠旁白命名
    expect(body).toContain('### 情绪外化')
    expect(body).toContain('不靠旁白命名')
    // 对话推动情节：关键信息与关系变化在对话里当面发生
    expect(body).toContain('对话是推进情节的主载体')
    // 环境与静态描写压到最低；旧的「感官与细节」小节由「环境与细节」承接，不得回流
    expect(body).toContain('### 环境与细节')
    expect(body).toContain('环境描写压到最低')
    expect(body).not.toContain('### 感官与细节')
    // 用词通俗：生僻字词一律换成常用说法
    expect(body).toContain('### 用词')
    expect(body).toContain('生僻字')
    expect(body).toContain('生僻词')
  })

  it('正文不出现模型腔/去 AI 味概念（各司其职）', async () => {
    const { body, fields } = await readSkill('write-body')
    for (const banned of ['AI 味', '模型腔', '去 AI 味', '朱雀', '降得快']) {
      expect(body, `write-body 正文不应出现「${banned}」`).not.toContain(banned)
    }
    expect(fields.description).not.toContain('AI 味')
  })

  it('正文自检走宿主工具，不再自带脚本（正文检查单一实现，设计 §6.1）', async () => {
    const { body } = await readSkill('write-body')
    // 格式与字数自检都指向宿主工具；技能包内不再有脚本目录与清单
    expect(body).toContain('inspect_body')
    expect(body).toContain('count_words')
    expect(body).not.toContain('run_skill_script')
    const declared = await manifest('write-body')
    expect(declared.scripts ?? []).toEqual([])
    // 工具依赖闸门声明：正文事务与自检工具任一未授权即整个技能不注入
    expect(declared.tools).toContain('chapter_write')
    expect(declared.tools).toContain('inspect_body')
    expect(await stat(join(skillsDir, 'write-body', 'scripts')).then(() => true, () => false)).toBe(false)
  })
})

describe('文风方向出厂口径分工（通用底线归正文交付，连载技能只留增量）', () => {
  it('通用文风底线由编写正文技能承载：动作外化情绪 / 对话推进 / 描写克制 / 用词通俗', async () => {
    const { body } = await readSkill('write-body')
    expect(body).toContain('### 情绪外化')
    expect(body).toContain('对话是推进情节的主载体')
    expect(body).toContain('环境描写压到最低')
    expect(body).toContain('用大众读者一眼认得的常见字词')
  })

  it('编写正文承载文风呆板预防（描写收敛 / 短对话衔接 / 关联词句式）', async () => {
    const { body } = await readSkill('write-body')
    // 描写用力过猛的写前预防：比喻与形容词不堆叠、画面自检
    expect(body).toContain('只留最准的一个')
    expect(body).toContain('想象不出画面的句子删掉')
    // 短对话堆砌的写前预防：动作神态穿插衔接、说话人转换另起一段，非对话形态豁免
    expect(body).toContain('短对话不许连排到底')
    expect(body).toContain('说话人一转换就另起一段')
    expect(body).toContain('弹幕留言')
    // 固定关联词句式与清单式罗列的写前预防
    expect(body).toContain('不是……而是……')
    expect(body).toContain('题材内形态除外')
  })

  it('webnovel-style 文风节不再复述通用底线，只保留连载增量（短段版面与跨章声线一致）', async () => {
    const { body } = await readSkill('webnovel-style')
    expect(body).toContain('## 文风')
    expect(body).toContain('本技能不重复列出')
    expect(body).toContain('短句为主，段落 1-3 行')
    expect(body).toContain('声线')
    // 同绑 outline/writer 两代理时同会话注入两份近似指令是 token 冗余与规则漂移源
    expect(body).not.toContain('情绪用动作演')
    expect(body).not.toContain('眼中闪过一丝')
  })

  it('章末钩子轮换阈值只在台账技能里定义一次，节奏技能不另立第二套口径', async () => {
    const plot = (await readSkill('plot-threads')).body
    const style = (await readSkill('webnovel-style')).body
    // 台账脚本与台账技能按「连续 3 章」判定；节奏技能只引用作品约定，不得再给出更严的隐含阈值
    expect(plot).toContain('连续 3 章')
    expect(style).not.toContain('不连续多章同型')
    expect(style).toContain('本技能不另立阈值')
  })

  it('资料整理与联网调研的触发边界互相排除', async () => {
    const notes = (await readSkill('research-notes')).fields
    const web = (await readSkill('web-research')).fields
    expect(notes.description, '本地资料整理要明说联网检索不在范围内').toContain('联网检索')
    expect(notes.description).toContain('不在本技能范围')
    expect(web.description, '联网调研要明说本地资料整理不在范围内').toContain('本地资料')
    expect(web.description).toContain('不在本技能范围')
  })

  it('一致性守护的文风维度覆盖情绪旁白、描写密度与生僻用词', async () => {
    const { body } = await readSkill('consistency-guard')
    expect(body).toContain('情绪是否靠旁白直述')
    expect(body).toContain('环境与静态描写是否过密')
    expect(body).toContain('生僻字词')
  })

  it('工作空间指令的文风基线出厂骨架与技能同口径', async () => {
    const instructions = C().paths.workspaceInstructionsSeedTemplates.novel
    expect(instructions).toContain('情感藏在动作与对白里')
    expect(instructions).toContain('喜怒哀乐用动作、身体反应与对白外化')
    expect(instructions).toContain('不用生僻字词与生造表达')
  })
})

describe('build-publish 通用发版内核 + 番茄默认口径', () => {
  it('description 声明番茄默认并覆盖通用版与其它平台', async () => {
    const { fields } = await readSkill('build-publish')
    expect(fields.description).toContain('番茄小说')
    expect(fields.description).toContain('通用版')
    expect(fields.description).toContain('其它平台')
    expect(fields.description).toContain('设计/发版介绍/')
  })

  it('正文先给通用核心，再落到番茄默认字段与试读规则', async () => {
    const { body } = await readSkill('build-publish')
    for (const word of ['通用核心', '番茄默认', '阅读标签', '内容标签', '短篇作品分类', '试读比例', '主分类', '默认平台']) {
      expect(body, `正文应写明 ${word}`).toContain(word)
    }
    expect(body).toContain('不套番茄')
  })

  it('番茄规则与可选词落在 references，不在正文重复一份数字', async () => {
    const rules = await readFile(join(skillsDir, 'build-publish', 'references', '番茄发版规则.md'), 'utf-8')
    expect(rules).toContain('15 字')
    expect(rules).toContain('50-500')
    expect(rules).toContain('最多可选 8 个')
  })

  it('引用包内参考资料走相对路径且文件真实存在', async () => {
    const { body } = await readSkill('build-publish')
    const refs = [...body.matchAll(/references\/[^\s`）)：，。、]+/g)].map(match => match[0])
    expect(refs.length).toBeGreaterThan(0)
    expect(refs).toContain('references/通用发版资料结构.md')
    for (const ref of refs) {
      expect((await stat(join(skillsDir, 'build-publish', ref))).isFile(), `${ref} 应存在`).toBe(true)
    }
  })
})

describe('技能正文承载平台作家课堂的投稿前自查口径', () => {
  it('编写正文给出动笔前的设计五问与交稿前清单（先想清楚再写）', async () => {
    const { body } = await readSkill('write-body')
    expect(body).toContain('## 本章设计五问')
    for (const q of ['谁在做什么具体的事', '他眼下要什么、谁在拦', '本章比开头多了什么', '最紧张的那一刻在哪', '章末留下哪一个具体的问题']) {
      expect(body, `设计五问应含「${q}」`).toContain(q)
    }
    // 交稿前自查 = 工具 + 清单两步，工具管机判、清单管只有读一遍才发现的东西
    expect(body).toContain('## 交稿前自查')
    expect(body).toContain('inspect_body')
    expect(body).toContain('count_words')
    expect(body).toContain('逐项打勾')
  })

  it('编写正文覆盖句子与指代、章法切入、时间线调度三组写作工艺', async () => {
    const { body } = await readSkill('write-body')
    // 句子与指代：长句拆短、每句有主语、指代清晰、文字减法
    expect(body).toContain('### 句子与指代')
    expect(body).toContain('每句有主语')
    expect(body).toContain('指代清晰')
    expect(body).toContain('文字减法')
    // 章法切入：章首不进天气预报、章尾不升华
    expect(body).toContain('### 章法与切入')
    expect(body).toContain('不复述上一章结尾')
    // 时间线调度：倒叙放篇首、插叙四步且必须改变当下
    expect(body).toContain('### 时间线调度')
    expect(body).toContain('插叙')
    expect(body).toContain('删掉它，主角接下来的行为会不会不一样')
  })

  it('编写正文写明详略失当与节奏过快/过慢的处置', async () => {
    const { body } = await readSkill('write-body')
    expect(body).toContain('详略失当')
    expect(body).toContain('节奏过快')
    expect(body).toContain('节奏过慢')
    expect(body).toContain('受阻—尝试—再受阻—转折')
  })

  it('去 AI 味覆盖基础文字硬伤、章首模板化与章尾升华', async () => {
    const { body } = await readSkill('de-ai-flavor')
    expect(body).toContain('基础文字硬伤')
    expect(body).toContain('错别字')
    expect(body).toContain('病句')
    expect(body).toContain('指代混乱')
    expect(body).toContain('章首模板化')
    expect(body).toContain('章尾无意义升华')
    expect(body).toContain('内容干瘪')
    expect(body).toContain('详略失当')
    // 豁免形态必须写明，否则会把系统面板与弹幕当问题改坏
    expect(body).toContain('豁免形态')
    expect(body).toContain('乱分章')
    // 长句阈值与编写正文同口径（30 字），两处不得各写一套
    expect(body).toContain('30 字')
  })

  it('去 AI 味改写流程把基础硬伤清底排在词面筛查之前', async () => {
    const flow = await readFile(join(skillsDir, 'de-ai-flavor', 'references', '改写流程.md'), 'utf-8')
    expect(flow).toContain('第零轮：基础硬伤清底')
    expect(flow.indexOf('第零轮')).toBeLessThan(flow.indexOf('## 第一轮'))
    expect(flow).toContain('章法修补')
    expect(flow).toContain('干瘪内容展开')
  })

  it('连载节奏技能承载开篇三要素与详略取舍', async () => {
    const { body } = await readSkill('webnovel-style')
    expect(body).toContain('## 开篇（前三章是最贵的版面）')
    expect(body).toContain('1000 字内')
    expect(body).toContain('## 详略取舍')
    // 反面清单要写出来，模型才知道什么不能写
    expect(body).toContain('反面清单')
    expect(body).toContain('流水账')
  })

  it('黄金三章写明第一章三件齐与「不要只报结果」', async () => {
    const { body } = await readSkill('golden-three-chapters')
    expect(body).toContain('三件齐')
    expect(body).toContain('主角是谁、他要什么、什么在拦他')
    expect(body).toContain('挑出冲突最强的那一场放慢写实')
    expect(body).toContain('章首不得模板化')
    expect(body).toContain('章尾不得升华')
  })

  it('大纲技能要求章纲写清谁、要什么、谁在拦', async () => {
    const { body } = await readSkill('build-outline')
    expect(body).toContain('三件必写')
    expect(body).toContain('要具体到能在正文里验证')
  })

  it('大纲技能承载时间结构规划（倒叙/插叙/多线并行）', async () => {
    const { body } = await readSkill('build-outline')
    expect(body).toContain('## 时间结构')
    expect(body).toContain('顺叙是主干道')
    expect(body).toContain('多线并行的规划清单')
    // 多线四条硬要求与共用时间锚点必须写明：没有锚点的多线交汇一定对不上
    expect(body).toContain('共用时间锚点')
    expect(body).toContain('每线对整体有贡献')
    // 章纲要承载时间信息，否则正文层无从落笔
    expect(body).toContain('章纲要写清的时间信息')
  })

  it('世界观技能要求规则经得起推到极限并维护已写死的设定清单', async () => {
    const { body } = await readSkill('build-worldview')
    expect(body).toContain('规则要经得起推到极限')
    expect(body).toContain('能力不能全无短板')
    expect(body).toContain('已写死的设定清单')
    // 常识不为剧情让步（货币购买力是最常见硬伤）
    expect(body).toContain('常识不要为了剧情让步')
  })

  it('角色技能按小说需要取舍：情绪反应与性格均为可选，不强制填满角色卡', async () => {
    const { body } = await readSkill('build-character')
    expect(body).toContain('情绪怎么露出来（可选）')
    expect(body).toContain('不要求给每种情绪建档')
    expect(body).toContain('性格（可选）')
  })

  it('角色技能写明人名取名禁区：禁用字 24 个、禁用全名 61 个，且只约束人名', async () => {
    const { body } = await readSkill('build-character')
    expect(body).toContain('## 人名取名禁区')
    // 名单口径写死：字面匹配 + 只约束人名（正文用字、地名、姓氏不受限）
    expect(body).toContain('只按字面匹配')
    expect(body).toContain('这份名单只约束人名')
    expect(body).toContain('姓氏本身也不受限')
    // 比对面三处（文件名 / name / aliases），id 是机器键不比
    expect(body).toContain('比对面三处')
    // 已有命中只报告不自动改
    expect(body).toContain('已有命中只报告')
    const chars = bannedCharsOf(body)
    const names = bannedNamesOf(body)
    expect(chars, `禁用字应为 24 个，实际 ${chars.length}`).toHaveLength(24)
    expect(names, `禁用全名应为 61 个，实际 ${names.length}`).toHaveLength(61)
    expect(new Set(chars).size).toBe(24)
    expect(new Set(names).size).toBe(61)
  })

  it('禁用名单三处同口径：工作空间指令、角色技能正文、包内脚本常量逐项相等', async () => {
    const instructions = C().paths.workspaceInstructionsSeedTemplates.novel
    const { body } = await readSkill('build-character')
    const script = (await readFile(join(skillsDir, 'build-character', 'scripts', 'name-check.mjs'), 'utf-8'))
      .replaceAll('\r\n', '\n')
    const fromInstructions = { chars: bannedCharsOf(instructions), names: bannedNamesOf(instructions) }
    const fromSkill = { chars: bannedCharsOf(body), names: bannedNamesOf(body) }
    const fromScript = { chars: scriptCharsOf(script), names: scriptNamesOf(script) }
    for (const [label, surface] of [['工作空间指令', fromInstructions], ['技能正文', fromSkill], ['包内脚本', fromScript]] as const) {
      expect(surface.chars, `${label} 的禁用字清单与其它承载面不一致`).toEqual(fromInstructions.chars)
      expect(surface.names, `${label} 的禁用全名清单与其它承载面不一致`).toEqual(fromInstructions.names)
    }
  })

  it('一致性守护把设定矛盾、违背常识、金手指万能、文字硬伤列为独立维度', async () => {
    const { body, fields } = await readSkill('consistency-guard')
    for (const dim of ['前后设定矛盾', '情节违背常识', '金手指太万能', '基础文字硬伤']) {
      expect(body, `应含维度「${dim}」`).toContain(dim)
      expect(fields.description, `description 应含维度「${dim}」`).toContain(dim)
    }
    // 四种圆回来的处置方向要在维度里写全，否则只剩「报错」没有「怎么办」
    expect(body).toContain('补例外条件')
    expect(body).toContain('借人物之口解释')
  })

  it('工作空间指令的「文字硬底线」节与技能同口径（与文风基线分开：底线不可替换）', async () => {
    const instructions = C().paths.workspaceInstructionsSeedTemplates.novel
    expect(instructions).toContain('## 文字硬底线')
    // 底线与风格取向必须显式分开：作者可以整节替换文风基线，但底线不随之失效
    expect(instructions).toContain('本节不是风格偏好')
    for (const item of ['错别字', '病句与主语', '指代', '标点', '排版', '章法', '画面自检']) {
      expect(instructions, `文字硬底线应含「${item}」`).toContain(item)
    }
    // 30 字阈值三处同口径（工作空间指令、编写正文、去 AI 味），任一处单独漂移即红
    const body = (await readSkill('write-body')).body
    const deai = (await readSkill('de-ai-flavor')).body
    for (const surface of [instructions, body, deai]) expect(surface).toContain('30 字')
  })
})

describe('剧本相关技能的交付、诊断与改编边界', () => {
  it('编写剧本写明目标形态节奏、短剧密度与本集结算', async () => {
    const { body } = await readSkill('write-script')
    expect(body).toContain('## 按目标形态定节奏')
    expect(body).toContain('四拍密度参考')
    expect(body).toContain('本集要有结算')
    expect(body).toContain('不可替代的功能')
  })

  it('AI 短剧正文要素与必要性铁律：写作、改编、体检技能与宿主注入规则同口径，语气按需且禁多余形容词/副词，正文不写分镜表与提示词', async () => {
    const terms = ['AI 短剧正文要素', '必要性', '可有可无', '形容词', '副词', '按需', '语气', '大声说', '轻声', '吼叫', '场次', '身份', '氛围', '站位', '神态', '肢体行为', '音效', '落点', '不写分镜表', '提示词']
    for (const id of ['write-script', 'adapt-to-script', 'script-doctor']) {
      const { fields, body } = await readSkill(id)
      expect(fields.description, `${id} 描述应注明面向 AI 短剧与正文要素`).toContain('AI 短剧')
      for (const term of terms) {
        expect(body, `${id} 应说明「${term}」`).toContain(term)
      }
      expect(body, `${id} 应说明语气只在必要处写、不逐句加形容词`).toMatch(/不是每句台词|不逐句/)
    }
    const policy = C().writing.screenplayWritingPolicyInstruction
    const seed = C().paths.workspaceInstructionsSeedTemplates.screenplay
    const scriptWhole = C().fileOutputInstructions.scriptWhole
    for (const [label, text] of [['policy', policy], ['seed', seed], ['scriptWhole', scriptWhole]] as const) {
      expect(text, `${label} 应含 AI 短剧正文口径`).toContain('AI 短剧')
      expect(text, `${label} 应写不写分镜表与提示词`).toContain('不写分镜表')
      expect(text, `${label} 应写必要性铁律`).toContain('必要性')
      expect(text, `${label} 应写明可有可无内容一律不写`).toContain('可有可无')
      expect(text, `${label} 应禁止多余形容词/副词`).toContain('形容词')
      expect(text, `${label} 应禁止多余形容词/副词`).toContain('副词')
      expect(text, `${label} 应要求对白按需带语气/发声提示`).toContain('大声说')
      expect(text, `${label} 应说明不逐句加形容词/提示`).toMatch(/不逐句|不是每句/)
      expect(text, `${label} 应写带身份人物`).toContain('身份')
      expect(text, `${label} 应限制场景描述不重复长描`).toMatch(/同场景|同一场景/)
    }
    const promptsDir = join(repoRoot, 'defaults', 'external-mcp', 'prompts')
    const externalWrite = await readFile(join(promptsDir, 'write-script.md'), 'utf-8')
    expect(externalWrite).toContain('AI 短剧正文要素')
    expect(externalWrite).toContain('必要性')
    expect(externalWrite).toContain('不写分镜表')
    expect(externalWrite).toContain('对白按需带语气')
    expect(externalWrite).toContain('形容词')
    expect(externalWrite).toContain('副词')
    const presets = parseAgentPresetsText(await readBundledAgentPresets())
    expect(presets.agents['screenplay-writer']!.prefix).toContain('AI 短剧')
    expect(presets.agents['screenplay-writer']!.prefix).toContain('必要性铁律')
    expect(presets.agents['screenplay-writer']!.prefix).toContain('不写分镜表')
    expect(presets.agents['screenplay-writer']!.prefix).toContain('对白只在必要处')
    expect(presets.agents['screenplay-writer']!.prefix).toContain('形容词')
    expect(presets.agents['screenplay-writer']!.prefix).toContain('副词')
  })

  it('剧本体检写明问题卡、分级、保护性反例与修后复检', async () => {
    const { body } = await readSkill('script-doctor')
    expect(body).toContain('## 诊断—修复协议')
    expect(body).toContain('P0 阻断')
    expect(body).toContain('保护性反例')
    expect(body).toContain('修后复检')
  })

  it('小说改编写明事件单元、逐集反制结算与逐场变化', async () => {
    const { body } = await readSkill('adapt-to-script')
    expect(body).toContain('先切「事件单元」')
    expect(body).toContain('可见反制')
    expect(body).toContain('场次目标、阻碍、变化')
  })

  it('剧本小说化写明不新增因果事件、扩写不加戏与不逐条翻动作行', async () => {
    const { body } = await readSkill('novelize-script')
    expect(body).toContain('不得新增改变因果的事件')
    expect(body).toContain('扩写不是加戏')
    expect(body).toContain('不把剧本动作行逐条翻成叙述')
  })

  it('剧本技能共享同一口径：开场 3 秒钩子；短剧区间自动核对，其他形态按剧本设定执行', async () => {
    for (const id of ['write-script', 'script-doctor', 'adapt-to-script']) {
      const { body } = await readSkill(id)
      expect(body, `${id} 不应残留 15 秒开场口径`).not.toContain('15 秒开场')
      expect(body, `${id} 应统一使用开场 3 秒钩子`).toMatch(/3 秒/)
    }
    const { body: writeBody } = await readSkill('write-script')
    const { body: doctorBody } = await readSkill('script-doctor')
    expect(writeBody).toContain('不套用短剧模板')
    expect(writeBody).toContain('get_writing_params')
    expect(doctorBody).toContain('get_writing_params')
    expect(doctorBody).toContain('不读取设定文件旧数值')
  })

  it('红果题材与合规参考三包同口径，写明最新政策、应避免与推荐题材、轻量可拍和续集钩子', async () => {
    const rel = join('references', '红果短剧十二月合规红线.md')
    const contents = await Promise.all(
      ['write-script', 'script-doctor', 'adapt-to-script'].map(id => readFile(join(skillsDir, id, rel), 'utf-8')),
    )
    expect(contents[0]).toBe(contents[1])
    expect(contents[0]).toBe(contents[2])
    const ref = (contents[0] as string).replaceAll('\r\n', '\n')
    for (const term of [
      '微短剧发展管理办法',
      '2026-12-10',
      '应避免 / 降权题材',
      '推荐题材方向',
      '五个一批工程',
      '红果用户口味',
      '禁用烂大街套路与 AI 味（AI味）命名',
      '契约婚姻',
      '云岚宗',
      '聚灵珠',
      '轻量可拍',
      '续集钩子',
      '单集主要拍摄场景（地点）不超过 2 个',
      '有台词角色以 2–4 人为宜',
      '核心道具 1–2 件',
    ]) {
      expect(ref, `红果参考应含「${term}」`).toContain(term)
    }
  })

  it('剧本技能统一要求台词通俗易懂并贴合剧本设定与角色身份；单集时长为唯一硬约束，单场时长仅估算展示', async () => {
    for (const id of ['write-script', 'script-doctor', 'adapt-to-script']) {
      const { body } = await readSkill(id)
      expect(body, `${id} 应要求通俗易懂`).toContain('通俗易懂')
      expect(body, `${id} 应要求符合角色身份`).toContain('角色身份')
      expect(body, `${id} 应写明单集时长硬约束`).toContain('单集时长')
      expect(body, `${id} 应写明单场时长仅展示`).toContain('单场时长')
      expect(body, `${id} 不应再把字数/场数作为门槛`).toContain('不设门槛')
    }
    const write = (await readSkill('write-script')).body
    expect(write).toContain('古代剧本')
    expect(write).toContain('古代设定')
    expect(write).toContain('get_writing_params')
    expect(write).toContain('00-剧本设定.md')
    expect(write).not.toContain('script`（action=limits）')
    const adapt = (await readSkill('adapt-to-script')).body
    expect(adapt).toContain('古代剧本')
    expect(adapt).toContain('现代网络梗')
    const doctor = (await readSkill('script-doctor')).body
    expect(doctor).toContain('语言通俗与设定/身份适配')
    expect(doctor).toContain('单场时长只展示、不设门槛')
    const check = (await readSkill('script-check')).body
    expect(check).toContain('单集总时长（唯一硬约束）')
    expect(check).toContain('单场时长不校验')
    expect(check).toContain('字数与场数不设门槛')
    expect(check).not.toContain('range.sceneSeconds')
    const setting = (await readSkill('build-script-setting')).body
    expect(setting).toContain('不作为通过门槛')
    expect(setting).toContain('项目写作参数面板')
    expect(setting).toContain('get_writing_params')
    const deai = (await readSkill('script-de-ai-flavor')).body
    expect(deai).toContain('通俗易懂 + 符合剧本设定与角色身份')
    // 剧本去模型腔不能退化成词库同义词替换：剧情连贯与台词像人话是必查项
    const deaiFields = (await readSkill('script-de-ai-flavor')).fields
    expect(deaiFields.description).toContain('不只看词库命中')
    expect(deaiFields.description).toContain('剧情是否连贯')
    expect(deaiFields.description).toContain('台词是否像人话')
    expect(deai).toContain('去 AI 味不是把词库命中项换成同义词')
    expect(deai).toContain('剧情连贯')
    expect(deai).toContain('台词像人话')
    expect(deai).toContain('修补顺序')
    for (const term of [
      '场间因果',
      '事实连续',
      '知情链',
      '动机与行为',
      '钩子承接',
      '朗读测试',
      '潜台词',
      '声线区分',
      '保护性反例',
      '只报告',
    ]) {
      expect(deai, `script-de-ai-flavor 应含「${term}」`).toContain(term)
    }
    const deaiRef = await readFile(
      join(skillsDir, 'script-de-ai-flavor', 'references', '连贯性与台词检查.md'),
      'utf-8',
    )
    expect(deaiRef).toContain('逐场链条表')
    expect(deaiRef).toContain('七类常见断裂与修法')
    expect(deaiRef).toContain('可修与只报告')
    expect(deaiRef).toContain('台词像人话检查')
    expect(deaiRef).toContain('朗读测试')
    expect(deaiRef).toContain('换人说')
    expect(deaiRef).toContain('保护性反例')
    // 宿主注入文案同口径：项目指令与剧本写入规则都要求通俗语言，并写明单集时长硬约束与单场仅展示
    expect(C().paths.workspaceInstructionsSeedTemplates.screenplay).toContain('台词与全部语言必须通俗易懂')
    expect(C().paths.workspaceInstructionsSeedTemplates.screenplay).toContain('整集自动估算总时长是唯一硬约束')
    expect(C().paths.workspaceInstructionsSeedTemplates.screenplay).toContain('单场时长只自动估算展示、不设门槛')
    expect(C().paths.workspaceInstructionsSeedTemplates.screenplay).toContain('get_writing_params')
    expect(C().fileOutputInstructions.scriptWhole).toContain('台词与全部语言必须通俗易懂')
    expect(C().fileOutputInstructions.scriptWhole).not.toContain('range.sceneSeconds')
    expect(C().fileOutputInstructions.scriptWhole).toContain('整集自动估算总时长是唯一硬约束')
    expect(C().fileOutputInstructions.scriptWhole).toContain('get_writing_params')
    expect(C().writing.screenplayWordCountInstruction).toContain('单场时长仅作自动估算与节奏展示，不校验')
    expect(C().writing.screenplayWordCountInstruction).toContain('get_writing_params')
    expect(C().writing.screenplayTimingInstruction).toContain('写剧本前')
    expect(C().writing.screenplayTimingInstruction).toContain('get_writing_params')
    expect(C().writing.screenplayTimingInstruction).toContain('单集时长')
    expect(C().writing.screenplayWritingPolicyInstruction).toContain('语言基线')
  })

  it('编写与改编默认逐场增量写作，三技能写入轻量可拍、推荐题材与结局续集钩子', async () => {
    const { body: writeBody } = await readSkill('write-script')
    const { body: adaptBody } = await readSkill('adapt-to-script')
    const { body: doctorBody } = await readSkill('script-doctor')
    expect(writeBody).toContain('默认逐场增量落盘')
    expect(writeBody).toContain('不一口气写完整集')
    expect(writeBody).not.toContain('整集一次写入')
    expect(writeBody).toContain('endLine')
    expect(writeBody).toContain('续集钩子')
    expect(writeBody).toContain('主要场景（地点）不超过 2 个')
    expect(writeBody).toContain('有台词角色以 2–4 人为宜')
    expect(writeBody).toContain('核心道具 1–2 件')
    expect(writeBody).toContain('推荐题材')
    expect(writeBody).toContain('避免 / 降权题材')
    expect(writeBody).toContain('红果用户口味')
    expect(writeBody).toContain('禁用烂大街套路与 AI 味（AI味）命名')
    expect(writeBody).toContain('契约婚姻')
    expect(writeBody).toContain('云岚宗')
    expect(writeBody).toContain('AI 味模板名')
    expect(adaptBody).toContain('默认逐场增量写作')
    expect(adaptBody).toContain('不一口气写完整集')
    expect(adaptBody).toContain('续集钩子')
    expect(adaptBody).toContain('默认 2–4 人')
    expect(adaptBody).toContain('红果目标受众口味')
    expect(adaptBody).toContain('禁用烂大街套路与 AI 味（AI味）命名')
    expect(adaptBody).toContain('烂大街套路')
    expect(adaptBody).toContain('AI 味模板名')
    expect(doctorBody).toContain('结尾钩子与续集钩子')
    expect(doctorBody).toContain('轻量可拍')
    expect(doctorBody).toContain('不一口气整集重写')
    expect(doctorBody).toContain('用户口味、烂大街套路与 AI 味命名')
    expect(doctorBody).toContain('云岚宗')
    expect(doctorBody).toContain('AI 味模板名')
  })

  it('每集剧本生成后必查总纲集纲一致、前集连贯与去 AI 味；任何审查失败先修复下游兼容上游，视觉设定冲突只改视觉设定', async () => {
    const universal = ['下游修复规则', '设定（背景、世界观、角色）', '视觉设定', '与设定冲突改剧本不改设定', '与前一集冲突改本集兼容前一集']
    const write = (await readSkill('write-script')).body
    for (const term of ['每集写完后必须审查', '与总纲、集纲一致', '与前一集剧情连贯', '去 AI 味', '后生成的产物', '先生成的设定', '不读取也不依赖视觉资产', ...universal]) {
      expect(write, `write-script 应含「${term}」`).toContain(term)
    }
    expect(write).not.toContain('相关视觉资产与世界观设定')
    const adapt = (await readSkill('adapt-to-script')).body
    for (const term of ['每一集写完后必须审查三项', '与总纲、集纲一致', '与前一集剧情连贯', '去 AI 味', '后生成的产物', '不读取也不依赖视觉资产', '先修复下游以适配上游', '视觉设定冲突改视觉设定']) {
      expect(adapt, `adapt-to-script 应含「${term}」`).toContain(term)
    }
    const deaiFields = (await readSkill('script-de-ai-flavor')).fields
    expect(deaiFields.description).toContain('与总纲集纲是否一致')
    expect(deaiFields.description).toContain('先修复下游以适配上游')
    const deai = (await readSkill('script-de-ai-flavor')).body
    for (const term of ['总纲、集纲一致', '下游修复规则', '只改本集', '先生成的设定、角色表、总纲、集纲', '与设定冲突改剧本不改设定', '视觉设定是最终产物']) {
      expect(deai, `script-de-ai-flavor 应含「${term}」`).toContain(term)
    }
    // 设定/角色/大纲技能不把视觉资产当输入，也不在设定阶段产出视觉资产；角色技能声明与上游设定兼容
    for (const id of ['build-script-setting', 'build-script-character', 'build-script-outline']) {
      const { body } = await readSkill(id)
      const scopeLine = body.split('\n').find(line => line.startsWith('> 读取范围')) ?? ''
      expect(scopeLine, `${id} 读取范围不应把视觉资产列为输入`).not.toContain('设计/视觉资产/')
    }
    expect((await readSkill('build-script-character')).body).toContain('与其他产物的关系与冲突修复')
    expect((await readSkill('build-script-setting')).body).toContain('上下游与冲突修复')
    expect((await readSkill('build-script-outline')).body).toContain('上下游与冲突修复')
    const setting = (await readSkill('build-script-setting')).body
    expect(setting).toContain('视觉资产不在本技能内产出')
    expect(setting).toContain('角色表与剧本设定冲突时修改角色表')
    expect(setting).toContain('视觉设定是最终产物')
    const outlineSkill = (await readSkill('build-script-outline')).body
    expect(outlineSkill).toContain('前一集集纲')
    expect(outlineSkill).toContain('修改当前集纲')
    // 独立后置技能：按复用与同一性提取、只写可拍可听事实且不得与上游冲突
    const extractFields = (await readSkill('extract-visual-assets')).fields
    expect(extractFields.description).toContain('AI 漫剧')
    expect(extractFields.description).toContain('可复用视觉资产')
    expect(extractFields.description).toContain('只写镜头可拍')
    expect(extractFields.description).toContain('禁止情绪、性格')
    expect(extractFields.description).toContain('不得与角色设计及上游设定冲突')
    const extract = (await readSkill('extract-visual-assets')).body
    for (const term of ['同一个具体元素', '路人和群演', '一次性临时元素', '禁止写', '以角色设计及更高优先级的上游为准', '场景只写实际入镜范围', '不要求', '造型版本', '复用依据']) {
      expect(extract, `extract-visual-assets 应含「${term}」`).toContain(term)
    }
    // 宿主项目指令与外部流程提示词同口径
    const seed = C().paths.workspaceInstructionsSeedTemplates.screenplay
    expect(seed).toContain('剧本完成后的下游提取产物')
    expect(seed).toContain('每集剧本写完后必须做完三项审查')
    expect(seed).toContain('创作流程与上下游修复总规则')
    expect(seed).toContain('修复第三集集纲以解决与第二集集纲的冲突')
    expect(seed).toContain('剧本与设定（背景、世界观、角色）冲突时修复剧本而不是改设定')
    expect(seed).toContain('视觉设定是最终产物')
    expect(seed).toContain('> 视觉设定')
    const policy = C().writing.screenplayWritingPolicyInstruction
    expect(policy).toContain('每集审查与下游修复')
    expect(policy).toContain('后生成的产物')
    expect(policy).toContain('视觉资产是剧本完成后的最终下游提取产物')
    expect(policy).toContain('与设定冲突改剧本不改设定')
    expect(policy).toContain('视觉设定冲突改视觉设定')
    const promptsDir = join(repoRoot, 'defaults', 'external-mcp', 'prompts')
    const externalWrite = await readFile(join(promptsDir, 'write-script.md'), 'utf-8')
    expect(externalWrite).not.toContain('`设计/视觉资产/`')
    expect(externalWrite).toContain('三项审查')
    expect(externalWrite).toContain('先修复下游以适配上游')
    expect(externalWrite).toContain('与设定冲突改剧本不改设定')
    const externalCheck = await readFile(join(promptsDir, 'check-screenplay.md'), 'utf-8')
    expect(externalCheck).toContain('与前一集剧情连贯')
    expect(externalCheck).toContain('去 AI 味')
    expect(externalCheck).toContain('先修复下游以适配上游')
  })
})

describe('技能合并与下线的出厂形态', () => {
  it('改名判断并入 build-character：独立改名技能已下线', async () => {
    const ids = await factorySkillIds()
    expect(ids).not.toContain('character-rename')
    const { body } = await readSkill('build-character')
    expect(body).toMatch(/改名|更名/)
  })

  it('拆书与仿写合并为参考作品分析：两个原技能已下线且脚本在包内', async () => {
    const ids = await factorySkillIds()
    expect(ids).not.toContain('book-analysis')
    expect(ids).not.toContain('style-imitation')
    expect(ids).toContain('reference-analysis')
    for (const script of ['narrative-stats.mjs', 'style-fingerprint.mjs']) {
      expect((await stat(join(skillsDir, 'reference-analysis', 'scripts', script))).isFile(), script).toBe(true)
    }
  })

  it('两个统计脚本同属一个包：清单只声明一次包归属', async () => {
    const manifest = JSON.parse(
      await readFile(join(skillsDir, 'reference-analysis', 'skill.json'), 'utf-8'),
    ) as { scripts?: Array<{ path: string }> }
    const paths = (manifest.scripts ?? []).map(script => script.path)
    expect(paths).toContain('scripts/narrative-stats.mjs')
    expect(paths).toContain('scripts/style-fingerprint.mjs')
  })
})

describe('角色设计目的导向与视觉资产可观察边界', () => {
  const voiceRequired = ['男声/女声', '儿童/青少年/青年/中年/老年', '极低音/低音/中音/高音/极高音']

  it('小说角色技能：只写对小说有用的事实，年龄可用通用阶段，不强制具体岁数/性格/造型清单/音色分类', async () => {
    const { fields, body } = await readSkill('build-character')
    expect(fields.description).toContain('只写对剧情')
    expect(fields.description).toContain('不写造型')
    expect(body).toContain('按小说需要取舍')
    expect(body).toContain('不强制具体岁数')
    expect(body).toContain('性格（可选）')
    expect(body).toContain('不要求男声/女声、年龄感、音高分类或完整音质规格')
    expect(body).toContain('显著外貌（按需）')
    expect(body).not.toContain('## 角色设定必含元素（硬要求）')
    for (const term of voiceRequired) expect(body, `build-character 不应再把「${term}」设为必写`).not.toContain(`必须写明${term}`)
  })

  it('剧本角色技能与设定技能：角色设计服务剧本，不强制具体年龄/完整声线/造型清单', async () => {
    for (const id of ['build-script-character', 'build-script-setting']) {
      const { body } = await readSkill(id)
      expect(body).toContain('造型')
      expect(body).toMatch(/不强制|不写造型|不再要求|不要求/)
      expect(body).toMatch(/通用年龄阶段|年龄阶段|不强制具体岁数/)
    }
    const character = (await readSkill('build-script-character')).body
    expect(character).toContain('角色设计**为剧本写作服务**')
    expect(character).toContain('性格（可选，不强制）')
    expect(character).toContain('允许与视觉资产重叠')
  })

  it('视觉资产提取与外形规范：只写可拍可听客观事实，禁止情绪/性格/评价，场景只写入镜视角', async () => {
    const { body } = await readSkill('extract-visual-assets')
    const ref = (await readFile(join(skillsDir, 'extract-visual-assets', 'references', '资产外形规范.md'), 'utf-8')).replaceAll('\r\n', '\n')
    for (const [label, text] of [['extract-visual-assets', body], ['资产外形规范', ref]] as const) {
      for (const term of ['性别', '外观年龄', '情绪', '性格', '主观评价', '入镜', '视角', '冲突']) {
        expect(text, `${label} 应含「${term}」`).toContain(term)
      }
      // 以“不是必须”的方式说明不强制完整四周，不能把“不需要完整房源”写成缺失
      expect(text).not.toContain('必须写清四周')
      expect(text).not.toMatch(/情绪变化下的声线/)
      expect(text).not.toContain('根据年龄、体型、身份与性格')
    }
    for (const term of voiceRequired) {
      expect(body.replaceAll(' / ', '/'), `extract 应含「${term}」`).toContain(term)
    }
  })

  it('剧本写作、改编与体检技能：正文造型写清年龄、性别与完整声线（正文自包含口径保持）', async () => {
    for (const id of ['write-script', 'adapt-to-script', 'script-doctor']) {
      const { body } = await readSkill(id)
      for (const term of ['年龄', '性别', ...voiceRequired]) {
        expect(body, `${id} 应含「${term}」`).toContain(term)
      }
    }
  })

  it('跨集造型与声线去重：全剧首次出场写全，后续集不重复、变化只写变化项', async () => {
    const terms = ['全剧首次出场', '不重复', '换装', '年龄跨度', '声线变化', '只写变化']
    for (const id of ['write-script', 'adapt-to-script', 'script-doctor']) {
      const { body } = await readSkill(id)
      for (const term of terms) {
        expect(body, `${id} 应含「${term}」`).toContain(term)
      }
    }
    const scriptWhole = C().fileOutputInstructions.scriptWhole
    const policy = C().writing.screenplayWritingPolicyInstruction
    const seed = C().paths.workspaceInstructionsSeedTemplates.screenplay
    for (const [label, text] of [['scriptWhole', scriptWhole], ['policy', policy], ['seed', seed]] as const) {
      for (const term of ['跨集', '全剧首次出场', '不重复', '变化项']) {
        expect(text, `${label} 应含「${term}」`).toContain(term)
      }
    }
    const promptsDir = join(repoRoot, 'defaults', 'external-mcp', 'prompts')
    for (const file of ['write-script.md', 'adapt-screenplay.md', 'workspace-guide.md', 'check-screenplay.md', 'create-screenplay.md']) {
      const text = await readFile(join(promptsDir, file), 'utf-8')
      expect(text, file).toContain('不重复')
    }
    const presets = parseAgentPresetsText(await readBundledAgentPresets())
    expect(presets.agents['screenplay-writer']!.prefix).toContain('跨集去重')
  })

  it('宿主注入规则与项目指令：单集时长为唯一硬约束，角色设计不强制完整声线，正文造型保持自包含', async () => {
    const novelSeed = C().paths.workspaceInstructionsSeedTemplates.novel
    const screenplaySeed = C().paths.workspaceInstructionsSeedTemplates.screenplay
    const scriptWhole = C().fileOutputInstructions.scriptWhole
    const policy = C().writing.screenplayWritingPolicyInstruction
    expect(novelSeed).toContain('只写对剧情、人物行动、对白或读者理解真正有用的内容')
    expect(novelSeed).toContain('不强制具体岁数')
    expect(novelSeed).toContain('不写造型与服装清单')
    expect(novelSeed).toContain('不要求完整音色分类')
    expect(screenplaySeed).toContain('整集自动估算总时长是唯一硬约束')
    expect(screenplaySeed).toContain('get_writing_params')
    expect(screenplaySeed).toContain('不写造型与服装清单')
    expect(screenplaySeed).toContain('不要求完整外貌、声线分类或必写性格')
    expect(screenplaySeed).toContain('只写镜头可拍、麦克风可录的客观外形与音色')
    expect(screenplaySeed).toContain('禁止情绪、性格、主观评价、氛围与象征意义')
    expect(policy).toContain('角色设计：角色表服务剧本写作')
    expect(policy).toContain('视觉资产服务 AI 漫剧制作')
    expect(policy).toContain('禁止情绪、性格、主观评价')
    for (const text of [screenplaySeed, scriptWhole, policy]) {
      expect(text).toContain('造型：')
      expect(text).toContain('单集')
    }
    // 正文造型自包含仍要求完整可听音色
    for (const term of ['年龄', '性别', ...voiceRequired]) {
      expect(scriptWhole, `scriptWhole 正文造型应含「${term}」`).toContain(term)
      expect(policy, `policy 正文造型应含「${term}」`).toContain(term)
    }
    expect(C().screenplay.characterTemplate).toContain('按需')
    expect(C().screenplay.characterTemplate).toContain('年龄阶段')
    expect(C().screenplay.characterTemplate).not.toContain('声线（男声/女声、儿童/青少年')
    expect(C().writing.screenplayTimingInstruction).toContain('get_writing_params')
    expect(C().writing.screenplayTimingInstruction).toContain('单集时长')
  })

  it('外部接入角色提示词与工作流节点：角色设计不强制完整声线，视觉资产由独立代理负责', async () => {
    const promptsDir = join(repoRoot, 'defaults', 'external-mcp', 'prompts')
    const novelCharacter = (await readFile(join(promptsDir, 'character-card.md'), 'utf-8')).replaceAll('\r\n', '\n')
    const buildCharacters = (await readFile(join(promptsDir, 'build-characters.md'), 'utf-8')).replaceAll('\r\n', '\n')
    for (const text of [novelCharacter, buildCharacters]) {
      expect(text).toContain('通用年龄阶段')
      expect(text).toContain('不写造型')
    }
    expect(novelCharacter).not.toContain('必须写明年龄与性别，声线部分必须写明')
    expect(buildCharacters).not.toContain('每名角色必须写明年龄与性别')
    const scriptCharacters = (await readFile(join(promptsDir, 'build-script-characters.md'), 'utf-8')).replaceAll('\r\n', '\n')
    expect(scriptCharacters).toContain('只写对剧本有用的内容')
    expect(scriptCharacters).toContain('不写造型与服装清单')
    expect(scriptCharacters).toContain('允许在性别/年龄阶段/显著外貌等事实上重叠')
    expect(scriptCharacters).not.toContain('必须写明男声/女声、儿童/青少年')
    const externalInstructions = (await readFile(join(repoRoot, 'defaults', 'external-mcp', 'instructions.md'), 'utf-8')).replaceAll('\r\n', '\n')
    expect(externalInstructions).toContain('不强制具体岁数')
    expect(externalInstructions).toContain('不写造型清单')
    expect(externalInstructions).toContain('视觉资产由独立代理')
    const templates = await readFile(join(repoRoot, 'src', 'shared', 'workflow', 'templates.ts'), 'utf-8')
    const presets = await readFile(join(repoRoot, 'src', 'shared', 'workflow', 'presets.ts'), 'utf-8')
    for (const text of [templates, presets]) {
      expect(text).toContain('agentId: \'screenplay-assets\'')
      expect(text).toContain('不写造型与服装清单')
      expect(text).toContain('单集总时长')
    }
  })
})
