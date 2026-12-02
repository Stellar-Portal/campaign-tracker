// Instant pages (Sam, 2026-12-01: "click, and you're in"). Every read the app makes (table reads,
// a few read-only RPCs, the share report and Discover's dictionaries) is kept in memory and in this
// browser's IndexedDB. The next time the same read is made, the kept answer comes back at once and the
// real one is fetched in the background; if it differs, onStale() redraws the page quietly.
// After any write the app goes network-first for a few seconds, so a page redrawn after a save never
// shows the old data. Everything kept is cleared on sign-out, and belongs to one signed-in person.
const MEM = new Map();   // key → { r, s, at, uid }
const DB = "stellar-os-instant", STORE = "reads", MAX = 600, MAX_AGE = 14 * 864e5, NET_FIRST_MS = 3000;
const RPC_READS = new Set(["campaign_wrapup", "campaign_invoice_plan", "figma_token_expiry", "duplicate_campaign_preview"]);
// Live things that change by the second are always read fresh (and never trigger a redraw).
const NO_KEEP = new Set(["campaign_messages", "campaign_visits", "link_jobs", "link_job_items"]);
// Kept (so My work opens at once) but never redraws a page: the bell checks these every minute by itself.
const NO_REDRAW = new Set(["notifications"]);
// Background bookkeeping that changes nothing on any page (last visit, chat recap, "mark read", the creator
// boxes catching up with the payout sheet). These must not count as a save: a save makes the next pages
// wait for the network, and opening a campaign would then make every tab after it load again.
const QUIET_WRITE_TABLES = new Set(["campaign_visits", "notifications"]);
const QUIET_RPCS = new Set(["campaign_recap", "deck_viewer_data", "notifications_mark_read", "creator_slots_refresh"]);
const fnIsRead = (name, b) => (name === "paypal-payouts" && b.action === "check") || name === "discover" || name === "artist-search"
  || (name === "roster" && b.action === "lookup") || (name === "share" && !b.draft_decide);
let owner = null, netFirstUntil = 0, onStale = () => {}, onWrite = () => {}, persistTimer = null;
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
// A read that must never come from the kept answers (e.g. a one-time prompt after sign-in).
export function freshRead(b) { b.__fresh = true; return b; }
export function markWrite() { netFirstUntil = Date.now() + NET_FIRST_MS; onWrite(); }

async function swr(key, run, redraw = true) {
  const hit = owner && Date.now() > netFirstUntil ? MEM.get(key) : null;
  const net = run().then((r) => {
    if (owner && r && !r.error && !r.data?.error) {
      const s = sig(r), before = MEM.get(key);
      MEM.set(key, { r, s, at: Date.now(), uid: owner }); dirty.add(key); trim(); persistSoon();
      if (redraw && hit && before && before.s !== s) onStale();
    }
    return r;
  });
  if (hit) {
    net.catch(() => {});
    const r = clone(hit.r);
    // The report's cover pictures are signed links that last 6 hours: older kept ones are dropped, and the
    // report fetches fresh ones as you scroll (like it does for the rest).
    if (key.startsWith("fn share") && r.data?.covers && Date.now() - hit.at > 4 * 3600e3) r.data.covers = {};
    return r;
  }
  return net;
}

// A PostgREST read (select / rpc builder): answered from the kept copy when there is one.
function keepThen(b, redraw = true) {
  const protoThen = Object.getPrototypeOf(b).then;
  b.then = function (onF, onR) {
    if (this.__fresh) return protoThen.call(this, onF, onR);   // freshRead(): always ask the server
    const h = this.headers ?? {}, get = (n) => (typeof h.get === "function" ? h.get(n) : h[n]) ?? "";
    const key = `${this.method} ${String(this.url)} ${get("Accept")} ${get("Prefer")} ${this.body ? JSON.stringify(this.body) : ""}`;
    return swr(key, () => protoThen.call(this, (r) => r), redraw).then(onF, onR);
  };
  return b;
}

export function installInstant(sb, opts = {}) {
  onStale = opts.onStale ?? onStale;
  onWrite = opts.onWrite ?? onWrite;
  const from = sb.from.bind(sb);
  sb.from = (t) => {
    const q = from(t);
    if (!QUIET_WRITE_TABLES.has(t)) for (const m of ["insert", "update", "upsert", "delete"]) { const f = q[m].bind(q); q[m] = (...a) => { markWrite(); return f(...a); }; }
    if (NO_KEEP.has(t)) return q;
    const sel = q.select.bind(q);
    q.select = (...a) => keepThen(sel(...a), !NO_REDRAW.has(t));
    return q;
  };
  const rpc = sb.rpc.bind(sb);
  sb.rpc = (fn, args, o) => {
    const b = rpc(fn, args, o);
    if (RPC_READS.has(fn)) return keepThen(b);
    if (!QUIET_RPCS.has(fn)) markWrite();
    return b;
  };
  // sb.functions makes a new client on every use, so the wrap goes on that getter, not on one client.
  const fget = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sb), "functions")?.get;
  const wrapInvoke = (fc) => {
    const inv = fc.invoke.bind(fc);
    fc.invoke = (name, o = {}) => {
      const b = o.body ?? {};
      const read = (name === "share" && !b.draft_decide && !b.covers) || (name === "discover" && ["dict", "credits"].includes(b.action))
        || (name === "paypal-payouts" && b.action === "check");
      if (read) return swr(`fn ${name} ${JSON.stringify(b)}`, () => inv(name, o));
      if (!fnIsRead(name, b)) markWrite();
      return inv(name, o);
    };
    return fc;
  };
  if (fget) Object.defineProperty(sb, "functions", { configurable: true, get: () => wrapInvoke(fget.call(sb)) });
  else wrapInvoke(sb.functions);
}
