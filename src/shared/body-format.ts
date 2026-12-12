// 正文装配器（AI 写入正文的唯一出口）：字符完整性闸门 + 规范归一并施加到落盘 chokepoint。
// 防线链上游为写作代理提示词与自检脚本（模型自律），本模块是落盘 chokepoint 的确定性闸门：
// 版本仓库 source='ai' 写入、章节事务（整章/分段/修补）两条车道共用，用户手编（source='user'）
// 不触碰。纯函数、无 Electron 依赖，可直测。
//
// 章节标题行不在本模块定义文法：序号与标题的装配真源是 shared/chapter-title.ts
// （序号认文件名章号、标题认文件名标题段），此处只负责「第 1 行交给它、其余行按段落装配」。
import { C } from './app-config.js'
import { inspectText, type TextIntegrityFinding } from './text-integrity.js'
import { assembleChapterTitle, splitChapterFileName, CHAPTER_TITLE_MARK_RE } from './chapter-title.js'
import { normalizePathSegmentForCompare } from './rel-path.js'

/**
 * 正文装配器：把「一串段落块」装配成合规的正文文件文本。
 *
 * 三步固定顺序，顺序不可调换：
 *   1. 字符完整性闸门——inspectText 命中即 fail-closed 拒收，磁盘保持原样；
 *   2. 规范归一——空行折叠/删除（标题行前后保留唯一空行，段落间不留空行）；
 *   3. 装配——标题行（按文件名装配「第N章 标题」）、第 2 行唯一空行、每段恰好两个全角
 *      空格缩进、LF 换行、尾随换行。
 *
 * 前两步对非正文路径也只做第 1 步（完整性），第 2/3 步仅正文生效。幂等：同一输入两次
 * 调用结果一致（inspectText 无副作用、归一与装配皆收敛式）。
 */
export function prepareBodyText(
  relPath: string,
  content: string,
): { ok: true; content: string } | { ok: false; findings: TextIntegrityFinding[] } {
  const findings = inspectText(content)
  if (findings.length > 0) return { ok: false, findings }
  return { ok: true, content: isBodyPath(relPath) ? assembleBody(relPath, content) : content }
}

/** 正文路径判定（目录前缀 mainText + 扩展名 bodyFileExt，均按文件系统身份大小写不敏感）。
 *  单一真源导出：落盘闸门（本文件）、章节事务（chapter-draft）、工具层（dsh-tools）共用，
 *  三处各写一份会在「正文前缀判定」这种安全相关口径上静默漂移。 */
export function isBodyPath(relPath: string): boolean {
  const dirNames = C().dirNames
  const segments = relPath.replace(/\\/g, '/').split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length < 2) return false
  return normalizePathSegmentForCompare(segments[0]) === normalizePathSegmentForCompare(dirNames.mainText)
    && relPath.toLowerCase().endsWith(dirNames.bodyFileExt.toLowerCase())
}

/** 标题素材判定用的归一：忽略空白差异，只比较可见文字 */
function normalizeTitleText(value: string): string {
  return value.replace(/[\s　]+/g, '')
}

/**
 * 首行是否承担本章标题（因而不作为正文段落）。
 * - 文件名没有标题段：首行就是唯一标题素材，由装配器消费；
 * - 文件名有标题段：首行是章节序号形态（`第1章 …` / `0001 …`）或与文件名标题段同文时，
 *   视为模型按契约提交的标题行并消费；否则它是正文首段，必须保留——
 *   旧实现无条件把首个非空行当标题，模型漏写标题行时整段正文被静默吞掉。
 */
function firstLineIsTitle(relPath: string, firstLine: string): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  const fileName = normalized.slice(normalized.lastIndexOf('/') + 1)
  const chapter = splitChapterFileName(fileName)
  if (!chapter.title) return true
  const candidate = firstLine.trim()
  // 显式章节标记（第N章 / Chapter N / Part N / Vol N / Ch. N）是模型按契约提交的标题行
  if (CHAPTER_TITLE_MARK_RE.test(candidate)) return true
  // 数字编号形态（`N.` / `N、` / `N `）与裸数字同一把尺：数值等于本章章号才可能是模型照抄
  // 的序号；正文首段以「3. 那年夏天」「1988. 冬」开头的编号/年份形态是正文，不得被当标题吞掉。
  // 数值不合章号时仍落到标题段同文判定：文件名标题本身以数字开头（`0005-1988年夏天`）时，
  // 模型回抄的「1988 年夏天」仍是标题行
  const numbered = candidate.match(/^(\d+)(?:\s*[、.．]|[ \t　])/)
  if (numbered && chapter.number !== null && Number.parseInt(numbered[1], 10) === chapter.number) return true
  return normalizeTitleText(candidate) === normalizeTitleText(chapter.title)
}

/**
 * 装配：把已通过完整性闸门的段落序列装配成合规正文。
 * 首行承担标题时由章节标题装配器按文件名产出标题行并消费该行；首行是正文（模型漏写标题）
 * 时整段保留为第一个自然段。行尾空白一律清除；正文内空行一律删除。
 */
export function assembleBody(relPath: string, content: string): string {
  const indent = C().writing.bodyIndent
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/﻿/g, '')
  const lines = normalized.split('\n').map(line => line.replace(/[\s　]+$/, ''))
  const firstNonEmpty = lines.findIndex(line => line.trim() !== '')
  if (firstNonEmpty < 0) return ''
  const consumeFirstLine = firstLineIsTitle(relPath, lines[firstNonEmpty])
  // 标题行由章节标题装配器按文件名产出（序号与标题都以文件名为真源），模型首行只是素材
  const titleLine = assembleChapterTitle(relPath, lines[firstNonEmpty])
  // 标题行之后的所有非空行即正文段落；标题行本身不缩进
  const firstParagraph = consumeFirstLine ? firstNonEmpty + 1 : firstNonEmpty
  // trim 已剥掉首尾全部空白（含 U+3000），这里一律补两全角空格缩进（重复调用幂等）
  const paragraphs = lines
    .slice(firstParagraph)
    .map(line => line.trim())
    .filter(line => line !== '')
    .map(line => `${indent}${line}`)
  return [titleLine, '', ...paragraphs, ''].join('\n')
}
