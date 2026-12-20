// 正文体检纯函数（shared/body-inspect.ts）
//
// 三个模式各自的承重用例都在这里：格式判定、字数（平台口径）、AI 味扫描。
// AI 味一组是从已退役的技能自带扫描脚本迁过来的——口径（词面精确子串 / 频控词每章上限 /
// 词库 scan-config 密度阈值 / 输出条目上限）与词库解析单源都在本模块，
// 脚本时代的关键回归（密度按全量命中计，不从截断后的条目数组回算）一并钉住。
import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  countOccurrences,
  inspectBody,
  parseFlavorLexicon,
  splitBodyParagraphs,
  type FlavorLexicon,
} from '../../../src/shared/body-inspect.js'
import { C } from '../../../src/shared/app-config.js'
import { assembleBody } from '../../../src/shared/body-format.js'
import { countWords } from '../../../src/shared/word-count.js'

const LEXICON_FILE = resolve('defaults', ...C().bodyInspect.aiFlavorLexiconPath.split('/'))

/** 装配后的正文形态：第 1 行标题、第 2 行唯一空行、其后每段以两个全角空格起首。
 *  纯函数按这个形态取段落（首行是标题、不计入正文），故夹具必须是装配后的样子。 */
const body = (...paragraphs: string[]): string => `第一章 夜谈\n\n${paragraphs.map(p => `　　${p}`).join('\n')}\n`

/** 出厂词库（「de-ai-flavor 词库冻结」内容）解析一次，供 AI 味各例共用 */
let factoryLexicon: FlavorLexicon | undefined
const lexicon = async (): Promise<FlavorLexicon> => {
  factoryLexicon ??= parseFlavorLexicon(await readFile(LEXICON_FILE, 'utf-8'))
  return factoryLexicon
}

const flavor = async (text: string, override?: Partial<FlavorLexicon>) =>
  inspectBody(text, 'flavor', { lexicon: { ...(await lexicon()), ...override } })

describe('词库解析', () => {
  it('三节都解析出词条（命中即候选 / 频控词 / 书面语参考不参与扫描）', async () => {
    const parsed = await lexicon()
    expect(parsed.phrases.length).toBeGreaterThan(40)
    expect(parsed.frequent.length).toBeGreaterThan(10)
    // scan-config 注释行提供密度阈值与条目上限
    expect(parsed.hitsPer1000Max).toBe(3)
    expect(parsed.maxIssuesPerFile).toBeGreaterThan(0)
  })

  it('词条缺改写建议即整份词库不可用（表格格式被破坏不静默放行）', () => {
    expect(() => parseFlavorLexicon([
      '<!-- scan-config: { "hitsPer1000Max": 3, "maxIssuesPerFile": 200 } -->',
      '## 一、命中即候选',
      '|词条|改写建议|',
      '|---|---|',
    ].join('\n'))).toThrow(/无可解析词条/)
  })

  it('scan-config 注释缺失、JSON 损坏或阈值缺项即整份词库不可用（阈值只留词库单源）', () => {
    const entries = ['## 一、命中即候选', '|词条|改写建议|', '|---|---|', '|不禁让人|改成具体动作|']
    expect(() => parseFlavorLexicon(entries.join('\n'))).toThrow(/scan-config/)
    expect(() => parseFlavorLexicon(['<!-- scan-config: {坏掉的 json} -->', ...entries].join('\n'))).toThrow(/scan-config/)
    expect(() => parseFlavorLexicon(['<!-- scan-config: { "hitsPer1000Max": 3 } -->', ...entries].join('\n'))).toThrow(/maxIssuesPerFile/)
    expect(() => parseFlavorLexicon(['<!-- scan-config: { "hitsPer1000Max": -1, "maxIssuesPerFile": 10 } -->', ...entries].join('\n'))).toThrow(/范围无效/)
    expect(() => parseFlavorLexicon(['<!-- scan-config: { "hitsPer1000Max": 3, "maxIssuesPerFile": 1.5 } -->', ...entries].join('\n'))).toThrow(/范围无效/)
    // 注释在场且合法即正常解析（阈值确实来自词库而非代码内缺省值）
    const parsed = parseFlavorLexicon(['<!-- scan-config: { "hitsPer1000Max": 5, "maxIssuesPerFile": 10 } -->', ...entries].join('\n'))
    expect(parsed.hitsPer1000Max).toBe(5)
    expect(parsed.maxIssuesPerFile).toBe(10)
    expect(parsed.phrases).toEqual([{ word: '不禁让人', suggestion: '改成具体动作' }])
  })

  it('频控词行的上限必须是正整数（否则整行丢弃，不当 0 上限报满章）', () => {
    const parsed = parseFlavorLexicon([
      '<!-- scan-config: { "hitsPer1000Max": 3, "maxIssuesPerFile": 200 } -->',
      '## 二、频控词',
      '|词条|每章上限|改写建议|',
      '|---|---|---|',
      '|这一切|非数字|删掉|',
      '|无疑|2|删掉|',
    ].join('\n'))
    expect(parsed.frequent).toEqual([{ word: '无疑', max: 2, suggestion: '删掉' }])
  })

  it('表格里只写了一列的行被跳过（残行不构成词条，也不让整份词库判为损坏）', () => {
    const parsed = parseFlavorLexicon([
      '<!-- scan-config: { "hitsPer1000Max": 3, "maxIssuesPerFile": 200 } -->',
      '## 一、命中即候选',
      '|词条|改写建议|',
      '|---|---|',
      '|单列残行|',
      '|不禁让人|改成具体动作|',
    ].join('\n'))
    expect(parsed.phrases).toEqual([{ word: '不禁让人', suggestion: '改成具体动作' }])
  })

  it('空词条按出现 0 次计（分隔词不会命中任何字符）', () => {
    expect(countOccurrences('他推开门，又推开门', '')).toBe(0)
  })
})

describe('AI 味扫描：词库驱动', () => {
  it('词面词条、频控词超上限与密度阈值全部由词库驱动', async () => {
    const out = await flavor(body(
      '空气仿佛凝固了。他缓缓抬头，缓缓转身，缓缓抬手，缓缓开口。',
      '他知道，从这一刻起，一切都不同了。',
    ))
    expect(out.flavor!.issues.some(issue => issue.category === '词面AI味' && issue.rule === '空气仿佛凝固')).toBe(true)
    // 整行命中结构模式时，内部词条不再单独报（重叠归并最长优先）
    expect(out.flavor!.issues.some(issue => issue.category === '结构AI味')).toBe(true)
    // 缓缓 4 次 > 词库上限 3：报频控词候选并携带超出条数
    const frequent = out.flavor!.issues.find(issue => issue.rule.includes('缓缓'))
    expect(frequent).toBeTruthy()
    expect(frequent!.message).toContain('3')
    expect(frequent!.overflow).toBe(1)
    // 恰好三处：词面「空气仿佛凝固」1 + 频控词「缓缓」超限 1 + 段末总结升华结构模式 1。
    // 第二行的「他知道，从这一刻起」被结构模式整行归并，不再单独计一次（重叠最长优先）。
    expect(out.flavor!.hits).toBe(3)
  })

  it('频控词上限内不报（刻意笔法容忍）', async () => {
    const out = await flavor(body('他缓缓抬头，看了一眼，又缓缓低下头去。'))
    expect(out.flavor!.hits).toBe(0)
    expect(out.flavor!.issues).toEqual([])
  })

  it('频控词按全章累计计（跨段重复是最典型的 AI 味，单行计数会让它漏检）', async () => {
    // 「缓缓」4 次分散在 4 段、每段 1 次：全章 4 > 词库上限 3，必须报且每词只报一条
    const out = await flavor(body('他缓缓抬头。', '风缓缓吹过。', '云缓缓散开。', '灯缓缓熄灭。'))
    const frequent = out.flavor!.issues.filter(issue => issue.rule === '缓缓')
    expect(frequent).toHaveLength(1)
    expect(frequent[0].overflow).toBe(1)
    expect(frequent[0].message).toContain('本章已出现 4 次')
    expect(frequent[0].line).toBe(3)
    expect(out.flavor!.hits).toBe(1)
  })

  it('书面语替换参考节的词不参与扫描', async () => {
    const out = await flavor(body('平台赋能了整条街，团队抓手很硬。'))
    expect(out.flavor!.issues.some(issue => issue.rule.includes('赋能') || issue.rule.includes('抓手'))).toBe(false)
  })

  it('密度超阈值时 issues 给出按全量命中算出的结论（不从截断条目回算）', async () => {
    // 关键回归：250 处命中（> maxIssuesPerFile）+ 干净填充把可见字符拉到 75000。
    // 全量口径 250/75000×1000=3.33 > 阈值 3；截断口径 200/75000×1000=2.67 ≤ 3。
    // 两种口径判定相反——若密度从截断后的 issues 回算，AI 味最重的文件恰好判过。
    const hits = '五味杂陈。'.repeat(250)
    const padding = '今天赶集。'.repeat(14750)
    const out = await flavor(body(hits, padding))
    // 条目照常封顶，密度与命中数走全量
    expect(out.flavor!.issues).toHaveLength((await lexicon()).maxIssuesPerFile)
    expect(out.flavor!.truncated).toBe(250 - (await lexicon()).maxIssuesPerFile)
    expect(out.flavor!.hits).toBe(250)
    expect(out.flavor!.hitsPer1000).toBeCloseTo(3.33, 2)
    expect(out.flavor!.hitsPer1000).toBeGreaterThan(out.flavor!.threshold)
  })

  it('阈值单一真源是词库的 hitsPer1000Max，无调用侧覆盖入口', async () => {
    // 阈值只从词库读（scan-config）。此前 BodyInspectOptions 带一个 maxHitsPer1000
    // 字段，宿主与工具都在传，实际零消费——模型传 max_hits_per_1000 求「零容忍」时
    // 返回的 threshold 纹丝不动，是典型的假能力。该字段已删除，工作流判定项自带
    // 的 maxHitsPer1000 在 checks.ts 内自行比阈值，不经本模块。
    const text = body('空气仿佛凝固了，他缓缓抬头。')
    const out = await flavor(text)
    expect(out.flavor!.threshold).toBe((await lexicon()).hitsPer1000Max)
    // 换一份阈值不同的词库，threshold 随之改变（证明确由词库驱动）
    const loosened = await flavor(text, { hitsPer1000Max: 100 })
    expect(loosened.flavor!.threshold).toBe(100)
  })

  it('缺词库即抛错（调用方须先判不可用，不静默给出「无 AI 味」的假结论）', () => {
    expect(() => inspectBody(body('正文。'), 'flavor')).toThrow(/缺少词库/)
  })

  it('条目封顶后的频控词超限只计入 truncated（不进 issues，密度仍走全量命中）', () => {
    // 条目上限压到 1：首段的词面命中占满条目位，次段的频控词超限只能记进截断计数
    const capped: FlavorLexicon = {
      hitsPer1000Max: 1000,
      maxIssuesPerFile: 1,
      phrases: [{ word: '绝美', suggestion: '改成具体描写' }],
      frequent: [{ word: '缓缓', max: 1, suggestion: '换个动词' }],
    }
    const out = inspectBody(body('这景色绝美。', '他缓缓抬头，又缓缓低头。'), 'flavor', { lexicon: capped })
    expect(out.flavor!.issues).toHaveLength(1)
    expect(out.flavor!.issues[0].rule).toBe('绝美')
    expect(out.flavor!.truncated).toBe(1)
    expect(out.flavor!.hits).toBe(2)
  })
})

describe('格式判定', () => {
  // 标题行、空行与段首缩进都由宿主装配器施加，判定不重复检查这三项；
  // 这里钉的是装配器管不到、只有模型能写坏的那部分：行内字符与标点。
  const BLOCK = '第一章 夜谈\n\n　　他把杯子推到桌子对面。杯底磕出一声闷响。\n'
  const rules = (findings: { rule: string }[]): string[] => findings.map(item => item.rule)

  it('没有标题行的空文本（只剩空白）：零 blocker、零字数、零段落（不因解析不出标题而抛错）', () => {
    for (const empty of ['', '   \n', '\n\n\n']) {
      expect(splitBodyParagraphs(empty).paragraphs, JSON.stringify(empty)).toEqual([])
      expect(splitBodyParagraphs(empty).title, JSON.stringify(empty)).toBe('')
    }
    // 空文本（无空白坏点）在三个模式下都零结论
    for (const empty of ['', '\n\n\n']) {
      expect(inspectBody(empty, 'format').blockers, JSON.stringify(empty)).toEqual([])
      expect(inspectBody(empty, 'words').words!.count, JSON.stringify(empty)).toBe(0)
    }
  })

  it('合规正文零 blocker', () => {
    const out = inspectBody(BLOCK, 'format')
    expect(out.blockers).toEqual([])
    expect(out.candidates).toEqual([])
    expect(out.stats.han).toBeGreaterThan(0)
  })

  it('段落之间的多余空行阻断（标题后那一个空行不算）', () => {
    expect(rules(inspectBody(BLOCK, 'format').blockers)).not.toContain('blank-line-in-body')
    const out = inspectBody('第一章 夜谈\n\n　　甲。\n\n　　乙。\n', 'format')
    expect(rules(out.blockers)).toContain('blank-line-in-body')
  })

  it('行尾空白阻断', () => {
    expect(rules(inspectBody('第一章 夜谈\n\n　　他走了。 \n', 'format').blockers)).toContain('trailing-space')
  })

  it('连续 3 个以上半角空格阻断', () => {
    expect(rules(inspectBody('第一章 夜谈\n\n　　他走了。   然后回来。\n', 'format').blockers)).toContain('multi-space')
  })

  it('中文正文用英文引号只进风格候选，不阻断', () => {
    const out = inspectBody('第一章 夜谈\n\n　　他说"走吧"。\n', 'format')
    expect(rules(out.blockers)).not.toContain('ascii-quote')
    expect(rules(out.candidates)).toContain('ascii-quote')
  })

  it('全角字母数字只进风格候选', () => {
    const out = inspectBody('第一章 夜谈\n\n　　他记下编号Ａ１。\n', 'format')
    expect(rules(out.blockers)).not.toContain('fullwidth-alnum')
    expect(rules(out.candidates)).toContain('fullwidth-alnum')
    // 命中行号与可执行建议一并给出（模型据此逐处改写）
    const hit = out.candidates.find(item => item.rule === 'fullwidth-alnum')!
    expect(hit.line).toBe(3)
    expect(hit.message).toContain('全角')
  })

  it('零宽字符阻断（含零宽空格/连接符/BOM，落盘后肉眼看不见但会污染检索与校对）', () => {
    // 三种零宽字符：正文里看不见，字形与检索都受影响，故一律阻断（真源 ZERO_WIDTH 字符集）
    for (const invisible of ['\u200C', '\u200D', '\uFEFF']) {
      const out = inspectBody(`第一章 夜谈\n\n　　他${invisible}走了。\n`, 'format')
      expect(rules(out.blockers), invisible.codePointAt(0)!.toString(16)).toContain('zero-width')
    }
  })

  it('字符完整性坏点阻断（与落盘闸门同源：解码失败标记不进正文）', () => {
    // 替换字符 U+FFFD 是解码失败的占位符，落盘闸门与正文体检共用同一份判定
    const out = inspectBody('第一章 夜谈\n\n　　他推门。\uFFFD\n', 'format')
    expect(rules(out.blockers)).toContain('character-integrity')
    const hit = out.blockers.find(item => item.rule === 'character-integrity')!
    expect(hit.line).toBe(3)
    expect(hit.excerpt).toContain('\uFFFD')
  })

  it('表情符号只进风格候选', () => {
    expect(rules(inspectBody('第一章 夜谈\n\n　　他走了。\n', 'format').candidates)).not.toContain('emoji')
    expect(rules(inspectBody('第一章 夜谈\n\n　　他走了。🙂\n', 'format').candidates)).toContain('emoji')
  })

  it('HTML 标签与 Markdown 标记阻断', () => {
    expect(rules(inspectBody('第一章 夜谈\n\n　　他走了。<b>走了</b>\n', 'format').blockers)).toContain('html-tag')
    expect(rules(inspectBody('第一章 夜谈\n\n　　**他走了**\n', 'format').blockers)).toContain('markdown-mark')
    for (const markdown of ['[链接](https://example.com)', '![图](cover.png)', '*斜体*', '~~删除~~']) {
      expect(rules(inspectBody(`第一章 夜谈\n\n　　${markdown}\n`, 'format').blockers)).toContain('markdown-mark')
    }
  })

  it('有序列表短序号仍判 Markdown（1./10./100.）', () => {
    for (const line of ['1. 先做这件事', '10. 再做那件事', '100. 最后收尾']) {
      expect(rules(inspectBody(`第一章 夜谈\n\n　　${line}\n`, 'format').blockers)).toContain('markdown-mark')
    }
  })

  it('以年份开头的正文段落不算 Markdown（装配器刻意保留的形态不得被门禁拒收）', () => {
    // 装配器 `firstLineIsTitle` 只把「数值等于本章章号」或「与文件名标题同文」的 N. 形态
    // 当标题行消费，其余整段保留为正文——「1988. 冬。」正是它刻意保留的散文形态。
    // 门禁若按 `\d+\.` 判 Markdown，就会拒收装配器自己产出的合法正文（两个同源口径互相打架）。
    for (const line of [
      '1988. 冬天来得早。',
      '1999. 那年夏天，村口的槐树被雷劈了。',
      '2024. 他终于回到了这条街。',
      '10000. 距离那年已经过去很久。',
    ]) {
      expect(rules(inspectBody(`第一章 夜谈\n\n　　${line}\n`, 'format').blockers)).not.toContain('markdown-mark')
    }
  })

  it('标点堆叠进候选（可读性，交语境判断，不阻断）', () => {
    const out = inspectBody('第一章 夜谈\n\n　　他走了！！！！\n', 'format')
    expect(rules(out.candidates).length).toBeGreaterThan(0)
    expect(rules(out.blockers)).not.toContain('punctuation-stack')
  })

  it('英文词内半角与半角连字符进候选（角色外文台词属有意穿插）', () => {
    const out = inspectBody('第一章 夜谈\n\n　　他喊了一声 well-known。\n', 'format')
    expect(rules(out.candidates).length).toBeGreaterThan(0)
  })

  it('超长无标点行进候选（阈值真源 constants.bodyInspect.longLineNoPunctChars）', () => {
    const long = '他'.repeat(C().bodyInspect.longLineNoPunctChars + 5)
    const out = inspectBody(`第一章 夜谈\n\n　　${long}\n`, 'format')
    expect(rules(out.candidates).length).toBeGreaterThan(0)
  })

  it('繁体占比进候选（超阈值才报，需注入繁简字表；不阻断）', () => {
    const text = `第一章 夜談\n\n　　${'這個故事'.repeat(20)}\n`
    const out = inspectBody(text, 'format', { traditionalChars: new Set(['這', '個', '談']) })
    expect(rules(out.candidates).length).toBeGreaterThan(0)
    expect(rules(out.blockers)).not.toContain('traditional-ratio')
  })

  it('剧本正文（.script）字符完整性坏点阻断：rule=character-integrity，带行号与摘录', () => {
    const scriptPath = `${C().dirNames.screenplayBody}/0001-夜雨.script`
    const broken = `〔集〕第1集 夜雨\n\n场1 内景 房间 夜\n人物：甲\n\n> 坏\uFFFD字。\n`
    const out = inspectBody(broken, 'format', { path: scriptPath })
    const hit = out.blockers.find(item => item.rule === 'character-integrity')
    expect(hit).toBeTruthy()
    expect(hit!.line).toBe(6)
    expect(hit!.excerpt).toContain('\uFFFD')
    expect(hit!.message).toContain('字符完整性问题')
  })

  it('正文与规范装配仅换行符差异（CRLF）：命中 body-canonical-line-ending 而非逐行 body-canonical', () => {
    const bodyPath = `${C().dirNames.mainText}/0001-夜雨.txt`
    const canonical = assembleBody(bodyPath, '第一章 夜谈\n\n　　他把杯子推到桌子对面。\n')
    const crlf = canonical.replace(/\n/g, '\r\n')
    expect(crlf).not.toBe(canonical)

    const out = inspectBody(crlf, 'format', { path: bodyPath })
    expect(rules(out.blockers)).toContain('body-canonical-line-ending')
    expect(rules(out.blockers)).not.toContain('body-canonical')
    const hit = out.blockers.find(item => item.rule === 'body-canonical-line-ending')!
    expect(hit.line).toBe(1)
    expect(hit.message).toContain('LF')
  })
})

describe('字数判定', () => {
  it('字数口径恒等于 shared/word-count 的 countWords 对全文求值（含章节标题行）', () => {
    // 不断言具体数字而断言「等于单一真源对同一输入的值」：口径归 shared/word-count 定义，
    // 本模块只负责把全文喂进去。数字变了该由 word-count 的用例负责解释。
    // 统计输入是全文（含标题行），此前经 bodyText 剔除标题行，与编辑器状态栏差一个标题量级。
    const full = body('你好，世界abc123！')
    expect(inspectBody(full, 'words').stats.words).toBe(countWords(full))
  })

  it('标题行计入字数（显式反证：多于只算正文段）', () => {
    const paragraph = '他把杯子推到桌子对面。'
    const full = body(paragraph)
    const words = inspectBody(full, 'words').stats.words
    expect(words).toBe(countWords(full))
    expect(words).toBeGreaterThan(countWords(paragraph))
  })

  it('多段合计（段落之间的换行不计字，但标题行计入）', () => {
    const full = body('甲乙丙。', '丁戊己。')
    const out = inspectBody(full, 'words')
    expect(out.stats.words).toBe(countWords(full))
    // 全文口径 = 标题行 + 两段正文（换行不计字）
    expect(out.stats.words).toBe(countWords('第一章 夜谈') + countWords('甲乙丙。') + countWords('丁戊己。'))
  })

  it('无区间即不做判定（count 照常给出）', () => {
    const out = inspectBody(body('正文内容。'), 'words')
    expect(out.words!.within).toBe(true)
    expect(out.words!.range).toEqual({ min: 0, max: Number.POSITIVE_INFINITY })
  })

  it('区间外判不过（宿主工具与工作流判定共用同一把尺）', () => {
    expect(inspectBody(body('正文内容。'), 'words', { range: { min: 2000, max: 4000 } }).words!.within).toBe(false)
    expect(inspectBody(body('正文内容。'), 'words', { range: { min: 1, max: 100 } }).words!.within).toBe(true)
  })
})

describe('统一入口分派', () => {
  it('三个模式各自回填 mode 与对应结论段', () => {
    expect(inspectBody(body('正文。'), 'format').mode).toBe('format')
    expect(inspectBody(body('正文。'), 'words').mode).toBe('words')
  })
})
