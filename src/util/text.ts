/**
 * 字符串安全工具 —— 孤立代理项（lone surrogate）的检测、剥离与安全截断。
 *
 * ## 为什么需要这个模块
 *
 * 2026-11-23 会话 `20261123-1724-谷歌发布13B视频生成模型什么` 永久报废：
 * `tavily.ts` 用 `.slice(0, 300)` 截网页描述，把 `🎬`（U+1F3AC，
 * `\ud83c\udfac` 两个码元）从代理对正中切开，只剩高代理项 `\ud83c`。
 * 这半个字符进了 messages 并落盘，此后每轮请求都重发，DeepSeek 的
 * Rust/serde_json 解析器读到 `\uD83C` 后要求紧跟 `\u` 拼代理对，实际
 * 读到 `\n` → `ErrorCode::UnexpectedEndOfHexEscape` → 永久 400。
 *
 * ## 为什么本地所有关卡都拦不住
 *
 * - `JSON.stringify` 原样保留孤立代理项，照写 `"\ud83c"`，不报错
 * - `JSON.parse` 接受它，往返无损，不警告
 * - `writeFileSync` 照写不误
 *
 * 即 ECMAScript 的 JSON 实现对此宽容，而 Rust 的 serde_json 严格。
 * 所以「本地测试通过」完全不构成保证 —— 必须在出口显式检查。
 *
 * 相关教训：Plan/lessons/L19-slice-is-code-unit.md（同源缺陷，会话名场景）、
 *          Plan/lessons/L21-lone-surrogate-poisons-session.md
 */

/**
 * 匹配孤立代理项。
 * - 高代理项 D800-DFFF 后面不是低代理项 → 孤立高
 * - 低代理项前面不是高代理项 → 孤立低
 *
 * 用 lookbehind 需要 Node 18+（package.json engines 已是 >=18），可用。
 */
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** 替换字符 U+FFFD，用来顶替坏掉的半个码元（保留「这里有东西」的信号） */
const REPLACEMENT = '\uFFFD';

/**
 * 字符串里是否含孤立代理项。
 *
 * 这是**唯一**能在本地发现这类脏数据的手段 —— 见文件头说明。
 */
export function hasLoneSurrogate(s: string): boolean {
  // eslint-disable-next-line no-control-regex
  return LONE_SURROGATE_RE.test(s);
}

/**
 * 剥离孤立代理项：成对的代理项原样保留，落单的替换为 U+FFFD。
 *
 * 无孤立代理项时**逐字节返回原串**（走快速路径），所以可以无脑到处调用。
 * 这是出口（发往 LLM 前）的兜底闸门 —— 任何来源的脏字符串都会被拦在这里：
 * 工具输出 / 用户输入 / 召回注入 / 压缩摘要 / 模型返回的 tool arguments。
 */
export function stripLoneSurrogates(s: string): string {
  if (!LONE_SURROGATE_RE.test(s)) return s; // 快速路径：干净的串不动
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) {
        out += s[i] + s[i + 1]; // 完整代理对，原样保留
        i++;
      } else {
        out += REPLACEMENT; // 孤立高代理项
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += REPLACEMENT; // 孤立低代理项
    } else {
      out += s[i];
    }
  }
  return out;
}

/**
 * 按 Unicode **码点**截断，保证结果不含孤立代理项。
 *
 * 不能用 `s.slice(0, max)`：slice 按 UTF-16 **码元**计数，emoji 占两个码元，
 * 从中间切断就产生孤立代理项。`Array.from` 按码点切分，不会切半个。
 *
 * 长度语义：`truncateSafe('🎬', 1)` === `'🎬'`（1 个码点），
 * 而 `'🎬'.slice(0, 1)` === `'\ud83c'`（半个，非法）。
 *
 * 注意两件事都做：**自己不会切出半个**，且**入参已脏也会顺手清掉**
 * （否则脏串会原样穿过截断点继续下行）。
 */
export function truncateSafe(s: string, max: number): string {
  if (max <= 0) return '';
  const src = hasLoneSurrogate(s) ? stripLoneSurrogates(s) : s;
  // 快速路径：码元数已不超上限 ⇒ 码点数也不超，直接返回
  if (src.length <= max) return src;
  const chars = Array.from(src);
  return chars.length <= max ? src : chars.slice(0, max).join('');
}

/**
 * 深度净化：递归遍历对象/数组，对所有字符串值剥离孤立代理项。
 *
 * 用于 LLM 出口 —— 请求体是一个嵌套结构（messages[].content、
 * tool_calls[].function.arguments、tools[].function.description…），
 * 逐个字段清洗容易漏，整棵树过一遍最省心。
 *
 * 返回新结构，不改动入参（避免把会话内存里的原文改掉，便于排查）。
 */
export function sanitizeDeep<T>(value: T): T {
  if (typeof value === 'string') return stripLoneSurrogates(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>)) {
      out[k] = sanitizeDeep((value as Record<string, unknown>)[k]);
    }
    return out as unknown as T;
  }
  return value;
}
