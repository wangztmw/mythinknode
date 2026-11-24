#!/usr/bin/env node
/**
 * 清洗会话文件里的孤立代理项（lone surrogate）。
 *
 * ## 用途
 *
 * 2026-11-23 的会话 `20261123-1724-谷歌发布13B视频生成模型什么` 因工具输出被
 * `.slice(0,300)` 切断 emoji 代理对，留下 `\ud83c` 并落盘。此后每次恢复该会话，
 * 请求都会带上这半个字符，DeepSeek 的 Rust/serde_json 报
 *   API 400 ... messages[8].content: unexpected end of hex escape
 * —— 永久 400，重试无效。本脚本把落单的半个码元替换成 `�`(U+FFFD) 救回来。
 *
 * ## 为什么需要专门扫
 *
 * 直接对文件文本做 charCode 扫描**找不到** —— 磁盘上存的是转义文本 `\ud83c`
 * 这 6 个 ASCII 字符。必须先 JSON.parse，再遍历解析后的字符串值。
 * （实测 1503 个 json 文件，按文本扫 0 命中，按解析后扫 2 命中。）
 *
 * ## 用法
 *
 *   node scripts/fix-sessions.mjs            # 干跑，只报告
 *   node scripts/fix-sessions.mjs --apply    # 备份 .bak 后原地修复
 *   node scripts/fix-sessions.mjs --apply --dir <path>   # 指定目录
 */

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function stripLoneSurrogates(s) {
  if (!LONE.test(s)) return s;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) { out += s[i] + s[i + 1]; i++; }
      else out += '\uFFFD';
    } else if (c >= 0xdc00 && c <= 0xdfff) out += '\uFFFD';
    else out += s[i];
  }
  return out;
}

/** 递归遍历，收集所有含孤立代理项的字符串字段路径 */
function walk(value, path, hits) {
  if (typeof value === 'string') {
    if (LONE.test(value)) hits.push({ path, value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => walk(v, `${path}[${i}]`, hits));
    return;
  }
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) walk(value[k], path ? `${path}.${k}` : k, hits);
  }
}

/** 递归重建，字符串字段全部清洗 */
function cleanDeep(value) {
  if (typeof value === 'string') return stripLoneSurrogates(value);
  if (Array.isArray(value)) return value.map(cleanDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = cleanDeep(value[k]);
    return out;
  }
  return value;
}

/** 递归找 session.json 等 json 文件 */
function findJson(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      if (e === 'node_modules' || e === '.git') continue;
      findJson(p, out);
    } else if (e.endsWith('.json')) {
      out.push(p);
    }
  }
  return out;
}

// ---------------- main ----------------

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const dirIdx = args.indexOf('--dir');
const root = dirIdx >= 0 ? args[dirIdx + 1] : join(homedir(), '.mythinknode');

if (!existsSync(root)) {
  console.error(`目录不存在: ${root}`);
  process.exit(1);
}

console.log(`\n扫描 ${root}${apply ? '  [APPLY 模式]' : '  [干跑]'}\n`);

const files = findJson(root);
let scanned = 0, parsed = 0, bad = 0, fixed = 0, skipped = 0;

for (const f of files) {
  scanned++;
  let raw, data;
  try {
    raw = readFileSync(f, 'utf8');
    data = JSON.parse(raw);
  } catch {
    skipped++;
    continue; // 本身就不是合法 JSON，不归本脚本管
  }
  parsed++;

  const hits = [];
  walk(data, '', hits);
  if (hits.length === 0) continue;

  bad++;
  console.log(`\n📄 ${f}`);
  console.log(`   JSON 大小 ${raw.length} 字节，命中 ${hits.length} 处`);
  for (const h of hits) {
    const i = h.value.search(LONE);
    const c = h.value.charCodeAt(i);
    console.log(`   · ${h.path} @${i}  U+${c.toString(16).toUpperCase().padStart(4, '0')}`);
    console.log(`     改前: ${JSON.stringify(h.value.slice(Math.max(0, i - 40), i + 12))}`);
    console.log(`     改后: ${JSON.stringify(stripLoneSurrogates(h.value).slice(Math.max(0, i - 40), i + 12))}`);
  }

  const cleaned = cleanDeep(data);
  const out = JSON.stringify(cleaned, null, 2);

  // 自校验：清洗后必须 0 残留，且能重新解析
  const remain = [];
  walk(cleaned, '', remain);
  if (remain.length > 0) {
    console.log(`   ❌ 清洗后仍有 ${remain.length} 处残留，跳过`);
    continue;
  }
  try { JSON.parse(out); } catch (e) {
    console.log(`   ❌ 清洗后 JSON 无法解析，跳过：${e.message}`);
    continue;
  }

  if (apply) {
    const bak = `${f}.bak`;
    if (!existsSync(bak)) copyFileSync(f, bak); // 只备份首次
    writeFileSync(f, out, 'utf8');
    console.log(`   ✅ 已修复（备份 ${bak}，${raw.length} → ${out.length} 字节）`);
    fixed++;
  } else {
    console.log(`   ⏸  干跑未写入（加 --apply 执行）`);
  }
}

console.log(`\n${'-'.repeat(60)}`);
console.log(`文件总数 ${scanned}，可解析 ${parsed}，跳过 ${skipped}`);
console.log(`含孤立代理项 ${bad} 个${apply ? `，已修复 ${fixed} 个` : ''}`);
if (!apply && bad > 0) console.log(`\n执行修复：node scripts/fix-sessions.mjs --apply`);
console.log('');
