// 技能脚本声明型路径参数的权限裁决（内置 run_skill_script 与外部驱动模式共用单一实现）。
//
// 三道边界在此收口：
// 1. 路径必须落在会话文件域（cwd 围栏）内；
// 2. `.inkmind` 配置目录读/写都拒绝（脚本不能成为配置旁路）；
// 3. 写模式参数不得指向正文（`.txt` 章节或 `.script` 剧本；脚本直写会绕过事务装配器与版本快照）。
//
// 读写归属由脚本清单声明：`pathOptions` 按写、其余声明路径按读；未声明为路径的参数不参与
// 静态裁决（脚本内部 I/O 无法枚举，边界在 defaults/AGENTS.md 明示）。
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { normalizePathSegmentForCompare } from '../../shared/rel-path.js'
import { validatePath } from '../fs/path-fence.js'
import { isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { SkillScriptBoundaryError } from './skill-script-runner.js'

/** 按会话 cwd 裁决一个声明型路径参数；越界/配置目录/正文直写抛 SkillScriptBoundaryError */
export function authorizeSkillScriptPath(cwd: string, relativePath: string, mode: 'read' | 'write'): void {
  let target: ReturnType<typeof validatePath>
  try {
    target = validatePath(cwd, relativePath)
  } catch {
    throw new SkillScriptBoundaryError(`路径越出当前文件域: ${relativePath}`)
  }
  const segments = target.normalizedRel.replace(/\\/g, '/').split('/')
  if (target.canonicalRel.split('/').some(isInkmindPathSegment) || segments.some(isInkmindPathSegment)) {
    throw new SkillScriptBoundaryError(`${INKMIND_DIR} 配置目录不可访问: ${relativePath}`)
  }
  if (mode !== 'write') return
  const d = C().dirNames
  const bodyDirs = [d.mainText, d.screenplayBody].map(normalizePathSegmentForCompare)
  const scriptExt = d.screenplayBodyFileExt.toLowerCase()
  const bodyExts = [d.bodyFileExt.toLowerCase(), scriptExt]
  for (const rel of [target.normalizedRel, target.canonicalRel]) {
    const posixRel = rel.replace(/\\/g, '/')
    const relSegments = posixRel.split('/').filter(segment => segment !== '' && segment !== '.')
    const inBodyDir = relSegments.slice(0, -1).some(segment => bodyDirs.includes(normalizePathSegmentForCompare(segment)))
    if (!inBodyDir || !bodyExts.some(ext => posixRel.toLowerCase().endsWith(ext))) continue
    throw new SkillScriptBoundaryError(
      posixRel.toLowerCase().endsWith(scriptExt)
        ? C().uiMessages.writeRefusesScriptPath
        : C().uiMessages.writeRefusesBodyPath,
    )
  }
}
