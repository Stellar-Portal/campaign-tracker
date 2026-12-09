// sheet-import/lib.ts: pure functions (no database) that turn tab copies of the Campaign Overview sheet
// and e-conomic's invoice list into read-only campaign records and invoice matches. No names, numbers
// or amounts live here: everything comes from the database at run time.

export type Tab = { id: string; tab: string; headers: string[]; rows: { row: number; values: string[]; cid?: string }[] };
export type Invoice = { invoice_no: number; invoice_date: string; customer_no: string | null; customer: string; title: string | null; currency: string | null; amount: number };
export type Client = { id: string; name: string; aliases: string[] | null; group_id?: string | null };
export type Entity = { id: string; client_id: string | null; legal_name: string; aliases: string[] | null; economic_numbers?: number[] | null };
export type Rates = Record<string, [string, number][]>;   // currency → [date, units per USD] sorted by date
export type Campaign = { id: string; artist: string; song: string | null; po_number: string | null; has_invoice_date: boolean };
export type Override = { kind: string; source_tab: string | null; row_key: string | null; row_occurrence: number; invoice_no: number | null; client_id: string | null; value: string | null };

export const TAB_FY = "CAMPAIGN OVERVIEW FY26/27";
export const TAB_2026 = "CAMPAIGN OVERVIEW 2026";
export const TAB_2025 = "OVERVIEW 2025";   // calendar 2025: a row counts only when a 2026 invoice matches it (Sam, 2026-12-09)
const tabLbl = (r: { source_tab: string; source_row: number }) => `${r.source_tab === TAB_FY ? "FY" : r.source_tab === TAB_2025 ? "2025" : "2026"} row ${r.source_row}`;

// ---------- text helpers ----------
export const strip = (s: unknown) => String(s ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "");
export const nz = (s: unknown) => strip(s).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9#]+/g, " ").trim();
const keyNorm = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
export const rowKey = (a: unknown, s: unknown, p: unknown) => [a, s, p].map(keyNorm).join("|");
const STOP = new Set(["the", "and", "de", "la", "el", "los", "las", "y", "e", "ft", "feat", "x", "con", "en", "of", "a", "to",
  "phase", "fase", "month", "months", "campaign", "campaigns", "trigger", "song", "mkt", "new", "release", "remix", "edits",
  "video", "content", "production", "concept", "artist", "ii", "iii", "1", "2", "3", "4", "5", "6", "us", "latam", "creators",
  "marketing", "services", "digital", "management", "mgmt", "mgnt", "clipping", "clippings", "influencer", "ugc", "masivo", "retainer", "music"]);
const toks = (s: unknown) => nz(s).replace(/\([^)]*\)/g, " ").split(" ").filter((t) => t.length >= 2 && !STOP.has(t));
const CO_STOP = new Set(["inc", "llc", "ltd", "ltda", "sa", "de", "cv", "gmbh", "the", "co", "pty", "aps", "as", "sas", "bv", "lp", "llp", "pte", "group", "records", "music", "entertainment", "us", "uk", "and"]);
const coToks = (s: unknown) => nz(s).split(" ").filter((t) => t.length >= 2 && !CO_STOP.has(t));
const overlap = (a: string[], b: Set<string>) => (a.length ? a.filter((t) => b.has(t)).length / a.length : 0);
const jacc = (a: string[], b: string[]) => { const A = new Set(a), B = new Set(b); const i = [...A].filter((x) => B.has(x)).length; return A.size + B.size ? i / (A.size + B.size - i) : 0; };
const days = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / 86_400_000);

// "5,000.00", "3.432,06", "$9,000.00", "2000 EUR", "2,915" → number
export function money(v: unknown): number | null {
  let s = String(v ?? "").replace(/[^\d.,\-]/g, "");
  if (!s || !/\d/.test(s)) return null;
  const lc = s.lastIndexOf(","), ld = s.lastIndexOf(".");
  if (lc >= 0 && ld >= 0) s = lc > ld ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else if (lc >= 0) s = /,\d{3}(?!\d)/.test(s) && !/,\d{1,2}$/.test(s) ? s.replace(/,/g, "") : s.replace(",", ".");
  else if (ld >= 0 && /^\-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  const n = Number(s);
  return isNaN(n) ? null : n;
}
const pad = (x: number) => String(x).padStart(2, "0");
// DD/MM (year from the rule), DD/MM/YY(YY), DD.MM.YYYY
export function sheetDate(v: unknown, yearFor: (month: number) => number): string | null {
  const m = String(v ?? "").trim().match(/^(\d{1,2})[\/.](\d{1,2})(?:[\/.](\d{2,4}))?$/);
  if (!m) return null;
  const d = Number(m[1]), mo = Number(m[2]);
  if (d < 1 || d > 31 || mo < 1 || mo > 12) return null;
  const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : yearFor(mo);
  return `${y}-${pad(mo)}-${pad(d)}`;
}
const yearFY = (mo: number) => (mo >= 4 ? 2026 : 2027);   // same rule as the sheet sync for the FY26/27 tab

// ---------- regions ----------
const WEST = new Set(["latam", "latin", "us", "usa", "mx", "mexico", "br", "brazil", "brasil", "colombia", "co", "chile", "cl", "argentina", "ar", "pe", "peru", "gt", "guatemala", "canada", "conosur", "cono", "sur", "la", "ny", "uruguay", "paraguay", "americas"]);
const EAST = new Set(["sea", "japan", "jp", "asia", "australia", "aus", "au", "ph", "philippines", "korea", "kr", "china", "india", "indonesia", "thailand", "vietnam"]);
const CENTRAL = new Set(["eu", "europe", "spain", "sp", "es", "uk", "germany", "de", "italy", "it", "fr", "france", "africa", "angola", "portugal", "nordics", "russia", "middle", "east"]);
export function region(raw: unknown): { region: "West" | "Central" | "East" | "Global" | null; unclear: boolean } {
  const s = nz(raw);
  if (!s) return { region: null, unclear: false };
  if (/\bglobal\b/.test(s)) return { region: "Global", unclear: false };
  const hit = new Set<string>(); let unknown = false;
  for (const t of s.split(" ")) {
    if (!t || t === "and") continue;
    if (t === "west") hit.add("West"); else if (t === "east") hit.add("East"); else if (t === "central") hit.add("Central");
    else if (WEST.has(t)) hit.add("West"); else if (EAST.has(t)) hit.add("East"); else if (CENTRAL.has(t)) hit.add("Central");
    else unknown = true;
  }
  if (!hit.size) return { region: null, unclear: true };
  return { region: hit.size > 1 ? "Global" : ([...hit][0] as any), unclear: unknown };
}
const market = (v: unknown) => { const m = String(v ?? "").match(/\b(West|Central|East)\b/i); return m ? (m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()) as any : null; };

// ---------- records ----------
export type Rec = Record<string, any> & { id: string; source_tab: string; source_row: number; row_key: string; row_occurrence: number; flags: string[] };

function cellGetter(headers: string[], values: string[]) {
  const idx: Record<string, number> = {};
  headers.forEach((h, i) => { const k = keyNorm(h); if (!(k in idx)) idx[k] = i; });
  return (h: string | number) => {
    const i = typeof h === "number" ? h : idx[keyNorm(h)];
    const v = i == null ? "" : String(values[i] ?? "").trim();
    return v === "Select" ? "" : v;
  };
}
const POST_COLS = ["Capcut ETA", "No. Posts (FB/IG)", "No. Posts (TT)", "No. Posts (CC)", "MACRO INFLU", "MID INFLU", "MICRO INFLU", "No. Posts (YT)", "Playlists"];
const ALLOC_COLS = ["US", "Brazil", "Mexico", "All LATAM", "Canada", "UK", "Germany", "France", "Africa", "Other", "Japan", "Korea", "China", "India", "SEA", "Global"];
const invNos = (v: string) => [...v.matchAll(/\b(1\d{4})\b/g)].map((m) => m[1]);
const cur = (v: string) => { const c = v.toUpperCase().replace("JYP", "JPY").trim(); return /^[A-Z]{3}$/.test(c) ? c : null; };

export function parseFY(t: Tab, newId: () => string): Rec[] {
  return t.rows.map((r) => {
    const g = cellGetter(t.headers, r.values);
    const flags: string[] = [];
    const reg = region(g("Campaign Market"));
    if (reg.unclear) flags.push("region_unclear");
    const posts: Record<string, string> = {};
    for (const c of POST_COLS.slice(1)) if (g(c)) posts[c] = g(c);
    const alloc: Record<string, number> = {};
    for (const c of ALLOC_COLS) { const v = money(g(c)); if (v) alloc[c] = v; }
    const st = g("Invoice Status").toLowerCase();
    const numbers = invNos(g("Invoice #"));
    const status = g("Status");
    return {
      id: newId(), source_tab: t.tab, source_row: r.row, row_key: rowKey(g("Artist Name"), g("Song Name (s) or Project Name"), g("Stellar PO no.")), row_occurrence: 1, flags,
      sheet_status: status || null, artist: g("Artist Name") || null, song: g("Song Name (s) or Project Name") || null,
      release_type: g("Type (NR or Cat)") || null, client_text: g("Client") || null, invoicing_entity_text: g("Invoicing Entity") || null,
      client_country: g("Client Location (Country)") || null, client_market_raw: g("Client Market") || null, client_market: market(g("Client Market")),
      contact_name: g("Client Contact Name") || null, contact_email: g("Client Contact eMail") || null,
      label_type: g("Major / Indie / Other") || null, under_nda: g("Under NDA?") === "Yes" ? true : g("Under NDA?") === "No" ? false : null,
      dri: g("Stellar DRI") || null, communication: null,
      campaign_region: reg.region, campaign_region_raw: g("Campaign Market") || null, campaign_type: g("Campaign Type") || null,
      start_date: sheetDate(g("Start Date"), yearFY), end_date: null, duration: g("Duration") || null,
      capcut_eta: g("Capcut ETA") || null, deliverables: g("DELIVERABLES") || null, posts: Object.keys(posts).length ? posts : null,
      allocations: Object.keys(alloc).length ? alloc : null,
      price: money(g("Price")), currency: cur(g("Currency")), po_number: g("Stellar PO no.") || null,
      campaign_cost: money(g("Campaign Cost")), margin_pct: money(g("Margin")),
      sheet_invoice_state: /invoiced|complete|paid/.test(st) && !/not/.test(st) ? "invoiced" : /request/.test(st) ? "requested" : "not_invoiced",
      sheet_invoice_status_raw: g("Invoice Status") || null, sheet_invoice_numbers: numbers.length ? numbers : null, sheet_invoice_date: null,
      paid_raw: g("Paid") || null, date_paid: sheetDate(g("Date Paid"), yearFY), notes: null, notes_before: null, comments: g("Comments") || null,
      raw: { values: r.values },
      _status_kind: /^(active|upcoming|on hold)$/i.test(status) ? "running" : "finished", _on_hold: /^on hold$/i.test(status),
    } as Rec;
  });
}

export function parse2026(t: Tab, newId: () => string): Rec[] { return parseCalendar(t, newId, 2026); }
// OVERVIEW 2025: same columns as the 2026 tab (region in "Market (% spends)", no client column); DD/MM without a
// year = 2025, except December dates among the first rows (before any Feb–Nov date), which are December 2024.
export function parse2025(t: Tab, newId: () => string): Rec[] { return parseCalendar(t, newId, 2025); }

function parseCalendar(t: Tab, newId: () => string, year: 2025 | 2026): Rec[] {
  let midYearSeen = false;
  return t.rows.map((r) => {
    const g = cellGetter(t.headers, r.values);
    const flags: string[] = [];
    const regRaw = g("Campaign Region") || g("Market (% spends)");
    const reg = region(regRaw.replace(/\d+\s*%/g, " "));
    if (reg.unclear || (!reg.region && regRaw)) flags.push("region_unclear");
    const posts: Record<string, string> = {};
    for (const c of POST_COLS.slice(1)) if (g(c)) posts[c] = g(c);
    const requested = g("Requested").toUpperCase() === "TRUE", invoiced = g("Invoiced").toUpperCase() === "TRUE";
    const mo0 = Number((g("Start date").match(/^\d{1,2}[\/.](\d{1,2})$/) ?? [])[1] ?? 0);
    if (mo0 >= 2 && mo0 <= 11) midYearSeen = true;
    const yearOf = (mo: number) => (year === 2025 ? (mo === 12 && !midYearSeen ? 2024 : 2025) : 2026);
    let start = sheetDate(g("Start date"), yearOf);
    const song = g("Song(s)"), artist = g("Artist");
    // A start after June in the Jan–Jun tab was typed month/day (Sam, 2026-12-08: e.g. 05/11 = 11 May),
    // except later months of a retainer, which really run into July/August.
    if (year === 2026 && start && start > "2026-06-30" && !/month|retainer/i.test(`${artist} ${song}`)) {
      const m = g("Start date").match(/^(\d{1,2})[\/.](\d{1,2})$/);
      const swapped = m && Number(m[1]) <= 12 ? `2026-${pad(Number(m[1]))}-${pad(Number(m[2]))}` : null;
      if (swapped && swapped <= "2026-06-30") { start = swapped; flags.push("start_date_read_month_day"); }
      else flags.push("start_date_unsure");
    }
    const numbers = invNos(g("Invoice Number"));
    return {
      id: newId(), source_tab: t.tab, source_row: r.row, row_key: rowKey(artist, song, g("PO no.")), row_occurrence: 1, flags,
      sheet_status: null, artist: artist || null, song: song || null, release_type: g(2) || null,
      client_text: g("Client") || null, invoicing_entity_text: null, client_country: null,
      client_market_raw: g("Customer Location Sub Group") || null, client_market: market(g("Customer Location Sub Group")),
      contact_name: null, contact_email: null, label_type: g("Type (Major / Indie)") || null, under_nda: null,
      dri: g("Reference person") || null, communication: g("COMMUNICATION") || null,
      campaign_region: reg.region, campaign_region_raw: regRaw || null, campaign_type: null,
      start_date: start, end_date: sheetDate(g("End date"), yearOf), duration: null,
      capcut_eta: g("Capcut ETA") || null, deliverables: g("DELIVERABLES") || null, posts: Object.keys(posts).length ? posts : null, allocations: null,
      price: money(g("Price")), currency: cur(g("Currency")), po_number: g("PO no.") || null, campaign_cost: null, margin_pct: null,
      sheet_invoice_state: invoiced ? "invoiced" : requested ? "requested" : "not_invoiced",
      sheet_invoice_status_raw: `Requested ${requested ? "TRUE" : "FALSE"}, Invoiced ${invoiced ? "TRUE" : "FALSE"}`,
      sheet_invoice_numbers: numbers.length ? numbers : null, sheet_invoice_date: sheetDate(g("Date"), yearOf),
      paid_raw: null, date_paid: null, notes: g("NOTES") || null, notes_before: g("Notes before starting campaign") || null, comments: null,
      raw: { values: r.values }, _status_kind: "finished", _on_hold: false,
    } as Rec;
  });
}

// ---------- invoices ----------
const NOT_CAMPAIGN: [RegExp, string][] = [
  [/salary|cost share/i, "salary / cost share"], [/reimburs/i, "travel reimbursement"], [/royalt|com+is+ion/i, "royalty commission"],
  [/tour management/i, "tour management"], [/return payment/i, "return payment"],
];
const SEVERAL: RegExp = /\bseveral\b|\bvarious\b|\/\/|^\s*trigger campaigns\s*$/i;
const cleanTitle = (t: string | null) => String(t ?? "").replace(/^(\s*(trigger campaigns?|songs?|video content production|concept|artist)\s*[:\-]\s*)+/i, "");

export type InvState = Invoice & { cur: string; kind: "invoice" | "credit_note"; category: "campaign" | "not_campaign" | "several_campaigns"; reason: string | null;
  pair: number | null; net: number; counted: boolean; reissue_of: number | null; note: string[]; tt: string[] };

export function prepareInvoices(list: Invoice[], overrides: Override[]): InvState[] {
  const inv: InvState[] = list.map((i) => {
    const t = i.title ?? "";
    let category: InvState["category"] = "campaign", reason: string | null = null;
    for (const [re, why] of NOT_CAMPAIGN) if (re.test(t)) { category = "not_campaign"; reason = why; break; }
    if (category === "campaign" && SEVERAL.test(t)) { category = "several_campaigns"; reason = "title names several campaigns"; }
    const o = overrides.find((x) => x.kind === "category" && x.invoice_no === i.invoice_no);
    if (o?.value) { category = o.value as any; reason = "set by the team"; }
    return { ...i, amount: Number(i.amount), cur: i.currency ?? "DKK", kind: Number(i.amount) < 0 ? "credit_note" : "invoice", category, reason,
      pair: null, net: Number(i.amount), counted: Number(i.amount) > 0, reissue_of: null, note: [], tt: toks(cleanTitle(i.title)) };
  });
  // Credit notes: each cancels the closest earlier invoice of the same currency (same amount first,
  // then the same customer and title; a smaller amount = a part credit).
  const credits = inv.filter((c) => c.kind === "credit_note").sort((a, b) => a.invoice_date.localeCompare(b.invoice_date) || a.invoice_no - b.invoice_no);
  for (const c of credits) {
    c.counted = false;
    const cand = inv.filter((i) => i.kind === "invoice" && i.pair == null && i.cur === c.cur && i.invoice_date <= c.invoice_date && i.net >= -c.amount - 0.005)
      .map((i) => {
        const sameAmt = Math.abs(i.amount + c.amount) < 0.005, sameCust = i.customer_no === c.customer_no || nz(i.customer) === nz(c.customer);
        const sim = jacc(i.tt, c.tt) >= 0.5 || nz(i.title) === nz(c.title);
        const score = (sameAmt ? 4 : 0) + (sim ? 3 : 0) + (sameCust ? 2 : 0);
        return { i, score, ok: (sameAmt && (sim || sameCust)) || (sim && sameCust) };
      }).filter((x) => x.ok).sort((a, b) => b.score - a.score || b.i.invoice_date.localeCompare(a.i.invoice_date));
    const best = cand[0]?.i;
    if (!best) { c.note.push("credit note for an invoice that is not in the list (probably before 2026)"); continue; }
    c.pair = best.invoice_no; best.pair = c.invoice_no;
    best.net = Math.round((best.net + c.amount) * 100) / 100;
    if (best.net <= 0.005) { best.counted = false; best.note.push(`cancelled by credit note ${c.invoice_no}`); }
    else best.note.push(`part credited by ${c.invoice_no}; ${best.net} left`);
  }
  // Re-issues: an invoice after a fully credited one with the same title (or same customer and amount).
  for (const i of inv) {
    if (i.kind !== "invoice" || !i.counted) continue;
    const prev = inv.filter((p) => p.kind === "invoice" && !p.counted && p.pair != null && p.invoice_date <= i.invoice_date && p.invoice_no !== i.invoice_no
      && days(i.invoice_date, p.invoice_date) <= 120 && p.cur === i.cur
      && (jacc(p.tt, i.tt) >= 0.5 || (Math.abs(p.amount - i.amount) < 0.005 && p.customer_no === i.customer_no && (!p.tt.length || !i.tt.length))))
      .sort((a, b) => b.invoice_date.localeCompare(a.invoice_date))[0];
    if (prev) { i.reissue_of = prev.invoice_no; i.note.push(`re-issues ${prev.invoice_no}`); }
  }
  return inv;
}

// ---------- matching ----------
export type Match = { invoice_no: number; record_id?: string; campaign_id?: string; role: "invoice" | "credit_note" | "reissue"; method: string; confidence: "high" | "medium" | "low"; score: number; counted: boolean; shared: boolean; note: string | null; share?: number };

// Title words, plus neighbouring words joined ("pink pantheress" also gives "pinkpantheress").
const tsCache = new WeakMap<object, Set<string>>();
function titleSet(i: InvState) {
  const hit = tsCache.get(i); if (hit) return hit;
  const raw = nz(cleanTitle(i.title)).split(" ").filter(Boolean);
  const set = new Set(i.tt);
  for (let k = 0; k + 1 < raw.length; k++) set.add(raw[k] + raw[k + 1]);
  tsCache.set(i, set);
  return set;
}
const rowCache = new WeakMap<object, { at: string[]; parts: { words: string[]; initials: string | null }[]; st: string[]; co: string[]; cn: string }>();
function rowToks(r: Rec) {
  let c = rowCache.get(r);
  if (!c) {
    c = { at: toks(r.artist), parts: artistParts(r.artist), st: toks(r.song), co: coToks(`${r.client_text ?? ""} ${r.invoicing_entity_text ?? ""}`), cn: r.client_text ? nz(r.client_text) : "" };
    rowCache.set(r, c);
  }
  return c;
}
const custCache = new WeakMap<object, Set<string>>();
const custToks = (i: InvState) => { let c = custCache.get(i); if (!c) { c = new Set(coToks(i.customer)); custCache.set(i, c); } return c; };
// Each artist in a row ("A & B", "A x B", "A ft. B", "A, B"), as words; plus initials of a multi-word name.
const ARTIST_SPLIT = /\s*(?:&|,|\+|\/|\bx\b|\bft\.?|\bfeat\.?|\by\b|\band\b|\bwith\b)\s*/i;
function artistParts(artist: unknown) {
  const parts = String(artist ?? "").split(ARTIST_SPLIT).map((p) => toks(p)).filter((p) => p.length);
  return parts.map((p) => ({ words: p, initials: p.length >= 2 ? p.map((w) => w[0]).join("") : null }));
}
function artistScore(r: Rec, set: Set<string>) {
  const rt = rowToks(r);
  let best = overlap(rt.at, set);
  for (const p of rt.parts) {
    best = Math.max(best, overlap(p.words, set));
    if (p.initials && p.initials.length >= 2 && set.has(p.initials)) best = Math.max(best, 1);
  }
  return best;
}

export type Ctx = { custClients: Map<string, Set<string>>; groupOf: Map<string, string | null>; learned: Map<string, Set<string>>; rates: Rates };
// 2 = the customer is the row's client (e-conomic number on its company, same client group, or seen on
// another match of that client), 1 = only a shared word in the names, 0 = no link.
function custLink(ctx: Ctx, r: Rec, i: InvState): 0 | 1 | 2 {
  const cs = ctx.custClients.get(String(i.customer_no ?? ""));
  if (r.client_id && cs) {
    if (cs.has(r.client_id)) return 2;
    const g = ctx.groupOf.get(r.client_id);
    if (g && [...cs].some((c) => ctx.groupOf.get(c) === g)) return 2;
  }
  const rt = rowToks(r);
  if (rt.cn && ctx.learned.get(String(i.customer_no ?? ""))?.has(rt.cn)) return 2;
  return overlap(rt.co, custToks(i)) > 0 ? 1 : 0;
}
const custMatch = (ctx: Ctx, r: Rec, i: InvState) => custLink(ctx, r, i) > 0;
export function usdPer(rates: Rates, cur: string | null, date: string): number | null {
  if (!cur) return null;
  if (cur === "USD") return 1;
  const a = rates[cur]; if (!a?.length) return null;
  let v: number | null = null;
  for (const [d, x] of a) { if (d <= date) v = x; else break; }
  return v ?? a[0][1];
}

function score(ctx: Ctx, r: Rec, i: InvState) {
  const set = titleSet(i);
  const st = rowToks(r).st;
  const a = artistScore(r, set), s = overlap(st, set);
  const amtEq = r.price != null && Math.abs(r.price - i.net) < 0.01 && (r.currency ?? "") === i.cur;
  const cust = custMatch(ctx, r, i);
  const unsure = r.flags.includes("start_date_unsure");
  const d = r.start_date && !unsure ? days(i.invoice_date, r.start_date) : null;
  const outside = d != null && (d < -75 || d > 200);
  const near = d == null || (d >= -30 && d <= 150);
  const part = r.price != null && (r.currency ?? "") === i.cur && i.net < r.price - 0.01;
  const tooBig = r.price != null && (r.currency ?? "") === i.cur && i.net > r.price * 1.05 + 0.01;   // bigger than the row: several rows, see E
  let sc = 3 * a + 2 * s + (amtEq ? 1.5 : 0) + (cust ? 0.5 : 0) - (outside ? 2 : 0) - (d != null ? Math.min(Math.abs(d), 200) / 400 : 0);
  let ok = false, conf: Match["confidence"] = "medium";
  if (a >= 0.5 && (s >= 0.5 || (amtEq && !outside))) { ok = true; conf = s >= 0.5 && !outside ? "high" : "medium"; }
  else if (st.length && s >= 0.67 && (amtEq || cust) && !outside) ok = true;
  else if (a >= 1 && near && (part || amtEq)) { ok = true; conf = "low"; sc -= 1; }   // the artist alone, a part invoice of the row
  if (outside && conf === "high") conf = "medium";
  if (tooBig) ok = false;
  return { ok, sc, conf, generic: !i.tt.length, a, s, amtEq, cust, d, near };
}

export function matchAll(recs: Rec[], inv: InvState[], campaigns: Campaign[], overrides: Override[], ctx: Ctx) {
  const byNo = new Map(inv.map((i) => [String(i.invoice_no), i]));
  const matches: Match[] = [];
  const used = new Map<number, string[]>();   // invoice → record ids
  const counted = (r: Rec) => r.disposition !== "already_in_os" && r.disposition !== "duplicate" && r.disposition !== "not_a_campaign";
  const ovFor = (r: Rec, kind: string) => overrides.filter((o) => o.kind === kind && o.source_tab === r.source_tab && o.row_key === r.row_key && o.row_occurrence === r.row_occurrence);
  const billed = new Map<string, number>();   // record → amount matched so far (row currency)
  const liveRows = new Set<string>();         // records with a counted (not credited) invoice
  const add = (r: Rec, i: InvState, method: string, conf: Match["confidence"], sc: number, note: string | null, shared = false) => {
    matches.push({ invoice_no: i.invoice_no, record_id: r.id, role: i.kind === "credit_note" ? "credit_note" : i.reissue_of ? "reissue" : "invoice", method, confidence: conf, score: Math.round(sc * 100) / 100, counted: i.counted, shared, note });
    used.set(i.invoice_no, [...(used.get(i.invoice_no) ?? []), r.id]);
    if (i.counted && i.kind !== "credit_note") liveRows.add(r.id);
    if (i.counted && i.cur === r.currency) billed.set(r.id, (billed.get(r.id) ?? 0) + i.net);
    if (i.pair != null && i.kind === "invoice") {
      const c = byNo.get(String(i.pair));
      if (c && !matches.some((m) => m.invoice_no === c.invoice_no && m.record_id === r.id)) {
        matches.push({ invoice_no: c.invoice_no, record_id: r.id, role: "credit_note", method: "credit_pair", confidence: conf, score: 0, counted: false, shared, note: `credits ${i.invoice_no}` });
        used.set(c.invoice_no, [...(used.get(c.invoice_no) ?? []), r.id]);
      }
    }
  };
  const learn = (r: Rec, i: InvState) => { if (!r.client_text) return; const k = String(i.customer_no ?? ""); ctx.learned.set(k, new Set([...(ctx.learned.get(k) ?? []), nz(r.client_text)])); };
  const hasLive = (r: Rec) => liveRows.has(r.id);
  const wantsInvoice = (r: Rec) => (r.sheet_invoice_state === "invoiced" ? 2 : r.sheet_invoice_state === "requested" ? 1 : 0);
  // A) Sam's manual matches, B) the sheet's own invoice numbers
  for (const r of recs.filter(counted)) {
    for (const o of ovFor(r, "match")) { const i = byNo.get(String(o.invoice_no)); if (i) add(r, i, "manual", "high", 10, "set by the team"); }
    for (const no of r.sheet_invoice_numbers ?? []) {
      const i = byNo.get(no);
      if (!i) { r.flags.push("sheet_invoice_not_in_list"); continue; }
      if (!matches.some((m) => m.invoice_no === i.invoice_no && m.record_id === r.id)) { add(r, i, "sheet_number", "high", 10, null); learn(r, i); }
    }
  }
  for (const [no, ids] of used) if (new Set(ids).size > 1) {
    const i = inv.find((x) => x.invoice_no === no)!;
    if (i.category === "campaign") { i.category = "several_campaigns"; i.reason = `the sheet names it on ${new Set(ids).size} rows`; }
    for (const m of matches) if (m.invoice_no === no) m.shared = true;
  }
  const noMatch = new Set(overrides.filter((o) => o.kind === "no_match").map((o) => `${o.source_tab}|${o.row_key}|${o.row_occurrence}|${o.invoice_no}`));
  const allowed = (r: Rec, i: InvState) => counted(r) && (!noMatch.size || !noMatch.has(`${r.source_tab}|${r.row_key}|${r.row_occurrence}|${i.invoice_no}`));
  const open = () => inv.filter((i) => i.kind === "invoice" && i.category === "campaign" && !used.has(i.invoice_no));
  // C) title words (artist, song), amount, customer, date
  const cands: { r: Rec; i: InvState; sc: number; conf: Match["confidence"] }[] = [];
  for (const i of open()) {
    if (!i.tt.length) continue;
    for (const r of recs) { if (!allowed(r, i)) continue; const x = score(ctx, r, i); if (x.ok) cands.push({ r, i, sc: x.sc, conf: x.conf }); }
  }
  cands.sort((a, b) => b.sc - a.sc);
  for (const c of cands) {
    if (used.has(c.i.invoice_no)) continue;
    if (hasLive(c.r)) {
      // a further invoice for the same row only when it is a clear match or an instalment that still fits the price
      const fits = c.r.price != null && c.r.currency === c.i.cur && (billed.get(c.r.id) ?? 0) + c.i.net <= c.r.price * 1.05;
      if (c.conf !== "high" && !fits) continue;
    }
    const close = cands.filter((x) => x.i === c.i && x.r !== c.r && c.sc - x.sc < 0.3 && !used.has(x.i.invoice_no) && !hasLive(x.r));
    add(c.r, c.i, "title", close.length ? "low" : c.conf, c.sc, close.length ? `also close: ${close.map((x) => `${tabLbl(x.r)}`).join(", ")}` : null);
    learn(c.r, c.i);   // the customer is right even when the exact row is unsure
  }
  // E) one invoice for several rows or months: rows of the same customer or named in the title whose prices add up to it
  // (also invoices whose title already says they cover several campaigns)
  const openMulti = () => inv.filter((i) => i.kind === "invoice" && i.counted && (i.category === "campaign" || i.category === "several_campaigns") && !used.has(i.invoice_no));
  const multi = (named: boolean) => { for (const i of openMulti().filter((x) => (x.tt.length > 0) === named).sort((a, b) => a.invoice_date.localeCompare(b.invoice_date))) {
    const set = titleSet(i);
    const pool = recs.filter((r) => allowed(r, i) && !hasLive(r) && r.price != null && r.price > 0 && r.currency === i.cur)
      .map((r) => ({ r, named: artistScore(r, set) >= 0.5, x: score(ctx, r, i), link: custLink(ctx, r, i) }))
      // a title that names artists: only those rows; a bare title: rows of the same customer
      .filter((c) => (i.tt.length ? c.named : c.link === 2) && c.x.d != null && c.x.d >= -30 && c.x.d <= 150)
      .sort((a, b) => Number(b.named) - Number(a.named) || a.r.start_date.localeCompare(b.r.start_date)).slice(0, 14);
    let best: typeof pool | null = null, bestKey = Infinity;
    const tryCombo = (combo: typeof pool) => {
      const sum = combo.reduce((t, c) => t + c.r.price, 0);
      if (Math.abs(sum - i.net) > 0.5) return;
      const key = -10 * combo.filter((c) => c.named).length - 2 * combo.reduce((t, c) => t + c.x.s, 0) + combo.reduce((t, c) => t + Math.abs(c.x.d!), 0) / 100;
      if (key < bestKey) { bestKey = key; best = combo; }
    };
    const n = pool.length;
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
      tryCombo([pool[a], pool[b]]);
      for (let c = b + 1; c < n; c++) { tryCombo([pool[a], pool[b], pool[c]]); for (let d = c + 1; d < n; d++) tryCombo([pool[a], pool[b], pool[c], pool[d]]); }
    }
    if (!best) continue;
    const combo = best as typeof pool;
    for (const c of combo) add(c.r, i, "customer_amount", "low", 0.5, `covers ${combo.length} rows whose prices add up to it`, true);
    if (i.category === "campaign") { i.category = "several_campaigns"; i.reason = `prices of ${combo.length} rows add up to it`; }
  } };
  multi(true);   // titles that name the rows go first, so they keep their rows
  // D) amount-led: same customer (or a client name already seen on that customer), same amount, start close to the invoice
  for (const i of open().sort((a, b) => a.invoice_date.localeCompare(b.invoice_date))) {
    // only for a bare title ("Trigger Campaign") or one that partly names the row
    const cs = recs.filter((r) => allowed(r, i) && !hasLive(r) && r.price != null && r.currency === i.cur && Math.abs(r.price - i.net) < 0.01)
      .map((r) => ({ r, x: score(ctx, r, i), link: custLink(ctx, r, i) }))
      .filter((c) => c.x.d != null && c.x.d >= -30 && c.x.d <= 120 && (i.tt.length ? (c.x.a >= 0.5 || c.x.s >= 0.5) : c.link > 0))
      .sort((a, b) => b.link - a.link || wantsInvoice(b.r) - wantsInvoice(a.r) || Math.abs(a.x.d!) - Math.abs(b.x.d!));
    if (!cs.length) continue;
    const top = cs[0], tied = cs.filter((c) => c !== top && c.link === top.link && wantsInvoice(c.r) === wantsInvoice(top.r));
    if (!i.tt.length && top.link < 2 && tied.length) continue;   // a bare title, a loose customer link and several rows that fit: too unsure
    const conf = tied.length || top.link < 2 ? "low" : "medium";
    add(top.r, i, "customer_amount", conf, 1, tied.length ? `same amount and customer also fits: ${tied.slice(0, 3).map((x) => `${tabLbl(x.r)}`).join(", ")}`
      : top.link < 2 ? "same amount and dates; customer only loosely linked" : "same customer, amount and dates; title doesn't name the row");
  }
  multi(false);  // bare titles ("Trigger Campaigns") after the single-amount matches
  // F) suggestions for OS campaigns without an invoice date (never applied)
  const suggestions: Match[] = [];
  for (const c of campaigns.filter((x) => !x.has_invoice_date)) {
    const pseudo = { artist: c.artist, song: c.song, price: null, currency: null, client_text: null, invoicing_entity_text: null, start_date: null, flags: [] } as any;
    for (const i of inv) {
      if (i.kind !== "invoice" || i.category === "not_campaign" || !i.tt.length) continue;
      const x = score(ctx, pseudo, i);
      if (x.ok && x.conf !== "low") suggestions.push({ invoice_no: i.invoice_no, campaign_id: c.id, role: "invoice", method: "title", confidence: "low", score: Math.round(x.sc * 100) / 100, counted: false, shared: false,
        note: used.has(i.invoice_no) ? "suggestion only; this invoice also matches a sheet record" : "suggestion only" });
    }
  }
  // Shared invoices: split the net amount over its rows by each row's price in USD at the invoice date (equal if no prices).
  for (const [no, ids] of used) {
    const rows = [...new Set(ids)].map((id) => recs.find((r) => r.id === id)!);
    if (rows.length < 2) continue;
    const i = inv.find((x) => x.invoice_no === no)!;
    const w = rows.map((r) => { const u = r.price != null ? usdPer(ctx.rates, r.currency, i.invoice_date) : null; return u ? r.price / u : null; });
    const total = w.reduce((t: number, x) => t + (x ?? 0), 0);
    rows.forEach((r, k) => {
      const share = total > 0 ? (w[k] ?? 0) / total : 1 / rows.length;
      for (const m of matches) if (m.invoice_no === no && m.record_id === r.id) { m.shared = true; m.share = Math.round(share * 10000) / 10000; }
    });
  }
  return { matches, suggestions, used };
}

// ---------- the whole run ----------
export function run(input: { fy: Tab; t26: Tab; t25?: Tab | null; invoices: Invoice[]; clients: Client[]; entities: Entity[]; campaigns: Campaign[]; overrides: Override[]; rates?: Rates; newId: () => string }) {
  const { fy, t26, clients, entities, campaigns, overrides, newId } = input;
  const recs = [...parseFY(fy, newId), ...parse2026(t26, newId), ...(input.t25 ? parse2025(input.t25, newId) : [])];
  // occurrence of the same key inside a tab
  const seen = new Map<string, number>();
  for (const r of recs) { const k = `${r.source_tab}|${r.row_key}`; const n = (seen.get(k) ?? 0) + 1; seen.set(k, n); r.row_occurrence = n; if (n > 1) r.flags.push("same_row_key_twice_in_tab"); }
  const loose = (s: unknown) => nz(String(s ?? "").replace(/\([^)]*\)/g, " "));
  const sameCampaign = (a: { artist: any; song: any; po_number: any }, b: { artist: any; song: any; po_number: any }) => {
    if (!a.po_number || keyNorm(a.po_number) !== keyNorm(b.po_number) || loose(a.artist) !== loose(b.artist)) return false;
    const s1 = loose(a.song), s2 = loose(b.song);
    return !!s1 && !!s2 && (s1.startsWith(s2) || s2.startsWith(s1));
  };
  // dispositions
  for (const r of recs) {
    const os = campaigns.find((c) => sameCampaign(r as any, c));
    if (os) { r.disposition = "already_in_os"; r.os_campaign_id = os.id; r.disposition_note = "already an OS campaign"; continue; }
    if (r.source_tab === TAB_2026 || r.source_tab === TAB_2025) {
      const twin = recs.find((x) => (x.source_tab === TAB_FY || (r.source_tab === TAB_2025 && x.source_tab === TAB_2026)) && sameCampaign(r as any, x as any));
      if (twin) { r.disposition = "duplicate"; r.duplicate_of = `${twin.source_tab} row ${twin.source_row}`; r.disposition_note = `also in the ${twin.source_tab === TAB_FY ? "FY26/27" : "2026"} tab (that row counts)`; continue; }
    }
    if (!r.artist && !r.song && !r.po_number) { r.disposition = "not_a_campaign"; continue; }
    r.disposition = r._status_kind === "running" ? "becomes_campaign" : "record";   // On Hold too (Sam, 2026-12-08)
  }
  for (const o of overrides.filter((x) => x.kind === "disposition")) {
    const r = recs.find((x) => x.source_tab === o.source_tab && x.row_key === o.row_key && x.row_occurrence === o.row_occurrence);
    if (r && o.value) { r.disposition = o.value; r.disposition_note = "set by the team"; }
  }
  // clients
  const cIdx = new Map<string, { id: string; how: "exact" | "alias" }[]>();
  for (const c of clients) {
    const push = (k: string, how: "exact" | "alias") => { if (!k) return; cIdx.set(k, [...(cIdx.get(k) ?? []), { id: c.id, how }]); };
    push(nz(c.name), "exact"); for (const a of c.aliases ?? []) push(nz(a), "alias");
  }
  const eIdx = new Map<string, Entity[]>();
  for (const e of entities) for (const k of [e.legal_name, ...(e.aliases ?? [])].map(nz)) if (k) eIdx.set(k, [...(eIdx.get(k) ?? []), e]);
  for (const r of recs) {
    const manual = overrides.find((o) => o.kind === "client" && o.source_tab === r.source_tab && o.row_key === r.row_key && o.row_occurrence === r.row_occurrence);
    const ents = r.invoicing_entity_text ? eIdx.get(nz(r.invoicing_entity_text)) ?? [] : [];
    if (ents.length === 1) r.client_entity_id = ents[0].id;
    if (manual) { r.client_id = manual.client_id; r.client_match = "manual"; continue; }
    if (!r.client_text) { if (ents.length === 1 && ents[0].client_id) { r.client_id = ents[0].client_id; r.client_match = "entity"; } else r.client_match = null; continue; }
    const hits = [...new Map((cIdx.get(nz(r.client_text)) ?? []).map((h) => [h.id, h])).values()];
    if (hits.length === 1) { r.client_id = hits[0].id; r.client_match = hits[0].how; continue; }
    if (!hits.length && ents.length === 1 && ents[0].client_id) { r.client_id = ents[0].client_id; r.client_match = "entity"; continue; }
    const k = nz(r.client_text);
    const near = clients.filter((c) => { const n = nz(c.name); return k.length >= 3 && (n.includes(k) || k.includes(n)) && n.length >= 3; }).slice(0, 5);
    r.client_match = hits.length > 1 || near.length ? "unclear" : "none";
    r.client_candidates = (hits.length > 1 ? hits.map((h) => clients.find((c) => c.id === h.id)!) : near).map((c) => ({ id: c.id, name: c.name }));
  }
  // invoices and matching
  const inv = prepareInvoices(input.invoices, overrides);
  const custClients = new Map<string, Set<string>>();
  for (const e of entities) if (e.client_id) for (const n of e.economic_numbers ?? []) custClients.set(String(n), new Set([...(custClients.get(String(n)) ?? []), e.client_id]));
  const ctx: Ctx = { custClients, groupOf: new Map(clients.map((c) => [c.id, c.group_id ?? null])), learned: new Map(), rates: input.rates ?? {} };
  // 2026 and FY26/27 rows first; the 2025 tab only gets the invoices nobody else took (Sam, 2026-12-09)
  const main = recs.filter((r) => r.source_tab !== TAB_2025), old = recs.filter((r) => r.source_tab === TAB_2025);
  const p1 = matchAll(main, inv, campaigns, overrides, ctx);
  const p2 = old.length ? matchAll(old, inv.filter((i) => !p1.used.has(i.invoice_no)), [], overrides, ctx) : { matches: [] as Match[], suggestions: [] as Match[], used: new Map<number, string[]>() };
  const matches = [...p1.matches, ...p2.matches], suggestions = p1.suggestions;
  const used = new Map([...p1.used, ...p2.used]);
  // a 2025 row without a 2026 invoice is not imported
  const keep25 = new Set(p2.matches.map((m) => m.record_id));
  for (let k = recs.length - 1; k >= 0; k--) if (recs[k].source_tab === TAB_2025 && !keep25.has(recs[k].id)) recs.splice(k, 1);
  // money per record
  const byNo = new Map(inv.map((i) => [i.invoice_no, i]));
  for (const r of recs) {
    const mine = matches.filter((m) => m.record_id === r.id && m.role !== "credit_note");
    const live = mine.filter((m) => byNo.get(m.invoice_no)!.counted);
    r.invoice_count = live.length;
    const unsure = r.flags.includes("start_date_unsure");
    if (live.length) {
      const shared = live.some((m) => m.shared);
      const curs = [...new Set(live.map((m) => byNo.get(m.invoice_no)!.cur))];
      r.invoice_state = "invoiced";
      if (shared) r.flags.push("shared_invoice");
      r.invoiced_currency = curs[0];
      r.invoiced_net = Math.round(live.filter((m) => byNo.get(m.invoice_no)!.cur === curs[0]).reduce((t, m) => t + byNo.get(m.invoice_no)!.net * (m.share ?? 1), 0) * 100) / 100;
      if (curs.length > 1) r.flags.push("invoices_in_several_currencies");
      r.money_date = live.map((m) => byNo.get(m.invoice_no)!.invoice_date).sort()[0];
      r.money_date_source = "invoice";
      if (r.price != null && r.invoiced_currency === r.currency && Math.abs(r.invoiced_net - r.price) > 0.5) r.flags.push("invoiced_differs_from_price");
      if (live.some((m) => m.confidence === "low")) r.flags.push("low_confidence_match");
    } else {
      if (mine.length) { r.invoice_state = "credited"; r.flags.push("invoices_credited"); }
      else r.invoice_state = r.sheet_invoice_state;
      if (r.invoice_state === "invoiced") r.flags.push("sheet_says_invoiced_not_found");
      if (r.sheet_invoice_date) { r.money_date = r.sheet_invoice_date; r.money_date_source = "sheet_date"; }
      else if (r.start_date) { r.money_date = r.start_date; r.money_date_source = "start_date"; r.money_estimated = true; }
      else { r.money_date = null; r.money_date_source = "none"; r.money_estimated = true; }
    }
    if (unsure && r.money_date_source !== "invoice") r.money_estimated = true;
    if (r.price == null) r.flags.push("no_price");
    if (r.currency == null && r.price != null) r.flags.push("no_currency");
  }
  // per-invoice outcome
  const review = inv.map((i) => {
    const n = new Set(used.get(i.invoice_no) ?? []).size;
    const sug = suggestions.some((s) => s.invoice_no === i.invoice_no);
    let state: string;
    if (i.category === "not_campaign") state = "not_campaign";
    else if (n) state = i.counted || i.kind === "credit_note" ? "matched" : "credited";
    else if (i.kind === "credit_note" && i.pair != null) state = "credited";
    else if (i.kind === "invoice" && !i.counted) state = "credited";
    else if (i.category === "several_campaigns") state = "several_campaigns";
    else state = sug ? "os_suggestion" : "unmatched";
    if (i.currency == null) i.note.push("no currency in the list (counted as DKK)");
    return { invoice_no: i.invoice_no, category: i.category, category_reason: i.reason, kind: i.kind, state, pair_no: i.pair, reissue_of: i.reissue_of, records: n, note: i.note.join("; ") || null };
  });
  return { recs, matches: [...matches, ...suggestions], review };
}
