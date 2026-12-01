// Instant pages (Sam, 2026-12-01: "click, and you're in"). Every read the app makes (table reads,
// a few read-only RPCs, the share report and Discover's dictionaries) is kept in memory and in this
// browser's IndexedDB. The next time the same read is made, the kept answer comes back at once and the
// real one is fetched in the background; if it differs, onStale() redraws the page quietly.
// After any write the app goes network-first for a few seconds, so a page redrawn after a save never
// shows the old data. Everything kept is cleared on sign-out, and belongs to one signed-in person.
const MEM = new Map();   // key → { r, s, at, uid }
const DB = "stellar-os-instant", STORE = "reads", MAX = 600, MAX_AGE = 14 * 864e5, NET_FIRST_MS = 8000;
const RPC_READS = new Set(["campaign_wrapup", "campaign_invoice_plan", "figma_token_expiry", "duplicate_campaign_preview"]);
// Live things that poll or change by the second are always read fresh (and never trigger a redraw).
const NO_KEEP = new Set(["notifications", "campaign_messages", "campaign_visits", "link_jobs", "link_job_items"]);
let owner = null, netFirstUntil = 0, onStale = () => {}, persistTimer = null;
const dirty = new Set();

const clone = (x) => (typeof structuredClone === "function" ? structuredClone(x) : JSON.parse(JSON.stringify(x)));
// What decides "changed": the data, without parts that differ on every answer (signed links, timestamps).
const sig = (r) => JSON.stringify([r.count ?? null, r.data && typeof r.data === "object" && !Array.isArray(r.data) ? { ...r.data, covers: undefined, generated_at: undefined } : r.data]);

function idb() {
  return new Promise((res, rej) => {
    const q = indexedDB.open(DB, 1);
    q.onupgradeneeded = () => q.result.createObjectStore(STORE);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    const keys = [...dirty]; dirty.clear();
    try {
      const db = await idb();
      const tx = db.transaction(STORE, "readwrite"), st = tx.objectStore(STORE);
      for (const k of keys) { const v = MEM.get(k); if (v) st.put(v, k); else st.delete(k); }
    } catch { /* private mode or blocked: memory only */ }
  }, 1500);
}
function trim() {
  if (MEM.size <= MAX) return;
  const old = [...MEM.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, MEM.size - MAX);
  for (const [k] of old) { MEM.delete(k); dirty.add(k); }
}

// Before the first page: load what this person's browser kept last time.
export async function loadKept(uid) {
  owner = uid ?? null;
  if (!owner) return;
  try {
    const db = await idb();
    const st = db.transaction(STORE).objectStore(STORE);
    const [keys, vals] = await Promise.all([st.getAllKeys(), st.getAll()].map((q) => new Promise((res) => { q.onsuccess = () => res(q.result ?? []); q.onerror = () => res([]); })));
    keys.forEach((k, i) => { const v = vals[i]; if (v?.uid === owner && Date.now() - v.at < MAX_AGE) MEM.set(k, v); });
  } catch { /* nothing kept */ }
}
export function clearKept() {
  MEM.clear(); dirty.clear(); owner = null;
  try { indexedDB.deleteDatabase(DB); } catch { /* ignore */ }
}
export function markWrite() { netFirstUntil = Date.now() + NET_FIRST_MS; }

async function swr(key, run) {
  const hit = owner && Date.now() > netFirstUntil ? MEM.get(key) : null;
  const net = run().then((r) => {
    if (owner && r && !r.error && !r.data?.error) {
      const s = sig(r), before = MEM.get(key);
      MEM.set(key, { r, s, at: Date.now(), uid: owner }); dirty.add(key); trim(); persistSoon();
      if (hit && before && before.s !== s) onStale();
    }
    return r;
  });
  if (hit) { net.catch(() => {}); return clone(hit.r); }
  return net;
}

// A PostgREST read (select / rpc builder): answered from the kept copy when there is one.
function keepThen(b) {
  const protoThen = Object.getPrototypeOf(b).then;
  b.then = function (onF, onR) {
    const h = this.headers ?? {}, get = (n) => (typeof h.get === "function" ? h.get(n) : h[n]) ?? "";
    const key = `${this.method} ${String(this.url)} ${get("Accept")} ${get("Prefer")} ${this.body ? JSON.stringify(this.body) : ""}`;
    return swr(key, () => protoThen.call(this, (r) => r)).then(onF, onR);
  };
  return b;
}

export function installInstant(sb, opts = {}) {
  onStale = opts.onStale ?? onStale;
  const from = sb.from.bind(sb);
  sb.from = (t) => {
    const q = from(t);
    if (NO_KEEP.has(t)) return q;
    const sel = q.select.bind(q);
    q.select = (...a) => keepThen(sel(...a));
    return q;
  };
  const rpc = sb.rpc.bind(sb);
  sb.rpc = (fn, args, o) => {
    const b = rpc(fn, args, o);
    if (RPC_READS.has(fn)) return keepThen(b);
    markWrite();
    return b;
  };
  const inv = sb.functions.invoke.bind(sb.functions);
  sb.functions.invoke = (name, o = {}) => {
    const b = o.body ?? {};
    const read = (name === "share" && !b.draft_decide && !b.covers) || (name === "discover" && ["dict", "credits"].includes(b.action));
    if (read) return swr(`fn ${name} ${JSON.stringify(b)}`, () => inv(name, o));
    if (!(name === "paypal-payouts" && b.action === "check") && name !== "discover") markWrite();
    return inv(name, o);
  };
}
