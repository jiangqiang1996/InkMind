# 覆盖率门禁与构造不可达豁免

`npm run test:coverage` 先运行 `vitest run --coverage`，再由 `scripts/test/coverage-gate.mjs` 逐文件复核
`coverage/coverage-summary.json`。门禁口径与 `vitest.config.ts` 的 `coverage.include` / `coverage.exclude`
同源，不另立文件清单；分支与语句不设门禁，仓库约定是**每个文件的行覆盖率与函数覆盖率均为 100%**。

## 门禁规则（fail-closed）

0. **统计范围**：只统计 `vitest.config.ts` 的 `coverage.include` 中 `.ts` 源文件（`src/main/**/*.ts`、`src/shared/**/*.ts`、`src/renderer/**/*.ts`），再剔除 `coverage.exclude` 的 27 个条目（入口/bootstrap、纯声明 `.d.ts`、`app-constants.ts` / `catalog-types.ts`、类型表、窗口管理与 preload 薄封装等）；119 个 `.vue` 组件不在 V8 单元覆盖统计范围内，由组件/端到端测试与真实模型验收覆盖。门禁只强制行与函数 100%，分支与语句仅作参考展示。
1. 预期文件集由 `vitest.config.ts` 的 `coverage.include` / `coverage.exclude` 独立推导；摘要缺少任一
   预期文件、摘要为空或预期文件集为空，一律失败。
2. 摘要中每个文件必须行、函数均 100%（`lines.total === 0` 视为达标）；任何未达标的文件若未登记豁免，
   或缺口超出豁免声明的上限，都判失败并列出缺口数。
3. 总体覆盖率未达 100% 时，只有未覆盖差额全部来自已登记豁免才允许通过并输出警告。

## 构造不可达豁免清单

`scripts/test/coverage-exemptions.json` 只登记两类刻意保留且普通用例无法稳定覆盖的纵深缺口：

- 源码级证明不可达的重复不变量判定、安全纵深或状态机纵深；
- 只在 ACL/句柄故障、杀软占用、真实进程中断、精确跨进程调度交错等窗口可达的防御分支。

每条豁免必须包含：

- `file`：相对仓库根、且存在于预期文件集中的源码路径（写错或已 exclude 一律失败）；
- `reason`：不少于清单 `reasonMinLength` 字的中文理由，说明「为何不可达/不可稳定构造」与「为何不能删」；
- `maxUncoveredLines` / `maxUncoveredFunctions`：允许的缺口上限（≥ 0 的整数）。

缺口超过声明上限表示出现清单外新的未覆盖代码，门禁直接失败；文件补齐到 100% 后门禁输出警告，提醒回收
对应条目。只有确实无法通过有效用例覆盖的防线才允许登记，不得把豁免当作放宽覆盖率的后门。
