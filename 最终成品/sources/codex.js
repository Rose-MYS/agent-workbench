// 读取模块：Codex
// 只读：~/.codex/state_*.sqlite 里的 threads 表（对话清单），和每段对话的 rollout 记录（.jsonl）。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const CODEX_DIR = path.join(os.homedir(), '.codex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { /* 太老的 Node 没有 sqlite，就不显示 Codex */ }

// Codex 升级时数据库文件名里的数字会变（state_5 → state_6），取数字最大的那个
function findDb() {
  let names = [];
  try { names = fs.readdirSync(CODEX_DIR).filter(n => /^state_\d+\.sqlite$/.test(n)); } catch { return null; }
  names.sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
  return names.length ? path.join(CODEX_DIR, names[0]) : null;
}

// Codex 记的路径有时带 \\?\ 前缀
const cleanPath = p => String(p || '').replace(/^\\\\\?\\/, '');

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (len < size) lines.shift();   // 第一行多半被截断
    return lines;
  } finally { fs.closeSync(fd); }
}

const outText = content => (Array.isArray(content) ? content : [])
  .filter(b => b && (b.type === 'output_text' || b.type === 'input_text' || b.type === 'text')).map(b => b.text || '').join('\n').trim();

// 从 rollout 结尾判断状态，并找最后一句回复
const rolloutCache = new Map();
function rolloutInfo(file) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const key = st.size + ':' + st.mtimeMs;
  const hit = rolloutCache.get(file);
  if (hit && hit.key === key) return hit;
  const info = { key, mtime: st.mtimeMs, last: '', phase: '', error: '' };
  try {
    const lines = readTail(file, 512 * 1024);
    for (let i = lines.length - 1; i >= 0; i--) {
      let o; try { o = JSON.parse(lines[i]); } catch { continue; }
      const p = o.payload || {};
      if (!info.phase && o.type === 'event_msg') {
        if (/approval_request|request_user_input|elicitation/.test(p.type || '')) info.phase = 'waiting';
        else if (p.type === 'task_started') info.phase = 'running';
        else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
          info.phase = 'done';
          if (p.error && p.error.message) info.error = p.error.message;
          if (p.last_agent_message && !info.last) info.last = String(p.last_agent_message);
        }
      }
      if (!info.last) {
        if (o.type === 'response_item' && p.type === 'message' && p.role === 'assistant') info.last = outText(p.content);
        else if (o.type === 'event_msg' && p.type === 'agent_message' && p.message) info.last = String(p.message);
      }
      if (info.phase && info.last) break;
    }
  } catch { /* 读不了就留空 */ }
  rolloutCache.set(file, info);
  return info;
}

function list(opts) {
  const db = DatabaseSync && findDb();
  if (!db) return [];
  const conn = new DatabaseSync(db, { readOnly: true });
  let rows;
  try {
    rows = conn.prepare(`select id, rollout_path, cwd, title, name, first_user_message, updated_at_ms, created_at_ms, originator
      from threads where archived = 0 and agent_path is null and attached_thread_parent_id is null and updated_at_ms > ?
      order by updated_at_ms desc limit 200`).all(Date.now() - opts.days * 86400000);
  } finally { conn.close(); }
  // 学 Claude Code：只显示真正"用过"的会话。别的 agent 用 codex exec 一次性调用产生的对话（originator = codex_exec）默认不显示
  return rows.filter(r => UUID.test(r.id) && (opts.oneshot || r.originator !== 'codex_exec')).map(r => {
    const rollout = cleanPath(r.rollout_path);
    const info = rolloutInfo(rollout) || {};
    const updated = Math.max(r.updated_at_ms || 0, info.mtime || 0);
    let color = 'green';
    if (info.phase === 'waiting') color = 'red';
    else if (info.phase === 'running' && Date.now() - updated < opts.busyMin * 60000) color = 'yellow';
    const cwd = cleanPath(r.cwd);
    const title = r.name || r.title || r.first_user_message || '（没有标题）';
    return {
      key: 'codex:' + r.id,
      id: r.id,
      tool: 'codex',
      kind: 'codex',
      alive: false,
      color,
      title: opts.clip(title, 60),
      name: title,
      project: opts.projectOf([cwd], [r.first_user_message || '', r.title || '']),
      cwd,
      detail: opts.clip(info.error ? '出错了：' + info.error : (info.phase === 'waiting' ? '停在一个要你确认的地方。' : '') + (info.last || ''), 220),
      startedAt: r.created_at_ms || 0,
      updatedAt: updated,
      canOpen: 'resume',
      origin: /desktop|app/i.test(r.originator || '') ? 'app' : 'cli',   // 在桌面版还是命令行里开的
      pid: null,
      rollout,
    };
  });
}

function toolLine(p) {
  let a = {}; try { a = JSON.parse(p.arguments || p.input || '{}'); } catch { }
  const name = p.name || '';
  // 参数可能是 JSON（command 字符串或数组），也可能直接是一段脚本文字
  let cmd = a.command || a.cmd || '';
  if (Array.isArray(cmd)) cmd = cmd.join(' ');
  if (!cmd && typeof (p.input || p.arguments) === 'string') cmd = (p.input || p.arguments).trim().split('\n')[0];
  if (/shell|exec|command/i.test(name)) return '运行命令：' + String(cmd).slice(0, 80);
  if (/apply_patch|edit|write/i.test(name)) return '改文件';
  if (/search/i.test(name)) return '上网搜';
  return '用工具：' + name;
}

function recent(card) {
  if (!card.rollout) return { ok: false, msg: '找不到它的对话记录', items: [] };
  let lines; try { lines = readTail(card.rollout, 768 * 1024); } catch { return { ok: false, msg: '读不了它的对话记录', items: [] }; }
  const items = [];
  for (let i = lines.length - 1; i >= 0 && items.length < 14; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o.type !== 'response_item') continue;
    const p = o.payload || {};
    const at = Date.parse(o.timestamp || '') || 0;
    if (p.type === 'message' && p.role === 'user') {
      const t = outText(p.content);
      if (t && !t.startsWith('<')) items.push({ who: 'you', text: t.slice(0, 300), at });
    } else if (p.type === 'message' && p.role === 'assistant') {
      const t = outText(p.content);
      if (t) items.push({ who: 'it', text: t.slice(0, 400), at });
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      items.push({ who: 'tool', text: toolLine(p), at });
    }
  }
  return { ok: true, items: items.reverse() };
}

// where：'cli' 在终端里接着聊；'app' 在 Codex 桌面版里打开这段对话（codex://threads/<id> 链接）
function command(card, where) {
  if (!UUID.test(card.id || '')) throw new Error('这个 Codex 对话的编号不对');
  if (where === 'app') return { url: 'codex://threads/' + card.id };
  const exe = path.join(process.env.APPDATA || '', 'npm', 'codex.cmd');
  return { exe: fs.existsSync(exe) ? exe : 'codex', args: ['resume', card.id] };
}

module.exports = { list, recent, command };
