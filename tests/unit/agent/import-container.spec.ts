/**
 * 单元测试：导入容器格式转换（docx / epub 解析、XHTML 去标签、magic 探测、格式拒绝）。
 * 真源 src/main/agent/import-container.ts，规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 */
import { describe, it, expect } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import {
  convertContainer,
  convertDocx,
  convertEpub,
  decodeXmlEntities,
  detectContainerKind,
  docxBodyToText,
  epubOpfPath,
  epubSpineHrefs,
  xhtmlToText,
} from '../../../src/main/agent/import-container.js'
import type { ImportContainerFormatsConfig } from '../../../src/shared/app-constants.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'

/** 短路调整容器解压预算（测试结束必还原出厂常量） */
function withMaxFileBytes(limit: number, run: () => void): void {
  const original = structuredClone(C())
  const next = structuredClone(original)
  next.novelImport.limits.maxFileBytes = limit
  setAppConstants(next)
  try {
    run()
  } finally {
    setAppConstants(original)
  }
}

/** 出厂容器格式配置（真源 constants，禁在测试里另立一份口径）。 */
const CONFIG: ImportContainerFormatsConfig = C().novelImport.containerFormats

function zipOf(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {}
  for (const [name, content] of Object.entries(files)) entries[name] = strToU8(content)
  return zipSync(entries)
}

const DOCX_XML = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
<w:p><w:r><w:t>第一章 起风</w:t></w:r></w:p>
<w:p><w:r><w:t>他推开门</w:t></w:r><w:r><w:br/><w:t>走进药铺。</w:t></w:r></w:p>
<w:p><w:r><w:t>带\t制表符的段落</w:t></w:r></w:p>
<w:p><w:r><w:t>实体：&amp; &lt; &gt; &quot; &#35; &#x4E2D;</w:t></w:r></w:p>
</w:body>
</w:document>`

describe('import-container / 格式判定', () => {
  it('docx / epub 扩展名直接判定', () => {
    expect(detectContainerKind('剑来.docx', new Uint8Array(0), CONFIG)).toBe('docx')
    expect(detectContainerKind('剑来.DOCM', new Uint8Array(0), CONFIG)).toBe('docx')
    expect(detectContainerKind('novel.epub', new Uint8Array(0), CONFIG)).toBe('epub')
  })

  it('拒绝清单格式（PDF 等排版格式）判为 rejected', () => {
    expect(detectContainerKind('a.pdf', new Uint8Array(0), CONFIG)).toBe('rejected')
    expect(detectContainerKind('a.mobi', new Uint8Array(0), CONFIG)).toBe('rejected')
    expect(detectContainerKind('a.azw3', new Uint8Array(0), CONFIG)).toBe('rejected')
  })

  it('PDF magic（无扩展名）同样判为 rejected', () => {
    const bytes = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31])
    expect(detectContainerKind('无扩展名', bytes, CONFIG)).toBe('rejected')
  })

  it('无扩展名 zip 按部件名区分 docx / epub', () => {
    const docx = zipOf({ 'word/document.xml': DOCX_XML })
    const epub = zipOf({ mimetype: 'application/epub+zip', 'META-INF/container.xml': '<container/>' })
    expect(detectContainerKind('无扩展名A', docx, CONFIG)).toBe('docx')
    expect(detectContainerKind('无扩展名B', epub, CONFIG)).toBe('epub')
  })

  it('mimetype 缺失但有 META-INF/container.xml 仍判为 epub（转换的实际入口是 container.xml）', () => {
    const epub = zipOf({ 'META-INF/container.xml': '<container/>' })
    expect(detectContainerKind('无扩展名C', epub, CONFIG)).toBe('epub')
  })

  it('mimetype 按整名与内容判定：mimetypefoo、非 EPUB 声明都不算 epub', () => {
    expect(detectContainerKind('无扩展名D', zipOf({ mimetypefoo: 'application/epub+zip' }), CONFIG)).toBeNull()
    expect(detectContainerKind('无扩展名E', zipOf({ mimetype: 'text/plain' }), CONFIG)).toBeNull()
  })

  it('mimetype 声明带尾随空白仍判为 epub（宽松读取）', () => {
    const epub = zipOf({ mimetype: 'application/epub+zip\n' })
    expect(detectContainerKind('无扩展名F', epub, CONFIG)).toBe('epub')
  })

  it('普通文本与图片判为 null（交文本编码链 / 仅留档）', () => {
    expect(detectContainerKind('剑来.txt', strToU8('第一章'), CONFIG)).toBeNull()
    expect(detectContainerKind('cover.jpg', Uint8Array.from([0xff, 0xd8, 0xff]), CONFIG)).toBeNull()
  })
})

describe('import-container / docx 正文提取', () => {
  it('段落边界化行', () => {
    const text = docxBodyToText(DOCX_XML)
    const lines = text.split('\n')
    expect(lines[0]).toBe('第一章 起风')
    expect(lines[1]).toBe('他推开门')
    expect(lines[2]).toBe('走进药铺。')
  })

  it('段内换行就地生效（<w:br/> 不被追加到段尾）', () => {
    const xml = '<w:body><w:p><w:r><w:t>甲</w:t></w:r><w:r><w:br/><w:t>乙</w:t></w:r><w:r><w:t>丙</w:t></w:r></w:p></w:body>'
    // 段落整体成一个行，段末保留一个换行（每段一行是转换契约）
    expect(docxBodyToText(xml)).toBe('甲\n乙丙\n')
  })

  it('<w:tab/> 成制表符', () => {
    const xml = '<w:body><w:p><w:r><w:tab/><w:t>甲</w:t></w:r></w:p></w:body>'
    expect(docxBodyToText(xml)).toBe('\t甲\n')
  })

  it('自闭合 <w:t/> 不产出字符', () => {
    const xml = '<w:body><w:p><w:r><w:t/><w:t>甲</w:t></w:r></w:p></w:body>'
    expect(docxBodyToText(xml)).toBe('甲\n')
  })

  it('带 xml:space="preserve" 的文本节点正常取文（保留首尾空白）', () => {
    const xml = '<w:body><w:p><w:r><w:t xml:space="preserve">  甲  </w:t></w:r></w:p></w:body>'
    expect(docxBodyToText(xml)).toBe('  甲  \n')
  })

  it('XML 实体与数字字符引用正确解码', () => {
    expect(decodeXmlEntities('&amp;&lt;&gt;&quot;&apos;')).toBe('&<>"\'')
    expect(decodeXmlEntities('&#35;')).toBe('#')
    expect(decodeXmlEntities('&#x4E2D;')).toBe('中')
    expect(decodeXmlEntities('&unknown;')).toBe('&unknown;')
    expect(decodeXmlEntities('无实体')).toBe('无实体')
  })

  it('原型属性名不是实体：&constructor; / &toString; 原样保留（不走原型链查表）', () => {
    expect(decodeXmlEntities('&constructor;&toString;&valueOf;&hasOwnProperty;')).toBe('&constructor;&toString;&valueOf;&hasOwnProperty;')
  })

  it('越界数字字符引用回落原文（&#x110000; 超 U+10FFFF 不让 fromCodePoint 抛错）', () => {
    expect(decodeXmlEntities('&#x110000;')).toBe('&#x110000;')
    expect(decodeXmlEntities('&#1114112;')).toBe('&#1114112;')
    // 边界内最大值正常解出
    expect(decodeXmlEntities('&#x10FFFF;')).toBe(String.fromCodePoint(0x10ffff))
  })

  it('convertDocx 产出纯文本并记录参与部件', () => {
    const result = convertDocx(zipOf({ 'word/document.xml': DOCX_XML }))
    expect(result.kind).toBe('docx')
    expect(result.parts).toEqual(['word/document.xml'])
    expect(result.text).toContain('第一章 起风')
  })

  it('缺 word/document.xml 时抛中文错误', () => {
    expect(() => convertDocx(zipOf({ 'other.xml': '<a/>' }))).toThrow('docx 缺少 word/document.xml')
  })

  it('空段落不产生连续三个以上换行', () => {
    const xml = '<w:body><w:p><w:r><w:t></w:t></w:r></w:p><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:body>'
    expect(docxBodyToText(xml).includes('\n\n\n')).toBe(false)
  })
})

describe('import-container / epub 解析', () => {
  const CONTAINER = `<?xml version="1.0"?>
<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`

  const OPF = `<?xml version="1.0"?>
<package><metadata/><manifest>
<item id="c1" href="ch1.xhtml"/>
<item id="c2" href="ch2.xhtml"/>
</manifest>
<spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`

  it('从 container.xml 定位 OPF 路径', () => {
    expect(epubOpfPath(CONTAINER)).toBe('OEBPS/content.opf')
    expect(epubOpfPath('<container/>')).toBeNull()
  })

  it('按 spine 顺序展开 href（兼容 href 在 id 之前的属性顺序）', () => {
    const swapped = '<package><manifest><item href="ch1.xhtml" id="c1"/></manifest><spine><itemref idref="c1"/></spine></package>'
    expect(epubSpineHrefs(swapped, 'OEBPS')).toEqual(['OEBPS/ch1.xhtml'])
    expect(epubSpineHrefs(OPF, 'OEBPS')).toEqual(['OEBPS/ch1.xhtml', 'OEBPS/ch2.xhtml'])
  })

  it('XHTML 去标签：块级成行，head/script/style/注释剔除', () => {
    const html = `<html><head><title>目录</title><style>a{}</style></head>
      <body><!-- 注释 --><p>第一章 起风</p><p>他推开门<br/>走进药铺。</p>
      <script>evil()</script></body></html>`
    const text = xhtmlToText(html)
    expect(text).not.toContain('目录')
    expect(text).not.toContain('evil')
    expect(text).not.toContain('注释')
    expect(text).toContain('第一章 起风')
    expect(text).toContain('他推开门\n走进药铺。')
  })

  it('convertEpub 按 spine 顺序拼正文', () => {
    const bytes = zipOf({
      'META-INF/container.xml': CONTAINER,
      'OEBPS/content.opf': OPF,
      'OEBPS/ch1.xhtml': '<html><body><p>第一章 起风</p></body></html>',
      'OEBPS/ch2.xhtml': '<html><body><p>第二章 夜访</p></body></html>',
    })
    const result = convertEpub(bytes)
    expect(result.kind).toBe('epub')
    expect(result.parts).toEqual(['OEBPS/ch1.xhtml', 'OEBPS/ch2.xhtml'])
    expect(result.text.indexOf('第一章')).toBeLessThan(result.text.indexOf('第二章'))
  })

  it('缺 container / OPF / 空 spine 时抛中文错误', () => {
    expect(() => convertEpub(zipOf({ 'a.xml': '<a/>' }))).toThrow('epub 缺少 META-INF/container.xml')
    expect(() => convertEpub(zipOf({ 'META-INF/container.xml': CONTAINER }))).toThrow(/缺少 OEBPS\/content\.opf/)
    const emptySpine = zipOf({
      'META-INF/container.xml': CONTAINER,
      'OEBPS/content.opf': '<package><manifest/><spine/></package>',
    })
    expect(() => convertEpub(emptySpine)).toThrow('epub spine 为空')
  })

  it('container.xml 未给出 OPF 路径时抛中文错误', () => {
    const bytes = zipOf({
      'META-INF/container.xml': '<container><rootfiles/></container>',
      'OEBPS/content.opf': OPF,
    })
    expect(() => convertEpub(bytes)).toThrow('epub container.xml 未给出 OPF 路径')
  })

  it('spine 引用的部件全部缺失时抛中文错误（不产出空正文）', () => {
    const bytes = zipOf({
      'META-INF/container.xml': CONTAINER,
      'OEBPS/content.opf': OPF,
    })
    expect(() => convertEpub(bytes)).toThrow('epub spine 引用的部件均缺失')
  })

  it('spine 缺单个部件时跳过该部件，其余部件照常参与正文', () => {
    const bytes = zipOf({
      'META-INF/container.xml': CONTAINER,
      'OEBPS/content.opf': OPF,
      'OEBPS/ch1.xhtml': '<html><body><p>第一章 起风</p></body></html>',
    })
    const result = convertEpub(bytes)
    expect(result.parts).toEqual(['OEBPS/ch1.xhtml'])
    expect(result.text).toContain('第一章 起风')
    expect(result.text).not.toContain('第二章')
  })

  it('OPF 位于 zip 根目录时 href 不拼 baseDir（分隔符归一后原样返回）', () => {
    const rootOpf = '<package><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>'
    expect(epubSpineHrefs(rootOpf, '')).toEqual(['ch1.xhtml'])
  })
})

describe('import-container / 按判定结果分派转换', () => {
  it('convertContainer 按 kind 走 docx / epub 两条链', () => {
    const docx = convertContainer('docx', zipOf({ 'word/document.xml': DOCX_XML }))
    expect(docx.kind).toBe('docx')
    expect(docx.parts).toEqual(['word/document.xml'])
    expect(docx.text).toContain('第一章 起风')

    const epub = convertContainer('epub', zipOf({
      'META-INF/container.xml': `<?xml version="1.0"?>
<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`,
      'OEBPS/content.opf': '<package><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
      'OEBPS/ch1.xhtml': '<html><body><p>第一章 起风</p></body></html>',
    }))
    expect(epub.kind).toBe('epub')
    expect(epub.parts).toEqual(['OEBPS/ch1.xhtml'])
  })
})

describe('import-container / 格式判定的失败面', () => {
  it('PK magic 但 zip 损坏 → 目录探测判为 null（交文本编码链）', () => {
    const broken = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03, 0x04])
    expect(detectContainerKind('无扩展名A', broken, CONFIG)).toBeNull()
  })

  it('PK magic 但 zip 内既无 word/document.xml 也无 mimetype → 判为 null', () => {
    const foreign = zipOf({ 'a.txt': 'x' })
    expect(detectContainerKind('无扩展名B', foreign, CONFIG)).toBeNull()
  })
})

describe('import-container / docx 病态 XML 的容错', () => {
  it('结尾孤立的 <w:br（无闭合尖括号）→ 丢弃该段尾部，不产出乱码', () => {
    expect(docxBodyToText('<w:p><w:t>甲</w:t><w:br')).toBe('甲')
  })

  it('非自闭合 <w:br> 跳过起始标签继续扫描，其后的正文照常提取', () => {
    expect(docxBodyToText('<w:p><w:br><w:t>乙</w:t>')).toBe('乙')
  })

  it('<w:t 起始标签后无尖括号：该段不产出文本', () => {
    expect(docxBodyToText('<w:p><w:t')).toBe('')
  })

  it('<w:t> 无对应 </w:t> 闭合：该段不产出半截文本', () => {
    expect(docxBodyToText('<w:p><w:t>甲')).toBe('')
  })
})

describe('import-container / 解压体积预算（zip 炸弹防线）', () => {
  it('docx 正文部件超过剩余解压预算即拒绝', () => {
    const bytes = zipOf({ 'word/document.xml': DOCX_XML })
    withMaxFileBytes(32, () => {
      expect(() => convertDocx(bytes)).toThrow('大小上限')
      expect(detectContainerKind('无扩展名Bomb', bytes, CONFIG)).toBeNull()
    })
  })

  it('epub 累计解压（container + opf + spine）超过预算即拒绝', () => {
    const container = '<container><rootfiles><rootfile full-path="O/content.opf"/></rootfiles></container>'
    const opf = '<package><manifest><item id="c1" href="a.xhtml"/><item id="c2" href="b.xhtml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>'
    const a = '<p>AAAAAAAAAA</p>'
    const b = '<p>BBBBBBBBBB</p>'
    const bytes = zipOf({
      'META-INF/container.xml': container,
      'O/content.opf': opf,
      'O/a.xhtml': a,
      'O/b.xhtml': b,
    })
    const overhead = Buffer.byteLength(container) + Buffer.byteLength(opf)
    const cap = overhead + Math.max(Buffer.byteLength(a), Buffer.byteLength(b)) + 1
    withMaxFileBytes(cap, () => {
      expect(() => convertEpub(bytes)).toThrow('大小上限')
    })
  })

  it('中央目录谎报未压缩尺寸（申报 0 实际超限）仍按实际字节拒绝', () => {
    const stored = zipSync({ 'word/document.xml': [strToU8('A'.repeat(64)), { level: 0 }] })
    const forged = new Uint8Array(stored)
    const view = new DataView(forged.buffer)
    const central = Buffer.from(forged).indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    expect(central).toBeGreaterThan(0)
    view.setUint32(central + 24, 0, true)
    withMaxFileBytes(16, () => {
      expect(() => convertDocx(forged)).toThrow('大小上限')
    })
  })
})
