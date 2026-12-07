/* Tuck Shop, Phase 1 (water pilot). Plain JS, no build step. */
(() => {
'use strict';
const CFG = window.TS_CONFIG || {};
const TZ = 'Asia/Karachi';
const $app = document.getElementById('app');
const $tabs = document.getElementById('tabs');
const $who = document.getElementById('who');
document.getElementById('shopName').textContent = CFG.shopName || 'Tuck Shop';

// ---------- tiny helpers ----------
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(9)) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}
function fill(node, ...kids) { node.replaceChildren(...kids.flat(9).filter(k => k != null && k !== false)); }
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const money = n => 'Rs ' + Math.round(Number(n) || 0).toLocaleString('en-PK');
const fmtTime = d => new Intl.DateTimeFormat('en-PK', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(d));
const fmtDT = d => new Intl.DateTimeFormat('en-PK', { timeZone: TZ, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(d));
const fmtDay = s => new Intl.DateTimeFormat('en-PK', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(s + 'T00:00:00Z'));
function dayOf(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function addDays(s, n) { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));
const store = {
  get(k, d) { try { const v = localStorage.getItem('ts_' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ts_' + k, JSON.stringify(v)); } catch {} }
};
let toastT;
function toast(msg, bad) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(toastT); toastT = setTimeout(() => (t.className = ''), bad ? 4000 : 2200);
}
function errMsg(e) { return (e && (e.message || e.error_description || e.hint)) || String(e); }
function isNetErr(e) { const m = errMsg(e).toLowerCase(); return m.includes('fetch') || m.includes('network') || m.includes('timeout') || !navigator.onLine; }

// In-page dialog (alert/confirm/prompt are unreliable in installed web apps)
function ask({ title, text, input, confirm = 'OK', cancel = 'Cancel', danger }) {
  return new Promise(res => {
    const d = document.getElementById('dlg'), f = document.getElementById('dlgForm');
    fill(f, );
    f.append(el('h3', {}, title));
    if (text) f.append(el('p', { class: 'muted' }, text));
    let inp;
    if (input) { inp = el('input', { type: input.type || 'text', placeholder: input.placeholder || '', inputmode: input.inputmode, required: true }); f.append(inp); }
    const ok = el('button', { class: danger ? 'primary danger' : 'primary', value: 'ok' }, confirm);
    f.append(el('div', { class: 'row' }, cancel ? el('button', { class: 'ghost', value: 'cancel', formnovalidate: true }, cancel) : null, ok));
    d.onclose = () => res(d.returnValue === 'ok' ? (inp ? inp.value.trim() : true) : null);
    d.returnValue = ''; d.showModal(); if (inp) inp.focus();
  });
}

// ---------- setup check ----------
if (!CFG.supabaseUrl || !CFG.supabaseAnonKey || !window.supabase) {
  fill($app, el('div', { class: 'card' }, el('h1', {}, 'Almost ready'),
    el('p', {}, !window.supabase ? 'Could not load the app. Check the internet connection and reload.' : 'The database connection is not set up yet (config.js).')));
  return;
}
const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, { auth: { persistSession: true, autoRefreshToken: true } });

// ---------- state ----------
const S = { session: null, me: null, products: store.get('products', []), view: null, names: {} };
const byId = id => S.products.find(p => p.id === id);
const byCode = code => S.products.find(p => p.barcode && p.barcode === code);
const pname = id => (byId(id) || {}).name || 'Unknown item';

async function loadProducts() {
  const { data, error } = await sb.from('products').select('*').order('name');
  if (!error && data) { S.products = data; store.set('products', data); }
}
async function fetchAll(build) { // pages past PostgREST's 1000-row cap
  let out = [], from = 0;
  for (;;) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw error;
    out = out.concat(data); if (data.length < 1000) return out; from += 1000;
  }
}

// ---------- offline-first sale queue ----------
let flushing = false;
const pending = () => store.get('pending', []);
async function flush() {
  if (flushing) return; flushing = true;
  try {
    let q = pending();
    for (const s of q.slice()) {
      const { error } = await sb.rpc('record_sale', { p_client_id: s.client_id, p_sold_at: s.sold_at, p_items: s.items.map(i => ({ p: i.p, q: i.q })) });
      if (error) {
        if (isNetErr(error)) break;
        s.error = errMsg(error); store.set('pending', q); continue;
      }
      q = q.filter(x => x.client_id !== s.client_id); store.set('pending', q);
    }
  } finally { flushing = false; if (S.view === 'sell') refreshSellHeader(); }
}
setInterval(() => { if (pending().length) flush(); }, 15000);
window.addEventListener('online', flush);

// ---------- barcode scanner ----------
const Scanner = (() => {
  let stream = null, running = false, timer = null, detector = null, zx = null, canvas = null;
  let last = '', lastSeen = 0;
  async function getDetector() {
    if ('BarcodeDetector' in window) {
      try {
        const fm = await window.BarcodeDetector.getSupportedFormats();
        const want = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf'].filter(f => fm.includes(f));
        if (want.length) { detector = new window.BarcodeDetector({ formats: want }); return; }
      } catch {}
    }
    if (!window.ZXing) await new Promise((ok, bad) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js'; s.onload = ok; s.onerror = bad; document.head.append(s); });
    const Z = window.ZXing, hints = new Map();
    hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E, Z.BarcodeFormat.CODE_128]);
    hints.set(Z.DecodeHintType.TRY_HARDER, true);
    zx = new Z.MultiFormatReader(); zx.setHints(hints); canvas = document.createElement('canvas');
  }
  async function detect(video) {
    if (detector) { const r = await detector.detect(video); return r[0] && r[0].rawValue; }
    const Z = window.ZXing, w = video.videoWidth, h = video.videoHeight; if (!w) return null;
    const cw = Math.min(w, 960), ch = Math.round(h * cw / w); canvas.width = cw; canvas.height = ch;
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0, cw, ch);
    try { return zx.decode(new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(canvas)))).getText(); } catch { return null; }
  }
  async function start(video, onCode, onMsg) {
    stop();
    try {
      if (!detector && !zx) await getDetector();
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    } catch (e) { onMsg(e && e.name === 'NotAllowedError' ? 'Camera blocked. Allow camera for this site in the browser settings.' : 'Camera not available. Use the buttons below.'); return false; }
    video.srcObject = stream; video.setAttribute('playsinline', ''); video.muted = true; await video.play().catch(() => {});
    running = true; onMsg('');
    const tick = async () => {
      if (!running) return;
      try {
        const code = await detect(video), now = Date.now();
        if (code) {
          if (code !== last || now - lastSeen > 1500) { last = code; onCode(code); }
          lastSeen = now;
        }
      } catch {}
      timer = setTimeout(tick, detector ? 90 : 160);
    };
    tick(); return true;
  }
  function stop() { running = false; clearTimeout(timer); if (stream) stream.getTracks().forEach(t => t.stop()); stream = null; }
  return { start, stop, get on() { return running; } };
})();
document.addEventListener('visibilitychange', () => { if (document.hidden) Scanner.stop(); });
let audio;
function beep(ok = true) {
  try { navigator.vibrate && navigator.vibrate(ok ? 50 : [80, 60, 80]); } catch {}
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const o = audio.createOscillator(), g = audio.createGain(); o.frequency.value = ok ? 1500 : 300;
    g.gain.value = .12; o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + (ok ? .08 : .25));
  } catch {}
}
// A camera box + manual fallback, reused by sell, stock-in, spot check and products
function camBox(onCode) {
  const video = el('video', { muted: true, playsinline: true });
  const msg = el('div', { class: 'camMsg' });
  const box = el('div', { class: 'cam' }, video, el('div', { class: 'aim' }), msg);
  const startBtn = el('button', { class: 'primary', onclick: go }, 'Start camera');
  msg.append(startBtn);
  async function go() {
    fill(msg, 'Starting camera…');
    const ok = await Scanner.start(video, code => { box.classList.add('flash'); setTimeout(() => box.classList.remove('flash'), 180); onCode(code); },
      m => { fill(msg, m); if (m && !Scanner.on) msg.append(el('br'), el('button', { onclick: go }, 'Try again')); });
    if (ok) store.set('camOn', true);
  }
  if (store.get('camOn', false)) setTimeout(go, 50);
  return box;
}

// ---------- auth ----------
const loginEmail = u => `${u.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '')}@${CFG.loginDomain || 'staff.tuckshop.app'}`;
function viewLogin(mode = 'in') {
  setTabs([]);
  fill($who, );
  const name = el('input', { autocomplete: 'name' });
  const user = el('input', { autocomplete: 'username', autocapitalize: 'none', placeholder: 'e.g. ali' });
  const pin = el('input', { type: 'password', inputmode: 'numeric', autocomplete: mode === 'in' ? 'current-password' : 'new-password', placeholder: '6 digits or more' });
  const btn = el('button', { class: 'primary big', type: 'submit' }, mode === 'in' ? 'Sign in' : 'Create my login');
  const form = el('form', { class: 'card login', onsubmit: async e => {
    e.preventDefault(); btn.disabled = true;
    try {
      if (!user.value.trim() || pin.value.length < 6) throw new Error('Enter a username and a PIN of at least 6 digits.');
      if (mode === 'in') {
        const { error } = await sb.auth.signInWithPassword({ email: loginEmail(user.value), password: pin.value });
        if (error) throw new Error(error.message.includes('Invalid') ? 'Wrong username or PIN.' : error.message);
      } else {
        if (!name.value.trim()) throw new Error('Enter your name.');
        const { error } = await sb.auth.signUp({ email: loginEmail(user.value), password: pin.value, options: { data: { name: name.value.trim(), username: user.value.trim().toLowerCase() } } });
        if (error) throw new Error(error.message.includes('registered') ? 'That username is taken.' : error.message);
      }
      await boot();
    } catch (err) { toast(errMsg(err), true); btn.disabled = false; }
  } },
    el('h1', {}, mode === 'in' ? 'Sign in' : 'Create a login'),
    mode === 'up' ? [el('label', {}, 'Your name'), name] : null,
    el('label', {}, 'Username'), user, el('label', {}, 'PIN'), pin,
    el('div', { style: 'margin-top:16px' }, btn),
    el('p', { class: 'muted small' }, mode === 'in' ? 'New here? ' : 'Already have a login? ',
      el('a', { href: '#', onclick: e => { e.preventDefault(); viewLogin(mode === 'in' ? 'up' : 'in'); } }, mode === 'in' ? 'Create a login' : 'Sign in')),
    mode === 'up' ? el('p', { class: 'muted small' }, 'The owner approves new logins before they can be used.') : null);
  fill($app, form);
}
async function signOut() { Scanner.stop(); await sb.auth.signOut(); S.me = null; viewLogin(); }

// ---------- navigation ----------
const ROLE_TABS = {
  owner: [['dash', 'Dashboard'], ['activity', 'Activity'], ['stock', 'Stock'], ['products', 'Products'], ['staff', 'Staff'], ['sell', 'Sell']],
  manager: [['stockin', 'Stock in'], ['check', 'Spot check'], ['products', 'Products']],
  seller: [['sell', 'Sell']]
};
function setTabs(list) {
  $tabs.hidden = list.length < 2; fill($tabs, ...list.map(([k, t]) => el('button', { class: S.view === k ? 'on' : '', onclick: () => go(k) }, t)));
}
const VIEWS = {};
function go(view) {
  Scanner.stop(); S.view = view; location.hash = view;
  setTabs(ROLE_TABS[S.me.role] || []);
  fill($app, el('p', { class: 'muted pad' }, 'Loading…'));
  Promise.resolve(VIEWS[view]()).catch(e => fill($app, el('div', { class: 'banner bad' }, 'Could not load: ' + errMsg(e))));
  window.scrollTo(0, 0);
}

async function boot() {
  const { data } = await sb.auth.getSession(); S.session = data.session;
  if (!S.session) return viewLogin();
  const { data: me, error } = await sb.from('profiles').select('*').eq('id', S.session.user.id).maybeSingle();
  if (error && isNetErr(error) && store.get('me')) S.me = store.get('me'); else S.me = me;
  if (!S.me) return viewLogin();
  store.set('me', S.me);
  fill($who, el('span', {}, S.me.name || S.me.username), el('button', { onclick: signOut }, 'Sign out'));
  if (S.me.role === 'pending' || S.me.role === 'disabled') {
    setTabs([]);
    fill($app, el('div', { class: 'card' }, el('h1', {}, S.me.role === 'pending' ? 'Waiting for approval' : 'Login switched off'),
      el('p', {}, S.me.role === 'pending' ? 'Ask the owner to approve your login in the Staff screen, then tap Check again.' : 'Ask the owner if this is a mistake.'),
      el('button', { class: 'primary', onclick: boot }, 'Check again')));
    return;
  }
  await loadProducts();
  flush();
  const tabs = ROLE_TABS[S.me.role].map(t => t[0]);
  const want = location.hash.slice(1);
  go(tabs.includes(want) ? want : tabs[0]);
}

// ========== SELL ==========
let cart = [];
let sellHeader = null;
async function refreshSellHeader() {
  if (!sellHeader) return;
  const today = dayOf();
  const [{ data: sales }, { data: closings }] = await Promise.all([
    sb.from('sales').select('id,sold_at,total,units,voided_at,void_reason,after_close,created_by,business_day,sale_items(product_id,qty,price)').gte('business_day', addDays(today, -1)).order('sold_at', { ascending: false }),
    sb.from('closings').select('*').gte('business_day', addDays(today, -1))
  ]);
  const todays = (sales || []).filter(s => s.business_day === today);
  const closed = (closings || []).find(c => c.business_day === today);
  const yClosed = (closings || []).find(c => c.business_day === addDays(today, -1));
  const ySales = (sales || []).some(s => s.business_day === addDays(today, -1));
  const pend = pending();
  const live = todays.filter(s => !s.voided_at);
  const tot = live.reduce((a, s) => a + Number(s.total), 0) + pend.reduce((a, s) => a + s.total, 0);
  const n = live.length + pend.length;
  S.closedToday = closed;
  fill(sellHeader, 
    ySales && !yClosed ? el('div', { class: 'banner warn row' }, el('span', { class: 'grow' }, 'Yesterday was not closed.'),
      el('button', { onclick: () => closeDay(addDays(today, -1)) }, 'Close yesterday')) : null,
    closed ? el('div', { class: 'banner ok' }, `Today closed at ${fmtTime(closed.closed_at)}: ${plural(closed.sales_count, 'sale')}, ${money(closed.total)}.`) : null,
    pend.length ? el('div', { class: 'small muted', style: 'margin-bottom:8px' }, pend.some(p => p.error) ? 'Problem saving a sale: ' + pend.find(p => p.error).error
      : `${plural(pend.length, 'sale')} saving… ${navigator.onLine ? '' : '(no internet, will save when it is back)'}`) : null
  );
  const sum = document.getElementById('todaySum');
  if (sum) sum.textContent = `${money(tot)} · ${plural(n, 'sale')}`;
  const cb = document.getElementById('closeBtn'); if (cb) cb.hidden = !!closed;
  const list = document.getElementById('todayList');
  if (list) {
    fill(list, [...pend.slice().reverse().map(s => saleRow({ ...s, sold_at: s.sold_at, sale_items: s.items.map(i => ({ product_id: i.p, qty: i.q, price: i.price })) }, true)),
      ...todays.map(s => saleRow(s, false))].slice(0, 8));
    if (!list.children.length) list.append(el('p', { class: 'muted' }, 'No sales yet today.'));
  }
  renderCart();
}
function logText(l) {
  const n = l.new || {}, o = l.old || {};
  if (l.action === 'added') return `added product ${n.name}: cost ${money(n.cost)}, price ${money(n.price)}`;
  const ch = [];
  if (o.name !== n.name) ch.push(`renamed ${o.name} to ${n.name}`);
  if (Number(o.price) !== Number(n.price)) ch.push(`price ${money(o.price)} → ${money(n.price)}`);
  if (Number(o.cost) !== Number(n.cost)) ch.push(`cost ${money(o.cost)} → ${money(n.cost)}`);
  if (o.barcode !== n.barcode) ch.push('barcode changed');
  if (o.active !== n.active) ch.push(n.active ? 'put back on sale' : 'hidden');
  return `changed ${n.name}: ${ch.join(', ')}`;
}
function itemsText(items) { return items.map(i => `${i.qty} × ${pname(i.product_id)}`).join(', '); }
function saleRow(s, isPending) {
  const mine = s.created_by === S.me.id;
  return el('div', { class: 'row' },
    el('div', { class: 'grow' + (s.voided_at ? ' void' : '') }, el('b', {}, fmtTime(s.sold_at)), ' · ', itemsText(s.sale_items || []),
      s.voided_at ? el('div', { class: 'small' }, 'Cancelled: ' + (s.void_reason || '')) : null),
    el('b', { class: s.voided_at ? 'void' : '' }, money(s.total)),
    isPending ? el('span', { class: 'badge b-warn' }, 'Uploading') :
      (!s.voided_at && (mine || S.me.role === 'owner') && !S.closedToday ? el('button', { class: 'chip danger', onclick: () => voidSale(s) }, 'Cancel') : null));
}
async function voidSale(s) {
  const why = await ask({ title: 'Cancel this sale?', text: `${fmtTime(s.sold_at)} · ${money(s.total)}. The owner will see this cancellation and the reason.`, input: { placeholder: 'Reason, e.g. scanned twice' }, confirm: 'Cancel sale', cancel: 'Keep it' });
  if (!why) return;
  const { error } = await sb.rpc('void_sale', { p_sale: s.id, p_reason: why });
  if (error) return toast(errMsg(error), true);
  toast('Sale cancelled'); refreshSellHeader();
}
async function closeDay(day) {
  const today = dayOf();
  const ok = await ask({ title: day === today ? 'Close today?' : `Close ${fmtDay(day)}?`, text: 'After closing, no more sales can be added for this day. The owner sees the exact closing time.', confirm: 'Close day' });
  if (!ok) return;
  await flush();
  if (pending().length) return toast('Some sales are still uploading. Connect to the internet first.', true);
  const { data, error } = await sb.rpc('close_day', { p_day: day });
  if (error) return toast(errMsg(error), true);
  toast(`Closed: ${plural(data.sales_count, 'sale')}, ${money(data.total)}`); refreshSellHeader();
}
function addToCart(p, q = 1) {
  const line = cart.find(l => l.p === p.id);
  if (line) line.q += q; else cart.push({ p: p.id, q, price: Number(p.price) });
  cart = cart.filter(l => l.q > 0); renderCart();
}
function renderCart() {
  const box = document.getElementById('cart'); if (!box) return;
  const total = cart.reduce((a, l) => a + l.q * l.price, 0);
  fill(box, 
    cart.length ? el('ul', {}, cart.map(l => el('li', {},
      el('span', { class: 'nm' }, pname(l.p), el('br'), el('span', { class: 'small muted' }, money(l.price) + ' each')),
      el('span', { class: 'qty' }, el('button', { onclick: () => { l.q--; cart = cart.filter(x => x.q > 0); renderCart(); }, 'aria-label': 'One less' }, '−'), el('b', {}, l.q),
        el('button', { onclick: () => { l.q++; renderCart(); }, 'aria-label': 'One more' }, '+'))))) : el('p', { class: 'muted' }, 'Scan a bottle or tap a button to start a sale.'),
    el('div', { class: 'total' }, el('span', {}, 'Total'), el('span', {}, money(total))),
    el('button', { class: 'primary big', disabled: !cart.length || !!S.closedToday, onclick: completeSale }, S.closedToday ? 'Day is closed' : cart.length ? `Done · ${money(total)}` : 'Done'),
    cart.length ? el('button', { class: 'ghost', style: 'width:100%;margin-top:6px', onclick: () => { cart = []; renderCart(); } }, 'Clear') : null);
}
function completeSale() {
  if (!cart.length) return;
  const sale = { client_id: uuid(), sold_at: new Date().toISOString(), items: cart.map(l => ({ ...l })), total: cart.reduce((a, l) => a + l.q * l.price, 0), created_by: S.me.id };
  store.set('pending', pending().concat(sale));
  cart = []; toast('Sale saved · ' + money(sale.total));
  refreshSellHeader(); flush();
}
VIEWS.sell = async () => {
  sellHeader = el('div');
  const tiles = el('div', { class: 'tiles' }, S.products.filter(p => p.active).map(p =>
    el('button', { class: 'tile', onclick: () => { if (S.closedToday) return toast('Today is closed', true); addToCart(p); } }, p.name, el('small', {}, money(p.price)))));
  const cam = camBox(code => {
    if (S.closedToday) { beep(false); return toast('Today is closed', true); }
    const p = byCode(code);
    if (!p || !p.active) { beep(false); return toast(`Barcode ${code} is not in the product list. Tell the owner.`, true); }
    beep(); addToCart(p);
  });
  fill($app, sellHeader, cam,
    S.products.some(p => p.active) ? tiles : el('div', { class: 'banner warn' }, 'No products yet. The owner adds them in Products.'),
    el('div', { class: 'card cart', id: 'cart' }),
    el('div', { class: 'row', style: 'margin-top:18px' }, el('h2', { class: 'grow', style: 'margin:0' }, 'Today'), el('b', { id: 'todaySum' })),
    el('div', { class: 'card list', id: 'todayList' }),
    el('button', { class: 'big', id: 'closeBtn', style: 'margin-top:8px', onclick: () => closeDay(dayOf()) }, 'Close day'),
    el('p', { class: 'muted small' }, 'Tap Close day once, when the shop closes for the night.'));
  renderCart(); await refreshSellHeader();
};

// ========== MANAGER / OWNER: STOCK IN ==========
function productPicker(onPick, { label = 'Product' } = {}) {
  const sel = el('select', { onchange: () => onPick(byId(sel.value)) }, el('option', { value: '' }, 'Choose…'), S.products.filter(p => p.active).map(p => el('option', { value: p.id }, p.name)));
  const cam = camBox(code => {
    const p = byCode(code);
    if (!p) {
      beep(false);
      ask({ title: 'New barcode', text: `Barcode ${code} is not in the product list. Add it as a new product?`, confirm: 'Add product', cancel: 'Not now' })
        .then(ok => { if (ok) { store.set('newCode', code); go('products'); } });
      return;
    }
    beep(); sel.value = p.id; onPick(p);
  });
  return { node: el('div', {}, cam, el('label', {}, label), sel), set: id => (sel.value = id || '') };
}
VIEWS.stockin = async () => {
  let prod = null;
  const qty = el('input', { type: 'number', inputmode: 'numeric', min: 1, placeholder: 'How many bottles' });
  const cost = el('input', { type: 'number', inputmode: 'decimal', min: 0, step: '0.01' });
  const note = el('input', { placeholder: 'Supplier or bill no. (optional)' });
  const picker = productPicker(p => { prod = p; cost.value = p ? p.cost : ''; qty.focus(); });
  const recent = el('div', { class: 'card list' });
  const save = el('button', { class: 'primary big', onclick: async () => {
    const q = parseInt(qty.value, 10), c = Number(cost.value);
    if (!prod) return toast('Choose or scan a product', true);
    if (!(q > 0)) return toast('Enter how many', true);
    if (!(c >= 0) || cost.value === '') return toast('Enter the cost per item', true);
    save.disabled = true;
    const { error } = await sb.rpc('add_stock', { p_product: prod.id, p_qty: q, p_unit_cost: c, p_note: note.value.trim() });
    save.disabled = false;
    if (error) return toast(errMsg(error), true);
    toast(`Added ${q} × ${prod.name}`); qty.value = ''; note.value = ''; picker.set(''); prod = null; loadRecent();
  } }, 'Save stock');
  async function loadRecent() {
    const { data } = await sb.from('stock_in').select('*').order('created_at', { ascending: false }).limit(15);
    fill(recent, ...(data || []).map(r => el('div', { class: 'row' }, el('span', { class: 'grow' }, el('b', {}, fmtDT(r.created_at)), ' · ', `${r.qty} × ${pname(r.product_id)}`, r.note ? el('span', { class: 'muted' }, ' · ' + r.note) : null), el('span', {}, money(r.qty * r.unit_cost)))));
    if (!recent.children.length) recent.append(el('p', { class: 'muted' }, 'Nothing added yet.'));
  }
  fill($app, el('h1', {}, 'Stock in'), el('p', { class: 'muted' }, 'Scan one bottle of the brand that arrived, then type how many. The date and time are recorded automatically.'),
    el('div', { class: 'card' }, picker.node, el('div', { class: 'grid2' }, el('div', {}, el('label', {}, 'Quantity'), qty), el('div', {}, el('label', {}, 'Cost per item (Rs)'), cost)),
      el('label', {}, 'Note'), note, el('div', { style: 'margin-top:14px' }, save)),
    el('h2', {}, 'Recent stock in'), recent);
  loadRecent();
};

// ========== SPOT CHECK ==========
VIEWS.check = async () => {
  let prod = null;
  const counted = el('input', { type: 'number', inputmode: 'numeric', min: 0, placeholder: 'Bottles on the shelf' });
  const result = el('div');
  const picker = productPicker(p => { prod = p; fill(result, ); counted.focus(); });
  const btn = el('button', { class: 'primary big', onclick: async () => {
    const n = parseInt(counted.value, 10);
    if (!prod) return toast('Choose or scan a product', true);
    if (!(n >= 0)) return toast('Enter the count', true);
    btn.disabled = true;
    const { data, error } = await sb.rpc('spot_check', { p_product: prod.id, p_counted: n });
    btn.disabled = false;
    if (error) return toast(errMsg(error), true);
    const gap = data.counted - data.expected;
    fill(result, el('div', { class: 'banner ' + (gap === 0 ? 'ok' : gap < 0 ? 'bad' : 'warn') },
      gap === 0 ? `${prod.name}: matches. ${data.counted} on the shelf, as expected.` :
      `${prod.name}: should be ${data.expected}, counted ${data.counted}. ${Math.abs(gap)} ${gap < 0 ? 'missing' : 'extra'} (${money(Math.abs(gap) * prod.price)} at sale price).`));
    counted.value = '';
  } }, 'Save count');
  fill($app, el('h1', {}, 'Spot check'), el('p', { class: 'muted' }, 'Count every bottle of one brand, including any in the fridge and the back. The app shows the result after you save.'),
    el('div', { class: 'card' }, picker.node, el('label', {}, 'Counted'), counted, el('div', { style: 'margin-top:14px' }, btn)), result);
};

// ========== OWNER: DASHBOARD ==========
const PERIODS = [['today', 'Today'], ['yday', 'Yesterday'], ['7d', 'Last 7 days'], ['month', 'This month'], ['lmonth', 'Last month']];
function periodRange(k) {
  const t = dayOf();
  if (k === 'today') return [t, t];
  if (k === 'yday') return [addDays(t, -1), addDays(t, -1)];
  if (k === '7d') return [addDays(t, -6), t];
  if (k === 'month') return [t.slice(0, 8) + '01', t];
  const first = t.slice(0, 8) + '01', lEnd = addDays(first, -1); return [lEnd.slice(0, 8) + '01', lEnd];
}
async function loadNames() {
  const { data } = await sb.from('profiles').select('id,name,username,role');
  (data || []).forEach(p => (S.names[p.id] = p.name || p.username));
  return data || [];
}
const who = id => S.names[id] || 'Someone';
VIEWS.dash = async () => {
  const k = store.get('period', 'today'); const [from, to] = periodRange(k);
  await Promise.all([loadNames(), loadProducts()]);
  const [sales, closings, checks, levels, stockIns, recentDays, plog] = await Promise.all([
    fetchAll(() => sb.from('sales').select('*,sale_items(*)').gte('business_day', from).lte('business_day', to).order('sold_at')),
    sb.from('closings').select('*').gte('business_day', addDays(from, -7)).lte('business_day', to).then(r => r.data || []),
    sb.from('spot_checks').select('*').order('created_at', { ascending: false }).limit(50).then(r => r.data || []),
    sb.rpc('stock_levels').then(r => r.data || []),
    sb.from('stock_in').select('*').gte('created_at', new Date(Date.parse(from + 'T00:00:00+05:00')).toISOString()).then(r => r.data || []),
    fetchAll(() => sb.from('sales').select('business_day').gte('business_day', addDays(dayOf(), -7))),
    sb.from('product_log').select('*').gte('changed_at', new Date(Date.now() - 7 * 864e5).toISOString()).order('changed_at', { ascending: false }).then(r => r.data || [])
  ]);
  const hadSales = new Set(recentDays.map(r => r.business_day));
  const live = sales.filter(s => !s.voided_at);
  const rev = live.reduce((a, s) => a + Number(s.total), 0), cogs = live.reduce((a, s) => a + Number(s.cost_total), 0);
  const units = live.reduce((a, s) => a + s.units, 0);
  const stockOf = Object.fromEntries(levels.map(l => [l.product_id, l.stock]));
  // per product
  const per = {};
  for (const s of live) for (const i of s.sale_items) {
    const r = per[i.product_id] || (per[i.product_id] = { units: 0, rev: 0, cost: 0 });
    r.units += i.qty; r.rev += i.qty * i.price; r.cost += i.qty * i.cost;
  }
  // per day
  const days = []; for (let d = to; d >= from; d = addDays(d, -1)) days.push(d);
  const closeOf = Object.fromEntries(closings.map(c => [c.business_day, c]));
  const today = dayOf();
  // alerts
  const alerts = [];
  for (let d = addDays(today, -1); d >= addDays(today, -7); d = addDays(d, -1)) if (hadSales.has(d) && !closeOf[d]) alerts.push(['bad', `${fmtDay(d)} had sales but was not closed.`]);
  for (const c of checks.filter(c => !c.applied && c.counted !== c.expected)) {
    const p = byId(c.product_id) || {}, gap = c.counted - c.expected;
    alerts.push([gap < 0 ? 'bad' : 'warn', `Spot check ${fmtDT(c.created_at)} by ${who(c.created_by)}: ${p.name || ''} ${Math.abs(gap)} ${gap < 0 ? 'missing' : 'extra'} (${money(Math.abs(gap) * (p.price || 0))}). Review in Stock.`]);
  }
  for (const l of plog.filter(l => l.changed_by !== S.me.id)) alerts.push(['warn', `${who(l.changed_by)} ${logText(l)} (${fmtDT(l.changed_at)}).`]);
  for (const s of sales.filter(s => s.voided_at)) alerts.push(['warn', `Sale cancelled by ${who(s.voided_by)} at ${fmtDT(s.voided_at)}: ${money(s.total)}, reason “${s.void_reason || ''}”.`]);
  for (const s of sales.filter(s => s.after_close && !s.voided_at)) alerts.push(['warn', `Sale of ${money(s.total)} at ${fmtDT(s.sold_at)} reached the system after the day was closed.`]);
  for (const s of sales.filter(s => !s.voided_at && Date.parse(s.synced_at) - Date.parse(s.sold_at) > 2 * 3600e3)) alerts.push(['warn', `Sale of ${money(s.total)} made at ${fmtDT(s.sold_at)} uploaded late, at ${fmtDT(s.synced_at)} (phone was offline).`]);
  for (const p of S.products.filter(p => p.active && (stockOf[p.id] ?? 0) <= p.low_stock)) alerts.push(['warn', `Low stock: ${p.name}, ${stockOf[p.id] ?? 0} left.`]);
  for (const p of S.products.filter(p => p.active && Number(p.price) < Number(p.cost))) alerts.push(['bad', `${p.name} sells below cost (${money(p.price)} vs ${money(p.cost)}).`]);

  const chips = el('div', { class: 'row', style: 'margin-bottom:12px' }, PERIODS.map(([pk, t]) => el('button', { class: 'chip' + (pk === k ? ' on' : ''), onclick: () => { store.set('period', pk); go('dash'); } }, t)));
  fill($app, 
    el('h1', {}, from === to ? fmtDay(from) : `${fmtDay(from)} to ${fmtDay(to)}`), chips,
    el('div', { class: 'grid4' },
      el('div', { class: 'kpi' }, el('span', {}, 'Sales'), el('b', {}, money(rev)), el('span', {}, plural(live.length, 'sale'))),
      el('div', { class: 'kpi' }, el('span', {}, 'Profit'), el('b', {}, money(rev - cogs)), el('span', {}, rev ? `${Math.round((rev - cogs) / rev * 100)}% margin` : '–')),
      el('div', { class: 'kpi' }, el('span', {}, 'Bottles sold'), el('b', {}, units.toLocaleString()), el('span', {}, `${days.length} day${days.length > 1 ? 's' : ''}`)),
      el('div', { class: 'kpi' }, el('span', {}, 'Stock bought'), el('b', {}, money(stockIns.filter(r => dayOf(new Date(r.created_at)) <= to).reduce((a, r) => a + r.qty * r.unit_cost, 0))), el('span', {}, 'at cost'))),
    el('h2', {}, `Alerts (${alerts.length})`),
    alerts.length ? el('div', {}, alerts.map(([c, t]) => el('div', { class: 'banner ' + c }, t))) : el('div', { class: 'banner ok' }, 'Nothing needs your attention.'),
    el('h2', {}, 'By brand'),
    el('div', { class: 'card scroll' }, el('table', {}, el('tr', {}, el('th', {}, 'Product'), el('th', { class: 'n' }, 'Sold'), el('th', { class: 'n' }, 'Sales'), el('th', { class: 'n' }, 'Profit'), el('th', { class: 'n' }, 'In stock')),
      S.products.map(p => { const r = per[p.id] || { units: 0, rev: 0, cost: 0 }; return el('tr', {}, el('td', {}, p.name), el('td', { class: 'n' }, r.units), el('td', { class: 'n' }, money(r.rev)), el('td', { class: 'n' }, money(r.rev - r.cost)), el('td', { class: 'n' }, stockOf[p.id] ?? 0)); }))),
    el('h2', {}, 'By day'),
    el('div', { class: 'card scroll' }, el('table', {}, el('tr', {}, el('th', {}, 'Day'), el('th', { class: 'n' }, 'Sales'), el('th', { class: 'n' }, 'Amount'), el('th', {}, 'Closed')),
      days.map(d => { const ds = live.filter(s => s.business_day === d), c = closeOf[d];
        return el('tr', {}, el('td', {}, el('a', { href: '#', onclick: e => { e.preventDefault(); store.set('actDay', d); go('activity'); } }, fmtDay(d))), el('td', { class: 'n' }, ds.length), el('td', { class: 'n' }, money(ds.reduce((a, s) => a + Number(s.total), 0))),
          el('td', {}, c ? el('span', {}, `${fmtTime(c.closed_at)} by ${who(c.closed_by)}`, c.business_day !== dayOf(new Date(c.closed_at)) ? el('span', { class: 'badge b-warn' }, ' next day') : null)
            : el('span', { class: 'badge ' + (d === today ? 'b-warn' : 'b-bad') }, d === today ? 'Open' : 'Not closed'))); }))),
    el('p', { class: 'muted small' }, 'Profit = sales minus the cost price of the bottles sold. Expenses come in a later phase.'));
};

// ========== OWNER: ACTIVITY (everything that happened on one day) ==========
VIEWS.activity = async () => {
  const day = store.get('actDay', dayOf());
  const pick = el('input', { type: 'date', value: day, max: dayOf(), onchange: () => { store.set('actDay', pick.value || dayOf()); go('activity'); } });
  await loadNames();
  const start = new Date(Date.parse(day + 'T00:00:00+05:00')).toISOString(), end = new Date(Date.parse(addDays(day, 1) + 'T00:00:00+05:00')).toISOString();
  const [sales, ins, checks, closing, plog] = await Promise.all([
    fetchAll(() => sb.from('sales').select('*,sale_items(*)').eq('business_day', day).order('sold_at')),
    sb.from('stock_in').select('*').gte('created_at', start).lt('created_at', end).then(r => r.data || []),
    sb.from('spot_checks').select('*').gte('created_at', start).lt('created_at', end).then(r => r.data || []),
    sb.from('closings').select('*').eq('business_day', day).maybeSingle().then(r => r.data),
    sb.from('product_log').select('*').gte('changed_at', start).lt('changed_at', end).then(r => r.data || [])
  ]);
  const ev = [];
  for (const l of plog) ev.push([l.changed_at, el('div', { class: 'row' }, el('div', { class: 'grow' }, el('b', {}, fmtTime(l.changed_at)), ` ${who(l.changed_by)} ${logText(l)}`), el('span', { class: 'badge b-warn' }, 'Product'))]);
  for (const s of sales) ev.push([s.sold_at, el('div', { class: 'row' }, el('div', { class: 'grow' + (s.voided_at ? ' void' : '') }, el('b', {}, fmtTime(s.sold_at)), ` Sale by ${who(s.created_by)}: `, itemsText(s.sale_items),
    s.voided_at ? el('div', { class: 'small' }, `Cancelled by ${who(s.voided_by)} at ${fmtTime(s.voided_at)}: ${s.void_reason}`) : null,
    s.after_close ? el('span', { class: 'badge b-warn' }, 'after closing') : null), el('b', { class: s.voided_at ? 'void' : '' }, money(s.total)))]);
  for (const r of ins) ev.push([r.created_at, el('div', { class: 'row' }, el('div', { class: 'grow' }, el('b', {}, fmtTime(r.created_at)), ` Stock in by ${who(r.created_by)}: ${r.qty} × ${pname(r.product_id)}`, r.note ? ` (${r.note})` : ''), el('span', { class: 'badge b-ok' }, '+' + r.qty))]);
  for (const c of checks) { const g = c.counted - c.expected; ev.push([c.created_at, el('div', { class: 'row' }, el('div', { class: 'grow' }, el('b', {}, fmtTime(c.created_at)), ` Spot check by ${who(c.created_by)}: ${pname(c.product_id)} expected ${c.expected}, counted ${c.counted}`), el('span', { class: 'badge ' + (g ? (g < 0 ? 'b-bad' : 'b-warn') : 'b-ok') }, g ? (g > 0 ? '+' : '') + g : 'OK'))]); }
  if (closing) ev.push([closing.closed_at, el('div', { class: 'row' }, el('div', { class: 'grow' }, el('b', {}, fmtTime(closing.closed_at)), ` Day closed by ${who(closing.closed_by)}: ${plural(closing.sales_count, 'sale')}, ${plural(closing.units, 'bottle')}`), el('b', {}, money(closing.total)),
    el('button', { class: 'chip', onclick: async () => { if (!(await ask({ title: 'Reopen this day?', text: 'The seller can add or cancel sales again until it is closed again.', confirm: 'Reopen' }))) return; const { error } = await sb.rpc('reopen_day', { p_day: day }); error ? toast(errMsg(error), true) : go('activity'); } }, 'Reopen'))]);
  ev.sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
  const live = sales.filter(s => !s.voided_at);
  fill($app, el('h1', {}, 'Activity'), el('div', { class: 'row' }, el('div', { class: 'grow' }, pick)),
    el('p', {}, `${fmtDay(day)}: ${plural(live.length, 'sale')}, ${money(live.reduce((a, s) => a + Number(s.total), 0))}. `, closing ? `Closed at ${fmtTime(closing.closed_at)}.` : el('span', { class: 'badge b-warn' }, 'Not closed')),
    el('div', { class: 'card list' }, ev.length ? ev.map(e => e[1]) : el('p', { class: 'muted' }, 'Nothing recorded on this day.')));
};

// ========== OWNER: STOCK ==========
VIEWS.stock = async () => {
  await Promise.all([loadNames(), loadProducts()]);
  const [levels, checks, ins] = await Promise.all([
    sb.rpc('stock_levels').then(r => r.data || []),
    sb.from('spot_checks').select('*').order('created_at', { ascending: false }).limit(30).then(r => r.data || []),
    sb.from('stock_in').select('*').order('created_at', { ascending: false }).limit(30).then(r => r.data || [])
  ]);
  const so = Object.fromEntries(levels.map(l => [l.product_id, l.stock]));
  fill($app, el('h1', {}, 'Stock'),
    el('div', { class: 'card scroll' }, el('table', {}, el('tr', {}, el('th', {}, 'Product'), el('th', { class: 'n' }, 'Should be on shelf'), el('th', { class: 'n' }, 'Value at cost')),
      S.products.map(p => el('tr', {}, el('td', {}, p.name, !p.active ? el('span', { class: 'badge b-warn' }, ' hidden') : null), el('td', { class: 'n' }, so[p.id] ?? 0, (so[p.id] ?? 0) <= p.low_stock ? el('span', { class: 'badge b-warn' }, ' low') : null), el('td', { class: 'n' }, money((so[p.id] ?? 0) * p.cost)))))),
    el('div', { class: 'row' }, el('button', { onclick: () => { VIEWS.stockin(); } }, 'Add stock'), el('button', { onclick: () => { VIEWS.check(); } }, 'Do a spot check')),
    el('h2', {}, 'Spot checks'),
    el('div', { class: 'card list' }, checks.length ? checks.map(c => { const g = c.counted - c.expected, p = byId(c.product_id) || {};
      return el('div', { class: 'row' }, el('div', { class: 'grow' }, el('b', {}, fmtDT(c.created_at)), ` ${p.name || ''} by ${who(c.created_by)}: expected ${c.expected}, counted ${c.counted}`,
        g ? el('div', { class: 'small ' + (g < 0 ? '' : 'muted') }, `${Math.abs(g)} ${g < 0 ? 'missing' : 'extra'}, ${money(Math.abs(g) * (p.price || 0))} at sale price`) : null),
        !g ? el('span', { class: 'badge b-ok' }, 'OK') : c.applied ? el('span', { class: 'badge b-warn' }, 'Stock corrected') :
          el('button', { class: 'chip', onclick: async () => { if (!(await ask({ title: 'Correct the stock?', text: `Set ${p.name} stock to the counted ${c.counted}, so future checks start from the real number. The gap stays on record.`, confirm: 'Correct stock' }))) return; const { error } = await sb.rpc('apply_spot_check', { p_id: c.id }); error ? toast(errMsg(error), true) : go('stock'); } }, 'Correct stock')); })
      : el('p', { class: 'muted' }, 'No spot checks yet.')),
    el('h2', {}, 'Recent stock in'),
    el('div', { class: 'card list' }, ins.length ? ins.map(r => el('div', { class: 'row' }, el('span', { class: 'grow' }, el('b', {}, fmtDT(r.created_at)), ` ${r.qty} × ${pname(r.product_id)} by ${who(r.created_by)}`, r.note ? ` (${r.note})` : ''), el('span', {}, money(r.qty * r.unit_cost))))
      : el('p', { class: 'muted' }, 'No stock added yet.')));
};

// ========== OWNER: PRODUCTS ==========
VIEWS.products = async () => {
  await loadProducts();
  const f = { id: null };
  const name = el('input', { placeholder: 'e.g. Nestle Pure Life 500ml' });
  const code = el('input', { inputmode: 'numeric', placeholder: 'Scan or type' });
  const cost = el('input', { type: 'number', inputmode: 'decimal', min: 0, step: '0.01' });
  const price = el('input', { type: 'number', inputmode: 'decimal', min: 0, step: '0.01' });
  const low = el('input', { type: 'number', inputmode: 'numeric', min: 0, value: 12 });
  const active = el('select', {}, el('option', { value: 'true' }, 'Yes, on sale'), el('option', { value: 'false' }, 'No, hide it'));
  const title = el('h2', {}, 'Add a product');
  const camHolder = el('div');
  function fillForm(p) {
    f.id = p ? p.id : null; title.textContent = p ? 'Edit ' + p.name : 'Add a product';
    name.value = p ? p.name : ''; code.value = p ? p.barcode || '' : ''; cost.value = p ? p.cost : ''; price.value = p ? p.price : ''; low.value = p ? p.low_stock : 12; active.value = String(p ? p.active : true);
    title.scrollIntoView({ behavior: 'smooth' });
  }
  const save = el('button', { class: 'primary big', onclick: async () => {
    const row = { name: name.value.trim(), barcode: code.value.trim() || null, cost: Number(cost.value || 0), price: Number(price.value), low_stock: parseInt(low.value || '0', 10), active: active.value === 'true', updated_at: new Date().toISOString() };
    if (!row.name) return toast('Enter a name', true);
    if (!(row.price > 0)) return toast('Enter the sale price', true);
    save.disabled = true;
    const { error } = f.id ? await sb.from('products').update(row).eq('id', f.id) : await sb.from('products').insert(row);
    save.disabled = false;
    if (error) return toast(error.code === '23505' ? 'Another product already has this barcode.' : errMsg(error), true);
    toast('Saved'); go('products');
  } }, 'Save product');
  const newCode = store.get('newCode', null);
  if (newCode) { store.set('newCode', null); setTimeout(() => { fillForm(null); code.value = newCode; name.focus(); }, 0); }
  fill($app, el('h1', {}, 'Products'),
    el('div', { class: 'card scroll' }, el('table', {}, el('tr', {}, el('th', {}, 'Product'), el('th', { class: 'n' }, 'Cost'), el('th', { class: 'n' }, 'Price'), el('th', { class: 'n' }, 'Margin'), el('th', {}, '')),
      S.products.length ? S.products.map(p => el('tr', {}, el('td', {}, p.name, el('div', { class: 'small muted' }, p.barcode || 'no barcode', !p.active ? ' · hidden' : '')),
        el('td', { class: 'n' }, money(p.cost)), el('td', { class: 'n' }, money(p.price)), el('td', { class: 'n' }, p.price > 0 ? Math.round((p.price - p.cost) / p.price * 100) + '%' : '–'),
        el('td', { class: 'n' }, el('button', { class: 'chip', onclick: () => fillForm(p) }, 'Edit')))) : el('tr', {}, el('td', { colspan: 5, class: 'muted' }, 'No products yet. Add your water brands below.')))),
    title,
    el('div', { class: 'card' }, el('label', {}, 'Name (brand and size)'), name,
      el('label', {}, 'Barcode'), el('div', { class: 'row' }, el('div', { class: 'grow' }, code), el('button', { onclick: () => fill(camHolder, camBox(c => { beep(); code.value = c; Scanner.stop(); fill(camHolder, ); toast('Barcode captured'); })) }, 'Scan')), camHolder,
      el('div', { class: 'grid2' }, el('div', {}, el('label', {}, 'Cost price (Rs)'), cost), el('div', {}, el('label', {}, 'Sale price (Rs)'), price)),
      el('div', { class: 'grid2' }, el('div', {}, el('label', {}, 'Warn when stock is at'), low), el('div', {}, el('label', {}, 'On sale'), active)),
      el('div', { style: 'margin-top:14px' }, save), el('button', { class: 'ghost', style: 'width:100%;margin-top:6px', onclick: () => fillForm(null) }, 'New product instead')),
    el('p', { class: 'muted small' }, 'A price change applies to sales from now on. Past sales keep the price and cost they were sold at.',
      S.me.role === 'manager' ? ' The owner sees every product you add or change.' : ''));
};

// ========== OWNER: STAFF ==========
VIEWS.staff = async () => {
  const people = (await loadNames()).sort((a, b) => (a.role === 'pending' ? -1 : 0) - (b.role === 'pending' ? -1 : 0));
  const ROLES = [['seller', 'Seller (sells)'], ['manager', 'Manager (stock in, spot checks)'], ['pending', 'Waiting'], ['disabled', 'Switched off']];
  fill($app, el('h1', {}, 'Staff'),
    el('p', { class: 'muted' }, 'Each person opens this app on their phone, taps "Create a login" and picks a username and PIN. They then appear here for you to approve.'),
    el('div', { class: 'card list' }, people.map(p => {
      if (p.id === S.me.id) return el('div', {}, el('b', {}, p.name || p.username), el('span', { class: 'muted' }, ` (${p.username}) · Owner, that's you`));
      const sel = el('select', {}, ROLES.map(([v, t]) => el('option', { value: v }, t))); sel.value = p.role;
      return el('div', {}, el('div', {}, el('b', {}, p.name || p.username), el('span', { class: 'muted' }, ` (${p.username})`), p.role === 'pending' ? el('span', { class: 'badge b-warn' }, ' new') : null),
        el('div', { class: 'row', style: 'margin-top:6px' }, el('div', { class: 'grow' }, sel),
          el('button', { class: 'primary', onclick: async () => { const { error } = await sb.rpc('set_staff', { p_user: p.id, p_role: sel.value, p_name: '' }); error ? toast(errMsg(error), true) : (toast('Saved'), go('staff')); } }, 'Save')));
    })));
};

// ---------- start ----------
sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_OUT') viewLogin(); });
boot().catch(e => fill($app, el('div', { class: 'banner bad' }, 'Could not start: ' + errMsg(e))));
})();
