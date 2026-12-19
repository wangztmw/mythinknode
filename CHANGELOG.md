# Changelog

## 1.4.2 (2026-12-19)

修复：

- **预算护栏「到点即杀」→「到点先问模型」** —— 四道护栏改前是三种不一致的处理：轮次和 token 有软续期（会问模型），而 `llmMsBudget`(45min) 和 `totalMsBudget`(4h) 是**纯硬墙**，时间一到直接 `return done('blocked')`，模型连一句「为什么停」都收不到。实测误杀：2026-11-24 的 `2742s/27 轮` 里约 40 分钟是 QEMU 装 Alpine 的物理等待，模型生成只有几分钟 —— 一分钱没浪费，任务纯粹是「慢」。
  - **更隐蔽的一处**：墙钟的 `setTimeout(() => budgetCtrl.abort(), totalMsBudget)` 是在 **base 时刻**武装的，时间一到就 abort 正在跑的工具 —— 等于墙钟**根本没有「问模型」的机会**，检查点形同虚设。改后定时器按 `ceilingOf()`（硬顶）武装，并在每次续期后重新校准。
  - 改：四道预算统一为 `BudgetGuard` 账本 `{ dim, base, step, maxExt, ext, used, fmt }`，撞 `capOf()` 注入 `[BUDGET CHECK]` 让模型自己判断值不值得花（下一轮调工具=继续，只出文字=收尾），撞 `ceilingOf()` 才停。
  - **硬顶刻意不问模型**：模型对已投入的成本天然有沉没偏误，让它给自己的续期投票是不可靠的。反向验证时把 `ceilingOf()` 临时改成 `Infinity`，测试直接跑到进程 OOM —— 硬顶是终止性的保证，不是可以被说服的谈判对象。
  - CHECK 文案刻意双向对冲两个偏误：`should spend it`（防「不敢花」，把正常该做的事做残）vs `do not continue merely because you already started`（防沉没成本）。
  - 硬顶：轮次 **200**（25×8）/ token **12M**（3M×4）/ 模型时间 **90min**（45×2）/ 墙钟 **8h**（4×2）。轮次从 100 提到 200 —— token 12M ≈ 340 轮，若轮数硬顶先到就只是换了个墙。
  - 归因文案两条出口合并（轮间检查点与原墙钟 abort 各写一套，同一事件在日志里两种长相），`formatBudgetReason()` 26 行随之成为死代码并删除。
  - `test-loop-budget.mjs` 27 → **116 断言**。反向验证：`ceilingOf→Infinity` 使 **6 条变红**（含核心反例「慢工具+快模型 → 不 blocked」）。
- **token 预算数的是「发了多少字」，不是「花了多少钱」** —— 同一会话在一天内**五次**撞线：`3083533@43轮`、`3091959@32轮`、`3033620@61轮`、`3084353@25轮`、`3097119@24轮`。全部稳定卡在 3,000,000 上下，均值 3,069,704，与任务难度完全无关（第 61 轮被拦时正在正常写文档，无任何失控迹象）。
  - 根因：会话每轮都重发全量历史，同一段前缀被计费 N 次；而 DeepSeek 对命中缓存前缀的部分只收约 1/10。`openai.ts` 只取 `usage.prompt_tokens` **全额**，`query_loop.ts` 直接拿 `input+output` 比预算 → 护栏按名义值提前数倍刹车。实测每轮名义 71.7k→96.6k，`3M ÷ 96.6k ≈ 31 轮` → **任何 30–40 轮的任务必然撞墙**。
  - 改：`usage` 扩为 `TokenUsage{ input, output, cached_input_tokens? }`，判据改为**可计费** `billable = output + (input − cached) + cached × ratio`（`DEFAULT_TOKEN_CACHE_RATIO = 0.1`，保守取值，DeepSeek 真值约 0.02）。`inputTokens` **保持名义语义不变**（UI / `tokenMarkers` / 老记录都依赖它），只新增 `cachedInputTokens` / `billableTokens` 两个真正新的字段。
  - ⚠️ **不新增 `nominalInputTokens`** —— `query_loop.ts` 的 `inputTokens += response.usage.input_tokens` 本来就是名义值，再加一个别名就是「一个数两个名」：将来谁改了累加口径忘了同步另一条，两条线就漂移，而且两边都"有值"、没有任何测试能发现。
- **anthropic provider 的 token 护栏静默失效** —— `anthropic.ts` 直接 `return { content, stop_reason }`，整个 `d.usage` 丢弃 → `inputTokens` 恒 0 → 护栏永不触发。
  - ⚠️ 但**不能直译 OpenAI 的字段**：Anthropic 的 `usage.input_tokens` **不含**缓存部分，`cache_read_input_tokens` / `cache_creation_input_tokens` 是**额外加项**，与 OpenAI「cached 是 prompt_tokens 子集」的语义**相反**。照抄会把一笔从未在 input 里的 token 减掉 → `billable ≈ output` → 数值静默失效，比完全不触发更难发现。
  - 改：在 provider 内部归一化为 OpenAI 口径 —— `input_tokens = input + cache_read + cache_creation`，`cached_input_tokens = cache_read`。`cache_creation`（写入缓存，溢价约 1.25×）计入 miss 侧，偏保守。
- **撞 token 线后没有任何出路** —— 轮数有软续期（25 轮 + 最多续 3 次），token 一撞就 `blocked`；`checkpointNotice` 只有 `max_rounds ? '轮数预算用尽' : '时间/成本预算用尽'` 二值判断，token / 模型时间 / 绝对墙钟三种完全不同的原因挤在同一句话里，用户看完仍不知道该做什么。
  - 改：① token 也加软续期（`maxTokenExtensions` 默认 1，撞线后额度翻倍并注入 `[BUDGET]` 提示，把「还要不要继续」交给模型下一轮的行动回答，零额外 API 调用）；② `LoopResult` 加结构化 `blockedKind: 'token'|'llm-time'|'total-time'|'no-progress'|'max-rounds'|'external'`，`checkpointNotice` 按它分流；③ 收尾文案把「名义 / 命中 / 可计费 / 输出」四个数分开写，并明说「token 预算按本次运行重置，直接说『继续』就能接着做」。
- **token 续期与轮数续期共用计数器会互相污染** —— 轮数续期一次会顺带放宽 token 额度。改：`tokenExtensions` / `tokenCap` 与 `extensions` / `softCap` 完全独立，`silent`（子 agent）下不 `emit`。
- **`query_loop.ts` 的内联 usage 注解是漏接点** —— `let response: { …; usage?: { input_tokens: number; output_tokens: number } }` 重复声明了类型，只改 `types.ts` 时这里读不到新字段，**TS 不报错、运行时静默 `undefined`**。改：统一用 `LLMResponse`。
- 预算阈值可配置：`MYTHINKNODE_TOKEN_BUDGET` / `MYTHINKNODE_TOKEN_CACHE_RATIO` / `config.json` 的 `tokenBudget`、`tokenCacheRatio`（走 `ConfigStore.budgetConfig()`，env 优先）。**禁止 `new ConfigStore()`** —— 构造器走 `resolve()`，缺 apiKey 时直接 `process.exit(1)`。`tokenCacheRatio: 1` 即退化为改前行为，是天然回滚开关。
  - ⚠️ 这里有个会**让整个配置能力变成空头支票**的坑：不能直接调 `ConfigStore._loadFile()` —— 它只 `existsSync` + `readFileSync` + `JSON.parse`，**完全不看 `process.env`**。用它读 `tokenBudget`，`MYTHINKNODE_TOKEN_BUDGET` 根本不生效，「临时放宽 / 一键回滚」全都做不到。改：新增 `ConfigStore.budgetConfig()` 统一合并 env > file。
  - ⚠️ 配置写错不能让护栏**静默消失**：`Number('0.1x')` → `NaN` → `billable = NaN` → `NaN > cap` **恒 false** → 护栏永久失效且屏幕上没有任何提示，而这恰好发生在用户正在调预算的时候。同理 `tokenBudget: '3m'` 会被当成"关闭护栏"。改：统一走 `num()` 校验（`Number.isFinite(n) && n >= 0`），非法值回退默认。取 env/file 必须用 `??` **不能用 `||`** —— `tokenBudget: 0` 是合法的「关闭护栏」，`||` 会把它当假值吞掉、回退到 3M，用户以为关了其实没关。
- **`cachedInputTokens` / `billableTokens` 无处可查** —— 改前的唯一落点是 `checkpointNotice`，只在撞线那一刻闪一次，之后随 `LoopResult` 丢弃；`session.json` 只有 `cumulativeTokens` + `tokenMarkers`（全是名义值，无法反推命中率）。会话一结束分布就没了，`0.1` 这个折算系数永远只能靠猜。改：`Session` 新增 `tokenDetail: Array<{nominal, cached, billable}>`（per-turn 追加），四处同步 —— 声明 / `save()` / `loadById` 的 fromJSON / `listAll` 的 fromJSON。老会话无该字段时兜底 `[]`，坏形状逐项丢弃而非整体失败（会话读不进来比丢一条统计严重得多）。

新增：

- `test/test-loop-budget.mjs` 从 27 条扩到 **95 条**。关键在于**用轮数区分新旧实现**（只断言 `status` 的话，一个永远不拦的实现也能全绿）：
  - 单轮 `{input:1000, cached:900, output:100}` → `billable === 290`（旧口径 1100）；
  - 同数据 + `tokenBudget:350` → 完成 **2** 轮才撞（旧口径 1 轮）；
  - 无缓存 1 轮 vs 全缓存 2 轮 —— 命中率高必须能跑更久；
  - `cached > input` 的脏数据不能算出负数；`tokenCacheRatio: 1` 必须退回全额计。
  - 既有用例加 `maxTokenExtensions: 0` 显式钉住旧行为 —— 默认续期会让它从第 3 轮变第 6 轮，而原断言只查 `status` + `/token/`，**照样绿**（假绿）。
  - **`blockedKind` 六种原因逐一代入**：造出 token / llm-time / total-time / no-progress / max-rounds / external 六种撞线场景，断言拿到的 kind **互不相同**。改前全部落到「时间/成本」一句话里，这条会红。
  - **`num()` 非法值不得产出 `NaN`**：`'0.1x'` / `'3m'` / `NaN` / `Infinity` / `-1` / `null` / `''` / `'  '` 全部返回 `undefined` 而不是 `NaN`（`NaN` 会让护栏恒 false）。同时断言 `num(0) === 0` —— 0 是合法的「关闭护栏」，不能被默认值吞掉。
  - ⚠️ 其中 **空串与纯空白最阴**：`Number('')` 和 `Number('  ')` 都是 **0**（不是 `NaN`），于是 `.env` 里「写了等号没写值」会让折算系数变 0 → 命中缓存全免费 → 护栏被悄悄拆掉且无任何提示。`num()` 现在先 trim 再判空。
  - **`budgetConfig()` 的 env 优先级**：设 `MYTHINKNODE_TOKEN_BUDGET=12345` 必须读到 12345；设 `'3m'` 不得是 `NaN`；设 `'0'` 必须原样保留为 0（`||` 会吞成默认值）；unset 时返回 `undefined` 交给调用方兜底。
- `test/test-llm-usage.mjs` 新增 **13 条**，stub `globalThis.fetch` 直接验收 provider 侧的解析契约（不发真网络）：
  - OpenAI 侧三种来源都能读出命中量：DeepSeek 的 `prompt_cache_hit_tokens`、OpenAI 的 `prompt_tokens_details.cached_tokens`、llama-server 标准 usage；两种都没有时 cached 为 0（向后兼容）。
  - Anthropic 侧归一化的**硬条件**：`cached <= input`、`input` 为三项之和、`cached` 只取 `cache_read`、`cache_creation` 计入 input 但不计入命中（保守）。最关键一条是 **`billable` 不得 ≈ `output`** —— 那正是「照抄 OpenAI 字段」的错法结果，护栏会静默失效。
  - 无 usage 时返回 `undefined` 而不是抛错。
- `test/test-token-detail.mjs` 新增 **27 条**，专盯持久化的两个易漏点：① 序列化四处同步 —— 漏一处是**静默**丢数据（`loadById` 不报错，只得到空数组，看起来像"还没数据"）；② 老会话没有该字段、手改过的 `session.json` 可能是 `null` / 字符串 / 对象，都不能让**整个会话读不进来**。另含一条反「一个数两个名」的断言：`nominal` / `cached` / `billable` 三个字段不能是同一个数。

- **`wait_any` 从来没有真正等待过** —— 模型等不到子 Agent 就退回 `Bash: sleep 90; ls -la` 轮询，sleep 吃掉主 Agent 的轮数与时间。两个独立故障叠加：
  - **键名不匹配**：`query_loop` 的外层 30s 护栏只认 `timeout`（Bash 用的键），而 `Agent` 声明的是 `timeout_ms` → `declared` 恒为 0 → 传 120000/180000/240000 **一律 30 秒被掐**。而且文案还撒谎说 `still running`（工具其实早返回了），模型据此判断"再等等"，于是转向 sleep。
  - **`team` 只增不删**：`engine.team` 是进程级单例，全仓只有 `team.set`，没有 `clear`/`delete`。只要历史上跑过任何一个子 Agent，`wait_any` 就**永远秒返回那个旧 agent**，从不真正等待。
  - 改：外层哨兵两个键名都认（`declared` 加 1.8M 上限，与 `wait_any` 内部一致）；`:241/:262` 两处文案改用实际 `callTimeout`；`MemberState` 加 `consumed` 标记，`wait_any` 只认 `!consumed` 的终态成员，返回时置位；`completeMember` 重置 `consumed`（否则 `check` 一个运行中成员会把结果永久吞掉）。
- **`member.status` 从不为 `'running'`** —— 全仓 `status = 'running'` 零命中，`createAgentMember` 建出 `pending` 后直接跳 `completed`，中间态不存在。三处后果：
  - 状态行显示 `?`（`fmtMember` 的图标映射里没有 `pending`）、进度永远不显示；
  - `session_loop` 的 post-loop guard（`runningAfter` 恒空）是死代码 —— 但它若真被执行，会先 `sleep` 最多 **120 秒**，再跑一个 `maxRounds: 8` 且**不带任何预算**的 `agentLoop`（等于隐形第二主循环），且 `done` 会捞出全部历史成员一次性注入几十条噪音；
  - `direct` 要求 `status === 'running'` → **`direct` 从未成功过一次**，而 `SUB_AGENT_PROMPT` 里反复教模型「Blocked Agent → check → direct to redirect」。
  - 改：spawn 时置 `running`（后台/同步两条路径）；**整段删除** post-loop guard（后台结果走 `onNotify` → `pendingNotifications` → 下一轮 `flushNotifications`）；`direct` 放开到 `running`/`blocked`/`pending`，`blocked` 成员收到指令后重新激活；`preRoundCheck` 调换顺序（**指令优先于 blocked 检查**，否则注入的指令永远读不到）。
- **子 Agent 的 token / 耗时全部丢弃** —— `LoopResult` 里 `llmMs`/`toolMs`/`roundCount`/`tokenIn`/`tokenOut` 都有，没人接住。`fmtMember` 只显示一个墙钟秒数，**和主 Agent 改之前犯的是同一个错**（墙钟 480s 里可能 440s 都在等）。
  - 改：`MemberState` 加 `metrics`（`llmMs`/`toolMs`/`tokenIn`/`tokenOut`/`rounds`/`exitReason`），6 个退出点（含两个 `catch`）统一记账；显示改为 `llm 18s / wait 42s, round 4/10, 12k+3k tok, exit=success`。**仅观测，不参与预算判定**（预算联动需要先有分布数据）。
- **后台 bash 任务的三个坑** —— 成员停在 `pending`（`wait_any` 的 "N still running" 对它永远数 0）；`child` 没有 `on('error')`，spawn 失败时 `close` 不触发 → 永久 `running`；`kill` 只 `abort()` 一个没人监听的 signal，进程成孤儿继续跑，且 `close` 晚到会把 `killed` 覆盖成 `completed`（诈尸）。
- 顺带修掉 `fmtMember` 的三个撒谎点：`bash` 成员显示 `round 0/10`（它没有轮的概念）、`Round: x/10` 分母硬编码（改配置不跟着变）、`notified` 是只写不读的死字段（已删）。

新增：

- `test/test-agent-coord.mjs`（54 断言）。核心是三条**反例** —— 已 `consumed` 的历史成员不能再被 `wait_any` 报一次、`check` 运行中成员不能置 `consumed`、`direct` 对 `blocked` 成员必须生效。只测正例的话，一个"永远返回最新成员"的错误实现也能全绿。
- `AgentEngine` 导出 `SUB_MAX_ROUNDS`，替换 `AgentTool` 里的字面量 `10`。

- **正常任务被「墙钟预算」误杀** —— 报错原文：`(blocked: wall-clock budget exceeded (2742s after 27 rounds))`。该次会话 27 轮、平均 101 秒/轮，其中约 40 分钟是 QEMU 里装 Alpine 的物理等待（模型自己在 `Bash` 里 `sleep 40~45` 轮询 `setup-disk`，并自批了 7–9 分钟 timeout），真正的模型生成时间只有几分钟。**没有一分钱被浪费，任务纯粹是「慢」。**
  - 根因：`agentLoop` 用**一个** `Date.now() - startedAt` 同时管三件事——模型生成成本、工具等待时长、用户是否在旁边。它无法区分「模型在烧时间」与「模型在等 IO」，于是装 VM / 下载镜像 / 大项目编译这类时间全在等待上的任务会被当成失控杀掉。而唯一真能量成本的 `tokenBudget` 在 `session_loop.ts` 里从来没传过，`?? 0` 恒为 0 → 一直处于关闭状态。堵死了退路。
  - 改为**三道互不重叠的度量**（`wallClockMs` 删除）：
    - `llmMsBudget`（45 分钟，**只累计 `llm.chat()` 耗时**）—— 模型真在生成才计时，工具等待不计
    - `tokenBudget`（3,000,000/turn，**首次接线**）—— 唯一能精确计费的度量
    - `totalMsBudget`（4 小时，含工具等待）—— 只防「挂了过夜空转」
  - 天花板**能中断执行中的动作**：`AbortController` + `setTimeout(totalMsBudget)`，与用户中断合成 `AbortSignal.any([user, budget])` 下传工具层。改前判据只在轮与轮之间检查，跑在中间那一轮拦不住 —— `2742 - 2700 = 42s` 的溢出就是最后一轮的尾巴，理论最坏可溢出整个 Bash 上限（600s）。
  - 预算中断与用户中断**分开收尾**：前者判 `blocked`（可续跑，照常落盘/压缩/反思），后者才判 `killed`（消息流不完整，不压缩）。混为一谈会让长任务被当成「用户中止」，白丢压缩与交代。
  - `blockedReason` 自带归因，直接回答「时间去哪了」：
    `llm-time budget exceeded (2712s of model time > 2700s budget) — 27 rounds | 2712s in model calls, 480s waiting in tools | slowest: Bash 420s.`
- **撞护栏后不给模型交代** —— `blocked` / `max_rounds` 属于 committed（会落盘/压缩/反思），但改前消息流里一个字都没有说明「为什么停」，模型下一轮只会看到正常的工具结果流，于是按原计划从头再来一遍（已经装 40 分钟的系统会重装）。新增 `[CHECKPOINT]` user 消息：停因 + 已完成轮数 + 耗时构成（模型/工具/tokens）+ 最慢工具 + 后台仍在跑的任务 id + 「不要重做已成功的工作」。

新增：

- `LoopResult` 增加 `llmMs` / `toolMs` / `slowestTools`（≥60s 的工具调用，最多留最慢 3 个），供归因使用。全部为可选字段、不落盘。
- 工具调用计时包装（每条 call 记 `_ms`），撞时间护栏时能指出是哪个工具吃掉了墙钟。

## 1.4.1 (2026-11-14)

修复：

- **按回车后要等好几秒才开始计时** —— 按下回车后屏幕上什么都没有，好几秒后才出现 `✻ Thinking (0.1s)`，且计时从 0 开始，体感像卡住了。实测（假 LLM 每次 0.8s）定位到两个独立病因：
  - ① `runSession` 在进入 `agentLoop` 之前有**三条串行的召回调用**（`MessageReminder` / `NodeMind` / `TraitGraph`），每条都可能是一次完整的 LLM 往返，总耗时 = 三者之和。实测 `NodeMind.search` 836ms + `TraitGraph.recall` 837ms 全部叠加在按回车之后。三者互不依赖（只共享用户输入与会话 id），串行属纯浪费 → 改为 `Promise.allSettled` 并发。
    - 用 `allSettled` 而非 `all`：改前三者是各自独立的 `try/catch`，任一条失败只丢那一条。`Promise.all` 会在任一 reject 时整体 reject，另外两条已得到的结果全部丢弃 —— 那是行为回退。
    - 装配顺序保持 `reminder → nodemind → trait`：`reminder.recall` 会替换整个 `queryMessages` 数组，若它最后完成会覆盖掉已追加的 nodemind / trait 内容。**并发执行，顺序装配。**
  - ② `setPhase` 要到 `agentLoop` 才第一次调用。召回期间 `engine.state.phase` 仍是 `idle`，观察者按 idle 处理即清空状态行 → 那几秒屏幕全空，且完全不计入计时 → 进入 `runSession` 就 `setPhase('thinking', 'recalling context')`。
  - 配套修改 `setPhase`：**同一 phase 内不再重置 `phaseStartedAt`**。否则 `recalling context` → `analyzing` 会让秒数从 2.5s 跳回 0.1s，看起来像计时器抽风。语义纠正为「进入这个阶段的时刻」，而非「最后一次调 setPhase 的时刻」。
  - 真终端 A/B：按 Enter → 状态行出现 **2792ms → 313ms（8.9 倍）**；`Thinking (2.5s) · recalling context` → `Thinking (2.6s) · analyzing`，数字连续递增不跳回。

性能：

- 三条前置召回并行执行，等待时间从「三者之和」降为「最慢那条」。

## 1.4.0 (2026-11-14)

自 1.3.1 以来：工具改为异步执行（不再阻塞界面），状态面板重构为「观察者拉取」模型，以及一批 TUI 体验修正。

性能与架构：

- **工具执行异步化** —— `BashTool` / `GlobTool` / `GrepTool` 由 `execSync` 改为 `spawn`（新增 `src/tools/exec/run.ts`）。此前执行工具会同步阻塞整个 Node 事件循环，连带打死五项功能：状态行秒数、spinner 动画、**键盘输入（Esc / Ctrl+C 完全无响应）**、**工具 30 秒超时**（`Promise.race` 里的 `setTimeout` 不执行）、中断信号处理。现在事件循环不再停摆，长命令期间 Esc 可在 1 秒内生效，且能真正 `SIGTERM` 子进程。
  - 自行补齐 `execSync` 原有的三件事：`timeout` → SIGTERM，2 秒宽限后 SIGKILL；`maxBuffer` → 截断并置 `truncated` 标记（`execSync` 是抛 `ENOBUFS`，抛错对调用方无用）；`encoding` → `StringDecoder`（直接 `chunk.toString()` 会在中文被 chunk 边界切开时乱码）。
  - 顺带修正超时数值打架：`BashTool` 声明默认 120s，外层护栏却是 30s。因 `execSync` 时代 `setTimeout` 根本不执行，实际行为碰巧是「跑到 120s 或跑完」；现在改为 `max(30s, 声明值 + 5s)`。
- **状态面板改为「观察者拉取」** —— 此前 agent 每秒 `emit` 一次进度事件（`thinking_tick` 携带 `elapsedMs`），等于被观察者负责计算时间并决定刷新节奏。现在 agent 只写事实（`phase` / `phaseStartedAt` / `round` / `tool`），新增 `AgentEngine.snapshot()` 供任意观察者纯读；时间由渲染层 `now - startedAt` 现算。
  - `RuntimeState` 刻意不含 `elapsedMs` 字段：`elapsed` 是计算不是事实，放在被观察者一侧必然产生「过期数字」。
  - 新增 `src/cli/tui/observe.ts` 的 `createSampler()`：120ms 采样，只在状态指纹真变时通知重绘。agent 每秒 emit 的进度事件数从 1 降为 **0**。
  - 收益：agent 卡住时秒数继续涨（卡顿变可见）；新增一种观察者（web 面板 / 日志 / 事后回放）无需重新理解内部事件语义；`thinking_start` / `thinking_tick` 从事件契约中删除。

修复：

- **心跳从几百秒开始计时** —— 一轮结束后快照没有复位，下一轮首个采样读到上一轮的 `phaseStartedAt`，显示 `now - 上轮起点`（间隔越久数字越大，可能几百秒），随后才被纠正。根因是 `resetPhase()` 在观察者重构时新增、实现完整但**零调用**：配套的 `if (phase === 'idle')` 分支写了，但没有任何地方让状态变成 idle。现在在每轮 `finally` 中复位（异常与中断路径同样覆盖），并新增结构断言守住「功能存在」而不只是「定义存在」。
- **用户发消息会打断运行中的心跳渲染** —— `store` 里有 4 处 UI 操作触发的 `status: null`（出队 / 等待输入 / 投递 / 入队）。运行中按 Enter 排队会清空状态行 → `<ThinkingStatus/>` 卸载 → 120ms 后重新挂载（内部计时归零）→ 心跳闪断并从头开始。清空权现只保留「一轮真正结束」一处。判定原则：状态行表达的是「agent 此刻在做什么」，用户打字、提交、排队都不改变这个事实。
- **队列渲染与工具预览混淆** —— 两者都是「一行字 + 序号」，颜色区分在终端主题、色盲、`NO_COLOR`、日志重定向下都不可靠。改为靠**留白 + 明度**分层（`›` 前缀与输入框提示符同形，gray 单色，上下各留一空行），去掉「待发送 N 条」标题与序号。
- **删掉「⚠ Ns 无变化，可能卡住」提示** —— 该信号零区分力：状态不变同时对应「正常长任务（`sleep 30` / `npm install` / 等慢 API）」与「真死锁」两种相反事实。秒数本身已说明时长，且数字在涨本身就证明活着。连带清理死代码 `viewStatus()`（无调用方）与 `lastChangeAt`。
- **恢复输入框配色** —— 运行中曾把边框改成灰色，但输入框此时完全可用（能打字 / 提交 / 入队），灰等于谎报「这里没用」。
- **队列托盘移到输入框上方** —— 原顺序是「输入框 → 更早提交的排队项」，时间线是倒的。托盘高度同时计入光标定位偏移（`queueRows()` 作为「是否渲染」与「占几行」的唯一来源，结构性防止漂移）。
- **界面重绘频率** —— 状态行刷新间隔回到 0.1 秒（此前为降低写入量降到 1 秒，实测两种频率按键延迟无可测差异，属于为一个未复现的假设牺牲可见体验）。

工程：

- 测试 24 → 27 个 node 套件，断言 **1022 条**（`npm test`）；PTY 端到端 81 条（`npm run test:pty`）。
- 新增断言类型：扫描源码所有 `.ts`、剥注释后查找调用点，防止「方法有定义、零调用」的死代码再次出现。
- `--classic` 模式停止跟进新交互（仍保留，用于非 TTY 自动降级与渲染层自证）。

## 1.3.1 (2026-11-14)

修复：

- **提交消息后光标位置错乱** —— 运行中（agent 正在思考）再打字时，光标出现在输入框上方 2 行，打字完全失去位置感。根因是输入框的纵向定位把「上方有几行」硬编码成了 2（只算输入框自身的边距与边框），漏掉了运行中出现在上方的状态行（2 行）。此前一直没暴露，是因为运行中输入框整个不渲染、这个值用不到；上一版让输入框常驻之后才显现。
  - 同时加固：状态行文本里的换行会被压成空格，保证它恒为 1 行 —— 否则异常信息折行会让光标再次偏移。

## 1.3.0 (2026-11-14)

自 1.2.0 以来的功能增量，向后兼容。

功能：

- **运行中也能继续输入（指令队列）** —— 之前一轮开始输入框整个消失、所有按键被丢弃，想补充一句只能干等几十秒到几分钟；而等待期间人的思路是连续的，被迫中断后要么忘掉，要么得重述上下文。现在：
  - 输入框常驻，运行中照常打字、折行、粘贴；边框变灰 + 提示「运行中，输入会在本轮结束后接着发送」
  - Enter **入队**而非丢弃，输入框下方出现托盘列出待发送条目（最多显示 3 条，超出折叠）
  - 当前轮结束**自动**开始下一条，不需要再按一次回车
  - 提示行在运行中改为「Enter 排队发送 · Esc 中断」，避免误以为按键失灵
  - `Ctrl+X` 只清空队列、不打断当前轮（否则想在运行中重写队列只能「中断再重来」）
  - 中断（Esc / Ctrl+C）会清空队列 —— 「停止一切在途工作」不应有例外；但条目已写入输入历史，`↑` 一次就能召回，不会静默丢字

修复：

- **PTY 端到端测试框架不排空 stdout** —— 按需读取导致应用写缓冲填满后阻塞在 `write()`，整个事件循环停住、stdin 不再被处理。症状与应用卡死完全相同（按键凭空消失），排查时极易走错方向。改为后台线程持续排空。

工程：

- 测试 24 → 25 个 node 套件 / **949 断言**；PTY 端到端 66 → **81 断言**（新增「运行中打字 → 入队 → 自动接续」「Ctrl+X 清空队列」两组）。
- 输入框常驻后，三条锁死旧实现的断言（输入闸门存在 / Esc 在闸门之前 / waiting=false 时丢弃按键）改为断言意图，避免重构假红。

## 1.2.0 (2026-11-14)

自 1.1.1 以来的功能增量与稳定性整修，向后兼容。

功能：

- **中断当前行动** —— 运行中按 `Esc` 或 `Ctrl+C` 打断当前一轮，1.5s 内生效，会话保持完整、可直接继续对话。难点不在打断而在「平账」：LLM API 强制 `tool_use`/`tool_result` 配对，悬空会让下次请求永久 400 且 `-r` 也救不回。三道防线：`pushResults` 移到判中断之前 → `executeTools` 在已 abort 时补 `[interrupted]` 结果 → 落盘前 `repairDanglingToolUses()` 全量扫描兜底。空闲时 `Ctrl+C` 仍是退出。
- **恢复会话时重放历史对话** —— `-r` 恢复后把历史对话渲染到屏幕（用户发言 / 回复 / 工具名），自动过滤 `[S1]` 压缩摘要、`[NODE MIND]` 检索、`[TRAIT GRAPH]` 轨迹等注入内容；同一轮多个工具合并成一行。默认最多 200 条 / 4000 字符。
- **首条消息即刻命名** —— 会话目录在发第一条消息后立即改名（零 LLM 调用、离线可用），退出时再由 LLM 精修一次；精修失败保留现名，不回退时间戳。名字上限统一 15 字（有尾缀时基础名 8 + 分隔符 + 尾缀 6），按码点截断避免切出半个代理对。
- **会话选择器支持方向键导航** —— `↑↓` / `jk` / `PgUp` / `PgDn` / `Home` / `End` 移动，数字跳转保留；列表去掉 20 条截断改为全量滚动；下方预览面板显示选中会话最近 8 条内容。非 TTY（管道输入）自动降级为行读取。
- **循环预算护栏** —— 25 轮硬墙改为软预算续期：每 25 轮一次检查点，模型以「下一轮是否调工具」自行决定继续或收尾（零额外 API 调用），最多续 3 次 → 上限 100 轮。另有确定性护栏：连续 6 轮相同「工具+参数+输出」指纹 → 强停；墙钟 45 分钟 → 强停。

修复：

- **工具参数容错** —— 模型返回的 `tool_calls[].function.arguments` 常不是合法 JSON（单引号、尾逗号、裸 key、```json 围栏、注释），裸 `JSON.parse` 抛错会让整轮 `crashed`。新增分层修复 `parseToolArgs()`（原样 parse → 摘平衡块 → 修复引号/注释/裸 key/尾逗号，永不抛），修不好则把错误回灌给模型让它重发 —— 实测只浪费 1 轮即自愈。同时清掉 prompt 里教模型用单引号的坏范例。
- **TUI 输入卡死（能看见、Ctrl+C 能退，但打不了字）** —— 主循环里 `stopRender` / `renderResult` / `setBusy(false)` / `session.save()` 在 `try` 之外，任一抛异常即逃出 `while(true)`，`store.waiting` 永久停在 `false`，所有按键被静默吞掉。改为整段 `try/catch/finally`；`submit()` 的 `resolve()` 移入 `finally` 保证必达。崩溃时还原终端并打出可见错误后退出，不再装死。
- **`MaxListenersExceededWarning: 11 resize listeners`** —— ink 的 `useWindowSize()` 每个组件实例挂一个 `stdout` 监听器，日志项一多瞬时超标。改为根部单个 `WindowSizeProvider` + context 读取，峰值从 `1+N` 降到常量 2。**没有**用 `setMaxListeners(0)` 消音，以免掩盖将来真实的泄漏。
- **会话选择器字节边界缺陷** —— ① 一次 `data` 事件当一次输入 → 分帧时读不完整；② `parseInt('\x03')` 得到 NaN 被归入「开新会话」，Ctrl+C 变成开新会话；③ 非法输入静默降级丢恢复意图；④ 无相对时间，37 个会话只能靠时间戳猜；⑤ 缓冲区剩余内容被丢弃（`printf 'abc\n1\n' | mtn -r` 第二行消失）。
- **用户消息折行错乱（屏幕未满就断行）** —— 日志列表跑在 Ink `<Static>` 里，容器无 `width`，`flexGrow` 子项拿到的是终端宽度而非「终端宽度 − 前缀」，每行宽出 2 列后终端再折一次。改为自己算 `contentWidth` 并逐行渲染，`markdown` 里 4 处 `flexGrow` 一并改掉。
- **窄屏溢出** —— `Math.max(10, columns - N)` 这个「保证最小可读宽度」的兜底在 `columns < N + 10` 时反而返回比可用还宽的数值（可用 6 却返回 10）：`<Text>` 类表现为双重折行，`<Box width>` 类（表格单元格）直接溢出。抽出 `contentWidth(columns, reserved)` 统一 8 处调用点，恒 ≤ 可用；表格降级列宽另修两处（两个 `Math.max` 相加可超 `width`、值列只留 1 列放不下一个 CJK 汉字），极窄（< 5 列）放弃标签列让值独占整行。

工程：

- 测试 10 → 24 个 node 套件，断言 **889 条**（`npm test`）；另加 PTY 端到端 66 条（`npm run test:pty`，forkpty 起真进程、真 raw mode），覆盖中断、会话恢复、选择器导航、方向键、非 TTY 降级。
- 关键断言均做反向验证：把修复临时撤掉，确认测试真的会变红（工具参数 2 条、中断 2 条、折行 22 条、窄屏 19 条）。
- 会话名历史上最长 180 字（中文无分隔符一路累积），现统一 15 字；老会话在下次 `-r` 时自动缩短，不写批量迁移脚本（避免改到正在运行的会话目录与锁文件）。

## 1.1.1 (2026-11-06)

修复：

- banner 版本号硬编码为 `v0.6.0`，与 package.json 不同步 —— 现统一由 `src/version.ts` 从 `package.json` 读取（`VERSION`），此后 bump 版本号 banner 自动跟随。

## 1.1.0 (2026-11-06)

自 1.0.0 以来的功能增量，向后兼容：

- **Ink TUI** —— 全新会话界面（`--tui`）：工具调用富预览、markdown/表格行内渲染、2D 屏幕缓冲、行宽与增量重绘优化。经典 CLI 仍可用 `--classic`。
- **Vision 工具** —— 图片分析：云端 `deepseek-flash` 优先，失败自动回落本地 `Qwen3-VL-8B`（自动起停，空闲 3 分钟退出）。
- **本地模型模式** —— 支持本地 OpenAI 兼容端点。
- **NodeMindTool** —— 动态工具加载：把 NodeMind 节点里的 `[config]` + `[code]` 编译成可调用工具，沙箱内运行（`analyzeImage` / `taskPrompt` / `fetch` / `zod`）。
- **会话命名** —— 改为「首句意图 + 最近五条输入意图尾缀」。
- **InferMem 落盘兜底** —— `flush(force)` + `saveAllStores` + 进程退出钩子，避免知识树丢失。

工程：

- `build`/`prepare` 自动生成 `bin/` 入口（`scripts/gen-bin.mjs`）；`bin/`、`dist/` 不再进 git 追踪。
- 新增依赖：`ink` / `ink-big-text` / `ink-gradient` / `ink-spinner` / `react` / `string-width` / `wrap-ansi`。
- 移除 docs/、Plan/ 的 git 追踪（本地保留），恢复 MIT LICENSE。

## 1.0.0 (2026-08-26)

三个独立的「记忆/知识」创新首次同台，标记 1.0：

- **Session Graph Map（NodeMind）** —— 跨会话树状经验图：原生 AI 搜索 + 逻辑树保持，失败路线比成功更有价值。
- **InferMem** —— 跨书知识 DAG：把 markdown 批量编译成带证据的知识图（`concept/definition/theorem/formula/table/case`），跨书按 `identityKey` 合并、`case` 永不合并、原文指针化、隐式边推断、便宜模型批量抽取。
- **TraitGraph** —— 会话级「思维-执行」轨迹图：节点记 `goal/plan/direction`，边记 `action→result`，走不通 `backtrack` 标死折返；模型显式记录，`T{n}` 标记索引（对齐 `S{n}` 索引 raws），Session Memory 可召回注入。

其它：

- 工具增至 16 个（新增 `Infer` / `InferQuery` / `TraitGraph`）。
- 修复 NodeMind Reflector：LLM 吐出纯中文/纯符号 title 时 slug 后 id 为空，导致 `upsertNode` 校验报错——现在容错跳过脏 attr/节点。
