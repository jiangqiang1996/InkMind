import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import {
  applyMarkdownBlockFormat,
  applyMarkdownHeading,
  applyMarkdownInlineFormat,
  applyMarkdownInsert,
  applyMarkdownTable,
  continueMarkdownList,
  indentMarkdownListLines,
  parseMarkdownListLine
} from '../../../src/renderer/utils/markdown-formatting'

describe('markdown formatting', () => {
  it('wraps selected text with bold markers', () => {
    const result = applyMarkdownInlineFormat('hello world', 6, 11, 'bold')

    expect(result.content).toBe('hello **world**')
    expect(result.selectionFrom).toBe(8)
    expect(result.selectionTo).toBe(13)
  })
  it('wraps selected text with italic markers', () => {
    const result = applyMarkdownInlineFormat('hello world', 6, 11, 'italic')

    expect(result.content).toBe('hello *world*')
    expect(result.selectionFrom).toBe(7)
    expect(result.selectionTo).toBe(12)
  })

  it('wraps selected text with underline markers', () => {
    const result = applyMarkdownInlineFormat('hello world', 6, 11, 'underline')

    expect(result.content).toBe('hello <u>world</u>')
    expect(result.selectionFrom).toBe(9)
    expect(result.selectionTo).toBe(14)
  })

  it('toggles bold off when markers surround the selection', () => {
    // 应用加粗后选区停在标记内侧（'hello **world**' 的 'world'），再次加粗应剔除标记还原纯文本
    const result = applyMarkdownInlineFormat('hello **world**', 8, 13, 'bold')

    expect(result.content).toBe('hello world')
    expect(result.changeFrom).toBe(6)
    expect(result.changeTo).toBe(15)
    expect(result.replacement).toBe('world')
    expect(result.selectionFrom).toBe(6)
    expect(result.selectionTo).toBe(11)
  })

  it('toggles bold off when the selection itself carries the markers', () => {
    const result = applyMarkdownInlineFormat('**world**', 0, 9, 'bold')

    expect(result.content).toBe('world')
    expect(result.replacement).toBe('world')
    expect(result.selectionFrom).toBe(0)
    expect(result.selectionTo).toBe(5)
  })

  it('toggles underline off with asymmetric markers', () => {
    const result = applyMarkdownInlineFormat('a <u>x</u> b', 5, 6, 'underline')

    expect(result.content).toBe('a x b')
    expect(result.changeFrom).toBe(2)
    expect(result.changeTo).toBe(10)
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(3)
  })

  it('does not strip bold markers when toggling italic', () => {
    // '*' 是 '**' 的前缀：italic 剔除须按星号连长度判定，不得把加粗标记剥成半截
    const result = applyMarkdownInlineFormat('**world**', 2, 7, 'italic')

    expect(result.content).toBe('***world***')
    expect(result.selectionFrom).toBe(3)
    expect(result.selectionTo).toBe(8)
  })

  it('空选区插入标记对且光标居中（行内格式友好骨架）', () => {
    // 设计 §5：行内格式空选区 = 插标记对、光标居中，作者可直接输入内容
    const result = applyMarkdownInlineFormat('hello', 5, 5, 'underline')

    expect(result.content).toBe('hello<u></u>')
    expect(result.replacement).toBe('<u></u>')
    expect(result.selectionFrom).toBe(8)
    expect(result.selectionTo).toBe(8)
  })

  it('空选区加粗插入 **** 且光标居中', () => {
    const result = applyMarkdownInlineFormat('', 0, 0, 'bold')

    expect(result.content).toBe('****')
    expect(result.replacement).toBe('****')
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(2)
  })

  it('光标所在行应用标题（不选整行，光标落在标题文本末尾）', () => {
    const result = applyMarkdownHeading('Existing title', 0, 0, 2)

    expect(result.content).toBe('## Existing title')
    expect(result.replacement).toBe('## Existing title')
    expect(result.selectionFrom).toBe('## Existing title'.length)
    expect(result.selectionTo).toBe('## Existing title'.length)
  })

  it('光标落在空行时标题 no-op（与块级格式空行语义一致）', () => {
    const content = 'A\n\nB'
    const result = applyMarkdownHeading(content, 2, 2, 2)

    expect(result.content).toBe(content)
    expect(result.replacement).toBe('')
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(2)
  })

  it('applies a heading to the selected line and removes its old level', () => {
    const content = 'Intro\n## Existing title\nBody'
    const result = applyMarkdownHeading(content, 8, 22, 4)

    expect(result.content).toBe('Intro\n#### Existing title\nBody')
    expect(result.replacement).toBe('#### Existing title')
  })

  it('produces a CodeMirror transaction that replaces and reselects the active range', () => {
    const content = 'Write this sentence.'
    const result = applyMarkdownInlineFormat(content, 6, 10, 'bold')
    const state = EditorState.create({ doc: content })
    const nextState = state.update({
      changes: { from: result.changeFrom, to: result.changeTo, insert: result.replacement },
      selection: { anchor: result.selectionFrom, head: result.selectionTo }
    }).state

    expect(nextState.doc.toString()).toBe('Write **this** sentence.')
    expect(nextState.sliceDoc(nextState.selection.main.from, nextState.selection.main.to)).toBe('this')
  })

  it('applies a heading to multiple selected lines, stripping existing prefixes', () => {
    const content = 'Intro\n## Line A\n### Line B\nBody'
    const result = applyMarkdownHeading(content, 6, 23, 3)

    expect(result.content).toBe('Intro\n### Line A\n### Line B\nBody')
    expect(result.replacement).toBe('### Line A\n### Line B')
    expect(result.selectionFrom).toBe(10)
    expect(result.selectionTo).toBe(27)
  })

  it('applies a heading at the end of content without a trailing newline', () => {
    const content = 'Intro\nFinal line'
    const result = applyMarkdownHeading(content, 6, 16, 2)

    expect(result.content).toBe('Intro\n## Final line')
    expect(result.replacement).toBe('## Final line')
  })

  it('applies a heading to a line that has no existing heading prefix', () => {
    const content = 'Plain line\nBody'
    const result = applyMarkdownHeading(content, 0, 10, 1)

    expect(result.content).toBe('# Plain line\nBody')
    expect(result.replacement).toBe('# Plain line')
  })

  it('keeps the selected heading text selected after changing its level', () => {
    const content = '## Existing title'
    const result = applyMarkdownHeading(content, 3, content.length, 4)
    const state = EditorState.create({ doc: content })
    const nextState = state.update({
      changes: { from: result.changeFrom, to: result.changeTo, insert: result.replacement },
      selection: { anchor: result.selectionFrom, head: result.selectionTo }
    }).state

    expect(nextState.doc.toString()).toBe('#### Existing title')
    expect(nextState.sliceDoc(nextState.selection.main.from, nextState.selection.main.to)).toBe('Existing title')
  })

  it('returns unchanged semantics when the selection covers only blank lines', () => {
    // 第 3 轮「空行原样保留」后全空行选区不发生任何变换：不得产出越过文档末尾的 selectionFrom；
    // no-op 保留原选区（文档未变，调用方不应移动选区）：selectionFrom/To = 原 (from, to)
    const content = 'A\n\n'
    const result = applyMarkdownHeading(content, 2, 3, 2)

    expect(result.content).toBe(content)
    expect(result.replacement).toBe('')
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(3)
    // 调用方以该结果构造事务不得抛 RangeError（回归钉住：修复前 selectionFrom=5 > 文档长度 3）
    const state = EditorState.create({ doc: content })
    expect(() => state.update({
      changes: { from: result.changeFrom, to: result.changeTo, insert: result.replacement },
      selection: { anchor: result.selectionFrom, head: result.selectionTo }
    })).not.toThrow()
  })

  it('skips the preserved leading blank line when computing the new selection', () => {
    const content = 'A\n\nB'
    const result = applyMarkdownHeading(content, 2, 4, 2)

    expect(result.content).toBe('A\n\n## B')
    // 首行空行原样保留（无前缀）：选区起点跳过该行与首个标题前缀，与首行非空时的推导同构
    expect(result.selectionFrom).toBe(6)
    const state = EditorState.create({ doc: content })
    const nextState = state.update({
      changes: { from: result.changeFrom, to: result.changeTo, insert: result.replacement },
      selection: { anchor: result.selectionFrom, head: result.selectionTo }
    }).state

    expect(nextState.sliceDoc(nextState.selection.main.from, nextState.selection.main.to)).toBe('B')
  })
  it('rejects invalid heading levels and ranges', () => {
    expect(() => applyMarkdownHeading('title', 0, 5, 0)).toThrow('标题级别')
    expect(() => applyMarkdownHeading('title', 0, 5, 7)).toThrow('标题级别')
    expect(() => applyMarkdownHeading('title', 0, 5, Number.NaN)).toThrow('标题级别')
    expect(() => applyMarkdownInlineFormat('title', 4, 2, 'bold')).toThrow('选区范围')
  })
})

describe('applyMarkdownInlineFormat 单星号连长保护', () => {
  it('整选 ** 不剔除：星号连长不等于 1，按包裹处理', () => {
    // italic 剔除须星号连长度恰为 1：'**' 两端星号连长为 2（bold 标记的半截），不得误剥
    const result = applyMarkdownInlineFormat('**', 0, 2, 'italic')
    expect(result.content).toBe('****')
  })

  it('整选 *ab* 剔除：两端单星号恰为 italic 标记本体', () => {
    const result = applyMarkdownInlineFormat('*ab*', 0, 4, 'italic')
    expect(result.content).toBe('ab')
  })

  it('整选 **world** 不剔除：两端星号连长均为 2，按包裹处理', () => {
    // 整选含加粗标记时 italic 按包裹语义再加一层（'***world***'），不得把加粗剥成斜体
    const result = applyMarkdownInlineFormat('**world**', 0, 9, 'italic')
    expect(result.content).toBe('***world***')
    expect(result.selectionFrom).toBe(1)
    expect(result.selectionTo).toBe(10)
  })

  it('整选 ***x*** 剔除一层斜体：复合标记退为加粗（连长奇偶判定，不得反复包裹）', () => {
    const result = applyMarkdownInlineFormat('***world***', 0, 11, 'italic')
    expect(result.content).toBe('**world**')
  })

  it('选区停在 ***x*** 内侧再次触发 italic → 退为 **x**（外侧连长奇数才剔除）', () => {
    const result = applyMarkdownInlineFormat('***world***', 3, 8, 'italic')
    expect(result.content).toBe('**world**')
  })
})

describe('applyMarkdownInlineFormat 删除线与行内代码', () => {
  it('用删除线标记包裹选中文本', () => {
    const result = applyMarkdownInlineFormat('hello world', 6, 11, 'strikethrough')

    expect(result.content).toBe('hello ~~world~~')
    expect(result.replacement).toBe('~~world~~')
    expect(result.selectionFrom).toBe(8)
    expect(result.selectionTo).toBe(13)
  })

  it('选区自身带删除线标记时切换剥除', () => {
    const result = applyMarkdownInlineFormat('~~world~~', 0, 9, 'strikethrough')

    expect(result.content).toBe('world')
    expect(result.replacement).toBe('world')
    expect(result.selectionFrom).toBe(0)
    expect(result.selectionTo).toBe(5)
  })

  it('删除线标记紧贴选区外侧时扩大范围剥除', () => {
    const result = applyMarkdownInlineFormat('a ~~x~~ b', 4, 5, 'strikethrough')

    expect(result.content).toBe('a x b')
    expect(result.changeFrom).toBe(2)
    expect(result.changeTo).toBe(7)
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(3)
  })

  it('用行内代码标记包裹选中文本', () => {
    const result = applyMarkdownInlineFormat('hello world', 6, 11, 'inlineCode')

    expect(result.content).toBe('hello `world`')
    expect(result.replacement).toBe('`world`')
    expect(result.selectionFrom).toBe(7)
    expect(result.selectionTo).toBe(12)
  })

  it('选区自身带行内代码标记时切换剥除', () => {
    const result = applyMarkdownInlineFormat('`world`', 0, 7, 'inlineCode')

    expect(result.content).toBe('world')
    expect(result.replacement).toBe('world')
    expect(result.selectionFrom).toBe(0)
    expect(result.selectionTo).toBe(5)
  })

  it('行内代码标记紧贴选区外侧时扩大范围剥除', () => {
    const result = applyMarkdownInlineFormat('a `x` b', 3, 4, 'inlineCode')

    expect(result.content).toBe('a x b')
    expect(result.changeFrom).toBe(2)
    expect(result.changeTo).toBe(5)
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(3)
  })
})

describe('applyMarkdownBlockFormat 块级行前缀', () => {
  it('为多行选区逐行添加引用前缀', () => {
    const content = 'line one\nline two\nline three'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'quote')

    expect(result.content).toBe('> line one\n> line two\n> line three')
    expect(result.replacement).toBe('> line one\n> line two\n> line three')
    expect(result.changeFrom).toBe(0)
    expect(result.changeTo).toBe(content.length)
    expect(result.selectionFrom).toBe(0)
    expect(result.selectionTo).toBe(result.replacement.length)
  })

  it('全部非空行已带引用前缀时切换剥除', () => {
    const content = '> line one\n> line two'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'quote')

    expect(result.content).toBe('line one\nline two')
    expect(result.replacement).toBe('line one\nline two')
  })

  it('为多行选区添加无序列表前缀', () => {
    const content = 'alpha\nbeta'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'unorderedList')

    expect(result.content).toBe('- alpha\n- beta')
    expect(result.replacement).toBe('- alpha\n- beta')
  })

  it('全部非空行已带无序列表前缀时切换剥除', () => {
    const content = '- alpha\n- beta'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'unorderedList')

    expect(result.content).toBe('alpha\nbeta')
    expect(result.replacement).toBe('alpha\nbeta')
  })

  it('无序列表前缀不把任务列表行视为已带列表前缀', () => {
    // present 的负向前瞻把 '- [ ] ...' 排除在普通无序列表之外，故按未加前缀逐行包裹
    const content = '- [ ] alpha'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'unorderedList')

    expect(result.content).toBe('- - [ ] alpha')
    expect(result.replacement).toBe('- - [ ] alpha')
  })

  it('为多行选区添加有序列表前缀并按 1、2、3 编号', () => {
    const content = 'a\nb\nc'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'orderedList')

    expect(result.content).toBe('1. a\n2. b\n3. c')
    expect(result.replacement).toBe('1. a\n2. b\n3. c')
  })

  it('有序列表编号跳过空行（编号只随非空行递增）', () => {
    const content = 'a\n\nb'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'orderedList')

    expect(result.content).toBe('1. a\n\n2. b')
    expect(result.replacement).toBe('1. a\n\n2. b')
  })

  it('全部非空行已带有序列表前缀时切换剥除', () => {
    const content = '1. a\n2. b'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'orderedList')

    expect(result.content).toBe('a\nb')
    expect(result.replacement).toBe('a\nb')
  })

  it('为多行选区添加任务列表前缀', () => {
    const content = 'a\nb'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'taskList')

    expect(result.content).toBe('- [ ] a\n- [ ] b')
    expect(result.replacement).toBe('- [ ] a\n- [ ] b')
  })

  it('全部非空行已带任务列表前缀时切换剥除（勾选态也算已带前缀）', () => {
    const content = '- [ ] a\n- [x] b'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'taskList')

    expect(result.content).toBe('a\nb')
    expect(result.replacement).toBe('a\nb')
  })

  it('空行原样保留，不产生尾随空格', () => {
    const content = 'a\n\nb'
    const result = applyMarkdownBlockFormat(content, 0, content.length, 'quote')

    expect(result.content).toBe('> a\n\n> b')
    expect(result.replacement).toBe('> a\n\n> b')
  })

  it('空选区按光标所在行添加前缀', () => {
    const content = 'first\nsecond\nthird'
    const result = applyMarkdownBlockFormat(content, 8, 8, 'unorderedList')

    expect(result.content).toBe('first\n- second\nthird')
    expect(result.replacement).toBe('- second')
    expect(result.changeFrom).toBe(6)
    expect(result.changeTo).toBe(12)
    expect(result.selectionFrom).toBe(6)
    expect(result.selectionTo).toBe(14)
  })

  it('选区仅覆盖空行时按 no-op 原样返回并保留选区终点', () => {
    // 无任何非空行参与变换：replacement === slice，返回原文档且 selectionTo 保持为原 to
    const content = 'A\n\n\nB'
    const result = applyMarkdownBlockFormat(content, 2, 3, 'quote')

    expect(result.content).toBe(content)
    expect(result.replacement).toBe('')
    expect(result.changeFrom).toBe(2)
    expect(result.changeTo).toBe(2)
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(3)
  })
})

describe('applyMarkdownInsert 插入类语法', () => {
  it('无选区插入代码块围栏骨架且光标落在围栏内空行', () => {
    const result = applyMarkdownInsert('abc', 1, 1, 'codeBlock')

    expect(result.content).toBe('a```\n```bc')
    expect(result.replacement).toBe('```\n```')
    expect(result.selectionFrom).toBe(5)
    expect(result.selectionTo).toBe(5)
  })

  it('有选区用代码块围栏包裹选中文本，光标落在末行围栏后', () => {
    const result = applyMarkdownInsert('hello', 0, 5, 'codeBlock')

    expect(result.content).toBe('```\nhello\n\n```')
    expect(result.replacement).toBe('```\nhello\n\n```')
    expect(result.selectionFrom).toBe(14)
    expect(result.selectionTo).toBe(14)
  })

  it('applyMarkdownTable 按行列数生成骨架，光标落首格', () => {
    const result = applyMarkdownTable('', 0, 0, 3, 3)
    const skeleton = '|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |'

    expect(result.content).toBe(skeleton)
    expect(result.replacement).toBe(skeleton)
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(2)
  })

  it('applyMarkdownTable：仅 1 行时只出表头与分隔行', () => {
    expect(applyMarkdownTable('', 0, 0, 1, 2).content).toBe('|  |  |\n| --- | --- |')
  })

  it('applyMarkdownTable：列数自由、替换选区并落首格', () => {
    const result = applyMarkdownTable('x', 1, 1, 2, 4)
    expect(result.content).toBe('x|  |  |  |  |\n| --- | --- | --- | --- |\n|  |  |  |  |')
    expect(result.selectionFrom).toBe(3)
  })

  it('applyMarkdownTable：非法行列数钳到最小 1', () => {
    expect(applyMarkdownTable('', 0, 0, 0, 0).content).toBe('|  |\n| --- |')
  })

  it('分割线在行中插入时前后各补一个换行', () => {
    const result = applyMarkdownInsert('abc', 1, 1, 'hr')

    expect(result.content).toBe('a\n---\nbc')
    expect(result.replacement).toBe('\n---\n')
    expect(result.selectionFrom).toBe(6)
    expect(result.selectionTo).toBe(6)
  })

  it('分割线在文档首尾（无相邻字符）插入时不补多余换行', () => {
    const result = applyMarkdownInsert('', 0, 0, 'hr')

    expect(result.content).toBe('---')
    expect(result.replacement).toBe('---')
    expect(result.selectionFrom).toBe(3)
    expect(result.selectionTo).toBe(3)
  })

  it('分割线在文档起点插入时只在右侧补换行', () => {
    const result = applyMarkdownInsert('abc', 0, 0, 'hr')

    expect(result.content).toBe('---\nabc')
    expect(result.replacement).toBe('---\n')
    expect(result.selectionFrom).toBe(4)
  })

  it('分割线在文档末尾插入时只在左侧补换行', () => {
    const result = applyMarkdownInsert('abc', 3, 3, 'hr')

    expect(result.content).toBe('abc\n---')
    expect(result.replacement).toBe('\n---')
    expect(result.selectionFrom).toBe(7)
  })

  it('分割线在已有换行边界插入时不重复补换行', () => {
    // 左邻为换行：左侧不补；右邻为普通字符：右侧补
    const leftNl = applyMarkdownInsert('a\nb', 2, 2, 'hr')
    expect(leftNl.content).toBe('a\n---\nb')
    expect(leftNl.replacement).toBe('---\n')

    // 左邻为普通字符：左侧补；右邻为换行：右侧不补
    const rightNl = applyMarkdownInsert('a\nb', 1, 1, 'hr')
    expect(rightNl.content).toBe('a\n---\nb')
    expect(rightNl.replacement).toBe('\n---')
  })

  it('无选区插入链接骨架 []() 且光标落 [] 内', () => {
    const result = applyMarkdownInsert('abc', 1, 1, 'link')

    expect(result.content).toBe('a[]()bc')
    expect(result.replacement).toBe('[]()')
    expect(result.selectionFrom).toBe(2)
    expect(result.selectionTo).toBe(2)
  })

  it('有选区以选中文本作链接文字，光标落 () 内', () => {
    const result = applyMarkdownInsert('hello', 0, 5, 'link')

    expect(result.content).toBe('[hello]()')
    expect(result.selectionFrom).toBe(8)
    expect(result.selectionTo).toBe(8)
  })

  it('无选区插入图片骨架 ![]() 且光标落 [] 内', () => {
    const result = applyMarkdownInsert('abc', 1, 1, 'image')

    expect(result.content).toBe('a![]()bc')
    expect(result.selectionFrom).toBe(3)
    expect(result.selectionTo).toBe(3)
  })

  it('有选区以选中文本作图片 alt，光标落 () 内', () => {
    const result = applyMarkdownInsert('pic', 0, 3, 'image')

    expect(result.content).toBe('![pic]()')
    expect(result.selectionFrom).toBe(7)
    expect(result.selectionTo).toBe(7)
  })

  it('选区范围无效时抛错', () => {
    expect(() => applyMarkdownInsert('abc', 2, 1, 'hr')).toThrow('选区范围')
    expect(() => applyMarkdownInsert('abc', 0, 9, 'hr')).toThrow('选区范围')
    expect(() => applyMarkdownInsert('abc', 0, 1.5, 'codeBlock')).toThrow('选区范围')
    expect(() => applyMarkdownTable('abc', 2, 1, 2, 2)).toThrow('选区范围')
    expect(() => applyMarkdownBlockFormat('abc', -1, 0, 'quote')).toThrow('选区范围')
    expect(() => applyMarkdownBlockFormat('abc', 2, 1, 'quote')).toThrow('选区范围')
  })
})

describe('parseMarkdownListLine 列表行解析', () => {
  it('有序列表行解析出序号、标记与内容', () => {
    expect(parseMarkdownListLine('1. x')).toEqual({ indent: '', marker: '1. ', ordered: true, number: 1, rest: 'x' })
  })

  it('无序列表三种标记（- * +）同样解析为列表行', () => {
    expect(parseMarkdownListLine('- x')).toEqual({ indent: '', marker: '- ', ordered: false, number: 0, rest: 'x' })
    expect(parseMarkdownListLine('* x')).toEqual({ indent: '', marker: '* ', ordered: false, number: 0, rest: 'x' })
    expect(parseMarkdownListLine('+ x')).toEqual({ indent: '', marker: '+ ', ordered: false, number: 0, rest: 'x' })
  })

  it('嵌套缩进保留在 indent 字段（有序/无序皆可）', () => {
    expect(parseMarkdownListLine('   1. x')).toEqual({ indent: '   ', marker: '1. ', ordered: true, number: 1, rest: 'x' })
    expect(parseMarkdownListLine('  - x')).toEqual({ indent: '  ', marker: '- ', ordered: false, number: 0, rest: 'x' })
  })

  it('非列表行（普通文本、标题、空串、标记后缺空白）返回 null', () => {
    expect(parseMarkdownListLine('text')).toBeNull()
    expect(parseMarkdownListLine('# h')).toBeNull()
    expect(parseMarkdownListLine('')).toBeNull()
    // 标记后必须有空白才算列表行
    expect(parseMarkdownListLine('-x')).toBeNull()
    expect(parseMarkdownListLine('1.x')).toBeNull()
  })
})

describe('continueMarkdownList 列表续行', () => {
  it('无序列表在行尾续行：插入换行 + 同缩进标记', () => {
    const result = continueMarkdownList('- x', 3)!

    expect(result.content).toBe('- x\n- ')
    expect(result.changeFrom).toBe(3)
    expect(result.changeTo).toBe(3)
    expect(result.replacement).toBe('\n- ')
    expect(result.selectionFrom).toBe(6)
    expect(result.selectionTo).toBe(6)
  })

  it('有序列表续行时序号加一', () => {
    const result = continueMarkdownList('3. x', 4)!

    expect(result.content).toBe('3. x\n4. ')
    expect(result.replacement).toBe('\n4. ')
    expect(result.selectionFrom).toBe(8)
    expect(result.selectionTo).toBe(8)
  })

  it('嵌套列表续行保留缩进', () => {
    const result = continueMarkdownList('  - x', 5)!

    expect(result.content).toBe('  - x\n  - ')
    expect(result.replacement).toBe('\n  - ')
  })

  it('任务列表续行补出未勾选 `[ ] ` 标记', () => {
    const result = continueMarkdownList('- [ ] x', 7)!

    expect(result.content).toBe('- [ ] x\n- [ ] ')
    expect(result.replacement).toBe('\n- [ ] ')
    expect(result.selectionFrom).toBe(14)
  })

  it('已勾选任务项续行同样补未勾选标记', () => {
    const result = continueMarkdownList('- [x] done', 10)!

    expect(result.replacement).toBe('\n- [ ] ')
  })

  it('空列表项续行时剥除整行（跳出列表）', () => {
    const result = continueMarkdownList('- ', 2)!

    expect(result.content).toBe('')
    expect(result.changeFrom).toBe(0)
    expect(result.changeTo).toBe(2)
    expect(result.replacement).toBe('')
    expect(result.selectionFrom).toBe(0)
    expect(result.selectionTo).toBe(0)
  })

  it('空任务项续行时同样剥除整行', () => {
    const result = continueMarkdownList('- [ ]', 5)!

    expect(result.content).toBe('')
    expect(result.changeFrom).toBe(0)
    expect(result.changeTo).toBe(5)
    expect(result.replacement).toBe('')
  })

  it('多行内容时只剥除光标所在的空行，其余内容保留', () => {
    const result = continueMarkdownList('- \n正文', 2)!

    expect(result.content).toBe('\n正文')
  })

  it('非列表行返回 null（让位默认回车）', () => {
    expect(continueMarkdownList('普通文本', 2)).toBeNull()
    expect(continueMarkdownList('# 标题', 2)).toBeNull()
  })

  it('光标在行中时于光标处插入续行标记', () => {
    const result = continueMarkdownList('- ab', 3)!

    expect(result.content).toBe('- a\n- b')
    expect(result.changeFrom).toBe(3)
    expect(result.changeTo).toBe(3)
    expect(result.replacement).toBe('\n- ')
    expect(result.selectionFrom).toBe(6)
    expect(result.selectionTo).toBe(6)
  })
})

describe('indentMarkdownListLines 列表缩进/反缩进', () => {
  it('缩进为每个非空行加两个空格', () => {
    const content = '- a\n- b'
    const result = indentMarkdownListLines(content, 0, content.length, false)!

    expect(result.content).toBe('  - a\n  - b')
    expect(result.replacement).toBe('  - a\n  - b')
    expect(result.changeFrom).toBe(0)
    expect(result.changeTo).toBe(content.length)
    expect(result.selectionFrom).toBe(0)
    expect(result.selectionTo).toBe(11)
  })

  it('缩进时空白行原样保留，不产生尾随空格', () => {
    const content = '- a\n\n- b'
    const result = indentMarkdownListLines(content, 0, content.length, false)!

    expect(result.content).toBe('  - a\n\n  - b')
    expect(result.replacement).toBe('  - a\n\n  - b')
    expect(result.selectionTo).toBe(12)
  })

  it('选区内的非列表非空行同样被缩进', () => {
    const content = '- a\nplain'
    const result = indentMarkdownListLines(content, 0, content.length, false)!

    expect(result.replacement).toBe('  - a\n  plain')
  })

  it('反缩进移除最多两个前导空格', () => {
    const content = '  - a\n    - b'
    const result = indentMarkdownListLines(content, 0, content.length, true)!

    expect(result.content).toBe('- a\n  - b')
    expect(result.replacement).toBe('- a\n  - b')
    expect(result.changeFrom).toBe(0)
    expect(result.changeTo).toBe(content.length)
    expect(result.selectionFrom).toBe(0)
    expect(result.selectionTo).toBe(9)
  })

  it('反缩进时单空格行与多空格行各移除至多两个空格', () => {
    const content = ' - a\n   - b'
    const result = indentMarkdownListLines(content, 0, content.length, true)!

    expect(result.replacement).toBe('- a\n - b')
  })

  it('选区不含列表行时返回 null（让位默认 Tab）', () => {
    expect(indentMarkdownListLines('alpha\nbeta', 0, 10, false)).toBeNull()
  })

  it('对无缩进的列表行反缩进无变化时返回 null', () => {
    expect(indentMarkdownListLines('- a\n- b', 0, 7, true)).toBeNull()
  })
})
