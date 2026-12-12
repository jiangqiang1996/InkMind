// 导入候选表（单一真源）：置备后的可读文本 → 章节候选.json（模型裁决的唯一结构输入）。
// 规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段。
// 设计要点：
//   ① 程序只按标题族抽出「候选边界」，不替模型决定章节（原稿格式千变万化，规则必然误判）；
//   ② 每个候选带稳定 id（f<文件序>c<候选序>），搬运计划按 id 引用，模型不必复述行号；
//   ③ 每文件带开头摘要与前置段 / 目录页判定，模型据此分流「正文源 / 设计稿 / 无关文件」；
//   ④ 同内容副本不进候选表（置备层已按 sha256 标注，同一份稿不重复裁决）。

import { C } from '../../shared/app-config.js'
import { scanStructure, assignVolumes, hasStrongTitle, type StructureOptions, type TitleLine } from '../../shared/import-structure.js'
import { splitLines, lineText } from '../../shared/import-text.js'
import type { CollectedText } from './import-collect.js'

interface CandidateLine {
  /** 全表唯一候选 id（搬运计划按此引用） */
  id: string
  /** 1 基行号（相对该文件的文本投影） */
  line: number
  /** 标题族（chapter-cn / chapter-en / volume / numbered / decorated / bare-short） */
  kind: TitleLine['kind']
  /** 剥装饰与章号前缀后的标题文本 */
  title: string
  /** 原始行文本 */
  raw: string
  /** 归属卷名（卷头上下文回填，null = 根卷） */
  volume: string | null
}

interface CandidateFile {
  /** 文本投影相对路径（搬运计划 source 字段的取值域） */
  text: string
  /** 外部源相对路径（模型据此回看原件） */
  source: string
  /** 来源根目录名（原件/ 与 文本/ 的首段） */
  sourceRoot: string
  encoding: string
  lines: number
  /** 开头摘要（判断正文 / 设计稿分流的第一手依据） */
  head: string
  /** 是否命中强标题族（false = 规则看不出章节结构，交给模型判） */
  strongTitleHit: boolean
  candidates: CandidateLine[]
  /** 候选超限截断标记（true = 候选表不完整，模型须读文件补判） */
  candidateTruncated: boolean
  /** 前置非正文段行号（序 / 前言 / 版权 / 目录…） */
  prefaceLines: number[]
  /** 被判为目录页而排除的行数 */
  tocExcludedLines: number
}

export interface CandidateTable {
  version: number
  files: CandidateFile[]
}

export function structureOptions(): StructureOptions {
  const config = C().novelImport
  return {
    headFraction: config.tocDetect.headFraction,
    minRunLength: config.tocDetect.minRunLength,
    minTrailingChars: config.tocDetect.minTrailingChars,
    trailingLookbackLines: config.tocDetect.trailingLookbackLines,
    prefaceKeywords: config.prefaceKeywords,
    prefaceScanLines: config.preface.scanLines,
    bareShortMaxChars: config.structure.bareShortMaxChars,
  }
}

/** 单文件候选抽取（纯函数；供候选表主入口与单测共用）。 */
export function candidatesOfText(
  text: string,
  options: StructureOptions = structureOptions(),
): { candidates: TitleLine[]; prefaceLines: number[]; tocExcludedLines: number; strongTitleHit: boolean } {
  const buffer = Buffer.from(text, 'utf8')
  const lines = splitLines(buffer).map(span => lineText(buffer, span))
  const scanned = scanStructure(lines, options)
  const assigned = assignVolumes(scanned.titles)
  return {
    candidates: assigned,
    prefaceLines: scanned.prefaceLines,
    tocExcludedLines: scanned.tocExcludedLines,
    strongTitleHit: hasStrongTitle(assigned),
  }
}

/** 候选表主入口：文本条目 → 候选表（同内容副本由调用方在传入前剔除）。 */
export function buildCandidateTable(items: readonly CollectedText[]): CandidateTable {
  const config = C().novelImport
  const options = structureOptions()
  const previewChars = config.structure.headPreviewChars
  const maxCandidates = Math.max(1, config.structure.candidateLinesPerFile)
  const files: CandidateFile[] = []
  items.forEach((item, fileIndex) => {
    const scanned = candidatesOfText(item.text, options)
    const truncated = scanned.candidates.length > maxCandidates
    const kept = scanned.candidates.slice(0, maxCandidates)
    const candidates: CandidateLine[] = kept.map((title, index) => ({
      id: `f${fileIndex}c${index}`,
      line: title.line,
      kind: title.kind,
      title: title.text,
      raw: title.raw,
      volume: title.volume ?? null,
    }))
    files.push({
      text: item.relPath,
      source: item.sourcePath,
      sourceRoot: item.sourceRoot,
      encoding: item.encoding,
      lines: item.lineCount,
      head: item.text.slice(0, previewChars),
      strongTitleHit: scanned.strongTitleHit,
      candidates,
      candidateTruncated: truncated,
      prefaceLines: [...scanned.prefaceLines].sort((a, b) => a - b),
      tocExcludedLines: scanned.tocExcludedLines,
    })
  })
  return { version: 1, files }
}