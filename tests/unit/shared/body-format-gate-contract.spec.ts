/**
 * 装配器 × 格式硬门禁 的跨模块不变量（真实缺陷回归）
 *
 * 承诺：「落盘闸门与工作流硬门禁同一口径」——`shared/body-format.ts` 装配出的正文，
 * 必须能通过 `shared/body-inspect.ts` 的 `format` 硬门禁。两者各写一份正则，
 * 口径一旦漂移就会出现「装配器产出的合法正文被自己的门禁拒收」。
 *
 * 实际抓到过的漂移：装配器明确规定 `1988. 冬。` 这类年份开头段落**保留为正文**
 * （`body-format.spec.ts` 的「1988. 冬天来得早。」用例钉住该语义），而门禁的
 * Markdown 行首形态用 `\d+\.` 把它当有序列表硬失败——模型按契约写出的年份开场白
 * 会整轮被拒，且重试也永远过不了（确定性误判，不是偶发）。
 *
 * 本文件只断言「装配 → 门禁」这条链，不重复各自的单元细节。
 */
import { describe, expect, it } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import { assembleBody, prepareBodyText } from '../../../src/shared/body-format.js'
import { inspectBody } from '../../../src/shared/body-inspect.js'
import { countWords } from '../../../src/shared/word-count.js'

const bodyDir = C().dirNames.mainText
const ext = C().dirNames.bodyFileExt

/** 典型正文路径：文件名章号与标题段都由装配器消费 */
const bodyPath = (number: number, title: string): string => `${bodyDir}/${String(number).padStart(4, '0')}-${title}${ext}`

function formatBlockers(text: string, path: string): string[] {
  return inspectBody(text, 'format', { path }).blockers.map(finding => `${finding.rule}@${finding.line}`)
}

describe('装配器产物必须通过格式硬门禁', () => {
  const cases: Array<{ name: string; path: string; lines: string[]; expectTitle: string }> = [
    {
      name: '标准两段（模型带标题行）',
      path: bodyPath(7, '雪夜'),
      lines: ['第七章 雪夜', '他推开门。', '雨声灌了进来。'],
      expectTitle: '第7章 雪夜',
    },
    {
      name: '模型漏写标题行（首段直接是正文）',
      path: bodyPath(7, '雪夜'),
      lines: ['他推开门。', '雨声灌了进来。'],
      expectTitle: '第7章 雪夜',
    },
    {
      name: '年份开场的首段（装配器刻意保留的散文形态）',
      path: bodyPath(7, '雪夜'),
      lines: ['第七章 雪夜', '1988. 冬天来得早。', '他推开门。'],
      expectTitle: '第7章 雪夜',
    },
    {
      name: '年份开场的首段且模型漏写标题行',
      path: bodyPath(7, '雪夜'),
      lines: ['1999. 那年夏天，村口的槐树被雷劈了。', '雨声灌了进来。'],
      expectTitle: '第7章 雪夜',
    },
    {
      name: '段内空行与行尾空白（装配器归一后应合规）',
      path: bodyPath(7, '雪夜'),
      lines: ['第七章 雪夜', '第一段。', '', '   ', '第三段。   '],
      expectTitle: '第7章 雪夜',
    },
    {
      name: '中文数字章号文件名',
      path: bodyPath(26, '二十六'),
      lines: ['第二十六章 二十六', '　　雨落在铁皮棚上。'],
      expectTitle: '第26章 二十六',
    },
  ]

  for (const item of cases) {
    it(`${item.name}：装配 → 门禁 全链通过且幂等`, () => {
      const assembled = assembleBody(item.path, item.lines.join('\n'))
      // 装配产物必须过门禁（这是本文件的核心断言）
      expect(formatBlockers(assembled, item.path)).toEqual([])
      // 幂等：同一产物再装配一次不变（重复落盘不会漂移）
      expect(assembleBody(item.path, assembled)).toBe(assembled)
      // 标题行按文件名装配（序号与标题都以文件名为真源）
      expect(assembled.split('\n')[0]).toBe(item.expectTitle)
    })
  }

  it('年份开场的正文段不被当作标题吞掉，也不被门禁拒收', () => {
    const path = bodyPath(7, '雪夜')
    const assembled = assembleBody(path, ['第七章 雪夜', '1988. 冬天来得早。'].join('\n'))
    // 段落在盘上必须还在（不是被当标题消费掉）
    expect(assembled).toContain('1988. 冬天来得早。')
    // 且必须过门禁
    expect(formatBlockers(assembled, path)).toEqual([])
  })

  it('装配后的字数与 countWords 口径一致（标题行计入，空行不计）', () => {
    const path = bodyPath(7, '雪夜')
    const assembled = assembleBody(path, ['第七章 雪夜', '他推开门。'].join('\n'))
    // 精确产物形态（标题行 + 唯一空行 + 两个全角空格缩进 + 尾随换行），避免只断言 > 0 的弱断言
    expect(assembled).toBe('第7章 雪夜\n\n　　他推开门。\n')
    // 标题 5 字 + 正文 5 字（含句号），空行与全角缩进空白不计
    expect(countWords(assembled)).toBe(10)
    expect(countWords(assembled)).toBe(countWords(assembled.normalize('NFC')))
  })

  it('prepareBodyText 对正文路径走装配、对非正文路径原样返回', () => {
    const path = bodyPath(7, '雪夜')
    const prepared = prepareBodyText(path, '第七章 雪夜\n1988. 冬天来得早。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.content).toContain('1988. 冬天来得早。')
    expect(formatBlockers(prepared.content, path)).toEqual([])

    const plain = prepareBodyText('总纲/00-总纲.md', '# 总纲\n\n- 列表项\n')
    expect(plain.ok).toBe(true)
    if (!plain.ok) return
    // 非正文不做格式归一（Markdown 在这里是合法内容）
    expect(plain.content).toBe('# 总纲\n\n- 列表项\n')
  })

  it('正文格式硬门禁仍拦真正的 Markdown（修复不放水）', () => {
    const path = bodyPath(7, '雪夜')
    for (const markdown of ['**加粗**', '- 列表项', '> 引用', '| 表格 |', '[链接](https://example.com)']) {
      const text = `${assembleBody(path, ['第七章 雪夜', '正常段落。'].join('\n'))}　　${markdown}\n`
      expect(formatBlockers(text, path)).toContain('markdown-mark@4')
    }
  })
})
