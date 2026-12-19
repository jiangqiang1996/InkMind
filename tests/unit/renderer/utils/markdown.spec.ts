import { describe, expect, it } from 'vitest'
import { collectHeadingLines, isTableSeparator, renderMarkdown, stripMarkdownFrontMatter } from '@/renderer/utils/markdown'

// ---------------------------------------------------------------------------
// renderMarkdown
// ---------------------------------------------------------------------------
describe('renderMarkdown', () => {
  // 1. empty / null source
  it('returns empty string for empty source', () => {
    expect(renderMarkdown('')).toBe('')
  })

  it('returns empty string for whitespace-only source', () => {
    expect(renderMarkdown('   \n  \n\t  ')).toBe('')
  })

  // 2. headings h1–h6
  it('renders h1 heading', () => {
    expect(renderMarkdown('# Heading 1')).toBe('<h1 data-source-line="0">Heading 1</h1>')
  })

  it('renders h2 heading', () => {
    expect(renderMarkdown('## Heading 2')).toBe('<h2 data-source-line="0">Heading 2</h2>')
  })

  it('renders h3 heading', () => {
    expect(renderMarkdown('### Heading 3')).toBe('<h3 data-source-line="0">Heading 3</h3>')
  })

  it('renders h4 heading', () => {
    expect(renderMarkdown('#### Heading 4')).toBe('<h4 data-source-line="0">Heading 4</h4>')
  })

  it('renders h5 heading', () => {
    expect(renderMarkdown('##### Heading 5')).toBe('<h5 data-source-line="0">Heading 5</h5>')
  })

  it('renders h6 heading', () => {
    expect(renderMarkdown('###### Heading 6')).toBe('<h6 data-source-line="0">Heading 6</h6>')
  })

  it('does not treat 7 # as heading', () => {
    expect(renderMarkdown('####### Not a heading')).toBe('<p data-source-line="0">####### Not a heading</p>')
  })

  it('requires space after # for heading', () => {
    expect(renderMarkdown('#NoSpace')).toBe('<p data-source-line="0">#NoSpace</p>')
  })

  // 3. code block with language
  it('renders fenced code block with language', () => {
    const input = '```ts\nconst x = 1\n```'
    expect(renderMarkdown(input)).toBe('<pre data-source-line="0"><code class="language-ts">const x = 1</code></pre>')
  })

  // 4. code block without language
  it('renders fenced code block without language', () => {
    const input = '```\nplain text\n```'
    expect(renderMarkdown(input)).toBe('<pre data-source-line="0"><code>plain text</code></pre>')
  })

  // 5. mermaid code block
  it('renders mermaid code block with special class', () => {
    const input = '```mermaid\ngraph TD\n  A-->B\n```'
    expect(renderMarkdown(input)).toBe(
      '<div class="mermaid-diagram" data-source-line="0"><pre>graph TD\n  A--&gt;B</pre></div>'
    )
  })

  it('renders mermaid case-insensitively', () => {
    const input = '```Mermaid\ngraph TD\n```'
    expect(renderMarkdown(input)).toBe(
      '<div class="mermaid-diagram" data-source-line="0"><pre>graph TD</pre></div>'
    )
  })

  // 6. sequential code blocks (open/close)
  it('handles sequential code blocks', () => {
    const input = '```js\nconst a = 1\n```\n\n```py\nb = 2\n```'
    expect(renderMarkdown(input)).toBe(
      '<pre data-source-line="0"><code class="language-js">const a = 1</code></pre>\n<pre data-source-line="4"><code class="language-py">b = 2</code></pre>'
    )
  })

  it('handles unclosed code block at end of input', () => {
    const input = '```js\nconst a = 1'
    expect(renderMarkdown(input)).toBe(
      '<pre data-source-line="0"><code class="language-js">const a = 1</code></pre>'
    )
  })

  // streaming 未闭合围栏防闪烁：EOF 兜底只要围栏已开启即渲染（空 buffer 渲染空 pre），
  // 再馈入内容时同一 code 块递增而非从 0 重现
  it('renders an unclosed fence from the moment it opens and grows incrementally', () => {
    expect(renderMarkdown('```js')).toBe('<pre data-source-line="0"><code class="language-js"></code></pre>')
    expect(renderMarkdown('```js\n')).toBe('<pre data-source-line="0"><code class="language-js"></code></pre>')
    expect(renderMarkdown('```js\nconst a = 1')).toBe(
      '<pre data-source-line="0"><code class="language-js">const a = 1</code></pre>'
    )
  })

  // 7. table: header + rows — both separator forms are supported: empty-cell rows (| | |)
  //    and GFM --- rows (three or more hyphens per cell, optional colon alignment)
  it('renders table with header and rows', () => {
    const input = '| Name | Age |\n| | |\n| Alice | 30 |\n| Bob | 25 |'
    const result = renderMarkdown(input)
    expect(result).toContain('<div class="md-table-wrap" data-source-line="0">')
    expect(result).toContain('<table class="md-table">')
    expect(result).toContain('<thead><tr>')
    expect(result).toContain('<th>Name</th>')
    expect(result).toContain('<th>Age</th>')
    expect(result).toContain('<tbody>')
    expect(result).toContain('<td>Alice</td>')
    expect(result).toContain('<td>30</td>')
    expect(result).toContain('<td>Bob</td>')
    expect(result).toContain('<td>25</td>')
    expect(result).toContain('</tbody>')
    expect(result).toContain('</table>')
  })

  // 8. table: header only (no rows)
  it('renders table with header only and no tbody', () => {
    const input = '| Name | Age |\n| | |'
    const result = renderMarkdown(input)
    expect(result).toContain('<div class="md-table-wrap" data-source-line="0">')
    expect(result).toContain('<table class="md-table">')
    expect(result).toContain('<thead><tr>')
    expect(result).toContain('<th>Name</th>')
    expect(result).toContain('<th>Age</th>')
    expect(result).not.toContain('<tbody>')
  })

  // 9. table: separator detection — empty-cell separators and colon-aligned separators
  it('detects empty-cell table separator', () => {
    const input = '| A | B |\n| | |\n| 1 | 2 |'
    const result = renderMarkdown(input)
    expect(result).toContain('<div class="md-table-wrap" data-source-line="0">')
    expect(result).toContain('<th>A</th>')
    expect(result).toContain('<td>1</td>')
  })

  it('detects table separator with colon alignment', () => {
    const input = '| A | B |\n| : | : |\n| 1 | 2 |'
    const result = renderMarkdown(input)
    expect(result).toContain('<div class="md-table-wrap" data-source-line="0">')
    expect(result).toContain('<th>A</th>')
    expect(result).toContain('<td>1</td>')
  })

  it('treats GFM --- separator as a table separator', () => {
    const input = '| Name | Age |\n| --- | --- |\n| Alice | 30 |'
    const result = renderMarkdown(input)
    expect(result).toContain('<div class="md-table-wrap" data-source-line="0">')
    expect(result).toContain('<table class="md-table">')
    expect(result).toContain('<th>Name</th>')
    expect(result).toContain('<td>Alice</td>')
  })

  it('renders pipe text without a separator line as paragraph', () => {
    const input = 'not | a table'
    expect(renderMarkdown(input)).toBe('<p data-source-line="0">not | a table</p>')
  })

  it('flushes table before a non-table line', () => {
    const input = '| A |\n| | |\n| 1 |\n\nSome paragraph'
    const result = renderMarkdown(input)
    expect(result).toContain('<div class="md-table-wrap" data-source-line="0">')
    expect(result).toContain('<table')
    expect(result).toContain('<p data-source-line="4">Some paragraph</p>')
  })

  // 10. horizontal rule
  it('renders --- as horizontal rule', () => {
    expect(renderMarkdown('---')).toBe('<hr data-source-line="0" />')
  })

  it('renders ___ as horizontal rule', () => {
    expect(renderMarkdown('___')).toBe('<hr data-source-line="0" />')
  })

  it('renders longer dashes as horizontal rule', () => {
    expect(renderMarkdown('------')).toBe('<hr data-source-line="0" />')
  })

  // 11. blockquote
  it('renders blockquote', () => {
    expect(renderMarkdown('> quoted text')).toBe('<blockquote data-source-line="0">quoted text</blockquote>')
  })

  it('renders blockquote with leading spaces', () => {
    expect(renderMarkdown('   > indented quote')).toBe('<blockquote data-source-line="0">indented quote</blockquote>')
  })

  // 12. unordered list: -, *, +
  it('renders unordered list with dash', () => {
    expect(renderMarkdown('- item 1')).toBe('<ul data-indent="0" data-source-line="0"><li>item 1</li></ul>')
  })

  it('renders unordered list with asterisk', () => {
    expect(renderMarkdown('* item 1')).toBe('<ul data-indent="0" data-source-line="0"><li>item 1</li></ul>')
  })

  it('renders unordered list with plus', () => {
    expect(renderMarkdown('+ item 1')).toBe('<ul data-indent="0" data-source-line="0"><li>item 1</li></ul>')
  })

  it('renders unordered list with indentation', () => {
    expect(renderMarkdown('  - nested item')).toBe('<ul data-indent="2" data-source-line="0"><li>nested item</li></ul>')
  })

  // 13. ordered list：逐行独立 ol 必须用 start 保留源序号（否则每一项都从 1 重新编号）
  it('renders ordered list', () => {
    expect(renderMarkdown('1. first')).toBe('<ol data-indent="0" data-source-line="0" start="1"><li>first</li></ol>')
  })

  it('renders ordered list with indentation', () => {
    expect(renderMarkdown('  2. second')).toBe('<ol data-indent="2" data-source-line="0" start="2"><li>second</li></ol>')
  })

  it('renders multi-digit ordered list', () => {
    expect(renderMarkdown('123. big number')).toBe('<ol data-indent="0" data-source-line="0" start="123"><li>big number</li></ol>')
  })

  it('连续有序列表逐项保留源序号（预览不得全部显示为 1.）', () => {
    expect(renderMarkdown('1. 甲\n2. 乙\n3. 丙\n4. 丁')).toBe([
      '<ol data-indent="0" data-source-line="0" start="1"><li>甲</li></ol>',
      '<ol data-indent="0" data-source-line="1" start="2"><li>乙</li></ol>',
      '<ol data-indent="0" data-source-line="2" start="3"><li>丙</li></ol>',
      '<ol data-indent="0" data-source-line="3" start="4"><li>丁</li></ol>',
    ].join('\n'))
  })

  // 14. paragraph
  it('renders plain paragraph', () => {
    expect(renderMarkdown('Hello world')).toBe('<p data-source-line="0">Hello world</p>')
  })

  // 15. empty lines skipped
  it('skips empty lines between blocks', () => {
    const input = '# Title\n\n\nParagraph'
    expect(renderMarkdown(input)).toBe('<h1 data-source-line="0">Title</h1>\n<p data-source-line="3">Paragraph</p>')
  })

  // 16. inline formatting in headings / paragraphs
  it('renders inline bold in heading', () => {
    expect(renderMarkdown('# **Bold** heading')).toBe('<h1 data-source-line="0"><strong>Bold</strong> heading</h1>')
  })

  it('renders inline code in paragraph', () => {
    expect(renderMarkdown('Use `code` here')).toBe('<p data-source-line="0">Use <code>code</code> here</p>')
  })

  it('renders inline italic in paragraph', () => {
    expect(renderMarkdown('Some *italic* text')).toBe('<p data-source-line="0">Some <em>italic</em> text</p>')
  })

  it('renders inline strikethrough in paragraph', () => {
    expect(renderMarkdown('Some ~~struck~~ text')).toBe('<p data-source-line="0">Some <del>struck</del> text</p>')
  })

  it('renders http(s) links as external anchors', () => {
    expect(renderMarkdown('Visit [Google](https://google.com) now')).toBe(
      '<p data-source-line="0">Visit <a class="md-link" href="https://google.com" target="_blank" rel="noopener noreferrer">Google</a> now</p>'
    )
  })

  it('strips images in paragraph', () => {
    expect(renderMarkdown('Image ![alt](img.png) here')).toBe('<p data-source-line="0">Image alt here</p>')
  })

  // 17. multiple blocks
  it('renders multiple blocks in sequence', () => {
    const input = '# Title\n\nA paragraph.\n\n- item\n\n> quote'
    expect(renderMarkdown(input)).toBe(
      '<h1 data-source-line="0">Title</h1>\n<p data-source-line="2">A paragraph.</p>\n<ul data-indent="0" data-source-line="4"><li>item</li></ul>\n<blockquote data-source-line="6">quote</blockquote>'
    )
  })

  // 18. inline formatting edge cases
  it('escapes HTML in paragraph', () => {
    expect(renderMarkdown('x <script>alert(1)</script> y')).toBe(
      '<p data-source-line="0">x &lt;script&gt;alert(1)&lt;/script&gt; y</p>'
    )
  })

  it('preserves u tag in paragraph', () => {
    expect(renderMarkdown('some <u>underlined</u> text')).toBe(
      '<p data-source-line="0">some <u>underlined</u> text</p>'
    )
  })

  it('escapes HTML entities in code block', () => {
    const input = '```html\n<div class="foo">&amp;</div>\n```'
    expect(renderMarkdown(input)).toBe(
      '<pre data-source-line="0"><code class="language-html">&lt;div class=&quot;foo&quot;&gt;&amp;amp;&lt;/div&gt;</code></pre>'
    )
  })

  it('renders bold with double underscores', () => {
    expect(renderMarkdown('__bold__')).toBe('<p data-source-line="0"><strong>bold</strong></p>')
  })

  it('renders italic with single underscore', () => {
    expect(renderMarkdown('_italic_')).toBe('<p data-source-line="0"><em>italic</em></p>')
  })

  it('renders combined inline formatting', () => {
    expect(renderMarkdown('**bold** and *italic* and ~~strike~~ and `code`')).toBe(
      '<p data-source-line="0"><strong>bold</strong> and <em>italic</em> and <del>strike</del> and <code>code</code></p>'
    )
  })

  it('strips link but preserves text with formatting', () => {
    expect(renderMarkdown('[**bold link**](url)')).toBe('<p data-source-line="0"><strong>bold link</strong></p>')
  })

  it('handles code block with content that looks like markdown', () => {
    const input = '```\n# not a heading\n- not a list\n```'
    expect(renderMarkdown(input)).toBe(
      '<pre data-source-line="0"><code># not a heading\n- not a list</code></pre>'
    )
  })

  it('handles line with only spaces before blockquote marker', () => {
    expect(renderMarkdown('   > quoted')).toBe('<blockquote data-source-line="0">quoted</blockquote>')
  })

  it('flushes table when code block starts', () => {
    const input = '| A |\n| | |\n| 1 |\n```js\ncode\n```'
    const result = renderMarkdown(input)
    expect(result).toContain('<div class="md-table-wrap" data-source-line="0">')
    expect(result).toContain('<table')
    expect(result).toContain('<pre data-source-line="3"><code class="language-js">code</code></pre>')
  })

  it('renders table row with inline formatting', () => {
    const input = '| A |\n| | |\n| **bold** |'
    const result = renderMarkdown(input)
    expect(result).toContain('<td><strong>bold</strong></td>')
  })

  it('renders blockquote with inline formatting', () => {
    expect(renderMarkdown('> **bold** quote')).toBe(
      '<blockquote data-source-line="0"><strong>bold</strong> quote</blockquote>'
    )
  })

  it('renders list item with inline formatting', () => {
    expect(renderMarkdown('- **bold** item')).toBe(
      '<ul data-indent="0" data-source-line="0"><li><strong>bold</strong> item</li></ul>'
    )
  })

  it('does not treat heading with leading spaces as heading', () => {
    expect(renderMarkdown('  # Not a heading')).toBe('<p data-source-line="0">  # Not a heading</p>')
  })

  it('renders multi-line code block with empty lines inside', () => {
    const input = '```js\nconst a = 1\n\nconst b = 2\n```'
    expect(renderMarkdown(input)).toBe(
      '<pre data-source-line="0"><code class="language-js">const a = 1\n\nconst b = 2</code></pre>'
    )
  })

  // --- escapeHtml coverage (tested indirectly via renderMarkdown) ---
  it('escapes & in inline text', () => {
    expect(renderMarkdown('A & B')).toBe('<p data-source-line="0">A &amp; B</p>')
  })

  it('escapes < and > in inline text', () => {
    expect(renderMarkdown('a < b > c')).toBe('<p data-source-line="0">a &lt; b &gt; c</p>')
  })

  it('escapes double quote in inline text', () => {
    expect(renderMarkdown('say "hello"')).toBe('<p data-source-line="0">say &quot;hello&quot;</p>')
  })

  it('escapes single quote in inline text', () => {
    expect(renderMarkdown("it's")).toBe('<p data-source-line="0">it&#39;s</p>')
  })

  // --- u tag preservation (renderInline) ---
  it('preserves opening and closing u tags', () => {
    expect(renderMarkdown('<u>underline</u> end')).toBe(
      '<p data-source-line="0"><u>underline</u> end</p>'
    )
  })

  it('preserves bare opening u tag', () => {
    // The regex matches &lt;/?u&gt; — so <u> and </u> only
    expect(renderMarkdown('<u>')).toBe('<p data-source-line="0"><u></p>')
  })

  // --- inline code edge cases ---
  it('renders inline code with special chars', () => {
    expect(renderMarkdown('`<div>`')).toBe('<p data-source-line="0"><code>&lt;div&gt;</code></p>')
  })

  it('does not treat empty backticks as code', () => {
    // The regex `([^`]+)` requires at least one char
    expect(renderMarkdown('before `` after')).toBe('<p data-source-line="0">before `` after</p>')
  })

  // --- image stripping ---
  it('strips image syntax and preserves alt text', () => {
    expect(renderMarkdown('![logo](img/logo.png)')).toBe('<p data-source-line="0">logo</p>')
  })

  it('strips image with empty alt text', () => {
    expect(renderMarkdown('![](img.png)')).toBe('<p data-source-line="0"></p>')
  })

  // --- 链接渲染（http/https 白名单外链锚点；其余协议剥离为纯文本） ---
  it('renders https link as external anchor', () => {
    expect(renderMarkdown('[click here](https://example.com)')).toBe(
      '<p data-source-line="0"><a class="md-link" href="https://example.com" target="_blank" rel="noopener noreferrer">click here</a></p>'
    )
  })

  it('strips non-http protocol links to plain text', () => {
    expect(renderMarkdown('[x](javascript:alert)')).toBe('<p data-source-line="0">x</p>')
    expect(renderMarkdown('[x](file:///C:/secret)')).toBe('<p data-source-line="0">x</p>')
  })

  it('renders bold inside anchor text', () => {
    expect(renderMarkdown('[**bold link**](https://example.com)')).toBe(
      '<p data-source-line="0"><a class="md-link" href="https://example.com" target="_blank" rel="noopener noreferrer"><strong>bold link</strong></a></p>'
    )
  })

  it('keeps link with empty text as literal', () => {
    // The regex \[([^\]]+)\] requires at least one char between brackets
    expect(renderMarkdown('[](https://example.com)')).toBe('<p data-source-line="0">[](https://example.com)</p>')
  })

  // --- strikethrough ---
  it('renders strikethrough with double tilde', () => {
    expect(renderMarkdown('~~deleted~~')).toBe('<p data-source-line="0"><del>deleted</del></p>')
  })

  // --- edge: heading with trailing spaces in content ---
  it('heading regex captures content after required whitespace', () => {
    // /^(#{1,6})\s+(.*)$/ — the \s+ consumes the whitespace between # and content
    expect(renderMarkdown('#  spaced  ')).toBe('<h1 data-source-line="0">spaced  </h1>')
  })

  // --- edge: hr vs unordered list disambiguation ---
  it('treats *** as hr, not as italic+list', () => {
    // hr check comes before unordered list check
    expect(renderMarkdown('***')).toBe('<hr data-source-line="0" />')
  })

  // --- edge: code block with language that has leading spaces ---
  it('handles code block fence with leading spaces', () => {
    const input = '   ```ts\nconst x = 1\n   ```'
    expect(renderMarkdown(input)).toBe(
      '<pre data-source-line="0"><code class="language-ts">const x = 1</code></pre>'
    )
  })

  it('renders unclosed mermaid code block', () => {
    const input = '```mermaid\ngraph TD\n  A-->B'
    expect(renderMarkdown(input)).toBe(
      '<div class="mermaid-diagram" data-source-line="0"><pre>graph TD\n  A--&gt;B</pre></div>'
    )
  })

  // --- edge: <u> 白名单仅放行无属性标签（markdown.ts 注释承诺的契约） ---
  it('keeps u tag with attributes escaped', () => {
    // 带属性的开标签不匹配白名单 &lt;\/?u&gt;，保持转义；
    // 无属性的闭标签 </u> 仍被白名单放行（按实现契约如实钉住）
    expect(renderMarkdown('<u class="x">text</u>')).toBe(
      '<p data-source-line="0">&lt;u class=&quot;x&quot;&gt;text</u></p>'
    )
  })

  // --- edge: 行内代码段内容不参与后续行内规则 ---
  it('does not apply inline rules inside code span', () => {
    expect(renderMarkdown('`**x**`')).toBe('<p data-source-line="0"><code>**x**</code></p>')
  })

  // --- edge: 表格行单元格与表头列数对齐（超出截断、不足补空） ---
  it('truncates row cells exceeding header column count', () => {
    const input = '| a | b |\n| --- | --- |\n| 1 | 2 | 3 |'
    expect(renderMarkdown(input)).toBe(
      '<div class="md-table-wrap" data-source-line="0">\n<table class="md-table">\n<thead><tr>\n<th>a</th>\n<th>b</th>\n</tr></thead>\n<tbody>\n<tr>\n<td>1</td>\n<td>2</td>\n</tr>\n</tbody>\n</table>\n</div>'
    )
  })

  it('pads row cells missing against header column count', () => {
    const input = '| a | b |\n| --- | --- |\n| 1 |'
    expect(renderMarkdown(input)).toBe(
      '<div class="md-table-wrap" data-source-line="0">\n<table class="md-table">\n<thead><tr>\n<th>a</th>\n<th>b</th>\n</tr></thead>\n<tbody>\n<tr>\n<td>1</td>\n<td></td>\n</tr>\n</tbody>\n</table>\n</div>'
    )
  })
})

// ---------------------------------------------------------------------------
// data-source-line 块锚
// —— 每个块元素携带 0 基源文行号；表格锚取表头行（分隔行被消费不占锚），
//    代码块 pre 锚取开围栏行（EOF 未闭合块同样取围栏起始行）。
// ---------------------------------------------------------------------------
describe('data-source-line 块锚', () => {
  it('多行文档中各块元素携带正确的 0 基行号', () => {
    const src = [
      '# 标题', // 0 → h1
      '段落文本', // 1 → p
      '', // 2
      '- 列表项', // 3 → ul
      '', // 4
      '> 引用', // 5 → blockquote
      '', // 6
      '---', // 7 → hr
      '', // 8
      '```js', // 9 → pre（开围栏行）
      'const x = 1', // 10
      '```', // 11
      '', // 12
      '| H |', // 13 → table 表头行
      '| --- |', // 14（分隔行，被消费）
      '| v |', // 15
    ].join('\n')
    const html = renderMarkdown(src)

    expect(html).toContain('<h1 data-source-line="0">标题</h1>')
    expect(html).toContain('<p data-source-line="1">段落文本</p>')
    expect(html).toContain('<ul data-indent="0" data-source-line="3"><li>列表项</li></ul>')
    expect(html).toContain('<blockquote data-source-line="5">引用</blockquote>')
    expect(html).toContain('<hr data-source-line="7" />')
    expect(html).toContain('<pre data-source-line="9"><code class="language-js">const x = 1</code></pre>')
    expect(html).toContain('<div class="md-table-wrap" data-source-line="13">')
  })

  it('代码块 pre 取开围栏行：内容含空行也不偏移', () => {
    const src = '前言\n\n```js\n\nconst a = 1\n\n```'
    expect(renderMarkdown(src)).toContain(
      '<pre data-source-line="2"><code class="language-js">\nconst a = 1\n</code></pre>'
    )
  })

  it('EOF 未闭合围栏用起始行作锚', () => {
    const src = '段落\n```ts\nconst y = 2'
    expect(renderMarkdown(src)).toContain(
      '<pre data-source-line="1"><code class="language-ts">const y = 2</code></pre>'
    )
  })

  it('表格包裹层锚 = 表头行，且行号跳过分隔行', () => {
    const src = 'intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'
    const html = renderMarkdown(src)
    // 表头在第 2 行；分隔行是第 3 行，被消费，不占锚
    expect(html).toContain('<div class="md-table-wrap" data-source-line="2">')
    expect(html).toContain('<td>1</td>')
    // 分隔行不会被当作块锚泄漏出去
    expect(html).not.toContain('data-source-line="3"')
  })

  it('collectHeadingLines 行号与块锚口径一致（回归）', () => {
    const src = '# 甲\n正文\n\n## 乙\n\n```\n# 假\n```\n### 丙'
    expect(collectHeadingLines(src)).toEqual([
      { level: 1, text: '甲', line: 0 },
      { level: 2, text: '乙', line: 3 },
      { level: 3, text: '丙', line: 8 },
    ])
  })
})

// ---------------------------------------------------------------------------
// isTableSeparator
// ---------------------------------------------------------------------------
describe('isTableSeparator', () => {
  it('不含管道符一律不是分隔行（裸 --- 是 thematic break）', () => {
    expect(isTableSeparator('---')).toBe(false)
    expect(isTableSeparator('')).toBe(false)
    expect(isTableSeparator('   ')).toBe(false)
  })

  it('单列分隔行：三个及以上连横线、可选对齐冒号', () => {
    expect(isTableSeparator('| --- |')).toBe(true)
    expect(isTableSeparator('|:---|')).toBe(true)
    expect(isTableSeparator('| ---: |')).toBe(true)
    expect(isTableSeparator('|:---:|')).toBe(true)
  })

  it('单列非分隔行：连横线不足三个或含其他字符', () => {
    expect(isTableSeparator('| -- |')).toBe(false)
    expect(isTableSeparator('| -a- |')).toBe(false)
    expect(isTableSeparator('|')).toBe(false)
  })

  it('多列 GFM 分隔行与空单元格分隔行', () => {
    expect(isTableSeparator('| --- | --- |')).toBe(true)
    expect(isTableSeparator('| :--- | ---: |')).toBe(true)
    expect(isTableSeparator('| | |')).toBe(true)
    expect(isTableSeparator('| a | b |')).toBe(false)
  })

  it('无首尾管道的分隔行同样成立（单元格切分容忍省略管道）', () => {
    expect(isTableSeparator('--- | ---')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// collectHeadingLines
// ---------------------------------------------------------------------------
describe('collectHeadingLines', () => {
  it('空源返回空数组', () => {
    expect(collectHeadingLines('')).toEqual([])
  })

  it('h1-h6：level、trim 后文本、0 基行号', () => {
    const src = '引言\n#  一  \n## 二\n### 三\n#### 四\n##### 五\n###### 六'
    expect(collectHeadingLines(src)).toEqual([
      { level: 1, text: '一', line: 1 },
      { level: 2, text: '二', line: 2 },
      { level: 3, text: '三', line: 3 },
      { level: 4, text: '四', line: 4 },
      { level: 5, text: '五', line: 5 },
      { level: 6, text: '六', line: 6 },
    ])
  })

  it('与 renderMarkdown 同口径：# 后无空格、七个 # 均不产生标题', () => {
    const src = '#无空格\n####### 七'
    expect(collectHeadingLines(src)).toEqual([])
    expect(renderMarkdown(src)).not.toContain('<h1')
  })

  it('围栏内标题跳过，围栏闭合后恢复扫描', () => {
    const src = '# 可见\n```\n# 围栏内\n```\n# 结尾'
    expect(collectHeadingLines(src).map(h => h.text)).toEqual(['可见', '结尾'])
  })

  it('开围栏清表格态：围栏内含管道行不把表格态泄漏到围栏外', () => {
    // 表格开启后开围栏须按 flushTable 语义复位 inTable，
    // 否则围栏后的「# x | y」会被表格分支收编而丢失标题
    const src = '| a | b |\n| --- | --- |\n```\nfoo | bar\n```\n# x | y'
    expect(collectHeadingLines(src)).toEqual([{ level: 1, text: 'x | y', line: 5 }])
    expect(renderMarkdown(src)).toContain('<h1 data-source-line="5">x | y</h1>')
  })

  it('表头/表体行被表格收编，不产生标题条目', () => {
    const src = '| # 假标题 |\n| --- |\n| # 也不 |\n# 真标题'
    expect(collectHeadingLines(src)).toEqual([{ level: 1, text: '真标题', line: 3 }])
  })

  it('含管道但下一行非分隔行：按普通行处理，标题仍收集', () => {
    const src = '# 标题 | 管道\n普通行'
    expect(collectHeadingLines(src)).toEqual([{ level: 1, text: '标题 | 管道', line: 0 }])
  })

  it('返回项与渲染产物 h1-h6 一一对应（按序）', () => {
    const src = '# 一\n正文\n```\n# 假\n```\n| t |\n| --- |\n| # 表内 |\n## 二\n尾行 | 管道'
    const headings = collectHeadingLines(src)
    const rendered = [...renderMarkdown(src).matchAll(/<h[1-6][^>]*>([^<]*)<\/h[1-6]>/g)].map(m => m[1])
    expect(rendered).toEqual(headings.map(h => h.text))
    expect(headings.map(h => h.level)).toEqual([1, 2])
  })
})

// ---------------------------------------------------------------------------
// front matter 剥离（角色卡预览）
// ---------------------------------------------------------------------------
describe('stripMarkdownFrontMatter / 预览剥离元数据块', () => {
  it('头部围栏块被剥离，正文照常渲染，字段不进预览', () => {
    const src = ['---', 'id: lu-chen', 'name: 陆沉', '---', '', '# 标题', '正文。'].join('\n')
    const html = renderMarkdown(src)
    expect(html).not.toContain('lu-chen')
    expect(html).not.toContain('id:')
    expect(html).not.toContain('name:')
    expect(html).toContain('<h1 data-source-line="5">标题</h1>')
    expect(html).toContain('正文。')
  })

  it('剥离以空行占位：data-source-line 锚点仍指向源文件绝对行号（滚动同步不漂移）', () => {
    const src = ['---', 'id: a', '---', '', '段落', '', '# 第二节'].join('\n')
    const html = renderMarkdown(src)
    expect(html).toContain('<p data-source-line="4">段落</p>')
    expect(html).toContain('<h1 data-source-line="6">第二节</h1>')
  })

  it('无闭合围栏 / 非头部起始时不剥离', () => {
    expect(renderMarkdown('---\n没有闭合\n正文')).toContain('没有闭合')
    expect(renderMarkdown('# 标题\n\n---\n分隔线后正文')).toContain('分隔线后正文')
  })

  it('CRLF 与空元数据块', () => {
    const crlf = renderMarkdown('---\r\nid: a\r\n---\r\n正文')
    expect(crlf).not.toContain('id:')
    expect(crlf).toContain('正文')
    expect(renderMarkdown('---\n---\n正文')).toContain('正文')
  })

  it('stripMarkdownFrontMatter 直接导出：命中剥离、未命中原样返回', () => {
    expect(stripMarkdownFrontMatter('---\nid: a\n---\n正文')).not.toContain('id:')
    expect(stripMarkdownFrontMatter('正文\n---\n更多')).toBe('正文\n---\n更多')
    expect(stripMarkdownFrontMatter('')).toBe('')
  })

  it('collectHeadingLines 与渲染同口径剥离 front matter：元数据 # 行不成标题，正文行号保持绝对行号', () => {
    const src = ['---', '# yaml comment', 'title: x', '---', '', '# 正文标题', '正文'].join('\n')
    expect(collectHeadingLines(src)).toEqual([{ level: 1, text: '正文标题', line: 5 }])
    // 传入预拆 sourceLines 时同口径过滤（EditorLayout 的大纲扫描路径）
    expect(collectHeadingLines(src, src.split('\n'))).toEqual([{ level: 1, text: '正文标题', line: 5 }])
  })
})
