/**
 * Session 循环 — 每次用户输入触发一次完整管线：
 *   flush通知 → MessageReminder召回 → NodeMind前置检索 → agentLoop → post-loop guard → NodeMind反思 → 压缩
 *
 * 只管业务逻辑，不碰终端渲染。渲染在 cli/cli.ts。
 * 所有 pipeline 组件（MessageProcessor, MessageReminder, NodeMind）都在模块内自管理。
 */
import { AgentEngine } from './agent/agent_def.js';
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
  const why = r.status === 'max_rounds' ? '轮数预算用尽' : '时间/成本预算用尽';
  parts.push(`[CHECKPOINT] ${why}：本次运行在第 ${r.roundCount ?? 0} 轮后主动收工（未崩溃，会话已保存）。`);
  if (r.blockedReason) parts.push(`原因：${r.blockedReason}`);
  parts.push(
    `本次耗时构成：模型 ${s(r.llmMs)}，工具 ${s(r.toolMs)}，`
    + `tokens ${(r.inputTokens ?? 0) + (r.outputTokens ?? 0)}。`
    + (r.slowestTools && r.slowestTools.length > 0
      ? `最慢的工具：${r.slowestTools.map(t => `${t.name} ${s(t.ms)}`).join('、')}。`
      : ''),
  );
  if (running.length > 0) {
    parts.push(`后台仍有任务在跑：${running.map(m => `${m.id}（${m.subject}）`).join('、')}。用 Agent(action='check', taskId=...) 取结果，不要重新启动它们。`);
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
  let loopResult = await agentLoop(engine, {
    messages: queryMessages,
    signal: runHandle.signal,
    // 软预算：每 25 轮一次自检，模型自己决定收尾还是继续（最多续 3 次 → 上限 100 轮）。
    // 硬护栏分三道，各管一类问题（详见 Plan/20261126-1005-wait-vs-think-budget/plan.md）：
    //   llmMsBudget  45min —— 只累计 LLM 调用耗时（真花钱的部分）
    //   tokenBudget  3M    —— 唯一能精确计费的度量
    //   totalMsBudget 4h   —— 绝对墙钟，含工具等待，只防过夜空转；到点连正在跑的工具一起掐
    // 改前是一个 45min 墙钟管全部：装 VM / 下载镜像 / 大项目编译这类「时间全花在等待上」的
    // 正常任务会被当成失控杀掉（实测 2742s/27 轮里约 40 分钟是 QEMU 装 alpine 的物理等待）。
    maxRounds: 25,
    maxExtensions: 3,
    llmMsBudget: 45 * 60_000,
    tokenBudget: 3_000_000,
    totalMsBudget: 4 * 3600_000,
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

  // Post-loop guard: 等后台 Agent 跑完，flush 信号通知
  const runningAfter = [...engine.team.values()].filter(m => m.status === 'running');
  if (runningAfter.length > 0) {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const still = [...engine.team.values()].filter(m => m.status === 'running');
      if (still.length === 0) break;
      await new Promise(r => setTimeout(r, 500));
    }
    session.flushNotifications();
    const done = [...engine.team.values()].filter(m => m.status !== 'running');
    if (done.length > 0) {
      const signals = done.map(m =>
        `[Agent "${m.subject}" ${m.status}. Use Agent(action='check', taskId='${m.id}').]`
      ).join('\n');
      session.addMessage({ role: 'user', content: signals });
      loopResult = await agentLoop(engine, {
        messages: session.messages,
        maxRounds: 8,
        phaseLabel: () => 'summarizing agent results',
        preRoundCheck: () => { session.flushNotifications(); return null; },
      });
    }
  }

  // tokenMarkers
  const sessTokens = loopResult.inputTokens + loopResult.outputTokens;
  if (sessTokens > 0) {
    session.cumulativeTokens += sessTokens;
    session.tokenMarkers.push(session.cumulativeTokens);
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
