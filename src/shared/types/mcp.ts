/**
 * 对外 MCP 服务的运行模式（同一端口、同一端点、同一令牌）：
 * - internal：内置模型模式（现有 31 个能力，含对话与工作流）；
 * - external：外部驱动模式（无内置模型，只暴露确定性工具 + 流程提示词 + 格式规范，
 *   内容与文件读写由外部软件自行完成）。
 *
 * 模式是工作空间设置（settings.yaml 的 inkmind-mcp-server 段），不是常量；
 * 常量只提供出厂缺省值与界面文案。
 */
export type McpServerMode = 'internal' | 'external'
