import { z } from 'zod/v4';
import { buildTool, type ToolUseContext, type ToolResult } from '../../core/Tool.js';
import { DESCRIPTION } from './prompt.js';
import type { MemberState } from '../../../agent/agent_def.js';
import { SUB_AGENT_PROMPT, SUB_MAX_ROUNDS } from '../../../agent/agent_def.js';
import { agentLoop } from '../../../query_loop.js';
import type { ChatMessage } from '../../../llm/types.js';
import { truncateSafe } from '../../../util/text.js';

const inputSchema = z.object({
  action: z.enum(['spawn', 'check', 'wait_any', 'direct', 'kill']).describe(
    'spawn=派子Agent / check=读报告 / wait_any=等任意完成 / direct=调控 / kill=终止'
  ),
  description: z.string().optional().describe('Short title (for spawn)'),
  prompt: z.string().optional().describe('Task for sub-agent (for spawn)'),
  background: z.boolean().optional().describe('Run in background, notify when done (for spawn)'),
  taskId: z.string().optional().describe('Agent ID (for check/direct/kill)'),
  instruction: z.string().optional().describe('New instruction (for direct)'),
  timeout_ms: z.number().optional().describe('Max wait ms (for wait_any, default 15000)'),
});

/** 终态 = 有结果可读。pending/running 都不是结果。 */
function isTerminal(s: string): boolean {
  return s === 'completed' || s === 'blocked' || s === 'failed' || s === 'killed';
}

function fmtMember(m: MemberState): string {
  const elapsed = Math.round(((m.endTime || Date.now()) - m.startTime) / 1000);
  const bell = m.feedback ? '🔔 ' : '';
  const icon = m.status === 'running' ? '⏳'
    : m.status === 'completed' ? '✓'
    : m.status === 'blocked' ? '⏸'
    : m.status === 'killed' ? '✗'
    : m.status === 'failed' ? '✗'
    : '·';   // pending —— 改前没有映射，显示成 `?`
  // 分母必须此时可得，故用成员级 maxRounds 而不是 metrics（metrics 只在收尾时写）
  const cap = m.maxRounds ?? SUB_MAX_ROUNDS;

  let detail: string;
  if (m.status === 'running' || m.status === 'pending') {
    // 运行中只说真实存在的数据。绝不在这一支拼 llmMs/token —— metrics 此时恒 undefined。
    if (m.type === 'local_bash') {
      // bash 任务没有「轮」的概念。若照抄 round 0/10 就是纯假数据（L39 同类错误）。
      detail = `${elapsed}s`;
    } else {
      const rc = m.agentLoop?.roundCount ?? 0;
      detail = `round ${rc}/${cap}, ${m.agentLoop?.toolUseCount ?? 0} tools, ${elapsed}s`;
    }
  } else if (m.metrics) {
    const s = (ms: number) => `${Math.round(ms / 1000)}s`;
    const k = (n: number) => n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`;
    // 「在算 / 在等」分开报 —— 单一墙钟正是 L39 那个错，墙钟 480s 里可能 440s 都在等
    detail = `llm ${s(m.metrics.llmMs)} / wait ${s(m.metrics.toolMs)}, `
      + `round ${m.metrics.rounds}/${cap}, `
      + `${k(m.metrics.tokenIn)}+${k(m.metrics.tokenOut)} tok, exit=${m.metrics.exitReason}`;
  } else {
    detail = `${elapsed}s`;   // bash 成员没有 metrics
  }

  let line = `${bell}${icon} [${m.status}] ${m.id}: ${m.subject} (${detail})`;
  if (m.agentLoop?.lastActivity && (m.status === 'running' || m.status === 'blocked')) {
    line += `, last: ${m.agentLoop.lastActivity}`;
  }
  if (m.feedback) line += `\n       💬 "${truncateSafe(m.feedback, 100)}"`;
  if (m.output && m.status !== 'running' && m.status !== 'pending' && m.status !== 'blocked') {
    line += ` → ${truncateSafe(m.output, 80)}`;
  }
  return line;
}

export const AgentTool = buildTool({
  name: 'Agent',
  inputSchema,
  async description() { return DESCRIPTION; },
  isReadOnly: () => false,
  isConcurrencySafe: () => true,

  async call(input: z.infer<typeof inputSchema>, ctx: ToolUseContext): Promise<ToolResult<string>> {
    const engine = ctx.engine as any; // agentLoop 需要完整 AgentEngine
    if (!engine) return { data: 'Agent system not initialized.' };
    const { action } = input;

    // ---- wait_any ----
    if (action === 'wait_any') {
      const want = Math.min(Math.max(input.timeout_ms ?? 15000, 500), 1_800_000);
      const t0 = Date.now();
      // 等满整个 want 窗口。
      // 不需要"提前收手"：外层哨兵是 declared + 5000ms（见 query_loop.ts），
      // 而我们轮询粒度只有 500ms，最迟 want+500 就返回 —— 仍有 4.5s 余量。
      // （最初按 plan B1b 写成 want-2000，结果 3200ms 只等 1.2s，与"真等满"的目标矛盾。）
      const deadline = t0 + want;
      while (Date.now() < deadline) {
        const all = [...engine.team.values()];
        // 只认「已完成 且 还没被读过」的。改前是 filter(status !== running && !== pending)，
        // 而 team 是进程级单例、全仓只增不删 → 只要历史上跑过任何一个子 Agent，
        // 这里就永久非空 → wait_any 永远秒返回那个旧 agent，从不真正等待。
        const fresh = all
          .filter(m => !m.consumed && isTerminal(m.status))
          .sort((a, b) => (b.endTime || 0) - (a.endTime || 0));
        if (fresh.length > 0) {
          const latest = fresh[0];
          // 只标记 latest：主 Agent 一次处理一个，同批其它成员留给下一次 wait_any 排号。
          latest.consumed = true;
          const unread = fresh.length - 1;
          return {
            data: `${fresh.length} new result(s).\n\nLatest: ${fmtMember(latest)}\n\n`
              + `Use Agent(action='check', taskId='${latest.id}') for full report, Agent(action='wait_any') to keep waiting.`
              + (unread > 0 ? `\n(${unread} unread result(s) still waiting.)` : ''),
          };
        }
        await new Promise(r => setTimeout(r, 500));
      }
      const all = [...engine.team.values()];
      const running = all.filter(m => m.status === 'running' || m.status === 'pending');
      const unread = all.filter(m => !m.consumed && isTerminal(m.status)).length;
      const waited = Math.round((Date.now() - t0) / 1000);
      return {
        data: `No new agent completed in ${waited}s (wait window ${Math.round(want / 1000)}s). `
          + `${running.length} still running:\n${running.slice(0, 5).map(fmtMember).join('\n') || '  (none)'}`
          + `\n\nNow you decide: wait again, Agent(action='direct') to nudge, or do other work.`
          + (unread > 0 ? `\n(${unread} unread result(s) still waiting — call Agent(action='check') to read.)` : ''),
      };
    }

    // ---- check ----
    if (action === 'check') {
      if (!input.taskId) return { data: 'Error: taskId required for check.' };
      const m = engine.team.get(input.taskId);
      if (!m) return { data: `Agent ${input.taskId} not found.` };
      let result = '';
      if (m.feedback) result += `⚠️  AGENT HAS FEEDBACK: "${m.feedback}"\n\n`;
      result += `${fmtMember(m)}\n`;
      if (m.agentLoop && (m.status === 'running' || m.status === 'blocked')) {
        // 分母读成员级 maxRounds，不再硬编码 /10（改配置时那行不会跟着变）
        result += `\nLive progress:\n  Round: ${m.agentLoop.roundCount}/${m.maxRounds ?? SUB_MAX_ROUNDS}\n  Tools called: ${m.agentLoop.toolUseCount}\n`;
        if (m.agentLoop.lastActivity) result += `  Last activity: ${m.agentLoop.lastActivity}\n`;
        if (m.agentLoop.lastOutput) result += `  Last output: ${truncateSafe(m.agentLoop.lastOutput, 300)}\n`;
      }
      if (m.output) {
        result += `\nOutput:\n${truncateSafe(m.output, 3000)}`;
        if (m.output.length > 3000) result += `\n... (${m.output.length - 3000} more chars)`;
      }
      // 只有终态才算「读完了一个结果」。运行中 check 只是看进度 ——
      // 若那时也置 consumed，成员完成时 wait_any 就永远不会报它（永久吞结果）。
      if (isTerminal(m.status)) m.consumed = true;
      const unread = [...engine.team.values()].filter(x => !x.consumed && isTerminal(x.status)).length;
      if (unread > 0) result += `\n\n(${unread} unread result(s) still waiting — call Agent(action='wait_any').)`;
      return { data: result };
    }

    // ---- direct ----
    if (action === 'direct') {
      if (!input.taskId) return { data: 'Error: taskId required for direct.' };
      if (!input.instruction) return { data: 'Error: instruction required for direct.' };
      const m = engine.team.get(input.taskId);
      if (!m) return { data: `Agent ${input.taskId} not found.` };
      // blocked 也允许注入：SUB_AGENT_PROMPT 教模型「blocked → direct 重新定向」，
      // 改前这里只认 running 而 running 从不存在 → 那句承诺 100% 不可能实现。
      if (!isTerminal(m.status)) {
        m.pendingInstruction = `🔔 主Agent指令（最高优先级，按此执行）: ${input.instruction}`;
        return { data: `Instruction sent to ${input.taskId} ("${m.subject}"): ${input.instruction}` };
      }
      if (m.status === 'blocked') {
        m.pendingInstruction = `🔔 主Agent指令（最高优先级，按此执行）: ${input.instruction}`;
        m.status = 'running';   // 重新激活，下一轮 preRoundCheck 会读到指令
        m.endTime = undefined;
        m.consumed = false;
        return { data: `Agent ${input.taskId} ("${m.subject}") was blocked — instruction sent and re-activated: ${input.instruction}` };
      }
      return { data: `Agent ${input.taskId} is ${m.status}, cannot inject instruction.` };
    }

    // ---- kill ----
    if (action === 'kill') {
      if (!input.taskId) return { data: 'Error: taskId required for kill.' };
      const m = engine.team.get(input.taskId);
      if (!m) return { data: `Agent ${input.taskId} not found.` };
      if (m.abortController) { try { m.abortController.abort(); } catch {} }
      // F6：bash 成员挂的是真实子进程（detached 自成进程组），abortController 对它无效。
      // 不杀进程就只是把状态改成 killed，进程会成孤儿继续跑。
      const child = (m as any).child;
      if (child?.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
      m.status = 'killed';
      m.endTime = Date.now();
      return { data: `Agent ${input.taskId} ("${m.subject}") killed.` };
    }

    // ---- spawn ----
    // action === 'spawn'
    if (!input.description || !input.prompt) {
      return { data: 'Error: description and prompt required for spawn.' };
    }

    const member = engine.createAgentMember(input.description, input.prompt.slice(0, 200));

    /**
     * 统一记账点。只在「status 已经确定」之后调用。
     *
     * 为什么不逐分支插：.then 里 success 分支还有一个 `match(/\[BLOCKED:/)` 的
     * 早返回子分支，逐分支插必漏掉它。放在出口处才能覆盖全部 6 个退出点。
     * 仅观测，不参与任何预算判定（预算联动是 future_plan P2）。
     */
    const recordMetrics = (mem: MemberState, r: any, exitReason: string) => {
      mem.metrics = {
        llmMs: r?.llmMs ?? 0, toolMs: r?.toolMs ?? 0,
        tokenIn: r?.inputTokens ?? 0, tokenOut: r?.outputTokens ?? 0,
        rounds: r?.roundCount ?? 0,
        exitReason,
      };
    };

    const messages: ChatMessage[] = [
      { role: 'user', content: `Complete this task:\n${input.prompt}\n\nReturn a concise report.` },
    ];

    const subConfig = {
      messages,
      maxRounds: SUB_MAX_ROUNDS,
      serialTools: true as const,
      systemPrompt: SUB_AGENT_PROMPT,
      silent: true,
      onRound: (i: number) => {
        if (member.agentLoop) member.agentLoop.roundCount = i + 1;
      },
      preRoundCheck: (_msgs: ChatMessage[]) => {
        // 指令必须先于 blocked 检查。改前第一行就是 if (blocked) return，
        // 于是 direct 注入的 pendingInstruction 永远读不到 —— SUB_AGENT_PROMPT 里
        // 教的「blocked → direct 重新定向」这条路 100% 不可能成功。
        if (member.pendingInstruction) {
          messages.push({ role: 'user', content: member.pendingInstruction });
          member.pendingInstruction = undefined;
          if (member.status === 'blocked') {
            member.status = 'running';   // 被指令重新激活
            member.endTime = undefined;
          }
          return null;
        }
        if (member.status === 'blocked') return `BLOCKED: ${member.feedback || 'no reason'}`;
        if (member.abortController?.signal.aborted) {
          member.status = 'killed';
          return '(killed)';
        }
        return null;
      },
      updateStats: (name: string, summary: string, output: string, feedback?: string) => {
        if (member.agentLoop) {
          member.agentLoop.toolUseCount++;
          member.agentLoop.lastActivity = `${name}(${summary})`;
          member.agentLoop.lastOutput = truncateSafe(output, 200);
        }
        if (feedback) {
          member.feedback = feedback;
          if (feedback.startsWith('BLOCKED:')) {
            member.status = 'blocked';
          }
          // 所有 feedback 都通知主 Agent（BLOCKED/NEED/FOUND）
          engine.onNotify?.(`[Agent "${input.description}" ${feedback}. Use Agent(action='check', taskId='${member.id}').]`);
        }
      },
    };

    if (input.background) {
      await new Promise(r => setTimeout(r, Math.random() * 500));
      // ★ B3a：之前从 pending 直接跳到 completed，中间态在系统里根本不存在。
      //   置 running 后 fmtMember 才能显示进度、check 才能看 live progress、
      //   下面的 post-loop guard 也才真的是死的（本次已删除）。
      member.status = 'running';
      agentLoop(engine, subConfig).then(result => {
        if (result.status === 'success') {
          const blocked = result.text.match(/\[BLOCKED:\s*(.+?)\]/);
          if (blocked) {
            member.status = 'blocked';
            member.feedback = `BLOCKED: ${blocked[1]}`;
            member.endTime = Date.now();
            member.output = result.text;
          } else {
            engine.completeMember(member.id, result.text);
          }
        } else {
          // 保留 preRoundCheck 已经设置的 killed——不要覆盖
          if (member.status !== 'killed') {
            member.status = result.status === 'blocked' ? 'blocked' : 'failed';
          }
          member.endTime = Date.now();
          member.output = `[${result.status}] ${result.text}`;
          if (result.blockedReason) member.feedback = result.blockedReason;
        }
        const elapsed = Math.round((Date.now() - member.startTime) / 1000);
        // 统一记账点（覆盖 success / blocked 早返回 / else 三条路）
        recordMetrics(member, result, member.status === 'completed' ? 'success' : member.status);
        const active = [...engine.team.values()].filter(x => x.status === 'running').length;
        engine.onNotify?.(`[Agent "${input.description}" ${result.status === 'success' ? 'done' : result.status} in ${elapsed}s${active > 0 ? `, ${active} still running` : ''}. Use Agent(action='check', taskId='${member.id}') for report.]`);
      }).catch(err => {
        member.status = 'failed';
        member.endTime = Date.now();
        member.output = `(crashed: ${(err as Error).message})`;
        recordMetrics(member, null, 'crashed');   // F4：catch 分支也要记账
        engine.onNotify?.(`[Agent "${input.description}" crashed. Use Agent(action='check', taskId='${member.id}').]`);
      });
      return { data: `Agent spawned: ${member.id} ("${input.description}" pending in background)` };
    }

    // 同步模式
    try {
      member.status = 'running';   // ★ B3a（同步路径）
      const result = await agentLoop(engine, subConfig);
      if (result.status === 'success') {
        const blocked = result.text.match(/\[BLOCKED:\s*(.+?)\]/);
        if (blocked) {
          member.status = 'blocked';
          member.feedback = `BLOCKED: ${blocked[1]}`;
          member.endTime = Date.now();
          member.output = result.text;
        } else {
          engine.completeMember(member.id, result.text);
        }
      } else {
        if (member.status !== 'killed') {
          member.status = result.status === 'blocked' ? 'blocked' : 'failed';
        }
        member.endTime = Date.now();
        member.output = `[${result.status}] ${result.text}`;
        if (result.blockedReason) member.feedback = result.blockedReason;
      }
      recordMetrics(member, result, member.status === 'completed' ? 'success' : member.status);
      return { data: `[Agent "${input.description}" ${member.status === 'blocked' ? 'blocked' : result.status === 'success' ? 'report' : result.status}]:\n${result.text}` };
    } catch (e) {
      member.status = 'failed';
      member.endTime = Date.now();
      member.output = `(crashed: ${(e as Error).message})`;
      recordMetrics(member, null, 'crashed');
      return { data: `Agent error: ${(e as Error).message}` };
    }
  },

  async prompt() { return `## Agent\n${DESCRIPTION}\nInput: { action: 'spawn'|'check'|'wait_any'|'direct'|'kill', ... }`; },
  userFacingName: () => 'Agent',
  getToolUseSummary(input: Partial<z.infer<typeof inputSchema>>) {
    if (input.action === 'check' || input.action === 'direct' || input.action === 'kill') return `Agent: ${input.action} ${input.taskId || ''}`;
    if (input.action === 'wait_any') return `Agent: wait_any`;
    return input.description ? `Agent: ${input.description}` : 'Agent';
  },
});
