/**
 * Session 循环 — 每次用户输入触发一次完整管线：
 *   flush通知 → MessageReminder召回 → NodeMind前置检索 → agentLoop → post-loop guard → NodeMind反思 → 压缩
 *
 * 只管业务逻辑，不碰终端渲染。渲染在 cli/cli.ts。
 * 所有 pipeline 组件（MessageProcessor, MessageReminder, NodeMind）都在模块内自管理。
 */
import { AgentEngine } from './agent/agent_def.js';
import { ConfigStore } from './config.js';
import { Session } from './session/session_manage.js';
import { MessageProcessor } from './session/message-processor.js';
import { MessageReminder, type RecallResult } from './session/message-reminder.js';
import { agentLoop } from './query_loop.js';
import { NodeMindStore } from './nodemind/nodeMind_manage.js';
import { NodeMindPreNavigator } from './nodemind/preNavigator.js';
import { NodeMindReflector } from './nodemind/reflector.js';
import { flushPendingNotes, formatPendingNotes } from './tools/nodemind/RememberTool/RememberTool.js';
import { setTraitGraphSessionId, clearTraitGraphSessionId } from './traitgraph/index.js';
import { recallTraits } from './traitgraph/recall.js';
import { renderNode } from './traitgraph/format.js';
import type { ChatMessage } from './llm/types.js';
import { beginRun, endRun, type RunHandle } from './agent/interrupt.js';
import { repairDanglingToolUses, interruptNotice } from './session/session_integrity.js';
import type { LoopResult } from './query_loop.js';

// ---- 撞预算护栏后的交代（软着陆） ----

/**
 * `[CHECKPOINT]`：撞护栏时给模型一段结构化说明。
 *
 * 为什么必须有：`blocked` 属于 committed（会落盘/压缩/反思），但改前消息流里
 * **一个字都没有**说明「为什么停」。模型下一轮看到的是正常的工具结果流，
 * 会按原计划继续 —— 包括已经花了 40 分钟装好的东西，从头再装一遍。
 *
 * 内容只写**模型自己推不出来的事实**：停了多久、多少轮、时间花在模型还是工具、
 * 后台还有哪些任务在跑。不给建议清单（真正的指路在 blockedReason 里）。
 */
function checkpointNotice(r: LoopResult, running: Array<{ id: string; subject: string }>): string {
  const s = (ms?: number) => `${Math.round((ms ?? 0) / 1000)}s`;
  const parts: string[] = [];
  // 按结构化原因分流。改前是二值（max_rounds ? 轮数 : 时间/成本），把 token / 模型时间 /
  // 绝对墙钟三种性质完全不同的原因塞进同一句话 —— 用户看完仍然不知道自己该做什么。
  const whyByKind: Record<string, string> = {
    'token': '成本预算（token）用尽',
    'llm-time': '模型时间预算用尽',
    'total-time': '总时长预算用尽',
    'no-progress': '检测到连续无进展，主动停下',
    'max-rounds': '轮数预算用尽',
    'external': '被外部信号拦下',
  };
  const why = (r.blockedKind && whyByKind[r.blockedKind])
    ?? (r.status === 'max_rounds' ? '轮数预算用尽' : '时间/成本预算用尽');
  parts.push(`[CHECKPOINT] ${why}：本次运行在第 ${r.roundCount ?? 0} 轮后主动收工（未崩溃，会话已保存）。`);
  if (r.blockedReason) parts.push(`原因：${r.blockedReason}`);
  // 四个数分开写，因为它们回答的是四个不同问题：
  //   名义 input  —— 我发了多少（会被账单的 prompt_tokens 对上）
  //   其中命中     —— 有多少是重复的旧上下文（命中率低说明每轮都在推进新内容）
  //   可计费       —— 这次到底按多少钱算（护栏用的就是它）
  //   输出         —— 模型真正生成的部分
  const nominal = r.inputTokens ?? 0;
  const cached = r.cachedInputTokens ?? 0;
  const billable = r.billableTokens;
  const hitPct = nominal > 0 ? Math.round((cached / nominal) * 100) : 0;
  parts.push(
    `本次耗时构成：模型 ${s(r.llmMs)}，工具 ${s(r.toolMs)}。`
    + `tokens：输入 ${nominal}（缓存命中 ${cached}，${hitPct}%），输出 ${r.outputTokens ?? 0}`
    + (billable !== undefined ? `，可计费 ${Math.round(billable)}（命中部分按折扣计）` : '')
    + '。'
    + (r.slowestTools && r.slowestTools.length > 0
      ? `最慢的工具：${r.slowestTools.map(t => `${t.name} ${s(t.ms)}`).join('、')}。`
      : ''),
  );
  if (running.length > 0) {
    parts.push(`后台仍有任务在跑：${running.map(m => `${m.id}（${m.subject}）`).join('、')}。用 Agent(action='check', taskId=...) 取结果，不要重新启动它们。`);
  }
  // 针对 token 撞线给出**可操作**的出路。改前撞线后什么都不说，用户只能反复说「继续」
  // 然后反复再撞（2026-11-27 同一会话四次，43/32/61/25 轮全部卡在 3M）。
  if (r.blockedKind === 'token') {
    parts.push('token 预算按「本次运行」重置，所以直接说「继续」就能接着做，不必重开会话。'
      + '想少花钱：别重复读已经读过的文件、别重做已完成的步骤，并把大输出改成 run_in_background + 短轮询。');
  }
  // 四道预算现在都是「到点先问模型，撞硬顶才停」。所以走到这里 = 硬顶真的到了，
  // 不是「系统替你判断不值得」，而是「系统不允许它再多了」。把这句话写明，
  // 否则用户会以为任务本身有问题（改前时间维度就是这么被误读的）。
  const ceilingKinds = ['token', 'llm-time', 'total-time'];
  if (r.blockedKind && ceilingKinds.includes(r.blockedKind)) {
    const ext = r.budgetExtensions ?? 0;
    parts.push(`这是四道预算的**硬顶**（已累计续期 ${ext} 次），不是任务失败。`
      + '硬顶刻意不问模型 —— 模型对已投入的成本天然有沉没偏误，让它给自己续命是不可靠的。'
      + '要继续就重开会话或说「继续」（预算按本次运行重置）。');
  }
  parts.push('继续之前先看已完成的部分：不要重做已经成功的工作，只补剩下的。如果是长命令导致的，改用 run_in_background 起任务、短轮询取结果，别再在单个 Bash 里 sleep 等待。');
  return parts.join('\n');
}

// ---- 模块级 pipeline 组件（惰性初始化） ----

let _processor: MessageProcessor | null = null;
let _processorSessionId: string | null = null;

let _nodemind: { navigator: NodeMindPreNavigator; reflector: NodeMindReflector } | null = null;

let _reminder: MessageReminder | null = null;

function getProcessor(llm: { chat: any }, sessionId: string): MessageProcessor {
  if (_processor && _processorSessionId === sessionId) return _processor;
  _processor = new MessageProcessor(llm, sessionId);
  _processorSessionId = sessionId;
  return _processor;
}

function getNodeMind(): { navigator: NodeMindPreNavigator; reflector: NodeMindReflector } {
  if (!_nodemind) {
    const store = NodeMindStore.init();
    _nodemind = {
      navigator: new NodeMindPreNavigator(store),
      reflector: new NodeMindReflector(store),
    };
  }
  return _nodemind;
}

function getReminder(llm: { chat: any }): MessageReminder {
  if (!_reminder) _reminder = new MessageReminder(llm);
  return _reminder;
}

/**
 * 切换 LLM（/local ↔ /cloud）时重置缓存旧 llm 引用的 pipeline 组件，
 * 否则 MessageProcessor / MessageReminder 会继续用切换前的模型。
 */
export function resetPipelineCaches(): void {
  _processor = null;
  _processorSessionId = null;
  _reminder = null;
}

// ---- 跨轮次状态 ----

/** 记录当前逻辑任务的起点。max_rounds 后"继续"时复用 */
let taskStartLen = -1;

// ---- 召回上下文组装 ----

/** 从消息里识别 [S{n}] 块标记（压缩摘要块的开头） */
function extractBlockTag(m: ChatMessage): string | null {
  if (m.role !== 'user' || typeof m.content !== 'string') return null;
  const match = m.content.match(/^\[(S\d+)\]/);
  return match ? match[1] : null;
}

/** 把被召回的摘要块替换为原文，返回增强视图（新数组，不动原 messages） */
function buildBackground(messages: ChatMessage[], recall: RecallResult): ChatMessage[] {
  const tagSet = new Set(recall.tags);
  const out: ChatMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    const tag = extractBlockTag(m);
    if (tag && tagSet.has(tag) && recall.blocks[tag]) {
      out.push(...recall.blocks[tag]);
      i++; // 跳过摘要 user 消息
      // 跳过紧随其后的 assistant 尾（原文块已含自己的 assistant 回复）
      if (i < messages.length && messages[i].role === 'assistant') i++;
    } else {
      out.push(m);
      i++;
    }
  }
  return out;
}

// ---- 主入口 ----

export async function runSession(
  engine: AgentEngine,
  session: Session,
  userInput: string,
): Promise<{ text: string; ms: number; inputTokens: number; outputTokens: number }> {
  const startTime = Date.now();
  setTraitGraphSessionId(session.id);
  const nodemind = getNodeMind();
  const processor = getProcessor(engine.llm, session.id);
  const reminder = getReminder(engine.llm);

  session.flushNotifications();
  if (!session.firstUserMessage) session.firstUserMessage = userInput;
  session.addMessage({ role: 'user', content: userInput });

  const currentLen = session.messages.length;
  if (taskStartLen < 0) taskStartLen = currentLen;

  // ★ 立刻进入 thinking 阶段：三条召回各自可能是一次 LLM 往返（云端 1~3s），
  //   改前要等它们全部跑完、进入 agentLoop 才 setPhase，用户按了回车后
  //   屏幕上**什么都没有**好几秒，然后计时从 0 开始 —— 体感像卡住了。
  //   现在一进入 runSession 就让观察者看到「开始干活了」。
  //   注：setPhase 在同一 phase 内不会重置计时起点（见 AgentEngine.setPhase），
  //   所以随后 agentLoop 的 setPhase('thinking','analyzing') 不会让数字跳回 0。
  try { engine.setPhase?.('thinking', 'recalling context'); } catch { /* 观测失败不影响执行 */ }

  // ★ MessageReminder: 召回历史上下文，组装增强视图（不污染 session.messages）
  //   ★ 三条召回彼此独立（互不依赖对方的输出）→ 并发执行。
  //     改前是三个串行 await，最坏情况 3 × LLM 往返全部叠加在用户按下回车之后。
  let queryMessages: ChatMessage[] = session.messages;
  let queryBaseLen = session.messages.length;
  const [reminderRes, nodemindRes, traitRes] = await Promise.allSettled([
    reminder.recall(userInput, session.keywordIndex, session.id),
    nodemind.navigator.search(userInput, engine.llm),
    recallTraits(userInput, session.id, engine.llm),
  ]);

  // 按固定顺序装配（并发只是提速，注入顺序保持与原串行版一致，便于复现与排查）
  if (reminderRes.status === 'fulfilled') {
    const recall = reminderRes.value;
    if (recall.tags.length > 0) {
      queryMessages = buildBackground(session.messages, recall);
      queryBaseLen = queryMessages.length;
    }
  } else {
    console.error('[MessageReminder] failed:', (reminderRes.reason as Error)?.message);
  }

  if (nodemindRes.status === 'fulfilled') {
    const knowledge = nodemindRes.value;
    if (knowledge) {
      queryMessages.push({
        role: 'user',
        content: `[NODE MIND — relevant past experience]\n${knowledge}\n\nUse Knowledge(action='search') to explore deeper, or Knowledge(action='browse') to see available topics.`
      });
    }
  } else {
    console.error('[NodeMind] PreNavigator failed:', (nodemindRes.reason as Error)?.message);
  }

  if (traitRes.status === 'fulfilled') {
    const traitRecall = traitRes.value;
    if (traitRecall.nodes.length > 0) {
      const body = traitRecall.nodes.map(n => renderNode(n)).join('\n\n---\n\n');
      queryMessages.push({
        role: 'user',
        content: `[TRAIT GRAPH — your earlier thinking-execution trail in this session]\n${body}\n\nUse TraitGraph(action='status') to see the full current graph, or TraitGraph(action='plan'|'step'|'backtrack') to continue recording.`
      });
    }
  } else {
    console.error('[TraitGraph] recall failed:', (traitRes.reason as Error)?.message);
  }

  // 中断范围 = 这一整轮（LLM 调用 + 工具执行 + 循环）。
  // handle 在 finally 里 endRun，保证下一轮拿到干净的 signal（未 abort 的新 controller）。
  const runHandle: RunHandle = beginRun();
  // token 预算的两个口径都允许配置覆盖（env > config.json），且非法值会回退默认。
  // 走 budgetConfig() 而不是 _loadFile()：后者不看 process.env，用它的话
  // 「临时设个环境变量试试 / 出问题一键回滚」就是空头支票。
  const budgetCfg = ConfigStore.budgetConfig();
  let loopResult = await agentLoop(engine, {
    messages: queryMessages,
    signal: runHandle.signal,
    // ---- 四道预算：全部是「检查点」，不是硬墙 ----
    //
    // 判据：护栏只能判断「数字变大了」，判断不了「这钱该不该花」——后者只有模型知道
    // （它知道自己还剩多少活、刚才是不是在原地打转）。所以每道都在 70% 提前提醒、
    // 100% 问模型、硬顶无条件停。见 Plan/20261128-1908-budget-model-decides/。
    //
    // ★ 为什么四道都要问模型，而不是只问便宜的轮次与 token：
    //   llmMsBudget / totalMsBudget 改前是**直接 blocked**，模型连一句「为什么停」都收不到。
    //   实测误杀：2026-11-24 的 2742s/27 轮里约 40 分钟是 QEMU 装 alpine 的物理等待，
    //   模型生成只有几分钟 —— 一分钱没浪费，任务纯粹是「慢」。
    //
    // ★ tokenBudget 的判据口径 2026-11-27 修正过：改前数 `input+output` 全额，
    //   而每轮都重发全量历史、provider 对命中缓存的部分只收约 1/10。
    //   现在按可计费口径，并可按 config/env 覆盖。
    maxRounds: 25,
    // 轮次：每 25 轮问一次模型，最多 7 次 → 硬顶 200 轮。
    // 为什么不设成「刚好够用」：四道护栏里只有 token 真正对应花出去的钱，
    // 轮数只是「别无限转」的安全网。硬顶若比 token 先到（改前 100 轮 vs token 12M≈340 轮），
    // 就会重演「任务正常但被轮数掐住」的老问题 —— 换了个墙而已。
    maxExtensions: 7,
    llmMsBudget: 45 * 60_000,
    maxLlmMsExtensions: 1,     // 模型时间：45min → 90min（硬顶，纯生成时间）
    tokenBudget: budgetCfg.tokenBudget ?? 3_000_000,
    tokenCacheRatio: budgetCfg.tokenCacheRatio,
    maxTokenExtensions: 3,     // token：3M → 6M → 9M → 12M（唯一真正对应账单的维度）
    totalMsBudget: 4 * 3600_000,
    maxTotalMsExtensions: 1,   // 墙钟：4h → 8h（硬顶，含工具等待，只防过夜空转）
    noProgressWarn: 3,
    noProgressStop: 6,
    onTurnComplete: (_msgs, tc) => { session.toolCount += tc; },

    phaseLabel: (i, lastMsg) => i === 0 ? 'analyzing' :
      typeof lastMsg === 'string' && lastMsg.length < 200 ? 'continuing' : 'reviewing results',
    preRoundCheck: () => {
      if (session.pendingNotifications.length > 0) {
        while (session.pendingNotifications.length > 0) {
          queryMessages.push(session.pendingNotifications.shift()! as ChatMessage);
        }
      }
      return null;
    },
  });

  // ★ 同步 queryMessages 新增消息回 session.messages（召回背景不落盘）
  if (queryMessages !== session.messages && queryMessages.length > queryBaseLen) {
    session.messages.push(...queryMessages.slice(queryBaseLen));
  }

  // ★ 中断后的会话完整性修复。
  // 必须在任何「继续用这个会话」的动作之前做：悬空 tool_use 会让下一次请求 400，
  // 而且这个 400 是永久的（-r 恢复也救不回来）。
  const interrupted = loopResult.status === 'killed';
  if (interrupted) {
    const report = repairDanglingToolUses(session.messages, {
      formatToolResult: (id, out) => engine.llm.formatToolResult(id, out),
    });
    // 注入中断说明：模型需要知道上一轮没做完，否则它会按原计划继续，
    // 第二次甚至可能重复同一个危险操作。
    session.addMessage({
      role: 'user',
      content: interruptNotice(
        loopResult.roundCount ?? 1,
        report.patched,
        runHandle.reason,
      ),
    });
    session.save();
    if (report.patched > 0) {
      engine.emit({ type: 'notice', kind: 'no-progress', text: `已补齐 ${report.patched} 条中断的工具结果` });
    }
    // 中断后不再等后台 Agent（最多 120s）—— 用户刚按了 Ctrl+C，不能又卡两分钟
    clearTraitGraphSessionId();
    endRun(runHandle);
    return {
      text: loopResult.text,
      ms: Date.now() - startTime,
      inputTokens: loopResult.inputTokens,
      outputTokens: loopResult.outputTokens,
    };
  }

  // ★ 撞预算护栏后的软着陆。
  // blocked / max_rounds 属于 committed（会落盘/压缩/反思），但**不给模型交代**的话，
  // 它下一轮只会看到正常的工具结果流，于是按原计划从头再来一遍。
  // 20261124 那次 2742s/27 轮，最后被拦时的收尾就是这种情况：任务没丢，但要重做。
  if (loopResult.status === 'blocked' || loopResult.status === 'max_rounds') {
    const runningNow = [...engine.team.values()]
      .filter(m => m.status === 'running')
      .map(m => ({ id: m.id, subject: m.subject }));
    session.addMessage({
      role: 'user',
      content: checkpointNotice(loopResult, runningNow),
    });
    session.save();
  }

  // 后台 Agent 完成后经 engine.onNotify 进入 session.pendingNotifications，
  // 下一次进入 runSession 时由 flushNotifications() 注入消息流（见本函数开头）。
  //
  // 这里**不阻塞等待**。旧实现会在轮尾 sleep 最多 120s，再跑一个 maxRounds: 8 的
  // agentLoop —— 那个循环不带 llmMsBudget / totalMsBudget / tokenBudget（走默认
  // 45min / 4h / token 关闭），等于在用户面前偷偷开第二个主循环；而且它的
  // done = filter(status !== 'running') 会捞出全部历史成员（team 从不清空），
  // 一次注入几十条 [Agent "..." completed] 噪音，并覆盖 loopResult 让本轮 token 统计失真。
  //
  // 想等就 Agent(action='wait_any')，那条路可控、可解释、不偷跑轮次。

  // tokenMarkers
  const sessTokens = loopResult.inputTokens + loopResult.outputTokens;
  if (sessTokens > 0) {
    session.cumulativeTokens += sessTokens;
    session.tokenMarkers.push(session.cumulativeTokens);
  }
  // 可计费口径明细：**只在真正调用过模型时**写一条（sessTokens === 0 说明这一轮
  // 没发请求，比如被中断或全程命中缓存以外的短路，记 0 会污染命中率分布）。
  // 这是唯一能让「0.1 这个折算系数该不该调」有据可依的数据 —— 见
  // Plan/20261127-1641-token-budget-billable/。老会话没有该字段，读侧已兜底。
  if (sessTokens > 0 && loopResult.billableTokens !== undefined) {
    session.tokenDetail.push({
      nominal: loopResult.inputTokens,
      cached: loopResult.cachedInputTokens ?? 0,
      billable: Math.round(loopResult.billableTokens),
    });
  }

  // ★ Post-query: NodeMind 反思（在压缩之前！分析原文并维护经验树）
  // 注意：max_rounds / blocked 也要进来。之前只判 success，导致「撞满轮数」既
  // 不反思也不压缩 → 上下文原地爆掉 → 下一轮更容易再撞满。这是正反馈放大。
  // 只把 killed/crashed 排除在外（会话被中止，消息流不完整，不适合压缩）。
  const committed = loopResult.status !== 'killed' && loopResult.status !== 'crashed';
  if (committed) {
    // 先 flush Remember 标签到消息流
    const notes = flushPendingNotes();
    if (notes.length > 0) {
      session.addMessage({ role: 'user', content: formatPendingNotes(notes) });
    }

    try {
      await nodemind.reflector.reflect(session.messages, loopResult, engine.llm);
    } catch (e) { console.error('[NodeMind] Reflector failed:', (e as Error).message); }

    // MessageProcessor: 压缩（在反思之后）
    const start = taskStartLen > 0 ? taskStartLen : currentLen;
    const delta = session.messages.slice(start);
    const result = await processor.process(delta);
    if (result) {
      session.messages = [...session.messages.slice(0, start), ...result.compressed];
      // ★ 写关键词索引（非空才写）
      if (result.keywords.length > 0) session.keywordIndex[result.tag] = result.keywords;
    }
    taskStartLen = -1;
  }

  clearTraitGraphSessionId();
  endRun(runHandle);

  return {
    text: loopResult.text,
    ms: Date.now() - startTime,
    inputTokens: loopResult.inputTokens,
    outputTokens: loopResult.outputTokens,
  };
}
