// agent 工作台 · 本机小服务器
// 只读：把这台电脑上的 Claude Code 会话整理成卡片数据；唯一的"动作"是帮你打开一个终端窗口。
// 只监听 127.0.0.1，别的电脑访问不到。不需要安装任何依赖，Node 自带的模块就够。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

const PORT = 4780;
const HOST = '127.0.0.1';
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const JOBS_DIR = path.join(CLAUDE_DIR, 'jobs');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const PAGE = path.join(__dirname, 'index.html');
const IDLE_EXIT_MS = 15 * 60 * 1000;   // 窗口关掉 15 分钟后自动退出
const LIST_CACHE_MS = 3000;

const args = process.argv.slice(2);
const OPEN_WINDOW = args.includes('--open');

// ---------- 读取会话 ----------

function runAgentsList() {
  return new Promise((resolve, reject) => {
    // claude 在 Windows 上是 claude.cmd，需要经过 cmd.exe；参数都是写死的常量
    execFile('cmd.exe', ['/d', '/c', 'claude', 'agents', '--json', '--all'],
      { timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const start = stdout.indexOf('[');
          resolve(JSON.parse(stdout.slice(start)));
        } catch (e) { reject(e); }
      });
  });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// sessionId -> 对话记录文件路径
function indexTranscripts() {
  const map = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch { return map; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(PROJECTS_DIR, d.name);
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) if (f.endsWith('.jsonl')) map.set(f.slice(0, -6), path.join(dir, f));
  }
  return map;
}

function readChunk(file, fromEnd, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const pos = fromEnd ? size - len : 0;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, pos);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(b => b && b.type === 'text').map(b => b.text).join('\n');
  return '';
}

function isRealUserText(t) {
  const s = (t || '').trim();
  return s && !s.startsWith('<') && !s.startsWith('[Request interrupted') && !s.startsWith('This session is being continued');
}

// 一行对话记录里你亲手打的字：正常发的消息，或者 Claude 干活时你插进去的话
function userTextOf(o) {
  let t = '';
  if (o.type === 'user' && o.message && !o.isMeta) t = textOf(o.message.content);
  else if (o.type === 'attachment' && o.attachment && o.attachment.type === 'queued_command' &&
    o.attachment.origin && o.attachment.origin.kind === 'human') t = o.attachment.prompt || '';
  t = String(t).replace(/\[Image #\d+\]/g, '').trim();
  return isRealUserText(t) ? t : '';
}

const transcriptCache = new Map(); // file -> {key, mtime, first, last, cwd, ask, custom}
function transcriptInfo(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const key = st.size + ':' + st.mtimeMs;
  const hit = transcriptCache.get(file);
  if (hit && hit.key === key) return hit;
  const info = { key, mtime: st.mtimeMs, first: '', last: '', cwd: '', ask: '', custom: '' };
  // 你在 Claude Code 里亲手改过的名字（中文的才用；英文短名多半是自动起的）
  const ct = readJson(path.join(file.slice(0, -6), 'custom-title.json'));
  if (ct && ct.by === 'user' && /[一-鿿]/.test(ct.customTitle || '')) info.custom = ct.customTitle;
  try {
    const head = readChunk(file, false, 256 * 1024).split('\n');
    for (const line of head) {
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.type === 'user' && o.message && !o.isMeta) {
        const t = textOf(o.message.content);
        if (isRealUserText(t)) { info.first = t.trim(); break; }
      }
    }
    // 先读结尾 512KB；截图多的会话结尾很大，找不到你说的话再多读一些
    for (const bytes of [512 * 1024, 4 * 1024 * 1024]) {
      const tail = readChunk(file, true, bytes).split('\n');
      for (let i = tail.length - 1; i >= 0; i--) {
        let o; try { o = JSON.parse(tail[i]); } catch { continue; }
        if (!info.cwd && o.cwd) info.cwd = o.cwd;   // 它最后实际在哪个文件夹里干活
        if (!info.last && o.type === 'assistant' && o.message) {
          const t = textOf(o.message.content).trim();
          if (t) info.last = t;
        }
        // 你最近一次正经提的要求（"开工""要"这种短回复不算），代表它现在在做什么
        if (!info.ask) {
          const t = userTextOf(o);
          if (t.length >= 6) info.ask = t;
        }
        if (info.cwd && info.last && info.ask) break;
      }
      if (info.ask || st.size <= bytes) break;
    }
  } catch { /* 读不了就留空 */ }
  transcriptCache.set(file, info);
  return info;
}

// 文件夹名 -> 看得懂的项目名
//   先看它实际在哪个作业文件夹里干活；在 projects 根目录开的，再看任务描述里有没有提到某个作业文件夹
const ROOT_LABEL = '没归到作业（在 projects 根目录开的）';
function projectOf(cwds, texts) {
  for (const cwd of cwds) {
    const m = /[\\/]projects[\\/]([^\\/]+)/i.exec(cwd || '');
    if (m) return m[1].replace(/^\d{8}-/, '');
  }
  // 不在某个作业文件夹里（projects 根目录，或 Codex / Antigravity 的别的文件夹）：看话里有没有提到某个作业
  const text = texts.join('\n');
  for (const n of projectFolders()) {
    const bare = n.replace(/^\d{8}-/, '');
    const last = bare.split('-').pop();
    if (text.includes(n) || text.includes(bare) || (last.length >= 4 && text.includes(last))) return bare;
  }
  if (cwds.some(c => /[\\/]projects[\\/]?$/i.test(c || ''))) return ROOT_LABEL;
  const where = cwds.find(Boolean);
  return where ? '其他文件夹：' + path.basename(where) : '其他';
}


function clip(s, n) {
  s = (s || '').replace(/```[\s\S]*?```/g, ' ').replace(/[#*`>|]/g, '').replace(/[─-╿]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function endsWithQuestion(s) {
  return /[?？]\s*$/.test((s || '').trim());
}

// 颜色规则（只写在这一处）：
//   red    等你回答：后台作业卡住(blocked)；或你开的终端停下时最后一句是问句；或出现认不出的等待状态
//   yellow 正在干活：busy / working
//   green  做完了 / 停着等你下一步
function colorOf(a, job, lastText) {
  const s = a.state || (job && job.state) || '';   // 官方清单优先，state.json 有时会滞后
  const st = a.status || '';
  if (s === 'blocked') return 'red';
  if (s === 'working' || st === 'busy') return 'yellow';
  if (st && st !== 'idle' && st !== 'busy') return 'red';
  if (a.kind === 'interactive' && endsWithQuestion(lastText)) return 'red';
  return 'green';
}

// ---------- 汇总各个工具的会话 ----------
const SOURCES = { codex: require('./sources/codex'), agy: require('./sources/antigravity') };
const ALL_TOOLS = ['cc', 'codex', 'agy'];

// 页面传来的设置：非法值一律按默认
function parseOpts(sp) {
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : d; };
  const tools = String(sp.get('tools') || ALL_TOOLS.join(',')).split(',').filter(t => ALL_TOOLS.includes(t));
  return { tools: tools.length ? tools : ALL_TOOLS, days: num(sp.get('days'), 3, 1, 30), busyMin: num(sp.get('busy'), 3, 1, 60), oneshot: sp.get('oneshot') === '1' };
}
const OPEN_LOOKUP = { tools: ALL_TOOLS, days: 30, busyMin: 3, oneshot: true };   // 打开 / 操作时按最宽的范围找卡片

let listCache = new Map();   // 设置 -> { at, data }
let lastErrors = {};
async function collect(opts = OPEN_LOOKUP) {
  const ck = JSON.stringify(opts);
  const hit = listCache.get(ck);
  if (hit && Date.now() - hit.at < LIST_CACHE_MS) return hit.data;
  const cards = [];
  const errors = {};
  if (opts.tools.includes('cc')) {
    try { cards.push(...await collectClaude()); } catch (e) { errors.cc = String(e.message || e).slice(0, 200); }
  }
  for (const t of ['codex', 'agy']) {
    if (!opts.tools.includes(t)) continue;
    try { cards.push(...SOURCES[t].list({ days: opts.days, busyMin: opts.busyMin, oneshot: opts.oneshot, clip, projectOf })); }
    catch (e) { errors[t] = String(e.message || e).slice(0, 200); }
  }
  lastErrors = errors;
  const data = { now: Date.now(), cards, errors };
  listCache.set(ck, { at: Date.now(), data });
  if (listCache.size > 20) listCache = new Map([[ck, { at: Date.now(), data }]]);
  return data;
}
const clearCache = () => listCache.clear();

async function collectClaude() {
  const agents = await runAgentsList();
  const tmap = indexTranscripts();
  const cards = agents.map(a => {
    const isBg = a.kind === 'background';
    const job = isBg && a.id ? readJson(path.join(JOBS_DIR, a.id, 'state.json')) : null;
    const tfile = tmap.get(a.sessionId);
    const t = tfile ? transcriptInfo(tfile) : null;
    const sess = a.pid ? readJson(path.join(CLAUDE_DIR, 'sessions', a.pid + '.json')) : null;
    if (sess && sess.status && sess.status !== a.status) a.status = sess.status;   // 会话文件更新更及时
    let lastText = (job && (job.detail || (job.output && job.output.result))) || (t && t.last) || '';
    if (a.status === 'waiting') {
      lastText = '停在一个要你点的地方（比如权限确认、选项框），点卡片过去看看' + (lastText ? '。它上一句说：' + lastText : '');
    }
    const color = colorOf(a, job, t && t.last);
    const updated = Math.max(
      job && job.updatedAt ? Date.parse(job.updatedAt) : 0,
      t ? t.mtime : 0,
      a.startedAt || 0);
    return {
      key: a.id || a.sessionId,
      id: a.id || null,
      tool: 'cc',
      sessionId: a.sessionId,
      kind: a.kind,
      alive: !!a.pid,
      color,
      // 标题 = Claude Code 里这个会话的名字（和终端里显示的一样）；没有名字时才用你说过的话
      title: clip(a.name || (t && t.custom) || (t && t.ask) || (job && job.intent) || (t && t.first) || '', 60),
      name: a.name || '',
      project: projectOf([t && t.cwd, a.cwd], [(job && job.intent) || '', (t && t.first) || '']),
      cwd: a.cwd,
      detail: clip(lastText, 220),
      startedAt: a.startedAt || 0,
      updatedAt: updated,
      canOpen: isBg ? 'attach' : (a.pid ? 'focus' : 'none'),
      pid: a.pid || null,
      used: !!(isBg || (t && (t.first || t.ask))),   // 你开的终端里还一句话没说过的，算"没用过"
    };
  });
  return cards.filter(c => c.used);
}

// ---------- 官方 claude 命令（第二版） ----------

// 直接调用 claude.exe（不经过 cmd.exe），这样带用户文字的参数也不会被当成命令
function findClaudeExe() {
  const p = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  return fs.existsSync(p) ? p : null;
}
const CLAUDE_EXE = findClaudeExe();
const SHARE_PROJECTS = path.resolve(__dirname, '..', '..');   // D:\Claude\share\projects

function runClaude(argv, opts = {}) {
  return new Promise(resolve => {
    if (!CLAUDE_EXE) return resolve({ ok: false, out: '找不到 claude.exe' });
    execFile(CLAUDE_EXE, argv, { timeout: opts.timeout || 60000, windowsHide: true, cwd: opts.cwd, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = ((stdout || '') + '\n' + (stderr || '')).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
        resolve({ ok: !err, out });
      });
  });
}

async function doAction(card, action) {
  if (card.tool !== 'cc') return { ok: false, msg: '停下、移走、升级重启目前只支持 Claude Code 的后台作业。' };
  if (card.kind !== 'background' || !/^[0-9a-f]{8}$/i.test(card.id || '')) {
    return { ok: false, msg: '这个会话开在你自己的终端里，只能切过去，不能在这里停下或移走。' };
  }
  if (action === 'stop') {
    if (!card.alive) return { ok: true, msg: '它本来就没在运行。' };
    const r = await runClaude(['stop', card.id]);
    return r.ok ? { ok: true, msg: '已停下。对话还在，点进去就能接着聊。' } : { ok: false, msg: '没停下：' + clip(r.out, 200) };
  }
  if (action === 'rm') {
    if (card.alive && card.color === 'yellow') await runClaude(['stop', card.id]);
    const r = await runClaude(['rm', card.id]);
    if (r.ok) return { ok: true, msg: '已从列表移走。对话记录还在，以后用 claude --resume 能找回。' };
    if (/unsaved|weren't checked|uncommitted|unpushed|discard/i.test(r.out)) {
      return { ok: false, msg: '没移走：它的工作副本里有没保存或没推送的东西，删了会丢。需要的话告诉 Claude，让它先帮你检查。' };
    }
    return { ok: false, msg: '没移走：' + clip(r.out, 200) };
  }
  if (action === 'respawn') {
    const r = await runClaude(['respawn', card.id], { timeout: 90000 });
    return r.ok ? { ok: true, msg: '已用最新版 Claude Code 重启它。' } : { ok: false, msg: '没重启成功：' + clip(r.out, 200) };
  }
  return { ok: false, msg: '不认识这个操作' };
}

function projectFolders() {
  try {
    return fs.readdirSync(SHARE_PROJECTS, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => d.name).sort().reverse();
  } catch { return []; }
}

async function newSession(folder, prompt) {
  prompt = String(prompt || '').trim();
  if (!prompt) return { ok: false, msg: '请先写一句要它干什么' };
  if (prompt.length > 4000) return { ok: false, msg: '这句话太长了，写短一点' };
  if (folder && !projectFolders().includes(folder)) return { ok: false, msg: '找不到这个作业文件夹' };
  const cwd = folder ? path.join(SHARE_PROJECTS, folder) : SHARE_PROJECTS;
  const r = await runClaude(['--bg', prompt], { cwd, timeout: 60000 });
  const id = (/\b([0-9a-f]{8})\b/.exec(r.out) || [])[1];
  clearCache();
  if (r.ok) return { ok: true, msg: '已开工' + (id ? '（编号 ' + id + '）' : '') + '，几秒后会出现新卡片。' };
  if (/not trusted/i.test(r.out)) {
    return { ok: false, msg: '没开起来：Claude 还没被允许在这个文件夹里干活。请先在这个文件夹里正常打开一次 Claude，在它问"是否信任这个文件夹"时选同意，再回来新开。也可以先选"projects 根目录"。' };
  }
  return { ok: false, msg: '没开起来：' + clip(r.out, 200) };
}

// 最近在干嘛：读对话记录结尾，翻成大白话
function toolLine(b) {
  const i = b.input || {};
  const name = b.name || '';
  if (name === 'Bash' || name === 'PowerShell') return '运行命令：' + (i.description || clip(i.command, 80));
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') return '改文件：' + path.basename(i.file_path || i.notebook_path || '');
  if (name === 'Read') return '看文件：' + path.basename(i.file_path || '');
  if (name === 'Grep' || name === 'Glob') return '找东西：' + clip(i.pattern, 60);
  if (name === 'WebSearch') return '上网搜：' + clip(i.query, 60);
  if (name === 'WebFetch') return '看网页';
  if (name === 'Agent' || name === 'Task') return '派帮手：' + clip(i.description, 60);
  if (name === 'AskUserQuestion') return '问你问题';
  if (/^mcp__claude-in-chrome/.test(name)) return '操作浏览器';
  return '用工具：' + name.replace(/^mcp__/, '');
}

function recentOf(sessionId) {
  const file = indexTranscripts().get(sessionId);
  if (!file) return { ok: false, msg: '找不到它的对话记录', items: [] };
  const lines = readChunk(file, true, 768 * 1024).split('\n');
  const items = [];
  for (let i = lines.length - 1; i >= 0 && items.length < 14; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    const at = Date.parse(o.timestamp || (o.attachment && o.attachment.timestamp) || '') || 0;
    const said = userTextOf(o);
    if (said) { items.push({ who: 'you', text: clip(said, 300), at }); continue; }
    if (!o.message || o.isMeta) continue;
    const c = o.message.content;
    if (o.type === 'assistant' && Array.isArray(c)) {
      for (let k = c.length - 1; k >= 0; k--) {
        const b = c[k];
        if (b.type === 'text' && b.text.trim()) items.push({ who: 'it', text: clip(b.text, 400), at });
        else if (b.type === 'tool_use') items.push({ who: 'tool', text: toolLine(b), at });
      }
    }
  }
  return { ok: true, items: items.reverse() };
}

// ---------- 打开终端 ----------

function findWt() {
  // wt.exe 是应用别名（特殊链接），Node 的 existsSync / lstat 会误报"不存在"（实测），
  // 所以不预先检查，直接启动；启动失败时 openTerminal 会退回普通 PowerShell 窗口
  return process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe') : null;
}

// 这张卡片在终端里要跑什么：{ exe, args }。args 里只有校验过的编号和固定的词
function commandOf(card, where) {
  if (card.tool === 'cc') {
    if (!/^[0-9a-f]{8}$/i.test(card.id || '')) throw new Error('这个会话没有可以接入的编号');
    return { exe: CLAUDE_EXE || 'claude', args: ['attach', card.id] };
  }
  return SOURCES[card.tool].command(card, where);
}

// mode：设置里选的"进入时打开"——'cli' 命令行、'app' 桌面版、'auto' 在哪开的就回哪
function openTerminal(card, shell, mode) {
  const where = card.tool === 'cc' ? 'cli' : (mode === 'auto' ? (card.origin || 'cli') : (mode === 'app' ? 'app' : 'cli'));
  const cmd = commandOf(card, where);
  if (cmd.url) {   // 用系统的链接关联打开（例：codex://threads/<id> 交给 Codex 桌面版）
    const explorer = path.join(process.env.SystemRoot || 'C:/Windows', 'explorer.exe');
    const p = spawn(explorer, [cmd.url], { detached: true, stdio: 'ignore' });
    p.on('error', e => console.error('打开链接失败：', e.message));   // 不能让服务器因此退出
    p.unref();
    return '已经让 Codex 桌面版打开这段对话。如果没反应或报错，在设置里改回命令行。';
  }
  if (cmd.app) {
    const p = spawn(cmd.app, [], { detached: true, stdio: 'ignore' });
    p.on('error', e => console.error('打开应用失败：', e.message));
    p.unref();
    return '已经打开 Antigravity 桌面版。它不能直接跳到这段对话，请在应用左侧找："' + card.title + '"';
  }
  const { exe, args } = cmd;
  const cwd = card.cwd && fs.existsSync(card.cwd) ? card.cwd : os.homedir();
  const wt = findWt();
  // 默认 PowerShell；也可以在设置里选"命令提示符"
  const q = s => `'${String(s).replace(/'/g, "''")}'`;
  const ps = shell === 'cmd'
    ? ['cmd.exe', '/k', exe, ...args]
    : ['powershell.exe', '-NoLogo', '-NoExit', '-Command', `& ${q(exe)} ${args.join(' ')}`];
  const title = '工作台 · ' + String(card.name || card.id).replace(/[;"]/g, ' ');   // 分号会被 wt 当成分隔符
  // 没有 Windows Terminal 时直接开 PowerShell 窗口（小服务器本身没有控制台，系统会给它新开一个）
  const plain = () => spawn(ps[0], ps.slice(1), { cwd, stdio: 'ignore', windowsHide: false }).unref();
  if (wt) {
    // 起始目录用正斜杠：命令里带引号时 wt 会把反斜杠吃掉（实测 D:\a\b 变成 D:ab）
    const p = spawn(wt, ['-w', 'new', '--title', title, '-d', cwd.replace(/\\/g, '/'), ...ps], { detached: true, stdio: 'ignore' });
    p.on('error', plain);
    p.unref();
  } else {
    plain();
  }
  if (card.tool === 'codex') return '已经打开新终端，在里面接着这段 Codex 对话。';
  if (card.tool === 'agy') return '已经打开新终端，在里面接着这段 Antigravity 对话。如果是在 Antigravity 应用里开的，终端里可能找不到，那就回应用里看。';
  return '已经打开新终端，接进了这个会话。在里面按 ← 回到总览；直接关掉窗口也不会停掉它。';
}

// 你自己开的终端会话：尽量把它所在的窗口切到最前面
function focusWindow(pid) {
  const script = `
$ErrorActionPreference='SilentlyContinue'
$p = ${Number(pid)}
for ($i=0; $i -lt 6 -and $p; $i++) {
  $proc = Get-Process -Id $p
  if ($proc -and $proc.MainWindowHandle -ne 0) {
    $ws = New-Object -ComObject WScript.Shell
    if ($ws.AppActivate($proc.Id)) { 'ok'; exit }
  }
  $p = (Get-CimInstance Win32_Process -Filter "ProcessId=$p").ParentProcessId
}
'fail'`;
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 10000, windowsHide: true },
      (err, stdout) => resolve(!err && /ok/.test(stdout || '')));
  });
}

// ---------- 打开工作台窗口 ----------

function openAppWindow() {
  const url = `http://${HOST}:${PORT}/`;
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  const browser = candidates.find(p => p && fs.existsSync(p));
  if (browser) {
    spawn(browser, ['--app=' + url, '--window-size=560,900'], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
}

// ---------- HTTP ----------

let lastSeen = Date.now();

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
const json = (res, code, obj) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));
const okOrigins = [`http://${HOST}:${PORT}`, `http://localhost:${PORT}`];

const server = http.createServer(async (req, res) => {
  // 只接受本机地址访问，挡住别的网页借浏览器来调用
  if (req.headers.host !== `${HOST}:${PORT}` && req.headers.host !== `localhost:${PORT}`) {
    return send(res, 403, 'text/plain; charset=utf-8', 'forbidden');
  }
  lastSeen = Date.now();
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(PAGE));
    }
    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      return json(res, 200, await collect(parseOpts(url.searchParams)));
    }
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      return json(res, 200, { folders: projectFolders() });
    }
    if (req.method === 'GET' && url.pathname === '/api/recent') {
      const data = await collect();
      const card = data.cards.find(c => c.key === url.searchParams.get('key'));
      if (!card) return json(res, 404, { ok: false, msg: '找不到这个会话', items: [] });
      return json(res, 200, card.tool === 'cc' ? recentOf(card.sessionId) : SOURCES[card.tool].recent(card));
    }
    if (req.method !== 'POST') return send(res, 404, 'text/plain; charset=utf-8', 'not found');

    // ---- 以下都是会"做事"的请求：只接受工作台页面自己发来的 ----
    const origin = req.headers.origin;
    if (req.headers['x-workbench'] !== '1' || (origin && !okOrigins.includes(origin))) {
      return json(res, 403, { ok: false, msg: '拒绝' });
    }
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 16384) break; }
    let input = {}; try { input = JSON.parse(body) || {}; } catch { }

    if (url.pathname === '/api/new') {
      return json(res, 200, await newSession(typeof input.folder === 'string' ? input.folder : '', input.prompt));
    }
    if (url.pathname === '/api/open' || url.pathname === '/api/action') {
      clearCache();
      const data = await collect();
      const card = data.cards.find(c => c.key === input.key);
      if (!card) return json(res, 404, { ok: false, msg: '找不到这个会话，可能已经关掉了' });
      if (url.pathname === '/api/action') {
        if (!['stop', 'rm', 'respawn'].includes(input.action)) return json(res, 400, { ok: false, msg: '不认识这个操作' });
        const r = await doAction(card, input.action);
        clearCache();
        return json(res, 200, r);
      }
      const shell = input.shell === 'cmd' ? 'cmd' : 'powershell';
      if (card.canOpen === 'attach' || card.canOpen === 'resume') {
        const modes = input.open && typeof input.open === 'object' ? input.open : {};
        const mode = ['cli', 'app', 'auto'].includes(modes[card.tool]) ? modes[card.tool] : 'cli';
        return json(res, 200, { ok: true, msg: openTerminal(card, shell, mode) });
      }
      if (card.canOpen === 'focus') {
        const ok = await focusWindow(card.pid);
        return json(res, 200, ok
          ? { ok: true, msg: '已把它所在的终端窗口切到最前面。如果那个窗口有好几个标签页，再点一下对应的标签。' }
          : { ok: false, msg: '这个会话开在你自己打开的终端里，没能自动切过去。请在任务栏找到那个终端窗口。' });
      }
      return json(res, 200, { ok: false, msg: '这个会话已经不在运行了' });
    }
    send(res, 404, 'text/plain; charset=utf-8', 'not found');
  } catch (e) {
    json(res, 500, { ok: false, msg: '读取失败：' + (e && e.message ? e.message.slice(0, 200) : '未知错误') });
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    // 已经在运行了：只打开窗口
    if (OPEN_WINDOW) openAppWindow();
    setTimeout(() => process.exit(0), 500);
  } else {
    console.error(e);
    process.exit(1);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`agent 工作台已启动：http://${HOST}:${PORT}/`);
  if (OPEN_WINDOW) openAppWindow();
  setInterval(() => {
    if (Date.now() - lastSeen > IDLE_EXIT_MS) process.exit(0);
  }, 60 * 1000).unref();
});
