// 读取模块：Antigravity（agy）
// 只读：~/.gemini/antigravity*/conversation_summaries.db（应用版和命令行版各一份，同一段对话可能两边都有）。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const GEMINI_DIR = path.join(os.homedir(), '.gemini');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { }

function dbFiles() {
  let dirs = [];
  try { dirs = fs.readdirSync(GEMINI_DIR).filter(n => /^antigravity/.test(n) && !/backup/.test(n)); } catch { return []; }
  return dirs.map(d => path.join(GEMINI_DIR, d, 'conversation_summaries.db')).filter(f => fs.existsSync(f));
}

// file:///C:/Users/x → C:\Users\x
function uriToPath(u) {
  try {
    const s = decodeURIComponent(String(u).replace(/^file:\/\/\//, ''));
    return s.replace(/\//g, '\\');
  } catch { return ''; }
}

// '2026-12-04 06:55:29.42+00:00' → 毫秒
const toMs = s => Date.parse(String(s || '').replace(' ', 'T')) || 0;
// 和数据库里的时间格式对齐，方便直接比较字符串
const toDbTime = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

function list(opts) {
  if (!DatabaseSync) return [];
  const best = new Map();   // conversation_id -> 最新的一行
  for (const f of dbFiles()) {
    let conn;
    try {
      conn = new DatabaseSync(f, { readOnly: true });
      const rows = conn.prepare(`select conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status,
          source, nesting_depth, not_fully_idle, killed, last_user_input_time
        from conversation_summaries where last_modified_time > ? and nesting_depth = 0`).all(toDbTime(Date.now() - opts.days * 86400000));
      for (const r of rows) {
        const old = best.get(r.conversation_id);
        if (!old || toMs(r.last_modified_time) > toMs(old.last_modified_time)) best.set(r.conversation_id, r);
      }
    } catch { /* 这份库读不了就跳过 */ } finally { try { conn && conn.close(); } catch { } }
  }
  const claudeHome = path.join(os.homedir(), '.claude').toLowerCase();
  return [...best.values()].filter(r => UUID.test(r.conversation_id)).map(r => {
    let ws = []; try { ws = JSON.parse(r.workspace_uris || '[]'); } catch { }
    const cwd = ws.length ? uriToPath(ws[0]) : '';
    // 学 Claude Code：只显示真正"用过"的会话。Claude 的后台作业在自己的临时文件夹里用 agy 一次性调用产生的对话默认不显示
    const oneshot = r.source === 'CORTEX_TRAJECTORY_SOURCE_CLI' && cwd.toLowerCase().startsWith(claudeHome);
    if (oneshot && !opts.oneshot) return null;
    const status = String(r.status || '');
    let color = 'green';
    if (/WAIT|BLOCK|PENDING/.test(status)) color = 'red';
    else if (/RUNNING/.test(status) || r.not_fully_idle) color = 'yellow';
    const where = r.source === 'CORTEX_TRAJECTORY_SOURCE_CLI' ? '命令行' : 'Antigravity 应用';
    const title = r.title || r.preview || '（没有标题）';
    return {
      key: 'agy:' + r.conversation_id,
      id: r.conversation_id,
      tool: 'agy',
      kind: 'agy',
      alive: false,
      color,
      title: opts.clip(title, 60),
      name: title,
      project: opts.projectOf([cwd], [r.preview || '']),
      cwd,
      detail: (r.killed ? '已停下' : '') + `${r.killed ? ' · ' : ''}${where}里开的 · ${r.step_count || 0} 步`,
      startedAt: 0,
      updatedAt: toMs(r.last_modified_time),
      canOpen: 'resume',
      origin: r.source === 'CORTEX_TRAJECTORY_SOURCE_CLI' ? 'cli' : 'app',
      pid: null,
    };
  }).filter(Boolean);
}

function recent() {
  return { ok: false, msg: 'Antigravity 的对话正文暂时读不了，按回车进入就能在终端里看', items: [] };
}

// where：'cli' 在终端里接着聊；'app' 打开 Antigravity 桌面版（它没有能直接跳到某段对话的链接，要自己在应用里点开）
function command(card, where) {
  if (!UUID.test(card.id || '')) throw new Error('这个 Antigravity 对话的编号不对');
  if (where === 'app') {
    const app = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe');
    if (!fs.existsSync(app)) throw new Error('没找到 Antigravity 桌面版');
    return { app };
  }
  const exe = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  return { exe: fs.existsSync(exe) ? exe : 'agy', args: ['--conversation', card.id] };
}

module.exports = { list, recent, command };
