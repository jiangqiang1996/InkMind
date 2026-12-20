// 项目级写作参数（小说/剧本共用契约）：项目覆盖存储形状、生效来源与 IPC 载荷。
// 生效优先级（按字段独立）：项目写作参数 > 剧本设定文件目标值 > 全局写作参数 > 出厂默认。
import type { WorkKind } from './work-kind.js'

export type WritingParamSource = 'project' | 'project-file' | 'global' | 'factory'

export interface ScreenplayWritingParamTexts {
  seconds: string
  words: string
  scenes: string
  sceneSeconds: string
}

export interface ProjectWritingParams {
  chapterWords?: string
  screenplay?: Partial<ScreenplayWritingParamTexts>
}

export interface EffectiveWritingParamsTexts {
  chapterWords: string
  screenplay: ScreenplayWritingParamTexts
}

export interface WritingParamSources {
  chapterWords: WritingParamSource
  screenplay: {
    seconds: WritingParamSource
    words: WritingParamSource
    scenes: WritingParamSource
    sceneSeconds: WritingParamSource
  }
}

/** 工作台「项目写作参数」弹窗载荷：全局默认 / 项目覆盖 / 剧本设定文件 / 最终生效与来源 */
export interface ProjectWritingParamsPayload {
  kind: WorkKind
  project: ProjectWritingParams
  global: EffectiveWritingParamsTexts
  projectFile: ScreenplayWritingParamTexts | null
  effective: EffectiveWritingParamsTexts
  sources: WritingParamSources
}
