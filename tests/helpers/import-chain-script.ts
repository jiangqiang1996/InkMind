/**
 * 导入链的脚本化模型（mock 车道专用脚本，e2e 与集成共用一份）：
 * mock 模型扮演「按技能走流程的模型」，真宿主工具逐步执行——
 * ① `import_novel` 置备 → ② `write` 搬运计划（书名 + 章节行区间 + 设计稿搬运项）→
 * ③ `import_place` 程序逐字搬运 → ④ `import_finish` 收口 → 文本收尾。
 *
 * 后一步的入参全部取自「前一步的真回执」（novelId、文本投影路径、计划文件路径都不是写死的），
 * 于是链路上任何一环契约漂移都会当场暴露，而不是被脚本兜住。
 * 换车道（free / provider）时本脚本不参与——那时由真实模型按 SKILL.md 自行裁决，
 * 用例断言不变（见 tests/integration/import-model-chain.spec.ts）。
 */
import { mockInstructionPaths, mockToolResultJson, mockToolResults, type MockModelRequest, type MockModelScript } from './mock-model'

export interface ImportChainScriptOptions {
  /** 写进搬运计划的书名（真实车道由模型从内容判定；mock 车道按脚本给定） */
  title: string
  /** 首章标题（用于计划里的 title 与断言口径一致） */
  chapterTitle: string
  /** 正文源文件的识别片段（文本投影路径含它即选中） */
  bodyFileMatch: string
  /** 设计稿源文件的识别片段（按 stem 认，扩展名在投影期已归一为 .txt） */
  designFileMatch: string
  /** 设计稿搬运目标（小说相对 posix，须落在设计 / 规划目录下） */
  designTarget: string
}

export function createImportChainScript(options: ImportChainScriptOptions): MockModelScript {
  return (request: MockModelRequest) => {
    const results = mockToolResults(request.messages)
    const last = results.at(-1)
    const novelId = String(mockToolResultJson(results.find(item => item.name === 'import_novel')?.content ?? '')?.novelId ?? '')
    const failed = (detail: string): { text: string } => ({ text: `导入未完成：${detail}` })

    // 首轮：还没有任何工具回执——指令里带绝对路径时取来源发起置备（与真实模型「读指令 → 调工具」同形）。
    // 取法共用 mockInstructionPaths：只认指令段的绝对路径（技能正文里的示例路径不算来源）。
    // 没有绝对路径的指令不归本脚本管（返回 null 让调用方其它脚本分支接手，如建书标记 / 顺序探针）。
    if (!last) {
      const sources = mockInstructionPaths(request.lastUserText)
      if (sources.length === 0) return null
      return { toolCall: { name: 'import_novel', args: { sources } } }
    }

    if (last.name === 'import_novel') {
      const payload = mockToolResultJson(last.content)
      const candidates = payload?.candidates as {
        files?: Array<{ text?: string; lines?: number; candidates?: Array<{ line?: number }> }>
      } | undefined
      const bodyFile = candidates?.files?.find(file => String(file.text ?? '').includes(options.bodyFileMatch))
      const designFile = candidates?.files?.find(file => String(file.text ?? '').includes(options.designFileMatch))
      if (!novelId || !bodyFile?.text || !designFile?.text) {
        // 授权缺失（手打路径没有宿主登记）或夹具形态变了：回文本收口，绝不重复发同一个工具调用
        return failed(payload?.message ? String(payload.message) : '置备未完成（缺少来源授权）')
      }
      // 章节正文取「第一章」标题行起、到文件末（行数取自候选表真值；归一化比对会丢掉尾部空行）
      const chapterLine = bodyFile.candidates?.[0]?.line ?? 2
      const chapterEnd = typeof bodyFile.lines === 'number' && bodyFile.lines > chapterLine ? bodyFile.lines : chapterLine + 1
      const plan = {
        version: 1,
        title: options.title,
        chapters: [{ index: 1, title: options.chapterTitle, source: bodyFile.text, startLine: chapterLine, endLine: chapterEnd }],
        design: [{ target: options.designTarget, source: designFile.text, startLine: 1, endLine: 2 }],
      }
      return {
        toolCall: {
          name: 'write',
          args: { file_path: `${novelId}/资料库/导入原稿/搬运计划.json`, content: JSON.stringify(plan, null, 2) },
        },
      }
    }
    if (last.name === 'write') {
      // 官方 dsh-tool-fs 的 write 回执是 <path>…</path> 信封（绝对路径）；import_place 的
      // planPath 要求小说相对 posix 路径——按首段小说目录剥前缀
      const written = last.content.match(/<path>([^<]+)<\/path>/)
      if (!written?.[1]) return failed('搬运计划未写入')
      const normalized = written[1].replace(/\\/g, '/')
      const marker = `/${novelId}/`
      const index = normalized.indexOf(marker)
      if (index < 0) return failed(`搬运计划路径不含小说目录：${written[1]}`)
      return { toolCall: { name: 'import_place', args: { novelId, planPath: normalized.slice(index + marker.length) } } }
    }
    if (last.name === 'import_place') {
      const payload = mockToolResultJson(last.content)
      if (!payload || !Array.isArray(payload.chapters) || payload.chapters.length === 0) {
        return failed(`搬运未落地：${last.content.slice(0, 200)}`)
      }
      return { toolCall: { name: 'import_finish', args: { novelId, outcome: 'done' } } }
    }
    if (last.name === 'import_finish') {
      return { text: `导入已完成：书名${options.title}，正文 1 章，设计层由原稿搬运。` }
    }
    return null
  }
}