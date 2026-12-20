// 剧本导出装配（纯函数）：TXT 与可打印 HTML。
// HTML 同时供 PDF 打印使用（主进程隐藏窗口 printToPDF），版式只在这里维护一份，
// 导出预览与最终 PDF 不各写一套会漂移的排版。
import type { ScriptBlock, ScriptDocument, ScriptScene } from './script-format.js'
import { formatScriptBlock, formatScriptDuration } from './script-format.js'

export interface ScriptExportOptions {
  /** 展示标题（缺省用剧本头部标题） */
  title?: string
  /** 作者名（可选） */
  author?: string
  /** 是否输出标题页（HTML 默认 true；TXT 默认 true） */
  titlePage?: boolean
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function headingOf(scene: ScriptScene): string {
  return [`场${scene.number}`, scene.heading.modifier, scene.heading.interior, scene.heading.location, scene.heading.time]
    .filter(part => part.trim() !== '')
    .join(' ')
}

function blockText(block: ScriptBlock): string {
  return formatScriptBlock(block)
}

/** 纯文本导出：标题页 + 场次头 + 人物 + 块行，保留作者可读排版，不含元数据 */
export function scriptToText(doc: ScriptDocument, options: ScriptExportOptions = {}): string {
  const lines: string[] = []
  const title = options.title?.trim() || doc.header.title
  if (options.titlePage !== false) {
    if (title) lines.push(title, '')
    if (options.author?.trim()) lines.push(options.author.trim(), '')
    lines.push(`共 ${doc.stats.scenes} 场 · 约 ${formatScriptDuration(doc.stats.estimatedSeconds)}`, '')
  }
  for (const scene of doc.scenes) {
    lines.push(headingOf(scene), '')
    if (scene.cast.length > 0) lines.push(`人物：${scene.cast.join('、')}`, '')
    for (const block of scene.blocks) {
      lines.push(blockText(block))
    }
    lines.push('')
  }
  return `${lines.join('\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '')}\n`
}

/** 可打印 HTML（A4 剧本版式；供 printToPDF 或浏览器打印） */
export function scriptToHtml(doc: ScriptDocument, options: ScriptExportOptions = {}): string {
  const title = options.title?.trim() || doc.header.title
  const author = options.author?.trim() ?? ''
  const sources = doc.header.sources.map(source => source.path)
  const scenes = doc.scenes.map(scene => {
    const cast = scene.cast.length > 0 ? `<p class="cast">人物：${escapeHtml(scene.cast.join('、'))}</p>` : ''
    const blocks = scene.blocks.map(block => {
      if (block.type === 'dialogue') {
        const parenthetical = block.parenthetical ? `<p class="parenthetical">（${escapeHtml(block.parenthetical)}）</p>` : ''
        return `<div class="dialogue"><p class="character">${escapeHtml(block.character ?? '')}</p>${parenthetical}<p class="speech">${escapeHtml(block.text)}</p></div>`
      }
      if (block.type === 'parenthetical') return `<p class="parenthetical">（${escapeHtml(block.text)}）</p>`
      if (block.type === 'transition') return `<p class="transition">${escapeHtml(block.text)}</p>`
      if (block.type === 'note') return `<p class="note">〔注〕${escapeHtml(block.text)}</p>`
      if (
        block.type === 'narration' || block.type === 'subtitle' || block.type === 'sfx'
        || block.type === 'music' || block.type === 'shot'
        || block.type === 'art' || block.type === 'styling' || block.type === 'prop' || block.type === 'vfx'
      ) {
        return `<p class="${block.type}">${escapeHtml(formatScriptBlock(block))}</p>`
      }
      return `<p class="action">${escapeHtml(block.text)}</p>`
    }).join('\n')
    return `<section class="scene">
<h2 class="scene-heading">${escapeHtml(headingOf(scene))}</h2>
${cast}
${blocks}
</section>`
  }).join('\n')

  const titlePage = options.titlePage === false
    ? ''
    : `<section class="title-page">
<h1>${escapeHtml(title)}</h1>
${author ? `<p class="author">${escapeHtml(author)}</p>` : ''}
${sources.length > 0 ? `<p class="sources">改编自：${sources.map(escapeHtml).join('、')}</p>` : ''}
<p class="meta">共 ${doc.stats.scenes} 场 · ${doc.stats.words} 字 · 约 ${formatScriptDuration(doc.stats.estimatedSeconds)}</p>
</section>`

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title || '剧本')}</title>
<style>
@page { size: A4; margin: 22mm 18mm 20mm; }
* { box-sizing: border-box; }
body { width: 100%; max-width: 210mm; margin: 0 auto; padding: 22mm 18mm 20mm; color: #111; background: #fff; font-family: "Noto Serif SC", "Source Han Serif SC", "Songti SC", SimSun, serif; font-size: 12pt; line-height: 1.75; }
.title-page { display: flex; min-height: 235mm; flex-direction: column; align-items: center; justify-content: center; text-align: center; page-break-after: always; }
.title-page h1 { margin: 0 0 18mm; font-size: 28pt; letter-spacing: 0.08em; }
.title-page .author { margin: 0 0 8mm; font-size: 14pt; }
.title-page .sources { max-width: 80%; margin: 0 0 8mm; color: #555; font-size: 10pt; }
.title-page .meta { margin: 0; color: #666; font-size: 10pt; }
.scene { page-break-inside: auto; margin: 0 0 7mm; }
.scene-heading { margin: 0 0 3mm; padding-bottom: 1.5mm; border-bottom: 1px solid #ddd; font-size: 13pt; font-weight: 700; }
.cast { margin: 0 0 3mm; color: #555; font-size: 10pt; }
.action { margin: 0 0 2.5mm; text-indent: 2em; white-space: pre-wrap; }
.dialogue { margin: 0 0 3mm 2em; }
.character { margin: 0 0 0.5mm; font-weight: 700; letter-spacing: 0.08em; }
.parenthetical { margin: 0 0 0.5mm 2em; color: #555; font-size: 10.5pt; }
.speech { margin: 0; white-space: pre-wrap; }
.transition { margin: 0 0 2.5mm; text-align: right; font-weight: 700; letter-spacing: 0.08em; }
.narration { margin: 0 0 2.5mm; color: #444; }
.subtitle { margin: 0 0 2.5mm; font-weight: 700; }
.sfx, .music { margin: 0 0 2.5mm; color: #555; }
.shot { margin: 0 0 2.5mm; color: #333; font-weight: 600; letter-spacing: 0.04em; }
.art, .styling, .prop, .vfx { margin: 0 0 2.5mm; padding-left: 2.5mm; border-left: 2px solid #d8d8d8; color: #444; font-size: 10.5pt; }
.note { margin: 0 0 2.5mm; color: #777; font-size: 9.5pt; }
@media print { body { max-width: none; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
</style>
</head>
<body>
${titlePage}
${scenes}
</body>
</html>
`
}
