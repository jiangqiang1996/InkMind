# 工具与技能执行矩阵（2026-12-16 · InkMind 2.0）

本文件记录 54 个自研工具与 21 个出厂技能的覆盖证据。矩阵只列实际存在的测试/车道；
“结构/注册表”证据对每个技能都成立，“真实执行”列只在对应真实模型车道实际跑过时标注。
2.0 已将 `script_write` / `script_patch` / `script_inspect` 收敛为单一 `script`（`action=write|patch|inspect`），
将 `generate_image` / `edit_image` 收敛为单一 `generate_image`（`mode=image-edit` + 可选 `mask_image`）；
`writing_params` 是仅配置项（`configOnly`），不注册为模型工具，不计入自研工具清册。

## 一、54 个自研工具

工具清册唯一门禁：`tests/unit/agent/tool-inventory-and-limits.spec.ts`（54 = dsh-tools 14 + global 39 + rename 1，
名字唯一、绑定表无未定义引用）。
逐工具 execute 入口由 `tests/unit/agent/tool-dispatch-matrix.spec.ts` 实际调用：54/54 均进入 execute，
未出现 TypeError/ReferenceError/SyntaxError；内部工具成功/拒绝路径另有领域测试文件实际覆盖
（章节事务、剧本工具、全局工具/能力、导入、技能脚本运行器、改名、字数/体检等）。
下表“主要证据”取最直接的单元 / 集成 / 桌面测试文件；网络、图像等外部服务不可用的车道不冒充已执行。

| 工具 | 主要证据（tests/ 相对路径） |
| --- | --- |
| `chapter_write` | e2e/builtin-tools-panel.spec.ts<br>e2e/import-external-real.spec.ts |
| `chapter_begin` | e2e/import-external-real.spec.ts<br>integration/agent-flow.spec.ts |
| `chapter_append` | e2e/import-external-real.spec.ts<br>integration/agent-flow.spec.ts |
| `chapter_commit` | e2e/import-external-real.spec.ts<br>integration/agent-flow.spec.ts |
| `chapter_patch` | e2e/slash-skill-gesture.spec.ts<br>integration/sandbox-unattended.spec.ts |
| `chapter_abort` | integration/agent-flow.spec.ts<br>integration/real-file-write.spec.ts |
| `run_skill_script` | e2e/global-assistant-skill-real.spec.ts<br>e2e/global-config-conversation-real.spec.ts |
| `generate_image` | unit/agent/dsh-tools-extra.spec.ts<br>unit/agent/image-tool.spec.ts<br>e2e/cover-image-real.spec.ts |
| `count_words` | e2e/count-words-consistency.spec.ts<br>e2e/global-config-conversation-real.spec.ts |
| `inspect_body` | e2e/slash-skill-gesture.spec.ts<br>integration/slash-skill-chain.spec.ts |
| `get_current_file` | e2e/dsh-stack.spec.ts<br>e2e/get-current-file-visibility.spec.ts |
| `get_selection` | e2e/agent-suggestions.spec.ts<br>e2e/fix-verification.spec.ts |
| `check_chapter_titles` | unit/agent/dsh-tools-chapter-titles.spec.ts |
| `script`（write/patch/inspect） | unit/agent/script-tools.spec.ts<br>integration/workspace-instructions.spec.ts |
| `save_draft` | unit/agent/global-tools.spec.ts<br>e2e/get-current-file-visibility.spec.ts |
| `create_novel` | e2e/01-workspace.spec.ts<br>e2e/global-assistant-panel.spec.ts |
| `update_app_settings` | unit/agent/dsh-runtime-extra.spec.ts<br>unit/agent/global-tools.spec.ts |
| `update_mcp_config` | e2e/global-config-conversation-real.spec.ts<br>unit/agent/dsh-runtime-extra.spec.ts |
| `manage_skills` | e2e/global-assistant-skill-real.spec.ts<br>e2e/global-config-conversation-real.spec.ts |
| `list_novels` | e2e/global-assistant-panel.spec.ts<br>e2e/global-config-conversation-real.spec.ts |
| `delegate_task` | unit/agent/global-delegate.spec.ts<br>unit/agent/global-tools.spec.ts |
| `import_novel` | e2e/global-assistant-panel.spec.ts<br>e2e/import-external-real.spec.ts |
| `import_place` | e2e/global-assistant-panel.spec.ts<br>e2e/import-external-real.spec.ts |
| `import_finish` | e2e/global-assistant-panel.spec.ts<br>e2e/import-external-real.spec.ts |
| `update_tool_bindings` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `factory_reset` | e2e/global-factory-reset-real.spec.ts<br>unit/agent/global-tools-governance.spec.ts |
| `list_pipelines` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `create_pipeline` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `run_pipeline` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `pipeline_status` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `list_files` | e2e/mcp-outbound-all-tools-real.spec.ts<br>unit/agent/approval-host.spec.ts |
| `list_novel_files` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/external-mcp.spec.ts |
| `list_agents` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `chat` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `chat_status` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `chat_abort` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `pause_pipeline` | unit/main/mcp-server/tools.spec.ts<br>unit/mcp-server/external/external.spec.ts |
| `resume_pipeline` | unit/main/mcp-server/tools.spec.ts<br>unit/mcp-server/external/external.spec.ts |
| `pipeline_abort` | e2e/mcp-outbound-all-tools-real.spec.ts<br>unit/main/mcp-server/tools.spec.ts |
| `list_pipeline_runs` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `list_versions` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/external-mcp.spec.ts |
| `read_version_diff` | e2e/mcp-outbound-all-tools-real.spec.ts<br>unit/main/mcp-server/tools.spec.ts |
| `rollback_version` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/external-mcp.spec.ts |
| `get_settings` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `set_setting` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `list_custom_agents` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `save_custom_agent` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `delete_custom_agent` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `list_skills` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `read_skill_file` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/external-mcp.spec.ts |
| `list_plugins` | e2e/global-config-conversation-real.spec.ts<br>e2e/mcp-outbound-all-tools-real.spec.ts |
| `install_plugin` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `remove_plugin` | e2e/mcp-outbound-all-tools-real.spec.ts<br>integration/mcp-server.spec.ts |
| `rename_scan` | unit/agent/rename-tools.spec.ts<br>unit/main/cross-skill-reference.spec.ts |

## 二、21 个出厂技能

所有 21 个技能共同通过：
- `tests/unit/main/skills-manager-extra.spec.ts`：SKILL.md frontmatter、skill.json 结构、出厂包可携带性。
- `tests/unit/main/factory-kind-isolation.spec.ts`：21 个出厂技能齐全、每个 `projectKind` 声明与清单一致、
  `extract-visual-assets` 的中英文提示词交付口径与按需出图声明。
- `tests/unit/main/cross-skill-reference.spec.ts`：出厂技能正文/脚本/引用不互相指名。
- `tests/integration/slash-skill-chain.spec.ts` T1：id 与展示名归一为官方斜杠 token；T1–T5 全过。
- `tests/unit/agent/skill-scripts-correctness.spec.ts`：4 个带脚本技能包（5 个脚本）真实执行、路径围栏与输出预算，
  共 86 个断言通过。

| 技能 | 脚本数 | 技能级证据 / 真实执行状态 |
| --- | --- | --- |
| `adapt-to-script` | 0 | unit/main/skills-manager-extra.spec.ts（全体结构）<br>unit/main/factory-skill-content.spec.ts |
| `brainstorm-ideas` | 0 | unit/main/skills-manager-extra.spec.ts（全体结构） |
| `build-character` | 1 | unit/agent/skill-scripts-correctness.spec.ts<br>unit/main/cross-skill-reference.spec.ts |
| `build-cover` | 0 | e2e/cover-image-real.spec.ts<br>e2e/slash-skill-gesture.spec.ts |
| `build-outline` | 0 | unit/agent/inkmind-fs.spec.ts<br>unit/main/factory-skill-content.spec.ts |
| `build-publish` | 0 | unit/main/factory-skill-content.spec.ts |
| `build-worldview` | 0 | unit/main/factory-skill-content.spec.ts |
| `consistency-guard` | 1 | unit/agent/skill-scripts-correctness.spec.ts<br>unit/main/factory-skill-content.spec.ts |
| `de-ai-flavor` | 0 | e2e/skill-disable.spec.ts<br>e2e/skill-ui-interactions.spec.ts |
| `extract-visual-assets` | 0 | unit/main/factory-kind-isolation.spec.ts<br>e2e/slash-skill-gesture.spec.ts |
| `golden-three-chapters` | 0 | unit/main/factory-skill-content.spec.ts |
| `import-novel` | 0 | e2e/global-assistant-panel.spec.ts<br>e2e/list-ia.spec.ts |
| `novelize-script` | 0 | unit/main/skills-manager-extra.spec.ts（全体结构）<br>unit/main/factory-skill-content.spec.ts |
| `plot-threads` | 1 | e2e/real-skill-script.spec.ts<br>unit/agent/dsh-runtime-extra.spec.ts |
| `reference-analysis` | 2 | unit/agent/skill-scripts-correctness.spec.ts<br>unit/main/cross-skill-reference.spec.ts |
| `research-notes` | 0 | e2e/skill-ui-interactions.spec.ts<br>unit/main/factory-skill-content.spec.ts |
| `script-doctor` | 0 | unit/main/skills-manager-extra.spec.ts（全体结构）<br>unit/main/factory-skill-content.spec.ts |
| `web-research` | 0 | unit/main/cli.spec.ts<br>unit/main/cross-skill-reference.spec.ts |
| `webnovel-style` | 0 | unit/main/factory-skill-content.spec.ts<br>unit/renderer/stores/floatingAssistant-cov.spec.ts |
| `write-body` | 0 | e2e/skill-disable.spec.ts<br>e2e/workspace-init-fix.spec.ts |
| `write-script` | 0 | unit/main/skills-manager-extra.spec.ts（全体结构）<br>unit/main/factory-skill-content.spec.ts |

### 真实技能车道

- `global-assistant-skill-real.spec.ts`、`real-skill-script.spec.ts`、`skill-creation-paths-usage-real.spec.ts`：真实模型建多文件技能 → 确认落盘 → 同会话加载 → 读取包内 reference → 执行包内脚本 → 回传脚本 stdout；以及对话框创建、手动投放、设置页安装三条技能来源路径。
- 2.0 新增/调整的剧本技能（`write-script`、`script-doctor`、`adapt-to-script`、`novelize-script`、`extract-visual-assets`）
  由 `factory-skill-content.spec.ts` + `factory-kind-isolation.spec.ts` 覆盖结构、口径与剧本隔离；本轮真实模型复核结果记录在
  `docs/audit-2026-12-16.md`。
- 纯指令技能以结构、注册表、绑定门控与真实 `skill` 工具加载作为门禁；带脚本包另有真实执行证据。

## 三、真实车道汇总

| 车道 | 结果 |
| --- | --- |
| `real-chat-panel.spec.ts` | 12/12 |
| 技能三文件 | 5/5 |
| `mcp-outbound-all-tools-real.spec.ts` | 对外 MCP 33/33 工具逐个真调用；OpenCode 客户端连接探针因共享后台服务缓存显式跳过 |
| 自动审查 / 权限沙箱 / goal / 悬浮窗 / 子会话 / 外部导入 | 17/17 |
| `global-config-conversation-real` / factory-reset / writer / outline / missing-dirs / opencode-go / model-switch / model-gateway / cover-image | 35 通过 / 4 环境跳过：model-switch 2 例需 CUSTOM_TEXT_*；CFG 全量 11/11 见 `docs/audit-2026-12-15.md` |

## 四、未执行 / 环境限制

- 原 Windows PTC `worker-exit(0xC0000142)` 根因已修复：流水线驱动器会话固定 `danger-full-access`；`pipeline.spec` 9/9 通过。
- `ai-walkthrough` 3 例为默认关闭的视觉证据探针（非真实模型业务用例）；`INKMIND_WALKTHROUGH=1` 才启用。
- 真实图像服务车道：`cover-image-real` 已在注入图像/文本服务后 **5/5 通过**。
