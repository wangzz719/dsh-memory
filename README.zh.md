# DSH 持久记忆

[English](README.md) | 中文

一个仅运行在 Host 侧的 DSH 插件，为 DeepSeek Harness 增加持久化记忆系统：

- 保持稳定的 system prompt 指令段，并通过按会话冻结的 runtime-context 快照注入受预算约束的 `memory_summary.md`，避免 system 消息反复增长。
- 在每轮结束时把会话复盘写入 `rollout_summaries/`，并支持导入已有的 DSH 会话日志。
- 通过已配置的 DSH LLM 路由从会话中抽取结构化记忆，并跨会话归并记忆。
- 维护可检索的 `MEMORY.md` 登记簿、合并后的 `raw_memories.md`、归并知识，以及 `notes/` 下只追加的显式笔记。
- 支持在 `imports/<name>/` 下导入外部记忆快照（含清单和校验和），并可通过 `memory_search` 检索。
- 通过 `memory_recall` 从配置的 `knowledgeRoots` 召回结构化知识模式与案例；可选的 `proactiveRecall` 会在用户消息上注入精简卡片。卡片始终是完整条目或 `file:line` 指针。
- 使用类 BM25 的行/上下文打分，支持中文二元组、路径名与标题路径匹配、规范化标识符/trigram 匹配、结构化召回的 RRF 融合、内存中的搜索缓存，以及按章节划分的摘要预算。
- 暴露 `memory_search`、`memory_recall`、`memory_read`、`memory_list`、`memory_status`、`memory_note`、`memory_forget`、`memory_ingest` 和 `memory_consolidate` 工具。

## 存储

默认根目录：`~/.dsh/memory/`（或 `$DSH_HOME/memory/`）。其中包含：

- `memory_summary.md` — 注入的摘要，按 `maxSummaryChars` 保留首尾并截断中间。
- `MEMORY.md` — 可检索的登记簿，包含归并知识、笔记和会话摘要。
- `raw_memories.md` — 合并后的会话摘要。
- `consolidated.json` — 模型归并后的知识（用户画像、偏好、工作区笔记、可复用知识、失败经验、会话洞察）。
- `rollout_summaries/` — 每个会话一份复盘摘要，可为确定性生成或模型抽取。
- `notes/` — 仅在用户要求记住、忘记或纠正时才写入的显式笔记。
- `notes/archive/` — 被 `memory_forget` 归档的笔记；保留用于审计，并从摘要和检索中排除。
- `imports/<name>/` — 导入的外部记忆快照，`manifest.json` 记录来源、文件数量和校验和。
- `state.json` — 导入、归并、模型调用记账，以及主动召回反馈计数（`recallStats`）。
- `metrics.jsonl` — 仅保存在本机的追加式运行指标（模型调用耗时、输入/输出大小、提供方返回的 usage、归并跳过、同步耗时、召回/搜索耗时）；不包含查询文本或密钥。

## 导入外部记忆

从另一个记忆目录导入选定文件，且不修改源目录：

```sh
node scripts/import-snapshot.mjs --name external \
  --source /path/to/external-memory \
  --include memory_summary.md,MEMORY.md,extensions/ad_hoc,skills
```

导入的快照会复制到 `imports/external/`，列在 `memory_summary.md` 和 `MEMORY.md` 中，可通过 `memory_search`（`scope` 为 `imports` 或 `all`）检索，并作为摘录进入模型归并输入。

## 模型抽取与归并

阶段 1 抽取通过 `ctx.llm.stream()` 把单个会话摘要转换为结构化 JSON（任务、结果、用户请求、助手产出、偏好、可复用知识、失败经验、引用）。

阶段 2 归并把之前的 `consolidated.json`、显式笔记和最近的会话抽取合并为更新后的知识，再渲染到 `memory_summary.md` 和 `MEMORY.md`。

当模型不可用、超时或返回非法 JSON 时，两个阶段都会回退到确定性的摘要/归并。模型调用在实时轮次和笔记写入后于后台调度；`memory_ingest` 和 `memory_consolidate` 被调用时会同步执行。

为控制成本，可把 `extractProvider`/`extractModel` 和 `consolidationProvider`/`consolidationModel` 指向更便宜的模型，并降低 `extractMaxTokens` / `consolidateMaxTokens`。

实时摘要写入会按会话事件签名去重，避免 `turn/end` 与 `session/disposed` 对同一状态重复抽取。实时模型归并每个会话每成功抽取 `consolidateEveryTurns` 次才执行一次（默认 5）；在 `session/disposed` 时，只有待归并抽取数不少于 `consolidateDisposeMinTurns`（默认 2），或待处理变更总数达到 `consolidateDisposeMinChanges`（默认 2）时，才会冲刷待归并内容。显式笔记仍会在短暂防抖后归并，手动工具则立即执行。

若笔记、会话摘要和导入快照自上次成功归并后没有变化，也会跳过归并。超过 `llmTimeoutMs` 的模型调用会报告 `model call timed out after <ms>ms`，而不是笼统的中止错误。

## 结构化知识召回

通过 `knowledgeRoots` 配置一个或多个只读知识目录；格式与领域无关。任意 Markdown 文件都可被索引：

- **单条目文档**：frontmatter 字段加正文；条目 id 来自 `id`、`case_id` 或 `slug`（缺省回退到文件名），标题来自第一个 `#` 标题或 `title`。
- **多条目文档**：没有 id frontmatter 且包含 `##` 标题的 Markdown 文件，会按每个标题拆分为一个条目。
- **结构化字段**：frontmatter 键以及 `- **field**：value`、`- field: value`、`**field**: value` 等字段行都会成为可检索字段。在 `signals` / `fields` / `metadata` 字段内，`key=value; key2=value2` 形式的键值对也会被解析为字段。

`memory_recall` 接受自由文本 `query`、`signals` 对象或 `key=value; key2=value2` 字符串（顶层额外键也会被视为信号）、精确条目 `id`、`limit` 和 `includeInactive`。

若条目的 `status` / `state` / `状态` 包含非活跃值（默认：`retired`、`archived`、`deprecated`、`obsolete`、`失效`、`已归档`、`废弃`），除非 `includeInactive` 为 true，否则会被跳过。结果按结构化字段匹配和文本重叠排序，并包含匹配原因、完整且脱敏后的字段、精确的 `file:line`/`heading`/`endLine` 指针，以及渲染后的卡片。

默认排除规则会把索引/日志/原始/模式/归档文件挡在知识索引之外（`log.md`、`index.md`、`schema/**`、`*-original.md`、`archives/**`、`log/**`）；可用 `knowledgeExclude` 覆盖。

卡片默认跳过元数据字段（`type`、`source_*`、`evidence_*`、时间戳等），优先展示 `summary` / `match` / `signals` / `earlier_checks` 以及配置的 `cardFieldPriority` 字段，并把与查询匹配的字段排在前面。`minScore`（默认 `1.0`）用于过滤弱纯文本命中；结构化字段匹配的权重高于自由文本重叠。字段值的精确匹配也会计入得分，因此像 `cert-expiry` 这样的标识符查询无需作为 signal 传入也能命中。

较长的 Markdown 条目会按标题路径（`A > B > C`）切块；当最佳块不是条目根标题时，结果通过 `chunk` 返回该块及其 `line`/`endLine`。规范化标识符可匹配标点变体（`ERR-UPSTREAM-TIMEOUT` 与 `ERR_UPSTREAM_TIMEOUT_502`），trigram 回退用于部分标识符和小拼写误差。结构化字段排名与文本排名会通过倒数排名融合（RRF）后再排序。

卡片渲染遵循“整卡或指针”规则：完整卡片不截断字段值（密钥会脱敏），上限为 `cardMaxChars`；超出预算的卡片会变成紧凑指针，包含 `file:line` 和 `memory_recall({"id":"..."})` 回读指令。JSON 的 `fields` 对象始终携带完整且脱敏后的字段值，精确 `id` 查询会直接返回该条目。

`memory_search` 结果包含 `path`、`line`、最近的 Markdown `heading` 路径以及脱敏后的行片段。搜索会匹配标题路径上下文、规范化标识符和 trigram 近似拼写，跨行窗口不会跨越标题边界。可用 `memory_read` 并传入 `offset=line` 读取完整源文件。

稳定的 system prompt 段落会告诉 agent 何时调用 `memory_recall`。

如果启用 `proactiveRecall`（默认关闭），每轮第 1 步会计算一个紧凑的召回块（最多 `maxRecallCards` 张卡片，受 `recallMaxChars` 约束，并按 `proactiveRecallMinScore` 默认 2 过滤），再通过 `agent/pre-step` 作为独立的仅召回用户消息追加；它不会改变 runtime-context 快照，也不会重发记忆摘要。召回块按整卡装填，放不下的卡片会替换为紧凑指针。同一会话中连续相同的召回块会被跳过。召回条目只是历史参考，不是当前任务的证据。

`memory_status`（以及 `state.json`）会报告 `recallStats`：`proactiveInjected`、`proactiveSkipped`、`proactiveDeduped`、`toolRecalls`、`repeatAskAfterRecall` 和 `lastInjected`（会话 id、展示的条目 id、查询哈希与长度）。`repeatAskAfterRecall` 统计在注入主动召回块之后，新用户消息与上一条相似的情况，为调整 `proactiveRecallMinScore` 和卡片预算提供一个轻量的 lost-bet 信号。

### 上下文注入与 token 行为

- `memory:instructions` 是静态 system prompt 段（记忆使用、引用、验证、更新规则），不含工作区或会话特定字段，因此跨会话一致，每个会话只提交一次，而不是每轮追加替换 system 消息。
- `memory:context` 是 runtime-context 段，携带当前工作区、当前会话 id 和受预算约束的记忆摘要。它在会话内冻结（首次使用时计算，并复用到会话销毁），因此 runtime-context 快照每个会话只变化一次，而不是每次记忆更新都变化。新会话读取最新摘要；实时文件仍可通过 `memory_search` 检索。
- `proactiveRecall: true` 只在召回块变化时，把它作为独立的 `memory-recall` 消息追加（受 `recallMaxChars` 约束，默认 2,200 字符）；冻结的记忆摘要快照不会重发。这样每轮开销有界，同时保留此前的对话前缀缓存。
- `sessionStateBlock: true`（默认 false）会在每轮第 1 步把确定性的短期状态块作为独立的 `memory-state` 消息追加，且只在渲染结果变化或压缩后注入。它不会触碰 `memory:instructions` 或冻结的 `memory:context` 快照。
- 状态块由 `session-state.mjs` 从结构化会话事件（prompt、编辑、失败/重试的命令和工具、结构化决策）生成，受 `sessionStateBudgetBytes`（默认 2,048）约束。超过 `sessionStatePointerThresholdBytes`（默认 640）或剩余预算的条目会变成 `session_event_read({"seq":N})` 指针，而不是被截断。每次评估都会记录 `session_state` 指标；`memory_status.metrics.sessionState` 汇总注入/未变化/空块次数、块大小和耗时，便于对比启用前后的 token 开销与 `llm_call` 使用量。

## 纠正、遗忘与隐私

- `memory_note` 接受 `kind=correction` 和 `kind=forget`；归并会把它们视为对先前事实的覆盖。
- `memory_forget` 把显式笔记归档到 `notes/archive/`，并重建摘要/登记簿/检索，使其不再出现。
- 默认会脱敏密钥（JWT、Bearer/Authorization、Cookie、token/signature 查询参数、常见 API key/密码模式）。可通过 `redactPatterns` 添加自定义正则字符串。
- `excludeWorkspaces` 会跳过匹配工作区路径的实时摘要和导入。

## 配置

插件行配置示例（仓库当前生效的配置见 `cordis.patch.yml`）：

```yaml
- insert:
    - id: dsh-memory
      name: '@local/dsh-memory'
      config:
        maxSummaryChars: 12000
        sessionMemory: true
        autoSummarize: true
        llmExtract: true
        llmConsolidate: true
        knowledgeRoots:
          - /path/to/knowledge
        maxRecallCards: 3
        recallMaxChars: 2200
```

可选键：

- 路由：`extractProvider`、`extractModel`、`consolidationProvider`、`consolidationModel`。省略时使用当前会话路由或 DSH 默认模型选择。
- 预算：`maxSummaryChars`、`maxSummaryNotes`、`maxSummarySessions`、`maxUserRequests`、`maxAssistantOutcomes`、`maxUserRequestChars`、`maxAssistantChars`、`maxLlmInputChars`、`maxLlmSummaries`、`maxLlmNotes`。
- 模型控制：`llmTimeoutMs`、`extractMaxTokens`、`consolidateMaxTokens`、`llmExtract`、`llmConsolidate`、`consolidateEveryTurns`（实时归并频率，默认 5；设为 1 恢复每轮归并）、`consolidateDisposeMinTurns` 和 `consolidateDisposeMinChanges`（`session/disposed` 冲刷的最低阈值，默认均为 2；设为 1 恢复无条件冲刷）。
- 会话记忆：`sessionMemory`（默认 true）启用自动会话摘要和 `memory_ingest` 工具；`autoSummarize`（在 `sessionMemory` 为 true 时默认 true）控制轮次结束时的实时摘要；仅需知识库时可设 `sessionMemory: false`。
- 导入控制：`maxImportChars` 限制每个导入的 `memory_summary.md` / `MEMORY.md` 进入归并提示词的字符量。
- 共享记忆同步：`syncMemoryOnConsolidate`（默认 false）在模型归并前后运行 `scripts/sync-memory.mjs`（归并前带 `--pull-only`）；`syncMemoryScript` 可选覆盖脚本路径。
- 指标：`metricsEnabled`（默认 true）写入 `metrics.jsonl`；`metricsMaxBytes`（默认 5 MiB）写满后轮转为 `metrics.jsonl.1`。
- 确定性会话状态：`sessionStateBlock`（默认 false）、`sessionStateBudgetBytes`（默认 2,048）、`sessionStatePointerThresholdBytes`（默认 640）。
- 路径：`rootPath`、`sessionsRoot`。
- 结构化召回：`knowledgeRoots`、`knowledgeExclude`、`recallEnabled`、`proactiveRecall`、`maxRecallCards`、`recallMaxChars`、`cardMaxChars`、`minScore`、`proactiveRecallMinScore`、`inactiveStatuses`、`cardExcludeFields`、`cardFieldPriority`。
- 隐私：`redactPatterns`、`excludeWorkspaces`。

## 说明与限制

- 确定性摘要从不调用 LLM；模型抽取是增量增强，可用 `llmExtract: false` 关闭。
- 插件从不存储工具输出；它存储经过基本密钥脱敏的用户/助手文本，以及工具名和文件路径。
- 结构化召回只读 `knowledgeRoots`，从不写入；`knowledgeRoots` 不会复制到 `~/.dsh/memory`。
- 生成文件（`memory_summary.md`、`MEMORY.md`、`raw_memories.md`）不应直接编辑。请用 `memory_note` 添加笔记，或编辑 `notes/` 后运行 `memory_consolidate`。
- `memory_ingest` 读取 DSH 的 `session.v4.jsonl.zstd` 日志，需要支持 zstd 的 Node.js。

## 在多台主机间共享记忆

`scripts/sync-memory.mjs` 通过一个私有 Git 仓库同步记忆目录中的共享部分。它跟踪 `notes/`、`rollout_summaries/`、`imports/` 和 `consolidated.json`；仅本机使用的 `state.json`、`errors.log`、`metrics.jsonl` 以及生成的 `memory_summary.md` / `MEMORY.md` / `raw_memories.md` 不纳入跟踪，并在每次拉取后确定性地重建。

```bash
# 第一台主机：初始化记忆仓库并推送到私有裸仓库
node scripts/sync-memory.mjs --root ~/.dsh/memory --init --remote user@host:/path/to/dsh-memory-data.git

# 其他主机：把裸仓库克隆到 ~/.dsh/memory，恢复本地 state.json，
# 然后运行相同的同步命令
node scripts/sync-memory.mjs --root ~/.dsh/memory
```

双主机使用时，在两端都启用 `syncMemoryOnConsolidate: true`：每次模型归并前，插件会带 `--pull-only` 运行同步脚本以拉取最新共享记忆；保存 `consolidated.json` 后再运行完整同步（commit、rebase、push）。`consolidated.json` 的冲突会通过保留本地归并结果并 rebase 到远端之上来自动解决；其他冲突仍会中止并要求人工处理。更简单的替代方案是单写者：一台主机保持 `llmConsolidate: true`，另一台设为 `llmConsolidate: false`；非写者仍会写入摘要和确定性视图，并在下一次写者归并时被吸收。

## 运行指标

当 `metricsEnabled` 为 true 时，插件会向 `metrics.jsonl` 每行追加一个 JSON 对象：

- `llm_call`：`kind`（`extract` / `consolidate`）、`trigger`（`turn` / `dispose` / `note` / `manual` / `ingest`）、`model`、`durationMs`、`inputChars`、`outputChars`、`ok`、`error`，以及提供方返回 token 计数时的 `usage`
- `consolidate_skip`：基于指纹的跳过，包含 `trigger`、`pendingChanges` 和输入大小
- `sync`：同步阶段、耗时以及成功/失败
- `recall` / `search`：延迟、结果数量以及注入/返回字符数（不含查询文本）
- `session_state`：`injected`、`reason`（`injected` / `unchanged` / `empty` / `error`）、`blockChars`、`blockBytes`、`selected`、`pointers`、`omitted` 和 `durationMs`

`memory_status` 包含最近 500 条事件的 `metrics` 汇总。该文件仅保存在本机，不参与共享记忆同步。指标永远不会注入 system prompt、记忆上下文或搜索/召回结果，因此启用指标不会改变会话提示词前缀或缓存行为。

要对比启用 `sessionStateBlock` 前后的 token 与 LLM 调用变化，可分别保留两个时期的 `metrics.jsonl` 快照并运行：

```sh
node scripts/compare-metrics.mjs --before before.jsonl --after after.jsonl
```

## 离线评测与守卫测试

`npm run eval:recall` 运行 `eval/` 下的标注夹具（16 条结构化知识查询和 10 条记忆搜索查询），报告 `recall@1`、`recall@top`、MRR 以及注入块大小。`test/guards.test.mjs` 锁定工具 schema 字节稳定、静态提示词文本、注入预算、不切卡片、密钥脱敏、零网络客户端调用点以及主动召回反馈计数。`test/retrieval.test.mjs` 覆盖标题路径切块、标识符/trigram 匹配与标题上下文搜索。`test/session-state.test.mjs` 和 `test/session-state-plugin.test.mjs` 覆盖确定性 journal、opt-in 注入、压缩后重新注入与指标记录。`test/eval.test.mjs` 确保评测保持在质量与预算阈值之上。

未完成的后续事项记录在 [TODO.md](TODO.md)。
