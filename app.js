/* 個人記帳本（GitHub Pages + Firebase 版）
   資料存在自己的 Firebase 專案（Firestore），路徑都在 users/<登入者 uid>/ 底下：
     book/config      { cats:[{id,name,meal?,hidden?}], cards:[{id,name,hidden?}] }
     months/YYYY-MM   { y, m, e:{ <id>:{ d:日, c:類別id, a:金額, n?:備註, t?:建立時間, x?:1 已刪除 } } }
     years/YYYY       { y, rebates:{ <卡id>:{ "<月>":金額 } }, loans:{ <id>:{m,item,a,o,x?} }, specials:{ <id>:{name,a,k:'out'|'in'|'memo',o,x?} } }
   寫入一律用合併寫入，所以手機和電腦各寫各的那一筆不會互相蓋掉；刪除是標記 x:1。
   store.js 負責登入與 Firestore，這個檔案只透過 window.backend 拿到資料庫物件。 */
(() => {
'use strict';

/* ---------- 小工具 ---------- */
const $ = id => document.getElementById(id);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(3)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const WD = ['日', '一', '二', '三', '四', '五', '六'];
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const todayStr = () => ymd(new Date());
const daysIn = (y, m) => new Date(y, m, 0).getDate();
const isYmd = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(parseYmd(s));
const num = v => (typeof v === 'number' && isFinite(v)) ? v : 0;
const r2 = n => Math.round(n * 100) / 100;
const fmt = n => r2(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const money = n => (n < 0 ? '-$' : '$') + fmt(Math.abs(n));
const sum = list => r2(list.reduce((s, e) => s + num(e.a), 0));
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 金額可以打算式：40+50、1199-500、85*2 */
function calc(str) {
  const s = String(str || '').replace(/[\s,，$]/g, '').replace(/＋/g, '+').replace(/－/g, '-').replace(/[×xX＊]/g, '*').replace(/÷/g, '/').replace(/[+\-*/]+$/, '');
  if (!s || !/^[+-]?\d+(?:\.\d+)?(?:[+\-*/]\d+(?:\.\d+)?)*$/.test(s)) return NaN;
  const nums = s.match(/\d+(?:\.\d+)?/g).map(Number);
  const ops = s.replace(/\d+(?:\.\d+)?/g, '#');
  let p = 0, i = 0, sign = 1;
  if (ops[0] === '+' || ops[0] === '-') { sign = ops[0] === '-' ? -1 : 1; p = 1; }
  let cur = sign * nums[i++]; p++;
  const terms = [];
  while (p < ops.length) {
    const op = ops[p], n = nums[i++]; p += 2;
    if (op === '*') cur *= n; else if (op === '/') cur /= n; else { terms.push(cur); cur = op === '-' ? -n : n; }
  }
  terms.push(cur);
  const r = terms.reduce((a, b) => a + b, 0);
  return Number.isFinite(r) ? r2(r) : NaN;
}

/* ---------- 狀態 ---------- */
const DEFAULT_CATS = [
  { id: 'c01', name: '早餐', meal: true }, { id: 'c02', name: '中餐', meal: true }, { id: 'c03', name: '晚餐', meal: true },
  { id: 'c04', name: '交通費' }, { id: 'c05', name: '飲料或零食' }, { id: 'c06', name: '電影' }, { id: 'c07', name: '剪頭髮' },
  { id: 'c08', name: '茶店' }, { id: 'c09', name: '手機費' }, { id: 'c10', name: '水電+瓦斯費' }, { id: 'c11', name: '購物' },
  { id: 'c12', name: '看醫生' }, { id: 'c13', name: '網路費' }, { id: 'c14', name: '遊戲' }, { id: 'c15', name: '其他' },
];
const VIEWS = ['add', 'month', 'year', 'fixed', 'cards', 'manage'];
const now0 = new Date();
const S = { view: 'add', date: ymd(now0), ym: ymd(now0).slice(0, 7), year: now0.getFullYear(), mmode: 'list', cmode: 'rebate', cat: '', sel: null };
const D = { months: {}, years: {}, config: null, got: { m: false, y: false, c: false }, fresh: { m: false, y: false, c: false } };
let db = null, dl = null, dbTried = false, dead = false, slow = false, pending = 0, minYear = 0, unsubM = null, loadTimer = 0;
const known = {};
let memo = new Map();

/* ---------- 資料讀取 ---------- */
const cats = () => (D.config && Array.isArray(D.config.cats) && D.config.cats.length) ? D.config.cats : DEFAULT_CATS;
const cards = () => (D.config && Array.isArray(D.config.cards)) ? D.config.cards : [];
const fixedItems = () => (D.config && Array.isArray(D.config.fixed)) ? D.config.fixed : [{ id: 'f1', name: '房租' }];
const listOf = kind => kind === 'cats' ? cats() : (kind === 'cards' ? cards() : fixedItems());
const catName = id => { const c = cats().find(c => c.id === id); return c ? c.name : '（已移除的類別）'; };
const mealSet = () => new Set(cats().filter(c => c.meal).map(c => c.id));
function entriesOf(ym) {
  if (memo.has(ym)) return memo.get(ym);
  const doc = D.months[ym], out = [];
  if (doc && doc.e && typeof doc.e === 'object') for (const id in doc.e) {
    const e = doc.e[id];
    if (!e || e.x || typeof e.a !== 'number' || !isFinite(e.a)) continue;
    out.push({ id, ym, d: num(e.d), c: String(e.c || ''), a: e.a, n: typeof e.n === 'string' ? e.n : '', t: num(e.t) });
  }
  const order = new Map(cats().map((c, i) => [c.id, i]));
  out.sort((a, b) => a.d - b.d || (order.get(a.c) ?? 99) - (order.get(b.c) ?? 99) || a.t - b.t || (a.id < b.id ? -1 : 1));
  memo.set(ym, out);
  return out;
}
const ymOf = (y, m) => `${y}-${pad(m)}`;
const monthTotal = ym => sum(entriesOf(ym));
const yearDoc = y => D.years[String(y)] || {};
function live(map) {
  const out = [];
  if (map && typeof map === 'object') for (const id in map) { const v = map[id]; if (v && !v.x) out.push({ id, ...v }); }
  return out.sort((a, b) => num(a.o) - num(b.o));
}
const gridTotal = (y, field) => { let t = 0; const r = yearDoc(y)[field] || {}; for (const k in r) for (const m in (r[k] || {})) t += num(r[k][m]); return r2(t); };
const rebateTotal = y => gridTotal(y, 'rebates');
const fixedTotal = y => gridTotal(y, 'fixed');
// 信用貸款：每月還款只有「其中利息」算支出；開辦費、匯費這類費用全額算支出
const loanKind = l => (l.k === 'pay' || l.k === 'fee') ? l.k : (String(l.item || '') === '貸款' ? 'pay' : 'fee');
function loanStats(y) {
  const ls = live(yearDoc(y).loans);
  let paid = 0, interest = 0, fees = 0;
  ls.forEach(l => { paid += num(l.a); if (loanKind(l) === 'fee') fees += num(l.a); else interest += num(l.i); });
  return { ls, paid: r2(paid), interest: r2(interest), fees: r2(fees), cost: r2(interest + fees) };
}

/* ---------- 寫入 ---------- */
// Firestore 會先寫進本機快取再上傳，所以這裡不等伺服器回應：畫面立刻更新，離線時連上後自動補傳。
function write(path, patch) {
  if (!db) return Promise.reject({ code: 'not_granted' });
  pending++; updateStatus();
  db.doc(path).update(patch).then(
    () => { pending--; updateStatus(); },
    e => { pending--; updateStatus(); toastErr(e); });
  return Promise.resolve();
}
const saveEntry = (ym, id, e) => write('months/' + ym, { y: Number(ym.slice(0, 4)), m: Number(ym.slice(5, 7)), e: { [id]: e } });
const writeYear = (y, patch) => write('years/' + y, { y: Number(y), ...patch });
function writeConfig(patch) {
  if (!D.fresh.c) return Promise.reject({ code: 'stale' });
  return write('book/config', { cats: cats(), cards: cards(), fixed: fixedItems(), ...patch });
}
function errText(e) {
  const c = e && e.code;
  if (c === 'stale') return '資料還沒同步完成，請稍等幾秒再試。';
  if (c === 'quota_exceeded') return '資料庫空間滿了，沒有存到。';
  if (c === 'not_granted') return '還沒登入，沒有存到。';
  if (c === 'denied') return '沒有存到：目前登入的帳號沒有權限。';
  return '沒有存到，請檢查網路後再試一次。';
}

/* ---------- 提示 ---------- */
let toastTimer = 0;
function toast(text, actionLabel, action, ms) {
  $('toast-t').textContent = text;
  const b = $('toast-a');
  b.hidden = !actionLabel;
  b.textContent = actionLabel || '';
  b.onclick = () => { $('toast').hidden = true; if (action) action(); };
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, ms || (actionLabel ? 7000 : 3500));
}
const toastErr = e => toast(errText(e));

function updateStatus() {
  const allFresh = D.fresh.m && D.fresh.y && D.fresh.c;
  let s, t;
  if (!dbTried) { s = 'load'; t = '連線中…'; }
  else if (!db || dead) { s = 'off'; t = '未連線'; }
  else if (pending > 0) { s = 'load'; t = navigator.onLine === false ? '離線，連上後上傳' : '儲存中…'; }
  else if (allFresh) { s = 'ok'; t = '已同步'; }
  else if (slow) { s = 'stale'; t = '可能不是最新'; }
  else { s = 'load'; t = '讀取中…'; }
  const el = $('sync'); el.dataset.s = s; if (el.textContent !== t) el.textContent = t;
  const n = $('notice');
  let msg = '';
  if (dbTried && (!db || dead)) msg = '讀不到資料。請到「設定」確認登入的是你自己的 Google 帳號，或檢查網路後重新整理。';
  else if (slow && !allFresh) msg = '還沒收到最新資料，畫面上可能是上次的內容；連上後會自動更新。';
  n.hidden = !msg; if (n.textContent !== msg) n.textContent = msg;
}

/* ---------- 訂閱 ---------- */
let raf = 0;
function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }
function onData() {
  if (D.fresh.m && D.fresh.y && D.fresh.c) { clearTimeout(loadTimer); slow = false; }
  schedule();
}
function onErr() { dead = true; clearTimeout(loadTimer); schedule(); }
const isFresh = snap => !(snap.metadata && snap.metadata.fromCache);
function needMin() { return Math.min(S.year, Number(S.date.slice(0, 4)), Number(S.ym.slice(0, 4))) - 1; }
function subMonths() {
  if (unsubM) unsubM();
  const from = minYear;
  D.got.m = false; D.fresh.m = false;
  unsubM = db.collection('months').where('y', '>=', from).onSnapshot(q => {
    if (from !== minYear) return;
    const o = {};
    q.docs.forEach(d => { o[d.id] = d.data() || {}; known['months/' + d.id] = true; });
    D.months = o; D.got.m = true; D.fresh.m = isFresh(q); onData();
  }, onErr);
}
function ensureYears() {
  if (!db || dead) return;
  const need = needMin();
  if (need < minYear) { minYear = need; subMonths(); }
}
function subscribe() {
  db.doc('book/config').onSnapshot(s => {
    D.config = s.exists ? (s.data() || null) : null;
    if (D.config && typeof D.config.theme === 'string' && D.config.theme !== curPalette() && PALETTES.some(p => p.id === D.config.theme)) applyPalette(D.config.theme);
    if (s.exists) known['book/config'] = true;
    D.got.c = true; D.fresh.c = isFresh(s); onData();
  }, onErr);
  db.collection('years').onSnapshot(q => {
    const o = {};
    q.docs.forEach(d => { o[d.id] = d.data() || {}; known['years/' + d.id] = true; });
    D.years = o; D.got.y = true; D.fresh.y = isFresh(q); onData();
  }, onErr);
  minYear = needMin();
  subMonths();
}

/* ---------- 畫面：共用 ---------- */
function tile(k, v, s, main) {
  return h('div', { class: 'tile' + (main ? ' main' : '') }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v), s ? h('div', { class: 's' }, s) : null);
}
function go(view) { if (location.hash !== '#' + view) location.hash = '#' + view; else { S.view = view; schedule(); } }
function render() {
  memo = new Map();
  ensureYears();
  for (const v of VIEWS) $('v-' + v).hidden = v !== S.view;
  const navView = S.view === 'add' ? 'month' : S.view; // 快速記帳和表格是同一個「記帳」分頁的兩種方式
  document.querySelectorAll('.tabs a').forEach(a => { if (a.dataset.v === navView) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  const curMode = S.view === 'add' ? 'quick' : S.mmode;
  document.querySelectorAll('.seg.modes button').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === curMode ? 'true' : 'false'));
  updateStatus();
  ({ add: renderAdd, month: renderMonth, year: renderYear, fixed: renderFixed, cards: renderCards, manage: renderManage })[S.view]();
}
// 清單的一列：文字可以選取複製；點一下（沒有選取文字時）才打開修改
function row(cls, onOpen, ...kids) {
  return h('div', { class: 'row' + (cls ? ' ' + cls : ''), role: 'button', tabindex: '0',
    onclick: () => { const sel = window.getSelection ? String(window.getSelection()) : ''; if (!sel) onOpen(); },
    onkeydown: ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onOpen(); } } }, ...kids);
}
const loadingRow = () => h('li', { class: 'empty' }, (dbTried && (!db || dead)) ? '沒有連上資料庫。' : '讀取中…');

/* ---------- 畫面：記帳 ---------- */
let chipSig = null;
function syncChips() {
  const list = cats().filter(c => !c.hidden);
  const sig = list.map(c => c.id + ':' + c.name).join('|');
  const box = $('f-cats');
  if (sig !== chipSig) {
    chipSig = sig;
    box.replaceChildren(...list.map(c => h('button', { type: 'button', class: 'chip', 'data-id': c.id, 'aria-pressed': 'false' }, c.name)));
  }
  box.querySelectorAll('.chip').forEach(b => b.setAttribute('aria-pressed', b.dataset.id === S.cat ? 'true' : 'false'));
}
function quickAmounts(cat) {
  const all = [];
  for (const ym of Object.keys(D.months).sort().reverse()) {
    const es = entriesOf(ym);
    for (let i = es.length - 1; i >= 0; i--) if (es[i].c === cat && es[i].a > 0) all.push(es[i].a);
    if (all.length >= 90) break;
  }
  const cnt = new Map();
  all.forEach(a => cnt.set(a, (cnt.get(a) || 0) + 1));
  return [...cnt.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 5).map(x => x[0]);
}
let quickSig = null;
function renderQuick() {
  const box = $('f-quick');
  const qs = S.cat ? quickAmounts(S.cat) : [];
  const sig = S.cat + '|' + qs.join(',');
  if (sig === quickSig) return;
  quickSig = sig;
  if (!S.cat) return box.replaceChildren(h('span', { class: 'hint' }, '選了類別後，這裡會列出你在這個類別常花的金額。'));
  if (!qs.length) return box.replaceChildren(h('span', { class: 'hint' }, '這個類別還沒有紀錄。'));
  box.replaceChildren(h('span', { class: 'hint' }, '常用金額'), ...qs.map(a => h('button', { type: 'button', 'data-a': String(a) }, fmt(a))));
}
function renderAdd() {
  const d = parseYmd(S.date), ym = S.date.slice(0, 7);
  if ($('f-date').value !== S.date && document.activeElement !== $('f-date')) $('f-date').value = S.date;
  const wd = $('d-wd');
  wd.textContent = '週' + WD[d.getDay()];
  wd.classList.toggle('hol', d.getDay() === 0 || d.getDay() === 6);
  $('d-today').hidden = S.date === todayStr();
  syncChips(); renderQuick();
  const es = entriesOf(ym), day = es.filter(e => e.d === d.getDate());
  $('s-month-l').textContent = `${d.getMonth() + 1} 月累計`;
  const list = $('day-list');
  if (!D.got.m) {
    $('s-day').textContent = '–'; $('s-month').textContent = '–';
    return list.replaceChildren(loadingRow());
  }
  $('s-day').textContent = money(sum(day));
  $('s-month').textContent = money(sum(es));
  if (!day.length) return list.replaceChildren(h('li', { class: 'empty' }, '這一天還沒有紀錄。'));
  list.replaceChildren(...day.map(e => h('li', null,
    row('', () => openEntry(e),
      h('span', { class: 't' }, catName(e.c)), h('span', { class: 'n' }, e.n), h('span', { class: 'a' }, money(e.a))))));
}

/* ---------- 畫面：月報 ---------- */
function renderMonth() {
  const y = Number(S.ym.slice(0, 4)), m = Number(S.ym.slice(5, 7));
  $('m-label').textContent = `${y} 年 ${m} 月`;
  const nowYm = todayStr().slice(0, 7);
  $('m-now').hidden = S.ym === nowYm;
  $('m-modehint').textContent = S.mmode === 'table' ? '點格子直接輸入' : '點某一天可以看明細、修改';
  if (!D.got.m) {
    $('m-tiles').replaceChildren(tile('當月總結', '–'));
    $('m-bars').replaceChildren(); $('m-catnote').textContent = '';
    $('m-body').dataset.sig = '';
    return $('m-body').replaceChildren(h('div', { class: 'empty' }, loadingRow().textContent));
  }
  const es = entriesOf(S.ym), total = sum(es), meals = mealSet();
  const mealTotal = sum(es.filter(e => meals.has(e.c)));
  const dim = daysIn(y, m);
  const lastDay = S.ym === nowYm ? new Date().getDate() : (S.ym < nowYm ? dim : 0);
  const pm = m === 1 ? ymOf(y - 1, 12) : ymOf(y, m - 1);
  const prev = monthTotal(pm), diff = r2(total - prev);
  const diffEl = prev > 0
    ? h('span', { class: diff > 0 ? 'up' : 'down' }, (diff > 0 ? '+' : '') + fmt(diff))
    : '–';
  $('m-tiles').replaceChildren(
    tile('當月總結', money(total), `${es.length} 筆`, true),
    tile('三餐合計', money(mealTotal), total > 0 ? `佔 ${Math.round(mealTotal / total * 100)}%` : ''),
    tile('平均每天', lastDay ? money(Math.round(total / lastDay)) : '–', lastDay ? `以 ${lastDay} 天計` : ''),
    tile('和上個月比', diffEl, prev > 0 ? `上月 ${money(prev)}` : '上月沒有紀錄'));

  // 單項總結
  const by = new Map();
  es.forEach(e => { const o = by.get(e.c) || { a: 0, n: 0 }; o.a += e.a; o.n++; by.set(e.c, o); });
  const rows = [...by.entries()].map(([c, o]) => ({ c, a: r2(o.a), n: o.n })).sort((a, b) => b.a - a.a);
  const max = Math.max(1, ...rows.map(r => r.a));
  $('m-catnote').textContent = rows.length ? `${rows.length} 個類別有支出` : '';
  $('m-bars').replaceChildren(...(rows.length ? rows.map(r => h('li', null,
    h('span', null, catName(r.c)),
    h('span', { class: 'track' }, h('span', { class: 'fill', style: `display:block;width:${Math.max(0, r.a) / max * 100}%` })),
    h('span', { class: 'a' }, fmt(r.a)),
    h('span', { class: 'p' }, total > 0 ? Math.round(r.a / total * 100) + '%' : ''))) : [h('li', { class: 'hint', style: 'display:block' }, '這個月還沒有紀錄。')]));

  // 每日紀錄
  const byDay = new Map();
  es.forEach(e => { if (!byDay.has(e.d)) byDay.set(e.d, []); byDay.get(e.d).push(e); });
  const goDay = d => { S.date = `${S.ym}-${pad(d)}`; go('add'); };
  const dayLabel = d => { const w = new Date(y, m - 1, d).getDay(); return [`${m}/${d} `, h('span', { class: (w === 0 || w === 6) ? 'hol' : '' }, WD[w])]; };
  if (S.mmode === 'list') {
    $('m-body').dataset.sig = '';
    const top = Math.max(lastDay, ...byDay.keys(), 0);
    if (!top) return $('m-body').replaceChildren(h('div', { class: 'empty' }, '這個月還沒有紀錄。'));
    const items = [];
    for (let d = top; d >= 1; d--) {
      const de = byDay.get(d) || [];
      const text = de.length ? de.map(e => `${catName(e.c)} ${fmt(e.a)}`).join('、') : '沒有紀錄';
      items.push(h('li', null, row('dayrow', () => goDay(d),
        h('span', { class: 't' }, dayLabel(d)), h('span', { class: 'n' }, text), h('span', { class: 'a' }, de.length ? money(sum(de)) : ''))));
    }
    return $('m-body').replaceChildren(h('ul', { class: 'rows' }, items));
  }
  renderMonthTable(y, m, es, dim, goDay, dayLabel);
}

/* 月報的表格：和原本 Excel 一樣，日期一列、類別一欄，格子可以直接輸入。
   一格可以有好幾筆（打 40+50 就是兩筆），每筆各有備註，選到格子時在上方的備註列編輯。 */
const plain = n => String(r2(n));
function renderMonthTable(y, m, es, dim, goDay, dayLabel) {
  const body = $('m-body');
  const used = new Set(es.map(e => e.c));
  const cols = cats().filter(c => !c.hidden || used.has(c.id));
  used.forEach(id => { if (!cols.find(c => c.id === id)) cols.push({ id, name: catName(id) }); });
  const sig = S.ym + '|' + cols.map(c => c.id + ':' + c.name).join('|');
  if (body.dataset.sig !== sig) {
    if (body.dataset.ym !== S.ym) S.sel = null;
    body.dataset.sig = sig; body.dataset.ym = S.ym;
    const today = todayStr();
    const thead = h('thead', null, h('tr', null, h('th', null, '日期'), cols.map(c => h('th', null, c.name)), h('th', { class: 'sum' }, '當日總結')));
    const tb = h('tbody');
    for (let d = 1; d <= dim; d++) tb.append(h('tr', { id: `mr-${d}`, class: `${S.ym}-${pad(d)}` === today ? 'today' : null },
      h('td', null, h('button', { type: 'button', class: 'linkish', title: '到記帳頁看這一天', onclick: () => goDay(d) }, dayLabel(d))),
      cols.map(c => h('td', { class: 'cell' }, h('input', { type: 'text', inputmode: 'decimal', id: `mc-${d}-${c.id}`, 'data-d': String(d), 'data-c': c.id, autocomplete: 'off', 'aria-label': `${m}/${d} ${c.name}` }))),
      h('td', { class: 'sum', id: `mt-${d}` })));
    tb.append(h('tr', { class: 'tot' }, h('td', null, '單項總結'), cols.map(c => h('td', { id: `mf-${c.id}` })), h('td', { class: 'sum', id: 'mf-all' })));
    body.replaceChildren(h('div', { class: 'notebar', id: 'm-note' }),
      h('div', { style: 'max-height:72vh;overflow:auto' }, h('table', { class: 'grid' }, thead, tb)));
  }
  const byCell = new Map();
  es.forEach(e => { const k = e.d + '|' + e.c; if (!byCell.has(k)) byCell.set(k, []); byCell.get(k).push(e); });
  const colT = {};
  let all = 0;
  for (let d = 1; d <= dim; d++) {
    let dayT = 0, any = false;
    cols.forEach(c => {
      const list = byCell.get(d + '|' + c.id) || [], inp = $(`mc-${d}-${c.id}`);
      const t = sum(list), disp = list.length ? plain(t) : '';
      if (list.length) { any = true; dayT += t; colT[c.id] = (colT[c.id] || 0) + t; }
      inp.dataset.disp = disp;
      inp.dataset.expr = list.length > 1 && list.every(e => e.a > 0) ? list.map(e => plain(e.a)).join('+') : disp;
      const notes = list.filter(e => e.n).map(e => (list.length > 1 ? `${plain(e.a)} ${e.n}` : e.n)).join('\n');
      inp.classList.toggle('noted', !!notes);
      if (notes) inp.title = notes; else inp.removeAttribute('title');
      if (document.activeElement !== inp && inp.value !== disp) inp.value = disp;
    });
    $(`mt-${d}`).textContent = any ? fmt(dayT) : '';
    all += dayT;
  }
  cols.forEach(c => { $(`mf-${c.id}`).textContent = fmt(colT[c.id] || 0); });
  $('mf-all').textContent = fmt(all);
  markSel(); renderNoteBar();
}
function markSel() {
  document.querySelectorAll('#m-body td.cell.sel').forEach(td => td.classList.remove('sel'));
  const inp = S.sel && $(`mc-${S.sel.d}-${S.sel.c}`);
  if (inp) inp.parentNode.classList.add('sel');
}
let noteSig = null;
function renderNoteBar() {
  const bar = $('m-note');
  if (!bar || bar.contains(document.activeElement)) return; // 正在打備註時不要重畫
  const sel = S.sel;
  const list = sel ? entriesOf(S.ym).filter(e => e.d === sel.d && e.c === sel.c) : [];
  const sig = S.ym + '|' + (sel ? sel.d + '|' + sel.c + '|' + list.map(e => e.id + ':' + e.a + ':' + e.n).join(',') : '');
  if (sig === noteSig && bar.childNodes.length) return;
  noteSig = sig;
  if (!sel) return bar.replaceChildren(h('span', { class: 'hint' }, '點格子直接打金額，一格有好幾筆就打 40+50。Enter 或方向鍵換格，Esc 取消。選到的格子可以在這裡寫備註。'));
  const y = Number(S.ym.slice(0, 4)), m = Number(S.ym.slice(5, 7));
  const head = h('b', null, `${m}/${sel.d}（${WD[new Date(y, m - 1, sel.d).getDay()]}）${catName(sel.c)}`);
  if (!list.length) return bar.replaceChildren(head, h('span', { class: 'hint' }, '這格還沒有金額，打了金額之後可以在這裡加備註。'));
  bar.replaceChildren(head, ...list.map(e => h('label', { class: 'nb' }, h('span', { class: 'num' }, plain(e.a)),
    h('input', { class: 'inp', type: 'text', maxlength: '200', placeholder: '備註', value: e.n, 'data-id': e.id, 'aria-label': `${plain(e.a)} 的備註`, autocomplete: 'off' }))));
}
// 把一格輸入的內容寫回去：依序對應原有的幾筆，金額不同就改、多的新增、少的刪除
function commitCell(ym, d, cid, text) {
  const cur = entriesOf(ym).filter(e => e.d === d && e.c === cid);
  const norm = String(text || '').replace(/[\s,，$]/g, '').replace(/＋/g, '+').replace(/^=/, '');
  let adds;
  if (!norm) adds = [];
  else if (/^\+?\d+(?:\.\d+)?(?:\+\d+(?:\.\d+)?)*$/.test(norm)) adds = norm.replace(/^\+/, '').split('+').map(v => r2(Number(v))).filter(v => v !== 0);
  else { const v = calc(norm); if (!Number.isFinite(v)) return null; adds = v === 0 ? [] : [v]; }
  const patch = {}, removed = [];
  const n = Math.max(cur.length, adds.length);
  for (let i = 0; i < n; i++) {
    if (i < cur.length && i < adds.length) { if (cur[i].a !== adds[i]) patch[cur[i].id] = { a: adds[i] }; }
    else if (i < adds.length) patch[newId() + i] = { d, c: cid, a: adds[i], t: Date.now() + i };
    else { patch[cur[i].id] = { x: 1 }; removed.push(cur[i]); }
  }
  if (Object.keys(patch).length) {
    const head = { y: Number(ym.slice(0, 4)), m: Number(ym.slice(5, 7)) };
    write('months/' + ym, { ...head, e: patch }).catch(toastErr);
    if (!adds.length && removed.length) {
      const undo = {}; removed.forEach(e => { undo[e.id] = { x: 0 }; });
      toast(`已清除 ${head.m}/${d} ${catName(cid)} ${money(sum(removed))}`, '復原', () => write('months/' + ym, { ...head, e: undo }).catch(toastErr));
    }
  }
  return adds;
}
$('m-body').addEventListener('focusin', ev => {
  const inp = ev.target.closest('input[data-c]'); if (!inp) return;
  inp.value = inp.dataset.expr || ''; inp.select();
  S.sel = { d: Number(inp.dataset.d), c: inp.dataset.c };
  markSel(); renderNoteBar();
});
$('m-body').addEventListener('focusout', ev => {
  const inp = ev.target.closest('input[data-c]');
  if (!inp) { if (ev.target.closest('#m-note')) setTimeout(renderNoteBar, 0); return; }
  const text = inp.value.trim();
  if (text === (inp.dataset.expr || '')) { inp.value = inp.dataset.disp || ''; return; }
  if (!db || dead) { toast('目前連不上資料庫，沒辦法儲存。'); inp.value = inp.dataset.disp || ''; return; }
  const adds = commitCell(S.ym, Number(inp.dataset.d), inp.dataset.c, text);
  if (adds === null) { toast('這格請打數字，或像 40+50 這樣的算式。'); inp.value = inp.dataset.disp || ''; return; }
  inp.value = adds.length ? plain(adds.reduce((a, b) => a + b, 0)) : '';
});
$('m-body').addEventListener('change', ev => {
  const ni = ev.target.closest('#m-note input[data-id]'); if (!ni) return;
  saveEntry(S.ym, ni.dataset.id, { n: ni.value.trim() }).catch(toastErr);
});
$('m-body').addEventListener('keydown', ev => {
  if (ev.isComposing) return;
  const inp = ev.target.closest('input[data-c]');
  if (!inp) { if (ev.key === 'Enter' && ev.target.closest('#m-note')) ev.target.blur(); return; }
  const row = inp.closest('tr'), cells = [...row.querySelectorAll('input[data-c]')], idx = cells.indexOf(inp), d = Number(inp.dataset.d);
  const to = el => { if (el) { ev.preventDefault(); el.focus(); } };
  const inRow = dd => { const r = $(`mr-${d + dd}`); return r ? r.querySelectorAll('input[data-c]')[idx] : null; };
  const allSel = inp.selectionStart === 0 && inp.selectionEnd === inp.value.length;
  if (ev.key === 'Enter' || ev.key === 'ArrowDown') { ev.preventDefault(); const nx = inRow(1); if (nx) nx.focus(); else inp.blur(); }
  else if (ev.key === 'ArrowUp') to(inRow(-1));
  else if (ev.key === 'ArrowLeft' && (allSel || inp.selectionEnd === 0)) to(cells[idx - 1]);
  else if (ev.key === 'ArrowRight' && (allSel || inp.selectionStart === inp.value.length)) to(cells[idx + 1]);
  else if (ev.key === 'Escape') { inp.value = inp.dataset.expr || ''; inp.blur(); }
});

/* ---------- 畫面：年度 ---------- */
function yearStats(y) {
  const months = [];
  for (let m = 1; m <= 12; m++) months.push(monthTotal(ymOf(y, m)));
  const withData = months.filter((v, i) => entriesOf(ymOf(y, i + 1)).length > 0).length;
  const daily = r2(months.reduce((a, b) => a + b, 0));
  const sp = live(yearDoc(y).specials);
  const spOut = r2(sp.filter(s => s.k === 'out').reduce((a, s) => a + num(s.a), 0));
  const spIn = r2(sp.filter(s => s.k === 'in').reduce((a, s) => a + num(s.a), 0));
  const fixed = fixedTotal(y), loan = loanStats(y);
  return { months, withData, daily, sp, spOut, spIn, fixed, loan, total: r2(daily + spOut + fixed + loan.cost), hasIn: sp.some(s => s.k === 'in'), avg: withData ? Math.round(daily / withData) : 0 };
}
const kfmt = v => v >= 1000 ? (v / 1000).toFixed(1) + 'k' : (v ? String(Math.round(v)) : '');
function renderYear() {
  const y = S.year;
  $('y-label').textContent = `${y} 年`;
  if (!D.got.m || !D.got.y) {
    $('y-tiles').replaceChildren(tile('年度總支出', '–'));
    $('y-chart').replaceChildren(); $('y-chart-x').replaceChildren(); $('y-legend').replaceChildren();
    $('y-matrix').replaceChildren(h('div', { class: 'empty' }, loadingRow().textContent));
    return $('y-specials').replaceChildren();
  }
  const st = yearStats(y), meals = mealSet();
  let mealYear = 0;
  for (let m = 1; m <= 12; m++) mealYear += sum(entriesOf(ymOf(y, m)).filter(e => meals.has(e.c)));
  const tiles = [
    tile('年度總支出', money(st.total), '每月總結＋特別項目＋固定支出＋信貸費用與利息', true),
    tile('每月總結合計', money(st.daily), `${st.withData} 個月有紀錄`),
    tile('月平均', st.withData ? money(st.avg) : '–', st.withData ? `以有紀錄的 ${st.withData} 個月計` : ''),
    tile('特別項目支出', money(st.spOut)),
    tile('固定支出', money(st.fixed), '房租等，在「固定支出」填寫'),
    tile('信貸費用與利息', money(st.loan.cost), `費用 ${money(st.loan.fees)}、利息 ${money(st.loan.interest)}`),
    tile('三餐合計', money(mealYear), st.daily > 0 ? `佔每月總結 ${Math.round(mealYear / st.daily * 100)}%` : ''),
  ];
  if (st.hasIn) tiles.push(tile('收入', money(st.spIn), '特別項目中的收入'));
  tiles.push(tile('信用卡回饋', money(rebateTotal(y)), '在「卡與貸」填寫'));
  $('y-tiles').replaceChildren(...tiles);

  // 每月長條圖（淡色是去年同月）
  const prev = []; let hasPrev = false;
  for (let m = 1; m <= 12; m++) { const v = monthTotal(ymOf(y - 1, m)); prev.push(v); if (v) hasPrev = true; }
  const max = Math.max(1, ...st.months, ...(hasPrev ? prev : [0]));
  const goMonth = m => { S.ym = ymOf(y, m); go('month'); };
  $('y-chart').replaceChildren(...st.months.map((v, i) => h('button', { type: 'button', class: 'col', 'aria-label': `${i + 1} 月 ${money(v)}`, title: `${i + 1} 月 ${money(v)}` + (hasPrev ? `（去年 ${money(prev[i])}）` : ''), onclick: () => goMonth(i + 1) },
    h('span', { class: 'val' }, kfmt(v)),
    h('span', { class: 'pair2' },
      hasPrev ? h('span', { class: 'b prev', style: `height:${Math.max(0, prev[i]) / max * 100}%` }) : null,
      h('span', { class: 'b', style: `height:${Math.max(0, v) / max * 100}%` })))));
  $('y-chart-x').replaceChildren(...st.months.map((v, i) => h('span', null, `${i + 1}月`)));
  $('y-legend').replaceChildren(...[h('span', null, h('i'), `${y} 年`), hasPrev ? h('span', null, h('i', { class: 'prev' }), `${y - 1} 年`) : null, h('span', null, '柱上數字：k = 千元')].filter(Boolean));

  // 類別 × 月份
  const mat = new Map();
  for (let m = 1; m <= 12; m++) entriesOf(ymOf(y, m)).forEach(e => { if (!mat.has(e.c)) mat.set(e.c, new Array(12).fill(0)); mat.get(e.c)[m - 1] += e.a; });
  const rowsCats = cats().filter(c => mat.has(c.id) || !c.hidden);
  mat.forEach((v, id) => { if (!rowsCats.find(c => c.id === id)) rowsCats.push({ id, name: catName(id) }); });
  const cell = v => h('td', null, v ? fmt(v) : '');
  const line = (label, arr, cls) => { const t = r2(arr.reduce((a, b) => a + b, 0)); return h('tr', cls ? { class: cls } : null, h('td', null, label), arr.map(cell), h('td', { class: 'sum' }, fmt(t)), h('td', null, st.withData ? fmt(Math.round(t / st.withData)) : '')); };
  const mealRow = new Array(12).fill(0);
  rowsCats.forEach(c => { if (meals.has(c.id) && mat.has(c.id)) mat.get(c.id).forEach((v, i) => { mealRow[i] += v; }); });
  const thead = h('thead', null, h('tr', null, h('th', null, '類別'),
    st.months.map((v, i) => h('th', null, h('button', { type: 'button', class: 'linkish', onclick: () => goMonth(i + 1) }, `${i + 1}月`))), h('th', { class: 'sum' }, '合計'), h('th', null, '月均')));
  const tb = h('tbody', null, rowsCats.map(c => line(c.name, mat.get(c.id) || new Array(12).fill(0))));
  if (meals.size) tb.append(line('三餐合計', mealRow, 'tot'));
  tb.append(line('當月總結', st.months, 'tot'));
  $('y-matrix').replaceChildren(h('table', { class: 'grid' }, thead, tb));

  // 特別項目
  const kindTag = k => k === 'in' ? h('span', { class: 'tag in' }, '收入') : (k === 'memo' ? h('span', { class: 'tag' }, '備忘，不計入') : null);
  $('y-specials').replaceChildren(...(st.sp.length ? st.sp.map(s => h('li', null, row('', () => openSpecial(s),
    h('span', { class: 't' }, String(s.name || '')), h('span', { class: 'n' }, kindTag(s.k)), h('span', { class: 'a' }, num(s.a) ? money(num(s.a)) : h('span', { class: 'hint' }, '未填'))))) : [h('li', { class: 'empty' }, '這一年還沒有特別項目。')]));
}

/* ---------- 畫面：卡與貸 ---------- */
function renderCards() {
  const y = S.year;
  $('c-label').textContent = `${y} 年`;
  $('cm-rebate').setAttribute('aria-pressed', S.cmode === 'rebate');
  $('cm-loan').setAttribute('aria-pressed', S.cmode === 'loan');
  $('c-rebate').hidden = S.cmode !== 'rebate';
  $('c-loan').hidden = S.cmode !== 'loan';
  if (S.cmode === 'rebate') renderRebates(y); else renderLoans(y);
}
// 月份 × 項目 的可輸入表格，信用卡回饋和固定支出共用
function renderMonthGrid(grid, y, field, cols) {
  const data = yearDoc(y)[field] || {};
  const val = (id, m) => num((data[id] || {})[String(m)]);
  const sig = y + '|' + cols.map(c => c.id + ':' + c.name).join('|');
  const pre = 'g-' + field + '-';
  if (grid.dataset.sig !== sig) {
    grid.dataset.sig = sig;
    const thead = h('thead', null, h('tr', null, h('th', null, '月份'), cols.map(c => h('th', null, c.name)), h('th', { class: 'sum' }, '合計')));
    const tb = h('tbody');
    for (let m = 1; m <= 12; m++) tb.append(h('tr', null, h('td', null, `${m}月`),
      cols.map(c => h('td', null, h('input', { type: 'text', inputmode: 'decimal', id: `${pre}${c.id}-${m}`, 'data-field': field, 'data-col': c.id, 'data-m': String(m), 'aria-label': `${c.name} ${m}月`, autocomplete: 'off' }))),
      h('td', { class: 'sum', id: `${pre}row-${m}` })));
    tb.append(h('tr', { class: 'tot' }, h('td', null, '合計'), cols.map(c => h('td', { id: `${pre}col-${c.id}` })), h('td', { class: 'sum', id: `${pre}all` })));
    grid.replaceChildren(h('table', { class: 'grid' }, thead, tb));
  }
  let all = 0;
  const colT = {};
  for (let m = 1; m <= 12; m++) {
    let rowT = 0;
    cols.forEach(c => {
      const v = val(c.id, m); rowT += v; colT[c.id] = (colT[c.id] || 0) + v;
      const inp = $(`${pre}${c.id}-${m}`), sv = v ? String(v) : '';
      if (inp && document.activeElement !== inp && inp.value !== sv) inp.value = sv;
    });
    $(`${pre}row-${m}`).textContent = rowT ? fmt(rowT) : '';
    all += rowT;
  }
  cols.forEach(c => { $(`${pre}col-${c.id}`).textContent = fmt(colT[c.id] || 0); });
  $(`${pre}all`).textContent = fmt(all);
  return { colT, all: r2(all) };
}
function colsWithData(list, y, field) {
  const data = yearDoc(y)[field] || {};
  return list.filter(c => !c.hidden || Object.values(data[c.id] || {}).some(v => num(v)));
}
function onGridChange(ev) {
  const inp = ev.target.closest('input[data-field]'); if (!inp) return;
  const field = inp.dataset.field, col = inp.dataset.col, m = Number(inp.dataset.m), y = S.year;
  const raw = inp.value.trim(), v = raw ? calc(raw) : 0;
  if (!Number.isFinite(v)) { toast('金額請填數字'); inp.value = ''; schedule(); return; }
  writeYear(y, { [field]: { [col]: { [String(m)]: v } } }).catch(e => { toastErr(e); schedule(); });
  if (field !== 'fixed' || !(v > 0) || m >= 12) return;
  // 固定支出通常每月一樣：問要不要把後面還空著的月份一起填
  const cur = (yearDoc(y).fixed || {})[col] || {};
  const later = [];
  for (let k = m + 1; k <= 12; k++) if (!num(cur[String(k)])) later.push(k);
  if (!later.length) return;
  toast(`${m} 月填了 ${money(v)}，後面 ${later.length} 個空的月份也填一樣的金額嗎？`, '一起填', () => {
    const patch = {}; later.forEach(k => { patch[String(k)] = v; });
    writeYear(y, { fixed: { [col]: patch } }).catch(toastErr);
  }, 12000);
}
function renderRebates(y) {
  const grid = $('r-grid');
  if (!D.got.y || !D.got.c) { grid.dataset.sig = ''; $('r-tiles').replaceChildren(tile('今年回饋合計', '–')); return grid.replaceChildren(h('div', { class: 'empty' }, loadingRow().textContent)); }
  const cs = colsWithData(cards(), y, 'rebates');
  if (!cs.length) { grid.dataset.sig = ''; $('r-tiles').replaceChildren(tile('今年回饋合計', money(0), '0 張卡', true)); return grid.replaceChildren(h('div', { class: 'empty' }, '還沒有信用卡。到「設定」新增卡片後，就可以在這裡填每月回饋。')); }
  const { colT, all } = renderMonthGrid(grid, y, 'rebates', cs);
  const best = cs.map(c => ({ c, t: r2(colT[c.id] || 0) })).sort((a, b) => b.t - a.t)[0];
  $('r-tiles').replaceChildren(
    tile('今年回饋合計', money(all), `${cs.length} 張卡`, true),
    tile('回饋最多的卡', best && best.t ? best.c.name : '–', best && best.t ? money(best.t) : ''));
}
function renderFixed() {
  const y = S.year, grid = $('fx-grid');
  $('fx-label').textContent = `${y} 年`;
  if (!D.got.y || !D.got.c) { grid.dataset.sig = ''; $('fx-tiles').replaceChildren(tile('今年固定支出', '–')); return grid.replaceChildren(h('div', { class: 'empty' }, loadingRow().textContent)); }
  const cs = colsWithData(fixedItems(), y, 'fixed');
  if (!cs.length) { grid.dataset.sig = ''; $('fx-tiles').replaceChildren(tile('今年固定支出', money(0), '', true)); return grid.replaceChildren(h('div', { class: 'empty' }, '還沒有固定支出項目。到「設定」新增，例如房租。')); }
  const { colT, all } = renderMonthGrid(grid, y, 'fixed', cs);
  const filled = cs.reduce((n, c) => Math.max(n, Object.values((yearDoc(y).fixed || {})[c.id] || {}).filter(v => num(v)).length), 0);
  $('fx-tiles').replaceChildren(
    tile('今年固定支出', money(all), '計入年度總支出', true),
    ...cs.slice(0, 3).map(c => tile(c.name, money(colT[c.id] || 0), filled ? '' : '還沒填')));
}
function loanCopyPlan(y) {
  const cur = live(yearDoc(y).loans);
  if (cur.length) {
    const last = Math.max(...cur.map(l => num(l.m)));
    return last >= 12 ? null : { from: cur.filter(l => num(l.m) === last && loanKind(l) === 'pay'), fromLabel: `${last} 月`, to: last + 1 };
  }
  const prev = live(yearDoc(y - 1).loans).filter(l => num(l.m) === 12 && loanKind(l) === 'pay');
  return prev.length ? { from: prev, fromLabel: `${y - 1} 年 12 月`, to: 1 } : null;
}
function renderLoans(y) {
  if (!D.got.y) { $('l-tiles').replaceChildren(tile('今年已繳', '–')); return $('l-list').replaceChildren(h('div', { class: 'empty' }, loadingRow().textContent)); }
  const st = loanStats(y), ls = st.ls;
  $('l-tiles').replaceChildren(
    tile('今年已繳', money(st.paid), `${ls.length} 筆`, true),
    tile('其中利息', money(st.interest), '每月還款裡的利息'),
    tile('費用', money(st.fees), '開辦費、匯費等'),
    tile('計入年度支出', money(st.cost), '利息＋費用，本金不算支出'));
  const plan = loanCopyPlan(y), cp = $('l-copy');
  cp.hidden = !plan || !plan.from.length;
  if (plan) cp.textContent = `把 ${plan.fromLabel} 複製到 ${plan.to} 月`;
  if (!ls.length) return $('l-list').replaceChildren(h('div', { class: 'empty' }, '這一年還沒有信用貸款紀錄。'));
  const out = [];
  for (let m = 1; m <= 12; m++) {
    const ms = ls.filter(l => num(l.m) === m);
    if (!ms.length) continue;
    out.push(h('div', { class: 'mon-h' }, `${m} 月　小計 ${money(r2(ms.reduce((a, l) => a + num(l.a), 0)))}`));
    out.push(h('ul', { class: 'rows' }, ms.map(l => h('li', { style: 'border-top:0' }, row('', () => openLoan(l),
      h('span', { class: 't' }, String(l.item || '')),
      h('span', { class: 'n' }, loanKind(l) === 'fee' ? '費用' : (num(l.i) ? `其中利息 ${money(num(l.i))}` : '利息未填')),
      h('span', { class: 'a' }, num(l.a) ? money(num(l.a)) : h('span', { class: 'hint', style: 'color:var(--warn)' }, '未填金額')))))));
  }
  $('l-list').replaceChildren(...out);
}

/* ---------- 配色 ---------- */
const PALETTES = [
  { id: 'navy', name: '墨藍', dot: '#23408f', bar: '#23408f' },
  { id: 'graphite', name: '石墨', dot: '#2d3238', bar: '#2d3238' },
  { id: 'violet', name: '靛紫', dot: '#56389c', bar: '#56389c' },
  { id: 'coffee', name: '咖啡', dot: '#7a4b22', bar: '#7a4b22' },
  { id: 'teal', name: '青綠', dot: '#0c6a5e', bar: '#0c6a5e' },
];
const curPalette = () => document.documentElement.dataset.palette || 'navy';
function applyPalette(id) {
  const p = PALETTES.find(x => x.id === id) || PALETTES[0];
  document.documentElement.dataset.palette = p.id;
  try { localStorage.setItem('ledger.palette', p.id); } catch (e) {}
  const meta = document.querySelector('meta[name="theme-color"]'); if (meta) meta.setAttribute('content', p.bar);
}
function renderPalettes() {
  const box = $('pal-list'), cur = curPalette();
  if (!box.childNodes.length) box.replaceChildren(...PALETTES.map(p => h('button', { type: 'button', 'data-pal': p.id, 'aria-pressed': 'false' }, h('i', { style: `background:${p.dot}` }), p.name)));
  box.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.pal === cur ? 'true' : 'false'));
}
$('pal-list').addEventListener('click', ev => {
  const b = ev.target.closest('button[data-pal]'); if (!b) return;
  applyPalette(b.dataset.pal); renderPalettes();
  if (db && D.fresh.c) writeConfig({ theme: b.dataset.pal }).catch(() => {}); // 同步到其他裝置；還沒連上就先只存在這台
});

/* ---------- 畫面：設定 ---------- */
function renderManage() {
  const ready = D.got.c;
  const mk = (list, kind) => list.map((c, i) => h('li', null, h('div', { class: 'mrow' },
    h('span', { class: 't' + (c.hidden ? ' off' : '') }, c.name, c.meal ? h('span', { class: 'tag', style: 'margin-left:8px' }, '三餐') : null, c.hidden ? h('span', { class: 'tag', style: 'margin-left:8px;text-decoration:none' }, '已隱藏') : null),
    h('button', { type: 'button', class: 'btn small', 'aria-label': `${c.name} 往上移`, disabled: i === 0, onclick: () => moveItem(kind, i, -1) }, '↑'),
    h('button', { type: 'button', class: 'btn small', 'aria-label': `${c.name} 往下移`, disabled: i === list.length - 1, onclick: () => moveItem(kind, i, 1) }, '↓'),
    h('button', { type: 'button', class: 'btn small', onclick: () => openName(kind, c) }, '修改'))));
  $('cat-list').replaceChildren(...(ready ? mk(cats(), 'cats') : [loadingRow()]));
  const cs = cards();
  $('card-list').replaceChildren(...(ready ? (cs.length ? mk(cs, 'cards') : [h('li', { class: 'empty' }, '還沒有信用卡。')]) : [loadingRow()]));
  $('fixed-list').replaceChildren(...(ready ? (fixedItems().length ? mk(fixedItems(), 'fixed') : [h('li', { class: 'empty' }, '還沒有固定支出項目。')]) : [loadingRow()]));
  renderPalettes();
  $('x-year').textContent = `Excel 與 CSV 匯出 ${S.year} 年（到「年度」可切換年份）`;
  $('x-btns').hidden = !dl; $('x-none').hidden = !!dl || !dbTried;
}
function moveItem(kind, i, dir) {
  const list = listOf(kind).map(c => ({ ...c }));
  const j = i + dir;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  writeConfig({ [kind]: list }).catch(toastErr);
}

/* ---------- 對話框 ---------- */
function openDlg(id) { const d = $(id); if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', ''); }
function closeDlg(id) { const d = $(id); if (typeof d.close === 'function') d.close(); else d.removeAttribute('open'); }
document.querySelectorAll('dialog').forEach(d => {
  d.addEventListener('click', ev => { if (ev.target === d) closeDlg(d.id); });
  d.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => closeDlg(d.id)));
});

let editing = null;
function openEntry(e) {
  editing = e;
  $('e-date').value = `${e.ym}-${pad(e.d)}`;
  const list = cats().filter(c => !c.hidden || c.id === e.c);
  if (!list.find(c => c.id === e.c)) list.push({ id: e.c, name: catName(e.c) });
  $('e-cat').replaceChildren(...list.map(c => h('option', { value: c.id }, c.name)));
  $('e-cat').value = e.c;
  $('e-amt').value = String(e.a); $('e-note').value = e.n; $('e-err').textContent = '';
  openDlg('dlg-entry');
}
$('e-form').addEventListener('submit', ev => {
  ev.preventDefault();
  if (!editing) return;
  const a = calc($('e-amt').value), date = $('e-date').value;
  if (!Number.isFinite(a) || a === 0) { $('e-err').textContent = '請輸入金額，例如 85 或 40+50'; return; }
  if (!isYmd(date)) { $('e-err').textContent = '請選日期'; return; }
  const old = editing, ym = date.slice(0, 7);
  const body = { d: Number(date.slice(8, 10)), c: $('e-cat').value, a, n: $('e-note').value.trim() };
  closeDlg('dlg-entry');
  let p;
  if (ym === old.ym) p = saveEntry(ym, old.id, body);
  else p = saveEntry(ym, old.id, { ...body, t: old.t || Date.now(), x: 0 }).then(() => saveEntry(old.ym, old.id, { x: 1 }));
  p.then(() => toast('已更新'), toastErr);
});
$('e-del').addEventListener('click', () => {
  if (!editing) return;
  const old = editing;
  closeDlg('dlg-entry');
  saveEntry(old.ym, old.id, { x: 1 }).then(
    () => toast(`已刪除 ${catName(old.c)} ${money(old.a)}`, '復原', () => saveEntry(old.ym, old.id, { x: 0 }).catch(toastErr)), toastErr);
});

let loanEdit = null;
function openLoan(l) {
  loanEdit = l || null;
  $('l-month').replaceChildren(...[...Array(12)].map((_, i) => h('option', { value: String(i + 1) }, `${S.year} 年 ${i + 1} 月`)));
  const items = new Set(['貸款', '開辦費', '匯費', '利息']);
  live(yearDoc(S.year).loans).forEach(x => x.item && items.add(String(x.item)));
  $('l-items').replaceChildren(...[...items].map(v => h('option', { value: v })));
  const defM = S.year === new Date().getFullYear() ? new Date().getMonth() + 1 : 1;
  $('l-month').value = String(l ? num(l.m) || 1 : defM);
  $('l-item').value = l ? String(l.item || '') : '貸款';
  $('l-amt').value = l && num(l.a) ? String(l.a) : '';
  $('l-kind').value = l ? loanKind(l) : 'pay';
  $('l-int').value = l && num(l.i) ? String(l.i) : '';
  $('l-int-w').hidden = $('l-kind').value !== 'pay';
  $('l-err').textContent = ''; $('l-del').hidden = !l;
  $('l-title').textContent = l ? '修改信用貸款紀錄' : '新增信用貸款紀錄';
  openDlg('dlg-loan');
}
$('l-form').addEventListener('submit', ev => {
  ev.preventDefault();
  const item = $('l-item').value.trim(), raw = $('l-amt').value.trim(), a = raw ? calc(raw) : 0;
  const kind = $('l-kind').value === 'fee' ? 'fee' : 'pay', rawI = $('l-int').value.trim(), int = (kind === 'pay' && rawI) ? calc(rawI) : 0;
  if (!item) { $('l-err').textContent = '請填項目，例如 貸款'; return; }
  if (!Number.isFinite(a)) { $('l-err').textContent = '金額請填數字'; return; }
  if (!Number.isFinite(int) || int < 0) { $('l-err').textContent = '利息請填數字'; return; }
  if (a && int > a) { $('l-err').textContent = '利息不會比這一期繳的金額多，請再確認'; return; }
  const id = loanEdit ? loanEdit.id : 'l' + newId();
  const body = { m: Number($('l-month').value), item, a, k: kind, i: int };
  if (!loanEdit) body.o = Date.now();
  closeDlg('dlg-loan');
  writeYear(S.year, { loans: { [id]: body } }).then(() => toast('已儲存'), toastErr);
});
$('l-del').addEventListener('click', () => {
  if (!loanEdit) return;
  const y = S.year, id = loanEdit.id;
  closeDlg('dlg-loan');
  writeYear(y, { loans: { [id]: { x: 1 } } }).then(() => toast('已刪除這筆紀錄', '復原', () => writeYear(y, { loans: { [id]: { x: 0 } } }).catch(toastErr)), toastErr);
});
$('l-add').addEventListener('click', () => openLoan(null));
$('l-kind').addEventListener('change', () => { $('l-int-w').hidden = $('l-kind').value !== 'pay'; });
$('l-item').addEventListener('change', () => { if (!loanEdit) { $('l-kind').value = $('l-item').value.trim() === '貸款' ? 'pay' : 'fee'; $('l-int-w').hidden = $('l-kind').value !== 'pay'; } });
$('l-copy').addEventListener('click', () => {
  const plan = loanCopyPlan(S.year);
  if (!plan) return;
  const patch = {};
  plan.from.forEach((l, i) => { patch['l' + newId() + i] = { m: plan.to, item: String(l.item || ''), a: num(l.a), k: 'pay', i: num(l.i), o: Date.now() + i }; });
  writeYear(S.year, { loans: patch }).then(() => toast(`已複製 ${plan.from.length} 筆到 ${plan.to} 月，金額或利息不同再點進去改`), toastErr);
});

let spEdit = null;
function openSpecial(s) {
  spEdit = s || null;
  $('s-name').value = s ? String(s.name || '') : '';
  $('s-amt').value = s && num(s.a) ? String(s.a) : '';
  $('s-kind').value = s && ['out', 'in', 'memo'].includes(s.k) ? s.k : 'out';
  $('s-err').textContent = ''; $('s-del').hidden = !s;
  $('s-title').textContent = s ? '修改特別項目' : `新增 ${S.year} 年特別項目`;
  openDlg('dlg-special');
}
$('s-form').addEventListener('submit', ev => {
  ev.preventDefault();
  const name = $('s-name').value.trim(), raw = $('s-amt').value.trim(), a = raw ? calc(raw) : 0;
  if (!name) { $('s-err').textContent = '請填名稱'; return; }
  if (!Number.isFinite(a)) { $('s-err').textContent = '金額請填數字'; return; }
  const id = spEdit ? spEdit.id : 's' + newId();
  const body = { name, a, k: $('s-kind').value };
  if (!spEdit) body.o = Date.now();
  closeDlg('dlg-special');
  writeYear(S.year, { specials: { [id]: body } }).then(() => toast('已儲存'), toastErr);
});
$('s-del').addEventListener('click', () => {
  if (!spEdit) return;
  const y = S.year, id = spEdit.id;
  closeDlg('dlg-special');
  writeYear(y, { specials: { [id]: { x: 1 } } }).then(() => toast('已刪除這個項目', '復原', () => writeYear(y, { specials: { [id]: { x: 0 } } }).catch(toastErr)), toastErr);
});
$('sp-add').addEventListener('click', () => openSpecial(null));

let nameEdit = null;
function openName(kind, item) {
  nameEdit = { kind, id: item ? item.id : null };
  $('n-title').textContent = (item ? '修改' : '新增') + (kind === 'cats' ? '類別' : (kind === 'cards' ? '信用卡' : '固定支出項目'));
  $('n-name').value = item ? item.name : '';
  $('n-meal-w').hidden = kind !== 'cats';
  $('n-meal').checked = !!(item && item.meal);
  $('n-hidden').checked = !!(item && item.hidden);
  $('n-err').textContent = '';
  openDlg('dlg-name');
}
$('n-form').addEventListener('submit', ev => {
  ev.preventDefault();
  if (!nameEdit) return;
  const { kind, id } = nameEdit, name = $('n-name').value.trim();
  if (!name) { $('n-err').textContent = '請填名稱'; return; }
  const list = listOf(kind).map(c => ({ ...c }));
  if (list.some(c => c.name === name && c.id !== id)) { $('n-err').textContent = '已經有同名的項目'; return; }
  let it = id ? list.find(c => c.id === id) : null;
  if (!it) { it = { id: (kind === 'cats' ? 'c' : (kind === 'cards' ? 'k' : 'f')) + newId() }; list.push(it); }
  it.name = name;
  if (kind === 'cats') { if ($('n-meal').checked) it.meal = true; else delete it.meal; }
  if ($('n-hidden').checked) it.hidden = true; else delete it.hidden;
  closeDlg('dlg-name');
  writeConfig({ [kind]: list }).then(() => toast('已儲存'), toastErr);
});
$('cat-add').addEventListener('click', () => openName('cats', null));
$('card-add').addEventListener('click', () => openName('cards', null));
$('fixed-add').addEventListener('click', () => openName('fixed', null));

/* ---------- 事件：記帳表單 ---------- */
function setDate(s) { if (isYmd(s)) { S.date = s; schedule(); } }
function shiftDate(n) { const d = parseYmd(S.date); d.setDate(d.getDate() + n); setDate(ymd(d)); }
$('d-prev').addEventListener('click', () => shiftDate(-1));
$('d-next').addEventListener('click', () => shiftDate(1));
$('d-today').addEventListener('click', () => setDate(todayStr()));
$('f-date').addEventListener('change', ev => { if (isYmd(ev.target.value)) setDate(ev.target.value); else ev.target.value = S.date; });
$('f-cats').addEventListener('click', ev => {
  const b = ev.target.closest('.chip'); if (!b) return;
  S.cat = S.cat === b.dataset.id ? '' : b.dataset.id;
  $('f-err').textContent = ''; syncChips(); renderQuick();
});
$('f-quick').addEventListener('click', ev => {
  const b = ev.target.closest('button[data-a]'); if (!b) return;
  const inp = $('f-amt');
  inp.value = /[+\-*/]$/.test(inp.value.trim()) ? inp.value.trim() + b.dataset.a : b.dataset.a;
});
$('f-plus').addEventListener('click', () => {
  const inp = $('f-amt'), v = inp.value.trim();
  if (v && !/[+\-*/]$/.test(v)) inp.value = v + '+';
  inp.focus();
});
$('f-add').addEventListener('submit', ev => {
  ev.preventDefault();
  const err = $('f-err'), rawAmt = $('f-amt').value, a = calc(rawAmt);
  if (!Number.isFinite(a) || a === 0) { err.textContent = '請輸入金額，例如 85 或 40+50'; $('f-amt').focus(); return; }
  if (!S.cat) { err.textContent = '請選一個類別'; return; }
  if (!db || dead) { err.textContent = '目前連不上資料庫，沒辦法儲存。'; return; }
  const note = $('f-note').value.trim(), cat = S.cat, date = S.date, ym = date.slice(0, 7), id = newId();
  const e = { d: Number(date.slice(8, 10)), c: cat, a, t: Date.now() };
  if (note) e.n = note;
  err.textContent = ''; $('f-amt').value = ''; $('f-note').value = ''; S.cat = ''; syncChips(); renderQuick();
  if (window.matchMedia && window.matchMedia('(hover:hover) and (pointer:fine)').matches) $('f-amt').focus();
  saveEntry(ym, id, e).then(
    () => toast(`已記下 ${catName(cat)} ${money(a)}`, '復原', () => saveEntry(ym, id, { x: 1 }).catch(toastErr)),
    er => { if (!$('f-amt').value) { $('f-amt').value = rawAmt; $('f-note').value = note; S.cat = cat; syncChips(); renderQuick(); } toastErr(er); });
});

/* ---------- 事件：月報、年度、卡與貸 ---------- */
function shiftMonth(n) { const y = Number(S.ym.slice(0, 4)), m = Number(S.ym.slice(5, 7)); const d = new Date(y, m - 1 + n, 1); S.ym = ymOf(d.getFullYear(), d.getMonth() + 1); schedule(); }
$('m-prev').addEventListener('click', () => shiftMonth(-1));
$('m-next').addEventListener('click', () => shiftMonth(1));
$('m-now').addEventListener('click', () => { S.ym = todayStr().slice(0, 7); schedule(); });
// 記帳的三種方式：表格（像 Excel）、清單、快速記帳（手機用的表單）
function setMode(mode) {
  try { localStorage.setItem('ledger.mmode', mode); } catch (e) {}
  if (mode === 'quick') {
    if (S.date.slice(0, 7) !== S.ym) S.date = S.ym === todayStr().slice(0, 7) ? todayStr() : S.ym + '-01';
    return go('add');
  }
  S.mmode = mode;
  if (S.view === 'add') S.ym = S.date.slice(0, 7);
  go('month');
}
document.querySelectorAll('.seg.modes button').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
const shiftYear = n => { S.year = Math.min(2200, Math.max(2000, S.year + n)); schedule(); };
$('y-prev').addEventListener('click', () => shiftYear(-1));
$('y-next').addEventListener('click', () => shiftYear(1));
$('c-prev').addEventListener('click', () => shiftYear(-1));
$('c-next').addEventListener('click', () => shiftYear(1));
$('cm-rebate').addEventListener('click', () => { S.cmode = 'rebate'; schedule(); });
$('cm-loan').addEventListener('click', () => { S.cmode = 'loan'; schedule(); });
$('r-grid').addEventListener('change', onGridChange);
$('fx-grid').addEventListener('change', onGridChange);
$('fx-grid').addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target.matches('input')) ev.target.blur(); });
$('fx-prev').addEventListener('click', () => shiftYear(-1));
$('fx-next').addEventListener('click', () => shiftYear(1));
$('r-grid').addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target.matches('input')) ev.target.blur(); });

/* ---------- 匯出 ---------- */
async function save(filename, data) {
  if (!dl) return;
  try { await dl.save({ filename, data }); toast('已匯出 ' + filename); }
  catch (e) { if (!e || e.code !== 'declined') toast(e && e.code === 'host_unavailable' ? '這個 App 不能存檔，請改用瀏覽器或電腦開啟再匯出。' : '匯出沒有成功，請再試一次。'); }
}
async function allMonths() {
  const q = await db.collection('months').limit(1000).get();
  const o = {}; q.docs.forEach(d => { o[d.id] = d.data(); });
  return o;
}
$('x-json').addEventListener('click', async () => {
  if (!db) return toast('目前連不上資料庫。');
  try {
    const months = await allMonths();
    await save(`記帳本備份-${todayStr()}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), config: { cats: cats(), cards: cards(), fixed: fixedItems() }, years: D.years, months }, null, 1));
  } catch (e) { toast('備份沒有成功，請再試一次。'); }
});
const csvCell = v => { let s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s) && isNaN(Number(s))) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
$('x-csv').addEventListener('click', () => {
  const y = S.year, lines = [['日期', '星期', '類別', '金額', '備註'].join(',')];
  for (let m = 1; m <= 12; m++) entriesOf(ymOf(y, m)).forEach(e => {
    lines.push([`${y}-${pad(m)}-${pad(e.d)}`, WD[new Date(y, m - 1, e.d).getDay()], csvCell(catName(e.c)), e.a, csvCell(e.n)].join(','));
  });
  save(`記帳明細-${y}.csv`, '\ufeff' + lines.join('\r\n'));
});
$('x-import').addEventListener('click', () => { if (!db) return toast('登入後才能匯入。'); $('x-file').click(); });
$('x-file').addEventListener('change', async ev => {
  const f = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!f || !db) return;
  let data;
  try { data = JSON.parse(await f.text()); } catch (e) { return toast('這個檔案不是記帳本的備份檔（JSON）。'); }
  const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(data)) return toast('這個檔案不是記帳本的備份檔（JSON）。');
  const months = Object.entries(isObj(data.months) ? data.months : {}).filter(([id, d]) => /^\d{4}-\d{2}$/.test(id) && isObj(d));
  const years = Object.entries(isObj(data.years) ? data.years : {}).filter(([id, d]) => /^\d{4}$/.test(id) && isObj(d));
  if (data.merge === true) {
    // 修正檔：只更新檔案裡列出的欄位，其他資料不動
    if (!years.length && !months.length) return toast('修正檔裡沒有可以套用的內容。');
    return toast('這是修正檔：只會更新檔案裡列出的項目，其他資料都不動。', '確定套用', () => {
      const jobs = [];
      years.forEach(([id, d]) => jobs.push(db.doc('years/' + id).update(d)));
      months.forEach(([id, d]) => jobs.push(db.doc('months/' + id).update(d)));
      pending++; updateStatus();
      toast('修正已套用，正在上傳到雲端…');
      Promise.all(jobs).then(() => { pending--; updateStatus(); toast('修正完成。'); }, e => { pending--; updateStatus(); toastErr(e); });
    }, 30000);
  }
  const cfg = isObj(data.config) && Array.isArray(data.config.cats) ? data.config : null;
  if (!months.length && !years.length && !cfg) return toast('備份檔裡沒有可以匯入的資料。');
  const n = months.reduce((a, [, d]) => a + Object.values(isObj(d.e) ? d.e : {}).filter(e => e && !e.x).length, 0);
  toast(`備份裡有 ${months.length} 個月、${n} 筆紀錄。匯入會覆蓋這些月份現有的資料。`, '確定匯入', () => {
    const jobs = [];
    if (cfg) {
      const body = { cats: cfg.cats, cards: Array.isArray(cfg.cards) ? cfg.cards : [] };
      if (Array.isArray(cfg.fixed)) body.fixed = cfg.fixed;
      jobs.push(db.doc('book/config').set(body));
    }
    years.forEach(([id, d]) => jobs.push(db.doc('years/' + id).set(d)));
    months.forEach(([id, d]) => jobs.push(db.doc('months/' + id).set(d)));
    pending++; updateStatus();
    toast(`已匯入 ${months.length} 個月、${n} 筆，正在上傳到雲端…`);
    Promise.all(jobs).then(
      () => { pending--; updateStatus(); toast(`匯入完成：${months.length} 個月、${n} 筆。`); },
      e => { pending--; updateStatus(); toastErr(e); });
  }, 30000);
});
function loadXLSX() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
    s.onload = () => window.XLSX ? res(window.XLSX) : rej(new Error('xlsx'));
    s.onerror = () => rej(new Error('xlsx'));
    document.head.appendChild(s);
  });
}
function buildWorkbook(XLSX, y) {
  const wb = XLSX.utils.book_new(), col = XLSX.utils.encode_col;
  const st = yearStats(y);
  const used = new Set();
  for (let m = 1; m <= 12; m++) entriesOf(ymOf(y, m)).forEach(e => used.add(e.c));
  const cs = cats().filter(c => !c.hidden || used.has(c.id));
  used.forEach(id => { if (!cs.find(c => c.id === id)) cs.push({ id, name: catName(id) }); });
  const first = 2, last = first + cs.length - 1, tc = last + 1; // 欄位索引：A=0 日期、B=1 星期、C.. 類別、最後當日總結
  const serial = (yy, mm, dd) => Math.round((Date.UTC(yy, mm - 1, dd) - Date.UTC(1899, 11, 30)) / 86400000);
  const mealCols = cs.map((c, i) => c.meal ? col(first + i) : null).filter(Boolean);
  for (let m = 1; m <= 12; m++) {
    const es = entriesOf(ymOf(y, m)), dim = daysIn(y, m);
    const aoa = [['日期', '星期', ...cs.map(c => c.name), '當日總結']];
    for (let d = 1; d <= 31; d++) {
      const r = d + 1;
      if (d > dim) { aoa.push([]); continue; }
      const row = [{ t: 'n', v: serial(y, m, d), z: 'yyyy/m/d' }, { t: 'n', v: ((new Date(y, m - 1, d).getDay() + 6) % 7) + 1, f: `WEEKDAY(A${r},2)` }];
      let dayT = 0;
      cs.forEach(c => {
        const ce = es.filter(e => e.d === d && e.c === c.id);
        if (!ce.length) return row.push(null);
        const v = sum(ce); dayT += v;
        const cell = { t: 'n', v };
        if (ce.length > 1 && ce.every(e => e.a > 0)) cell.f = ce.map(e => e.a).join('+');
        const notes = ce.filter(e => e.n).map(e => e.n).join('\n');
        if (notes) { cell.c = [{ a: '記帳本', t: notes }]; cell.c.hidden = true; }
        row.push(cell);
      });
      row.push({ t: 'n', v: r2(dayT), f: `SUM(${col(first)}${r}:${col(last)}${r})` });
      aoa.push(row);
    }
    const tot = ['單項總結', null];
    cs.forEach((c, i) => tot.push({ t: 'n', v: sum(es.filter(e => e.c === c.id)), f: `SUM(${col(first + i)}2:${col(first + i)}32)` }));
    aoa.push(tot);
    const fin = new Array(tc + 1).fill(null);
    fin[0] = '當月總結';
    if (mealCols.length) fin[first + cs.reduce((p, c, i) => c.meal ? i : p, 0)] = { t: 'n', v: sum(es.filter(e => cs.find(c => c.id === e.c && c.meal))), f: mealCols.map(L => L + '33').join('+') };
    fin[tc] = { t: 'n', v: sum(es), f: `SUM(${col(tc)}2:${col(tc)}32)` };
    aoa.push(fin);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 11 }, { wch: 5 }, ...cs.map(() => ({ wch: 11 })), { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, ws, String(m));
  }
  // SUM
  const sa = [['月份', '當月總結', null, '三餐合計']];
  for (let m = 1; m <= 12; m++) sa.push([m, { t: 'n', v: st.months[m - 1], f: `'${m}'!${col(tc)}34` }, null, sum(entriesOf(ymOf(y, m)).filter(e => cs.find(c => c.id === e.c && c.meal)))]);
  sa.push([]);
  sa.push(['特別項目', '金額', '種類']);
  st.sp.forEach(s => sa.push([String(s.name || ''), num(s.a), s.k === 'in' ? '收入' : (s.k === 'memo' ? '備忘' : '支出')]));
  sa.push([]);
  sa.push(['AVG（有紀錄的月份）', st.avg]);
  sa.push(['固定支出', st.fixed]);
  sa.push(['信貸費用', st.loan.fees]);
  sa.push(['信貸利息', st.loan.interest]);
  sa.push(['SUM（每月總結＋特別項目支出＋固定支出＋信貸費用與利息）', st.total]);
  if (st.hasIn) sa.push(['收入', st.spIn]);
  sa.push(['信用卡回饋', rebateTotal(y)]);
  const wsS = XLSX.utils.aoa_to_sheet(sa); wsS['!cols'] = [{ wch: 52 }, { wch: 12 }, { wch: 8 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, wsS, 'SUM');
  // 類別 × 月份
  const ca = [['類別', ...[...Array(12)].map((_, i) => `${i + 1}月`), '合計']];
  cs.forEach(c => { const arr = [...Array(12)].map((_, i) => sum(entriesOf(ymOf(y, i + 1)).filter(e => e.c === c.id))); ca.push([c.name, ...arr, r2(arr.reduce((a, b) => a + b, 0))]); });
  ca.push(['當月總結', ...st.months, st.daily]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(ca), '類別統計');
  // 信用貸款
  const la = [['月份', '項目', '金額', '種類', '其中利息']];
  live(yearDoc(y).loans).slice().sort((a, b) => num(a.m) - num(b.m) || num(a.o) - num(b.o)).forEach(l => la.push([`${y}/${num(l.m)}`, String(l.item || ''), num(l.a) || null, loanKind(l) === 'fee' ? '費用' : '每月還款', loanKind(l) === 'pay' && num(l.i) ? num(l.i) : null]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(la), '信用貸款');
  // 信用卡回饋
  const reb = yearDoc(y).rebates || {}, kc = cards();
  const ra = [['月份', ...kc.map(c => c.name), '合計']];
  for (let m = 1; m <= 12; m++) { const arr = kc.map(c => num((reb[c.id] || {})[String(m)]) || null); ra.push([`${m}月`, ...arr, r2(arr.reduce((a, b) => a + (b || 0), 0))]); }
  ra.push(['合計', ...kc.map(c => r2(Object.values(reb[c.id] || {}).reduce((a, b) => a + num(b), 0))), rebateTotal(y)]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(ra), '信用卡回饋');
  // 固定支出
  const fx = yearDoc(y).fixed || {}, fc = fixedItems();
  const fa = [['月份', ...fc.map(c => c.name), '合計']];
  for (let m = 1; m <= 12; m++) { const arr = fc.map(c => num((fx[c.id] || {})[String(m)]) || null); fa.push([`${m}月`, ...arr, r2(arr.reduce((a, b) => a + (b || 0), 0))]); }
  fa.push(['合計', ...fc.map(c => r2(Object.values(fx[c.id] || {}).reduce((a, b) => a + num(b), 0))), fixedTotal(y)]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(fa), '固定支出');
  return wb;
}
$('x-xlsx').addEventListener('click', async () => {
  const y = S.year, btn = $('x-xlsx');
  btn.disabled = true;
  try {
    const XLSX = await loadXLSX();
    const buf = XLSX.write(buildWorkbook(XLSX, y), { type: 'array', bookType: 'xlsx' });
    await save(`${y}.xlsx`, buf);
  } catch (e) { toast('Excel 匯出沒有成功，請檢查網路後再試一次。'); }
  btn.disabled = false;
});

/* ---------- 啟動 ---------- */
const WIDE = !!(window.matchMedia && window.matchMedia('(min-width: 900px)').matches);
// 上次用的記帳方式；沒有紀錄時，電腦開表格、手機開快速記帳
function startMode() {
  let mode = null; try { mode = localStorage.getItem('ledger.mmode'); } catch (e) {}
  return ['table', 'list', 'quick'].includes(mode) ? mode : (WIDE ? 'table' : 'quick');
}
function route() {
  const v = (location.hash || '').slice(1);
  S.view = VIEWS.includes(v) ? v : (startMode() === 'quick' ? 'add' : 'month');
  schedule();
}
window.addEventListener('hashchange', route);
async function connect() {
  // store.js 是 module，可能比這個檔案晚就緒；等它發出 backend-ready（最多 20 秒）
  const b = window.backend || await new Promise(res => {
    window.addEventListener('backend-ready', () => res(window.backend || null), { once: true });
    setTimeout(() => res(window.backend || null), 20000);
  });
  if (!b || typeof b.use !== 'function') { dbTried = true; return schedule(); }
  b.use('downloads').then(x => { dl = x || null; schedule(); }, () => {});
  try { db = await b.use('db'); } catch (e) { db = null; }
  dbTried = true;
  if (!db) return schedule();
  loadTimer = setTimeout(() => { slow = true; updateStatus(); }, 10000);
  try { subscribe(); } catch (e) { dead = true; }
  schedule();
}
function start(saved) {
  saved = saved || {};
  const s = saved.S || {};
  if (isYmd(s.date)) S.date = s.date;
  if (/^\d{4}-\d{2}$/.test(s.ym || '')) S.ym = s.ym;
  if (Number.isInteger(s.year)) S.year = s.year;
  S.mmode = startMode() === 'list' ? 'list' : 'table';
  if (s.cmode === 'loan') S.cmode = 'loan';
  if (typeof s.cat === 'string') S.cat = s.cat;
  const dft = saved.draft || {};
  if (typeof dft.amt === 'string') $('f-amt').value = dft.amt;
  if (typeof dft.note === 'string') $('f-note').value = dft.note;
  route(); render(); connect();
}
start({});
})();
