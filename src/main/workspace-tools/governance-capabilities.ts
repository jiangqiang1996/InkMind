// 全局治理类内部工具的能力声明（内部 MCP 模式）：update_app_settings / update_mcp_config / manage_skills
import type { ToolCapability } from './capability-types.js'
import { manageSkillsOperation, updateAppSettingsOperation, updateMcpConfigOperation } from './governance-ops.js'

export const governanceCapabilities: readonly ToolCapability[] = [
  {
    name: 'update_app_settings',
    title: '修改应用设置',
    description: '修改应用全局设置：patch 为「点路径 → 新值」映射（如 { "theme.darkBackground": "#101014" }），写入工作空间 .inkmind 配置覆盖层并热重载。禁止触碰应用自举与安全边界键（受保护配置键与装载期安全锚点）；未知键与形态不符一律拒绝。',
    parameters: {
      patch: { type: 'object', required: true, additionalProperties: true, description: '点路径 → 新值映射' },
    },
    mutation: 'direct',
    run: async (args) => updateAppSettingsOperation(args),
  },
  {
    name: 'update_mcp_config',
    title: '修改 MCP 配置',
    description: '写入 MCP 服务器配置（覆盖 .inkmind/settings.yaml 的 inkmind-mcp 段并热重载全部服务器）。content 为完整 JSON 文本，支持 stdio 型 { "servers": { "<名称>": { "command": "...", "args": [...] } } } 与 streamable-http 型 { "servers": { "<名称>": { "transport": "streamable-http", "url": "https://..." } } }。配置非法整单拒绝。',
    parameters: {
      content: { type: 'string', required: true, description: 'MCP 服务器配置完整 JSON 文本（servers 表）' },
    },
    mutation: 'direct',
    run: async (args) => updateMcpConfigOperation(args),
  },
  {
    name: 'manage_skills',
    title: '管理技能',
    description: '技能管理：operation=install（sourceDir 为绝对路径技能源目录）、uninstall（skillId）、bind（agentId + skillIds 全量绑定内置代理）、create（id + projectKind + description + content，可选 name/files/bindAgentIds）。写入工作空间 .inkmind 技能目录并广播刷新。',
    parameters: {
      operation: { type: 'string', required: true, enum: ['install', 'uninstall', 'bind', 'create'], description: '操作类型' },
      projectKind: { type: 'string', enum: ['common', 'novel', 'screenplay', 'global'], description: 'create：技能分类（必填；common=通用）' },
      sourceDir: { type: 'string', description: 'install：技能源目录绝对路径' },
      skillId: { type: 'string', description: 'uninstall：技能 ID' },
      agentId: { type: 'string', description: 'bind：代理 ID' },
      skillIds: { type: 'array', items: { type: 'string' }, description: 'bind：技能 ID 全量列表' },
      id: { type: 'string', description: 'create：技能 ID（kebab-case）' },
      name: { type: 'string', description: 'create：展示名（可选）' },
      description: { type: 'string', description: 'create：技能描述（必填）' },
      content: { type: 'string', description: 'create：SKILL.md 正文（不含 frontmatter）' },
      files: {
        type: 'array',
        description: 'create：技能包内附加文件 [{ path, content }]',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: '技能包内相对路径' },
            content: { type: 'string', required: true, description: '文件全文' },
          },
        },
      },
      bindAgentIds: { type: 'array', items: { type: 'string' }, description: 'create：创建后要绑定的代理 ID 列表' },
    },
    mutation: 'direct',
    run: async (args) => manageSkillsOperation(args),
  },
]
