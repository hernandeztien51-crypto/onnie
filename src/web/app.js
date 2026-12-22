'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const native = window.OnnieApp; // only inside the Android app
const enter = () => { if (location.hash.length <= 8) return false; sessionStorage.t = location.hash.slice(1); history.replaceState(null, '', '/'); return true; };
enter(); addEventListener('hashchange', () => { if (enter()) location.reload(); });
if (native && native.dark) document.documentElement.className = native.dark() ? 'dark' : 'light'; // Android's own setting does not always reach this page
const auth = () => ({ authorization: `Bearer ${sessionStorage.t || ''}` });
async function api(name, body, get) {
  const q = get && body ? `?${new URLSearchParams(body)}` : '';
  const r = await fetch(`/api/${name}${q}`, get ? { headers: auth() } : { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).catch(() => { throw new Error('Onnie is not running.'); });
  const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Something went wrong.'); return j;
}
const rich = (text) => { const d = el('div', 'text'); text.split(/(`[^`\n]+`)/).forEach((x) => d.append(x.length > 2 && x[0] === '`' && x.endsWith('`') ? el('code', '', x.slice(1, -1)) : x)); return d; };
let S = null, project = localStorage.project || '', run = null, opts = JSON.parse(localStorage.opts || '{}');
const log = $('log'), atEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 120, down = () => { log.scrollTop = log.scrollHeight; };

// ---- sheets
function sheet(title, build, full) {
  const s = $('sheet'); s.textContent = ''; s.className = full ? 'full' : ''; const top = el('div', 'top'), x = el('button', 'icon'); x.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>'; x.setAttribute('aria-label', 'Close'); x.onclick = close;
  top.append(el('h2', '', title), x); s.append(top); build(s); if (s.hidden) history.pushState({ sheet: 1 }, ''); s.hidden = false; $('shade').hidden = false; s.scrollTop = 0; x.focus({ preventScroll: true });
}
function hide() { $('sheet').hidden = true; $('shade').hidden = true; }
function close() { if (!$('sheet').hidden) history.back(); }
addEventListener('popstate', hide); $('shade').onclick = close; addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
const button = (text, cls, fn) => { const b = el('button', `btn ${cls || ''}`, text); b.type = 'button'; b.onclick = async () => { b.disabled = true; try { await fn(b); } catch (e) { fail(b, e); } b.disabled = false; }; return b; };
function fail(near, e) { const box = near.closest('.row') || near; let m = box.nextElementSibling; if (!m || !m.classList.contains('err')) { m = el('p', 'err'); box.after(m); } m.textContent = e.message; }
const field = (box, label, props) => { const l = el('label', '', label), i = document.createElement('input'); Object.assign(i, props); i.id = `f${label.replace(/\W/g, '')}`; l.htmlFor = i.id; box.append(l, i); return i; };
function list(box, items) { const l = el('div', 'list'); for (const [text, note, fn, on, ok] of items) { const b = el('button', on ? 'on' : ''); b.append(el('span', '', text)); if (note) b.append(el('small', ok ? 'ok' : '', note)); b.onclick = () => Promise.resolve(fn(b)).catch((e) => fail(b, e)); l.append(b); } box.append(l); return l; }

// ---- state
async function load(fresh) {
  S = await api('state', fresh ? { fresh: 1 } : {}, true);
  if (!S.projects.includes(project)) project = S.projects[0] || '';
  $('projectName').textContent = project || 'Projects'; $('model').textContent = S.models.length ? S.models.join(' → ') : 'Choose a model';
  $('tools').hidden = !project;
}
function pick(name) { project = name; localStorage.project = name; run = null; log.textContent = ''; buttons(); load().then(resume).catch(broken); }
async function resume() { // replays this session's chat, so nothing is lost when Android closes the window
  const mine = project, old = S.runs.filter((x) => x.project === project); if (!old.length) { if (!log.childElementCount) welcome(); return; }
  for (const r of old) { if (project !== mine) return; await follow(r.id, r.task); }
}
function welcome() {
  const e = el('div', 'empty'); log.append(e);
  if (!S.models.length) { e.append(el('h1', '', 'Connect a model to start'), el('p', '', S.embedded ? 'Paste an API key from any provider. OpenRouter has free models, so you can start without paying.' : 'Use a subscription you already have, or paste an API key.'), button('Choose a model', 'main', settings)); return; }
  if (!project) { e.append(el('h1', '', 'Start a project'), el('p', '', 'Make an empty one and describe what you want, or download code from GitHub.'), button('New project', 'main', newProject)); return; }
  e.append(el('h1', '', 'What should change?'), el('p', '', 'Describe a fix or something to build. Onnie edits the files, runs the project’s tests if it has any, and you can undo every step.'));
}
const broken = (e) => { log.textContent = ''; const b = el('div', 'empty'); b.append(el('h1', '', 'Not connected'), el('p', '', e.message), button('Try again', 'main', () => location.reload())); if (native) b.append(button('Use Onnie in this app', '', () => native.useBuiltin())); log.append(b); };

// ---- running tasks
function buttons() { const g = $('go'); g.className = run ? 'stop' : ''; g.setAttribute('aria-label', run ? 'Stop' : 'Send'); g.innerHTML = run ? '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg>'; }
async function start(task) {
  if (!S.models.length) return settings(); if (!project) return newProject();
  const { id } = await api('task', { project, task, auto: !!opts.auto, careful: !!opts.careful, effort: opts.effort || undefined });
  $('task').value = ''; grow(); const e = log.querySelector('.empty'); if (e) e.remove(); follow(id, task);
}
const WORD = { passed: ['Checks passed', ''], unchecked: ['Done, not tested', 'mid'], answered: ['Answered', 'mid'], failed: ['Checks still fail', 'bad'], error: ['Stopped by an error', 'bad'], cancelled: ['Stopped', 'mid'] };
const num = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
async function follow(id, task) {
  run = id; buttons(); const mine = project; let next = 0, steps, live = el('div', 'live', 'Working');
  if (task) log.append(el('div', 'you', task)); const t0 = Date.now(), tick = setInterval(() => { live.textContent = `Working, ${Math.round((Date.now() - t0) / 1000)}s`; }, 1000);
  log.append(live); down(); const put = (n) => { const stick = atEnd(); live.before(n); if (stick) down(); return n; };
  const on = (e) => {
    next = e.n + 1;
    if (e.type === 'step' || e.type === 'note') { if (!steps) steps = put(el('div', 'steps')); const s = atEnd(); if (e.type === 'note') steps.append(el('div', 'note', e.text)); else { const r = el('div', 'step'); r.append(el('b', '', e.name), el('span', '', e.detail)); r.title = e.detail; steps.append(r); } if (s) down(); return; }
    steps = null;
    if (e.type === 'say') put(rich(e.text));
    if (e.type === 'ask') {
      const b = el('div', 'ask'); b.id = `ask${e.id}`; b.append(el('p', '', e.kind === 'check' ? 'Run this project’s checks?' : e.kind === 'selftest' ? 'Run the tests the model wrote?' : 'Run this command?'), el('pre', '', e.detail)); const row = el('div', 'row');
      const a = (answer) => () => api('answer', { run: id, id: e.id, answer }); row.append(button('Run', 'main', a('yes')), button('Always here', '', a('always')), button('Skip', '', a('no'))); b.append(row); put(b); down(); if (native && document.hidden) native.notify('Onnie needs an answer', e.detail.slice(0, 120));
    }
    if (e.type === 'answered') { const b = $(`ask${e.id}`); if (b) b.remove(); }
    if (e.type === 'done') finish(e.result);
  };
  const finish = (r) => {
    clearInterval(tick); live.remove(); if (run === id) { run = null; buttons(); } for (const a of log.querySelectorAll('.ask')) a.remove();
    if (r.text) log.append(rich(r.text)); const [w, c] = WORD[r.status] || WORD.error, p = el('div', 'result'); p.append(el('strong', c, w));
    if (r.usage) p.append(` · ${(r.ms / 1000).toFixed(1)}s · ${num(r.usage.input)} in, ${num(r.usage.output)} out`); log.append(p); if (r.error) log.append(el('div', 'text err', r.error));
    if (r.testsChanged && r.testsChanged.length) log.append(el('div', 'note', `Existing tests were changed. Please review: ${r.testsChanged.join(', ')}`));
    if (r.changed && r.changed.length) { const c2 = el('div', 'changed'); for (const f of r.changed.slice(0, 8)) { const b = el('button', '', f); b.onclick = () => openFile(f); c2.append(b); } const u = el('button', '', 'Undo'); u.onclick = () => undo(u); c2.append(u); log.append(c2); }
    down(); if (native && document.hidden) native.notify(`Onnie: ${w}`, (r.text || r.error || '').slice(0, 120));
  };
  for (let miss = 0; ;) { // reconnects from the last event seen, so a sleeping phone loses nothing
    if (project !== mine) { clearInterval(tick); return; }
    try {
      const r = await fetch(`/api/events?run=${id}&from=${next}`, { headers: auth() }); if (r.status === 404) { finish({ status: 'error', error: 'Onnie was restarted while this was running.' }); return; }
      const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '', end = false;
      for (;;) { const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); const l = buf.split('\n'); buf = l.pop(); for (const x of l) if (x && project === mine) { const e = JSON.parse(x); if (e.n >= next) on(e); if (e.type === 'done') end = true; } }
      if (end) return; miss = 0;
    } catch (e) { if (++miss > 20) { finish({ status: 'error', error: 'Lost the connection to Onnie.' }); return; } }
    await new Promise((r) => setTimeout(r, 700));
  }
}
async function undo(b) { try { const r = await api('undo', { project }); b.disabled = true; b.textContent = r.files ? 'Undone' : 'Nothing to undo'; } catch (e) { b.textContent = e.message; } }

// ---- screens
function projects() { sheet('Projects', (s) => { list(s, S.projects.map((p) => [p, '', () => { close(); pick(p); }, p === project])); if (!S.single) { const r = el('div', 'row'); r.append(button('New project', 'main', newProject)); s.append(el('br'), r); } }); }
function newProject() {
  sheet('New project', (s) => {
    const n = field(s, 'Name', { placeholder: 'my-game', autocapitalize: 'off', autocomplete: 'off' }), c = field(s, 'Copy from GitHub (optional)', { placeholder: 'https://github.com/owner/repo', type: 'url' }); s.append(el('br'), el('br'));
    const row = el('div', 'row'); row.append(button('Create', 'main', async (b) => { b.textContent = c.value ? 'Downloading' : 'Creating'; try { const r = await api('create', { name: n.value, clone: c.value.trim() }); close(); pick(r.name); } finally { b.textContent = 'Create'; } })); s.append(row);
  });
}
async function settings() {
  await load(true);
  sheet('Model', (s) => {
    if (S.clis.length) { s.append(el('h3', '', 'Your subscriptions'), el('p', '', 'These run through the maker’s own program, signed in as you.')); const W = { ready: 'Ready', unknown: 'Installed', 'signed-out': 'Signed out', missing: 'Not installed' };
      list(s, S.clis.map((c) => [c.label, S.models[0] && S.models[0].split('/')[0] === c.id ? 'In use' : W[c.state], async (b) => { if (c.state === 'missing') throw new Error(`Run this in the terminal: ${c.setup}`); if (c.state === 'signed-out') throw new Error(`Sign in from the terminal first: ${c.login}`); await use([c.id]); }, false, c.state === 'ready'])); }
    s.append(el('h3', '', 'API keys')); list(s, S.providers.map((p) => [p.id, p.local && !p.custom ? 'On this device' : p.ready ? 'Ready' : 'Add key', () => provider(p), false, p.ready && !p.local]));
    s.append(el('h3', '', 'How it works'));
    const c = (text, key) => { const l = el('label', 'check'), i = document.createElement('input'); i.type = 'checkbox'; i.checked = !!opts[key]; i.onchange = () => { opts[key] = i.checked; localStorage.opts = JSON.stringify(opts); }; l.append(i, el('span', '', text)); s.append(l); };
    c('Run commands without asking', 'auto'); c('Careful mode: a second pass writes tests first. Slower', 'careful');
    if (native) { s.append(el('h3', '', 'Use your subscriptions on this phone'), el('p', '', 'Claude, ChatGPT and Copilot plans need Termux. Install Onnie there, run “onnie app”, then paste the link it prints.')); const u = field(s, 'Link from Termux', { placeholder: 'http://127.0.0.1:8777/#…', type: 'url', autocapitalize: 'off' }); s.append(el('br'), el('br')); const r = el('div', 'row'); r.append(button('Connect', 'main', () => { if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/#.{8,}$/.test(u.value.trim())) throw new Error('Paste the whole link, starting with http://127.0.0.1'); native.connect(u.value.trim()); })); if (native.isRemote()) r.append(button('Use the built-in one', '', () => native.useBuiltin())); s.append(r); }
    s.append(el('h3', '', 'Your own server')); const n = field(s, 'Short name', { placeholder: 'home', autocapitalize: 'off' }), u = field(s, 'Address (OpenAI-compatible)', { placeholder: 'http://192.168.1.5:8000/v1', type: 'url' }); s.append(el('br'), el('br')); const r = el('div', 'row'); r.append(button('Add server', '', async () => { await api('config', { provider: n.value.trim(), baseURL: u.value.trim() }); await load(); provider(S.providers.find((p) => p.id === n.value.trim())); })); s.append(r);
    s.append(el('p', '', `\u00a0`), el('p', '', `Onnie ${S.version}`));
  });
}
async function use(models) { await api('config', { models }); close(); await load(); log.querySelector('.empty') && (log.textContent = '', welcome()); }
const KEYS = { openrouter: 'https://openrouter.ai/settings/keys', anthropic: 'https://platform.claude.com/settings/keys', openai: 'https://platform.openai.com/api-keys', google: 'https://aistudio.google.com/apikey', groq: 'https://console.groq.com/keys', cerebras: 'https://cloud.cerebras.ai', deepseek: 'https://platform.deepseek.com/api_keys', mistral: 'https://console.mistral.ai/api-keys', xai: 'https://console.x.ai', together: 'https://api.together.ai/settings/api-keys', venice: 'https://venice.ai/settings/api', chutes: 'https://chutes.ai/app/api', zen: 'https://opencode.ai/auth' };
function provider(p) {
  sheet(p.id, (s) => {
    if (!p.local) { const k = field(s, p.ready ? 'Replace the key' : 'API key', { type: 'password', autocomplete: 'off', placeholder: p.ready ? 'A key is saved' : 'Paste it here' }); s.append(el('p', '', 'Stored only on this device.')); const r = el('div', 'row'); r.append(button('Save key', 'main', async () => { if (!k.value.trim()) throw new Error('Paste a key first.'); await api('config', { provider: p.id, key: k.value }); await load(); provider(S.providers.find((x) => x.id === p.id)); }));
      if (KEYS[p.id]) { const a = el('a', 'btn', 'Get a key'); a.href = KEYS[p.id]; a.target = '_blank'; a.rel = 'noopener'; r.append(a); } if (p.ready) r.append(button('Remove', 'warn', async () => { await api('config', { provider: p.id, key: '' }); await load(); settings(); })); s.append(r); }
    if (p.ready) { const f = field(s, 'Model', { placeholder: 'Search or type a model name', autocapitalize: 'off' }), box = el('div'); s.append(box); const l = el('p', '', 'Loading the list'); box.append(l); let all = [];
      const draw = () => { box.textContent = ''; const q = f.value.trim().toLowerCase(), hit = all.filter((m) => m.id.toLowerCase().includes(q)).sort((a, b) => b.free - a.free).slice(0, 60); if (q && !all.some((m) => m.id === f.value.trim())) list(box, [[`Use “${f.value.trim()}”`, '', () => use([`${p.id}/${f.value.trim()}`])]]); list(box, hit.map((m) => [m.id, m.free ? 'Free' : '', () => use([`${p.id}/${m.id}`]), S.models[0] === `${p.id}/${m.id}`, true])); };
      f.oninput = draw; api('models', { provider: p.id }, true).then((r) => { all = r.models; draw(); }, (e) => { l.textContent = e.message; l.className = 'err'; }); }
  });
}
async function changes() {
  const d = await api('diff', { project }, true);
  sheet('Changes since the last task began', (s) => {
    if (!d.files.length) { s.append(el('p', '', 'Nothing has changed.')); return; } const box = el('div', 'diff'); for (const l of d.diff.split('\n').slice(0, 4000)) { if (/^(index |--- |\+\+\+ |new file|deleted file)/.test(l)) continue; const f = l.match(/^diff --git a\/.* b\/(.*)$/); box.append(f ? el('div', 'f', f[1]) : el('div', l[0] === '+' ? 'a' : l[0] === '-' ? 'd' : l[0] === '@' ? 'h' : '', l || ' ')); } s.append(box, el('br')); const r = el('div', 'row'); r.append(button('Undo all of this', 'warn', async () => { await api('undo', { project }); close(); })); s.append(r);
  }, true);
}
async function files() { const { files: f } = await api('files', { project }, true); sheet('Files', (s) => { if (!f.length) { s.append(el('p', '', 'This project is empty.')); return; } const r = el('div', 'row'); r.append(button('Save as zip', '', saveZip)); s.append(r); list(s, f.map((p) => [p, '', () => openFile(p)])); }, true); }
async function saveZip() {
  if (native && native.saveZip) return native.saveZip(project); const r = await fetch(`/api/zip?project=${encodeURIComponent(project)}`, { headers: auth() }); if (!r.ok) throw new Error((await r.json()).error); const a = el('a'); a.href = URL.createObjectURL(await r.blob()); a.download = `${project}.zip`; a.click();
}
async function openFile(p) {
  const { text } = await api('file', { project, path: p }, true);
  sheet(p, (s) => { const t = el('textarea'); t.id = 'edit'; t.value = text; t.spellcheck = false; t.setAttribute('autocapitalize', 'off'); s.append(t); const r = el('div', 'row'); r.append(button('Save', 'main', async (b) => { await api('save', { project, path: p, text: t.value }); b.textContent = 'Saved'; })); if (/\.html?$/.test(p)) r.append(button('Open page', '', () => page(p))); s.append(r); }, true);
}
function page(p) { const u = `${S.preview}/${encodeURIComponent(project)}/${p.split('/').map(encodeURIComponent).join('/')}`; if (native) native.open(u); else window.open(u, '_blank', 'noopener'); }
async function openPage() { const { files: f } = await api('files', { project }, true), h = f.filter((x) => /\.html?$/.test(x)); if (!h.length) return sheet('Open page', (s) => s.append(el('p', '', 'This project has no HTML page yet.'))); const main = h.find((x) => x === 'index.html') || (h.length === 1 && h[0]); if (main) page(main); else sheet('Open page', (s) => list(s, h.map((x) => [x, '', () => page(x)]))); }

const grow = () => { const t = $('task'); t.style.height = 'auto'; t.style.height = `${t.scrollHeight}px`; };
const oops = (e) => sheet('That did not work', (s) => s.append(el('p', 'err', e.message)));
$('task').oninput = grow; $('task').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && matchMedia('(pointer:fine)').matches) { e.preventDefault(); $('form').requestSubmit(); } };
$('form').onsubmit = (e) => { e.preventDefault(); if (run) { api('stop', { run }).catch(oops); return; } const t = $('task').value.trim(); if (t) start(t).catch(oops); };
$('project').onclick = projects; for (const [id, fn] of [['menu', settings], ['model', settings], ['changes', changes], ['files', files], ['open', openPage]]) $(id).onclick = () => Promise.resolve(fn()).catch(oops);
$('new').onclick = () => api('fresh', { project }).then(() => { log.textContent = ''; welcome(); }, oops);
buttons(); load().then(resume).catch(broken);
