/**
 * mythinknode — Minimal AI Coding Agent
 *
 * Session 循环 (本文件):  CLI 收用户输入 → 调 runSession → 渲染结果
 * Query 循环 (query_loop.ts):  for 轮次 LLM ↔ tool
 */

import { ConfigStore, type ResolvedConfig } from './config.js';
import { getAllTools } from './tools/core/index.js';
import { resolveLLM } from './llm/resolve.js';
import { ensureLocalServer, localModelName, stopLocalServer, LOCAL_MAX_TOKENS } from './llm/local.js';
import { AgentEngine } from './agent/agent_def.js';
import { Session } from './session/session_manage.js';
import { runSession, resetPipelineCaches } from './session_loop.js';
import { createCLI } from './cli/cli.js';
import { abortCurrentRun, hasActiveRun } from './agent/interrupt.js';
import { VERSION } from './version.js';
import type { LLMClient } from './llm/types.js';
import type { Tools } from './tools/core/Tool.js';
// 不再需要全局 stream monkey-patch。折行保护仅在 renderResult 中通过 safeWrite 显式应用。

// ---- LLM 装配（/local ↔ /cloud 运行时切换复用）----

interface LLMRefs { llm: LLMClient; searchLLM: LLMClient; ingestLLM: LLMClient; }

function buildLLMs(cfg: ResolvedConfig, tools: Tools): LLMRefs {
  const sub = {
    provider: cfg.provider,
    apiKey: cfg.apiKey,
    model: localModelName('deepseek-v4-flash', cfg.local),
    openaiBase: cfg.openaiBase,
    tools: [] as unknown as Tools,
    systemPrompt: '',
    maxConcurrency: cfg.local ? 2 : 4,
    maxTokensCap: cfg.local ? LOCAL_MAX_TOKENS : undefined,
  };
  return {
    llm: resolveLLM({
      provider: cfg.provider, apiKey: cfg.apiKey, model: cfg.model, openaiBase: cfg.openaiBase,
      tools, systemPrompt: '', maxTokensCap: cfg.local ? LOCAL_MAX_TOKENS : undefined,
    }),
    searchLLM: resolveLLM(sub),
    ingestLLM: resolveLLM(sub),
  };
}

function applyLLMs(
  engine: AgentEngine,
  refs: LLMRefs,
  setSearchLLM: (l: any) => void,
  setInfermemLLM: (l: any) => void,
): void {
  engine.llm = refs.llm;
  setSearchLLM(refs.searchLLM);
  setInfermemLLM(refs.ingestLLM);
  resetPipelineCaches();  // MessageProcessor / MessageReminder 缓存了旧 llm，须重建
}

// ---- 启动 ----

async function main() {
  const resumeIdx = process.argv.findIndex(a => a === '--resume' || a === '-r');
  const shouldResume = resumeIdx !== -1;

  const i = process.argv.indexOf('--api-key');
  if (i !== -1 && process.argv[i + 1]) process.env.MYTHINKNODE_API_KEY = process.argv[i + 1];

  const config = new ConfigStore();
  const tools = getAllTools();

  // 本地模式：自动拉起 llama-server（没开就启动并等就绪）
  if (config.local) {
    await ensureLocalServer();
  }

  // 仅在非本地模式回写配置（本地是临时覆盖，不能把 qwen3.5-4b/本地 base 写回 config.json 污染云端配置）
  if (!config.local) {
    config.save({ model: config.model, provider: config.provider, openaiBase: config.openaiBase });
  }

  const sessionId = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let session = new Session(sessionId);

  const { setSearchLLM } = await import('./nodemind/nodeMind_manage.js');
  const { setInfermemLLM } = await import('./infermem/ingest.js');

  let refs = buildLLMs(config, tools);

  const engine = new AgentEngine(refs.llm, tools);
  engine.onNotify = (msg: string) => session.addNotification(msg);
  applyLLMs(engine, refs, setSearchLLM, setInfermemLLM);

  // 本地模型生命周期追踪。/local 与 /cloud 可在运行时反复切换，
  // 而 config.local 只是启动瞬间的快照（切到 /local 后它仍是 false），
  // 因此必须用这个可变标志判断"退出时是否还有本地服务在跑"。
  let isLocalModel = config.local;

  /** 退出前停掉本地 llama-server。幂等：标志先置 false，防止 'exit' 与信号处理重复调用。 */
  const shutdownLocalServer = (): void => {
    if (!isLocalModel) return;
    isLocalModel = false;
    try { stopLocalServer(); } catch { /* 退出清理，静默 */ }
  };

  // infermem 落盘兜底:进程退出/被 kill 时强制写盘(即使 dirty 已清除,内存数据仍须落盘)。
  // 'exit' 是唯一可靠的收尾点：/exit、Ctrl+C(经典→process.exit、TUI→forceExit)、
  // 未捕获异常、以及下面信号处理器里的 process.exit(0) 最终都会走到这里。
  // 注意 handler 必须同步 —— saveAllStores 与 stopLocalServer(execFileSync) 均为同步调用。
  const { saveAllStores } = await import('./infermem/store.js');
  process.on('exit', () => {
    try { saveAllStores(); } catch { /* 退出清理,静默 */ }
    shutdownLocalServer();
  });

  let resumed = false;
  if (shouldResume) {
    const picked = await Session.pickSession();
    // 用户在会话选择器里按了 Ctrl+C：干净退出，而不是静默开一个新会话。
    // 旧实现的 parseInt('\x03') === NaN 会被归到「开新会话」分支。
    if (picked === 'abort') {
      try { process.stdin.setRawMode?.(false); } catch { /* 忽略 */ }
      process.stdout.write('\n已取消。\n');
      process.exit(0);
    }
    // 整体接管，而不是逐字段拷贝 —— 逐字段很容易漏（firstUserMessage / baseName /
    // keywordIndex 漏掉会导致恢复后名字被重算、历史检索索引丢失）。
    if (picked) { session = picked; resumed = true; }
    // 老会话（升级前创建的）没有 baseName：用已有的第一句话补一个即时名字，
    // 让它在会话列表里立刻可辨认，不必等到下次 /exit。
    if (resumed && !session.baseName) {
      try { session.provisionalBaseName(); } catch { /* 命名失败不影响恢复 */ }
    }
  }

  session.lock();

  // Session 循环 — 默认使用 Ink TUI；--classic / MYTHINKNODE_UI=classic 回退旧 CLI。
  // 非 TTY（管道/重定向）无法进入 raw mode，自动回退旧 CLI，避免启动崩溃。
  const wantsClassic = process.env.MYTHINKNODE_UI === 'classic' || process.argv.includes('--classic');
  const canTui = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const useTui = !wantsClassic && canTui;
  const cli = useTui
    ? await (await import('./cli/tui/session.js')).createTuiCLI()
    : createCLI();

  // 外部信号（kill -TERM/-INT、终端挂断 SIGHUP）：统一走 cli.close() 先恢复终端
  // （退出备用屏 / 关 bracketed paste / 还原 raw mode），其内部的 process.exit(0)
  // 再触发上面的 'exit' 处理器完成存盘 + 停本地服务。
  // 交互式 Ctrl+C 在 raw mode 下不会产生信号（经典/TUI 各自内部处理），此处是兜底。
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      try { cli.close(); } catch { /* 回落到底部 exit */ }
      process.exit(0);
    });
  }

  // banner 进备用屏 grid（console.log 会写到被隐藏的主屏）
  cli.writeLines(
    `mythinknode v${VERSION}\n` +
    `Provider: ${config.provider}  |  Model: ${config.model}  |  Tools: ${tools.length}\n` +
    (config.local ? `本地模式: llama-server @ ${config.openaiBase}（切回云端: /cloud）\n` : '') +
    `Config: ~/.mythinknode/config.json  |  Memory: ~/.mythinknode/MYTHINKNODE.md\n` +
    `Type /help for commands, /exit to quit\n`
  );

  // 恢复会话时重放历史对话。
  // 只把 messages 塞回 LLM 上下文是不够的 —— 用户需要看见「上次聊到哪儿」，
  // 否则恢复后屏幕上是一片空白，和开新会话没有区别。
  // 必须在 banner 之后、第一次 readLine 之前，否则重放行会被 banner 盖掉。
  if (resumed) {
    try {
      cli.restoreHistory(session.messages);
    } catch (e) {
      // 重放失败不能影响恢复本身（历史仍在 session.messages 里，LLM 上下文照常）
      try { cli.renderError(`历史重放失败: ${(e as Error).message}`); } catch { /* 忽略 */ }
    }
  }

  while (true) {
    const line = await cli.readLine();

    if (line === '/exit' || line === '/quit') {
      session.save();
      await session.summarize(engine.llm);  // LLM 分析对话 → 重命名目录
      session.save();
      session.unlock();
      // 停服务必须在 summarize 之后：它可能还要调 LLM，本地模式先关机就调不通了。
      shutdownLocalServer();
      cli.close();
    }
    if (line === '/help') {
      cli.showHelp(tools.map(t => t.name));
      continue;
    }
    if (line === '/local' || line === '/cloud') {
      try {
        if (line === '/local') {
          const localCfg = ConfigStore.localPreset();
          await ensureLocalServer();
          isLocalModel = true;
          refs = buildLLMs(localCfg, tools);
          applyLLMs(engine, refs, setSearchLLM, setInfermemLLM);
          cli.writeLines(`✅ 已切换到本地模型 ${localCfg.model}（${localCfg.openaiBase}）`);
        } else {
          const cloudCfg = ConfigStore.resolveCloud();
          stopLocalServer();
          isLocalModel = false;
          refs = buildLLMs(cloudCfg, tools);
          applyLLMs(engine, refs, setSearchLLM, setInfermemLLM);
          cli.writeLines(`✅ 已切回云端模型 ${cloudCfg.model}（本地服务已停止）`);
        }
      } catch (e) {
        cli.renderError((e as Error).message || String(e));
      }
      continue;
    }
    if (!line) continue;

    // 即时命名（零 LLM 调用）：首条消息一到就把目录名从时间戳换成意图短语。
    // 之前只在 /exit 时靠 LLM 命名，一旦终端被 kill 或 LLM 不可用，
    // 会话就永远停在 2026-11-10T02-16-44 这种无法辨认的名字上。
    if (!session.baseName) {
      try {
        if (session.provisionalBaseName(line)) session.save();
      } catch { /* 命名失败不影响对话 */ }
    }

    // ⚠️ 这一段必须整体被 try 包住。TUI 的按键总开关是 store.waiting：
    // readLine() 置 true，submit() 置 false。只要某一轮抛出异常逃出 while，
    // 主循环就永久停在 submit() 之后 → waiting 永远是 false →
    // SessionApp 的 `if (!state.waiting) return` 吞掉所有按键 →
    // 「进程还活着、Ctrl+C 还能退，但打不了字」。而 console.error 写在流式输出中，
    // 会被 ink 的增量重绘覆盖掉，用户看不到任何错误提示。所以这里宁可丢掉一轮，
    // 也不能丢掉整个会话。
    let stopRender: (() => void) | null = null;

    // ---- 中断接管 ----
    // 一轮执行期间：Esc / Ctrl+C → 打断当前行动（会话保留），而不是杀进程。
    // classic 模式下 Ctrl+C 是 SIGINT（cooked）或 \x03 数据（raw），两条都要接管。
    // ⚠️ classic 模式下 setBusy(true) 会 process.stdin.pause()，
    // 此时 Ctrl+C 的 \x03 根本读不到 —— 只能靠 SIGINT 送达。
    // 所以两条路径都必须能中断，且都要给用户反馈（否则按键像是没反应）。
    const onSigint = (): void => {
      if (hasActiveRun()) {
        abortCurrentRun('用户中断');
        try { cli.writeLines('\n⏹ 正在中断当前行动…'); } catch { /* 忽略 */ }
        return;
      }
      // 空闲时收到 SIGINT（少见）：保持原语义，干净退出
      try { process.stdin.setRawMode?.(false); } catch { /* 忽略 */ }
      process.exit(0);
    };
    cli.setInterruptHandler?.(() => {
      const had = hasActiveRun();
      if (had) {
        abortCurrentRun('用户中断');
        try { cli.writeLines(''); } catch { /* 忽略 */ }
      }
      return had;
    });
    if (!useTui) process.on('SIGINT', onSigint);

    try {
      cli.setBusy(true);
      stopRender = cli.startRender(engine);
      const result = await runSession(engine, session, line);
      // 先停渲染，再输出结果。推式事件下 runSession resolve 后不会再有 emit，
      // stopRender 只是安全网：刷掉最后的 pendingTick + 退订，保证结果渲染与进度事件原子。
      stopRender();
      stopRender = null;
      cli.renderResult(result.text, result.ms, result.inputTokens, result.outputTokens);
    } catch (e) {
      try { stopRender?.(); } catch { /* 退订失败不影响恢复 */ }
      try { cli.renderError((e as Error).message || String(e)); } catch { /* 渲染失败也要继续 */ }
    } finally {
      // ★ 一轮结束必须把被观察者的快照复位回 idle。
      //
      // 漏了这一步的后果（真 bug，已复现）：
      //   engine.state 停留在上一轮的 'thinking' + 旧的 phaseStartedAt；
      //   下一轮 startRender() 立刻采样 → 拿到上一轮的时间 → 状态行显示
      //   `Thinking (7.3s)` 甚至几百秒，然后才被 setPhase 纠正成 0.0s。
      //   一轮结束到下次提交之间的间隔越长，这个"接上旧时间"的秒数就越大。
      //
      // resetPhase() 之所以一直没被调用，是因为它是观察者重构时新增的方法，
      // 加在 agent_def.ts 里但没人接 —— 典型的"写了但没接上"（L29 同类）。
      try { engine.resetPhase?.(); } catch { /* 观测失败不影响收尾 */ }
      // 一轮结束：撤掉中断接管，Ctrl+C 恢复「退出」语义。
      try { cli.setInterruptHandler?.(null); } catch { /* 忽略 */ }
      if (!useTui) process.off('SIGINT', onSigint);
      // 无论如何都要放开输入，否则就是「进程活着但键盘失灵」。
      try { cli.setBusy(false); } catch { /* 忽略 */ }
      // 回合结束顺手检查终端宽度：只有换了显示器 / 拖过窗口大小才真的重绘。
      // 检测 = 两次整数比较；重绘 = 清屏 + 重放全部历史。挂在已有节点上，不常驻轮询。
      try { cli.redrawIfResized?.(); } catch { /* 重绘失败不影响主循环 */ }
      // 中断或异常时 session 可能已由 session_loop 修好并落盘，这里再兜一次。
      try { session.save(); } catch (e) { console.error('[session] save failed:', (e as Error).message); }
    }
  }
}

// 走到这里说明初始化或主循环结构本身崩了。注意两点：
//   1. 外层一旦 reject，while(true) 就再也不会回到 readLine()，TUI 的 input 总开关
//      （store.waiting）永久停在 false —— 进程还活着（ink 持有 stdin raw-mode 监听），
//      但所有按键被 SessionApp 的 `if (!state.waiting) return` 静默吞掉。
//   2. ink 在增量渲染中，此时 console.error 的输出会被后续重绘覆盖，用户看不到。
// 所以必须显式还原终端 + 明确打一行错误 + 退出，而不是让进程假装还活着。
main().catch((e: unknown) => {
  const msg = (e as Error)?.message || String(e);
  try { process.stdin.setRawMode?.(false); } catch { /* 忽略 */ }
  try {
    // \x1b[0m 复位属性，\x1b[?25h 恢复光标（raw mode 异常退出时可能被隐藏）
    process.stderr.write(`\x1b[0m\x1b[?25h\nmythinknode crashed: ${msg}\n`);
  } catch { /* 忽略 */ }
  process.exit(1);
});
