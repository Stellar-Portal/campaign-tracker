// sheet-sync: writes campaigns to the Campaign Overview Google Sheet.
//
// Any change to a campaign, its market splits or its creator costs puts the campaign in a
// queue (table campaign_sheet_sync). A schedule calls this function every minute while
// something is waiting. It takes no input: it only pushes the tracker's current data for
// queued campaigns, so calling it is harmless.
//
// It also mirrors the sheet into overview_snapshot for the Campaign Overview page ("pull_overview"),
// and suggests the next free PO number ("next_po").
//
// The sheet side is an Apps Script web app (sheets/CampaignOverviewSync.gs) that finds the row
// by Artist + Song + PO and writes only the columns the tracker owns.
//
// Which tab: private.settings.sheet_sync_tab (default "Copy of CAMPAIGN OVERVIEW FY26/27", where every
// campaign may write as before). On any other tab only campaigns linked to it (campaign_sheet_links,
// may_write) are written or take edits, only through their tagged row, and rows are never deleted.
// "export_tab" copies any tab read-only into sheet_tab_exports; "link_preview" compares a campaign with
// its row in a tab (sheet_link_review); "link_campaign" (admin) links it after Sam picked each field.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

function serviceKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try { const k = JSON.parse(raw); const v = k.default ?? Object.values(k)[0]; if (v) return String(v); } catch { /* ignore */ }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}
const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(), { auth: { persistSession: false } });

const STATUS: Record<string, string> = { draft: "Upcoming", active: "Active", on_hold: "On Hold", finished: "Completed" };
const MARKETS = ["US", "Brazil", "Mexico", "All LATAM", "Canada", "UK", "Germany", "France", "Africa", "Other",
  "Japan", "Korea", "China", "India", "SEA", "Global"];
const REGION_ORDER = ["West", "Central", "East"];
const OFFICIAL_TAB = "CAMPAIGN OVERVIEW FY26/27";
const COPY_TAB = "Copy of CAMPAIGN OVERVIEW FY26/27";
// "5,000.00", "3.432,06", "1,250", "$9,000.00" → number
function moneyEU(v: string): number | null {
  let s = String(v ?? "").replace(/[^\d.,\-]/g, "");
  if (!s || !/\d/.test(s)) return null;
  const lc = s.lastIndexOf(","), ld = s.lastIndexOf(".");
  if (lc >= 0 && ld >= 0) s = lc > ld ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else if (lc >= 0) s = /,\d{3}(?!\d)/.test(s) && !/,\d{1,2}$/.test(s) ? s.replace(/,/g, "") : s.replace(",", ".");
  else if (ld >= 0 && /^\-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  const n = Number(s);
  return isNaN(n) ? null : n;
}

type Links = { tab: string; copy_tab: string; open: boolean; allowed: string[]; blocked: string[] };
async function sheetLinks(): Promise<Links> {
  const { data, error } = await db.rpc("sheet_sync_links");
  if (error || !data?.tab) throw new Error(`Couldn't read the sheet tab setting: ${error?.message ?? "empty"}`);
  return data as Links;
}
// May this campaign write to / take edits from the current tab?
const mayWrite = (L: Links, cid: string) => (L.open ? !L.blocked.includes(cid) : L.allowed.includes(cid));
const tabNorm = (t: unknown) => norm(t);

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const sheetKey = (c: any) => [c.artist, c.song, c.po_number].map(norm).join("|");
const sel = (v: unknown) => (v === null || v === undefined || v === "" ? "Select" : v);
const num = (n: unknown, format?: string) => ({ number: n === null || n === undefined ? null : Number(n), format });

function duration(start: string | null, end: string | null): string | null {
  if (!start) return null;
  if (!end) return "Indefinite";
  const days = Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1;
  if (days <= 0) return null;
  const pl = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (days >= 56 && Math.abs(days / 30.4 - Math.round(days / 30.4)) < 0.15) return pl(Math.round(days / 30.4), "month");
  if (days % 7 === 0) return pl(days / 7, "week");
  return pl(days, "day");
}

export function buildFields(c: any): Record<string, unknown> {
  const alloc: Record<string, number> = {};
  const regions = new Set<string>();
  for (const a of c.allocations ?? []) {
    if (a.amount != null) alloc[a.market] = (alloc[a.market] ?? 0) + Number(a.amount);   // countries add up into their column
    regions.add(a.region);
  }
  let market = REGION_ORDER.filter((r) => regions.has(r)).join(", ");
  if (!market && regions.has("Other")) market = "Global";

  const f: Record<string, unknown> = {
    "Status": STATUS[c.status] ?? "Select",
    "Artist Name": c.artist,
    "Song Name (s) or Project Name": c.song ?? "",
    "Type (NR or Cat)": sel(c.release_type),
    "Client": c.client ?? "",
    "Invoicing Entity": c.invoicing_entity ?? "",
    "Client Location (Country)": c.client_country ?? "",
    "Client Market": sel(c.client_market),
    "Client Contact Name": c.client_contact_name ?? "",
    "Client Contact eMail": c.client_contact_email ?? "",
    "Major / Indie / Other": sel(c.label_type),
    "Under NDA?": c.under_nda === true ? "Yes" : c.under_nda === false ? "No" : "Select",
    "Stellar DRI": c.comms_owner ?? "",
    "Campaign Market": sel(market),
    "Campaign Type": sel(c.campaign_type),
    "Start Date": c.start_date ? { date: c.start_date } : null,
    "Duration": duration(c.start_date, c.end_date) ?? "",
    "Price": num(c.budget),
    "Currency": sel(c.currency),
    "Stellar PO no.": c.po_number,
  };
  // Cost and margin only once the tracker knows some spend (payout rows with an amount, or creator
  // costs; same figure as campaign_summary.spend); until then the sheet keeps whatever the team typed.
  if (Number(c.cost_lines) > 0) {
    f["Campaign Cost"] = num(c.cost);
    f["Margin"] = num(c.budget ? (Number(c.budget) - Number(c.cost)) / Number(c.budget) : null, "0.00%");
  }
  for (const m of MARKETS) f[m] = num(alloc[m] ?? null, "#,##0");
  return f;
}

// ---------- sheet → tracker ----------
// The sheet's values for one campaign, in tracker terms. Compared with what was last seen to spot
// edits made directly in the sheet; only the fields that changed are copied into the tracker.
const STATUS_IN: Record<string, string> = { Upcoming: "draft", Active: "active", "On Hold": "on_hold", Completed: "finished" };
const FIELD_LABEL: Record<string, string> = {
  status: "status", artist: "artist", song: "song", po_number: "PO number", release_type: "type", client: "client",
  invoicing_entity: "invoicing entity", client_country: "client location", client_market: "client market",
  client_contact_name: "contact", client_contact_email: "contact email", label_type: "label", under_nda: "NDA",
  comms_owner: "DRI", campaign_type: "campaign type", start_date: "start date", duration: "duration",
  budget: "price", currency: "currency", alloc: "budget split",
};
function sheetDateIso(v: string, sheetName: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const m = v.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (!m) return null;
  const d = Number(m[1]), mo = Number(m[2]);
  if (d < 1 || d > 31 || mo < 1 || mo > 12) return null;
  const pad = (x: number) => String(x).padStart(2, "0");
  if (m[3]) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${pad(mo)}-${pad(d)}`;
  const fy = sheetName.match(/FY\s*(\d{2})\s*\/\s*(\d{2})/i);
  if (fy) return `20${mo >= 4 ? fy[1] : fy[2]}-${pad(mo)}-${pad(d)}`;
  const now = Date.now(), y = new Date().getFullYear();
  return [y - 1, y, y + 1].map((yy) => `${yy}-${pad(mo)}-${pad(d)}`).sort((a, b) => Math.abs(Date.parse(a) - now) - Math.abs(Date.parse(b) - now))[0];
}
function readSheetFields(headers: string[], values: string[], sheetName: string) {
  const idx: Record<string, number> = {};
  headers.forEach((h, i) => { const k = norm(h); if (!(k in idx)) idx[k] = i; });
  const g = (h: string) => { const i = idx[norm(h)]; const v = i == null ? "" : String(values[i] ?? "").trim(); return v === "Select" ? "" : v; };
  // The copy tab keeps its old reading (changing it would make stored baselines look edited); any other
  // tab also reads European figures such as "3.432,06".
  const euro = !!sheetName && tabNorm(sheetName) !== tabNorm(COPY_TAB);
  const n = (x: string) => {
    if (euro) return moneyEU(x);
    const t = x.replace(/[^\d.\-]/g, ""); return t && !isNaN(Number(t)) ? Number(t) : null;
  };
  const pick = (v: string, allowed: string[]) => (allowed.includes(v) ? v : null);
  const alloc: Record<string, number> = {};
  for (const m of MARKETS) { const v = n(g(m)); if (v) alloc[m] = v; }
  const cur = g("Currency").toUpperCase().replace("JYP", "JPY");
  return {
    status: STATUS_IN[g("Status")] ?? null,
    artist: g("Artist Name") || null, song: g("Song Name (s) or Project Name") || null, po_number: g("Stellar PO no.") || null,
    release_type: pick(g("Type (NR or Cat)"), ["New Release", "Catalogue", "Other"]),
    client: g("Client") || null, invoicing_entity: g("Invoicing Entity") || null, client_country: g("Client Location (Country)") || null,
    client_market: pick(g("Client Market"), ["Stellar West", "Stellar Central", "Stellar East"]),
    client_contact_name: g("Client Contact Name") || null, client_contact_email: g("Client Contact eMail") || null,
    label_type: pick(g("Major / Indie / Other"), ["Major", "Indie", "Other"]),
    under_nda: g("Under NDA?") === "Yes" ? true : g("Under NDA?") === "No" ? false : null,
    comms_owner: g("Stellar DRI") || null, campaign_type: g("Campaign Type") || null,
    start_date: sheetDateIso(g("Start Date"), sheetName), duration: g("Duration").toLowerCase() || null,
    budget: n(g("Price")), currency: /^[A-Z]{3}$/.test(cur) ? cur : null,
    alloc,
  } as Record<string, any>;
}
// Compare with object keys sorted: jsonb stores keys in its own order, so a budget split read back from
// the database must not look "changed" just because its markets come in another order (Sam, 2026-12-08).
const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])])) : v;
const same = (a: unknown, b: unknown) => JSON.stringify(stable(a ?? null)) === JSON.stringify(stable(b ?? null));
function endFromDuration(start: string | null, v: string | null): string | null | undefined {
  if (!start || !v) return undefined;
  if (/indefinite|ongoing/i.test(v)) return null;
  const m = v.match(/(\d+)\s*(day|week|month)/);
  if (!m) return undefined;
  const k = Number(m[1]), dt = new Date(start + "T00:00:00Z");
  if (m[2] === "day") dt.setUTCDate(dt.getUTCDate() + k - 1);
  else if (m[2] === "week") dt.setUTCDate(dt.getUTCDate() + k * 7 - 1);
  else { dt.setUTCMonth(dt.getUTCMonth() + k); dt.setUTCDate(dt.getUTCDate() - 1); }
  return dt.toISOString().slice(0, 10);
}
// Copy what changed in the sheet into the tracker campaign. Returns the labels of what changed.
async function applyFromSheet(cid: string, prev: Record<string, any>, now: Record<string, any>): Promise<string[]> {
  const changed = Object.keys(now).filter((k) => !same(now[k], prev[k]));
  if (!changed.length) return [];
  const { data: c } = await db.from("campaigns").select("*").eq("id", cid).maybeSingle();
  if (!c) return [];
  const upd: Record<string, unknown> = {};
  for (const k of changed) {
    if (k === "alloc" || k === "duration") continue;
    if ((k === "status" || k === "artist") && !now[k]) continue;   // never blank out required fields
    upd[k] = now[k];
  }
  if (changed.includes("start_date") || changed.includes("duration")) {
    const end = endFromDuration(now.start_date ?? c.start_date, now.duration);
    if (end !== undefined) upd.end_date = end;
  }
  if (Object.keys(upd).length) {
    const { error } = await db.from("campaigns").update(upd).eq("id", cid);
    if (error) throw new Error(error.code === "23505" ? "another campaign already has that artist, song and PO" : error.message);
  }
  const touched = new Set<string>();   // sheet columns whose figures were typed in the sheet
  if (changed.includes("alloc")) {
    const budget = Number((upd.budget ?? c.budget) || 0);
    const [{ data: cm }, { data: mk }] = await Promise.all([
      db.from("campaign_markets").select("market,amount,share_percent").eq("campaign_id", cid),
      db.from("markets").select("name,sheet_column,position"),
    ]);
    const colOf = Object.fromEntries((mk ?? []).map((m) => [m.name, m.sheet_column]));
    const cols = new Set([...Object.keys(prev.alloc ?? {}), ...Object.keys(now.alloc ?? {})]);
    for (const col of cols) {
      const v = now.alloc?.[col] ?? null;
      if (same(v, prev.alloc?.[col] ?? null)) continue;
      touched.add(col);
      const rows = (cm ?? []).filter((r) => colOf[r.market] === col);
      const share = (a: number) => (budget ? Math.round((a / budget) * 10000) / 100 : null);
      if (!v) { if (rows.length) await db.from("campaign_markets").delete().eq("campaign_id", cid).in("market", rows.map((r) => r.market)); continue; }
      if (!rows.length) {
        await db.from("campaign_markets").insert({ campaign_id: cid, market: col, amount: v, share_percent: share(v) });
        if (c.folders_by_market) await db.from("campaign_folders").insert({ campaign_id: cid, name: col, market: col, position: (mk ?? []).find((m) => m.name === col)?.position ?? 0 });
      } else if (rows.length === 1) {
        await db.from("campaign_markets").update({ amount: v, share_percent: share(v) }).eq("campaign_id", cid).eq("market", rows[0].market);
      } else {
        // Several countries share this sheet column: scale them so they add up to the new figure.
        const total = rows.reduce((t, r) => t + Number(r.amount ?? 0), 0) || rows.length;
        for (const r of rows) {
          const a = Math.round(((Number(r.amount ?? 0) || 1) / total) * v * 100) / 100;
          await db.from("campaign_markets").update({ amount: a, share_percent: share(a) }).eq("campaign_id", cid).eq("market", r.market);
        }
      }
    }
  }
  // The price changed in the sheet. A split entered in % keeps its percentages, so each market's amount
  // follows the new price; a split entered as amounts keeps its figures and only its percentages move.
  const labels = changed.map((k) => FIELD_LABEL[k] ?? k);
  const newBudget = upd.budget === undefined ? null : Number(upd.budget || 0);
  if (newBudget != null && !same(newBudget, Number(c.budget || 0))) {
    const [{ data: cm }, { data: mk }] = await Promise.all([
      db.from("campaign_markets").select("market,amount,share_percent").eq("campaign_id", cid),
      db.from("markets").select("name,sheet_column"),
    ]);
    const colOf = Object.fromEntries((mk ?? []).map((m) => [m.name, m.sheet_column]));
    const byPercent = c.split_mode !== "amount";
    let moved = false;
    for (const r of cm ?? []) {
      if (touched.has(colOf[r.market])) continue;
      if (byPercent && r.share_percent != null) {
        const a = newBudget ? Math.round(newBudget * Number(r.share_percent)) / 100 : null;
        if (!same(a, r.amount == null ? null : Number(r.amount))) {
          await db.from("campaign_markets").update({ amount: a }).eq("campaign_id", cid).eq("market", r.market);
          moved = true;
        }
      } else if (!byPercent && r.amount != null) {
        const pct = newBudget ? Math.round((Number(r.amount) / newBudget) * 10000) / 100 : null;
        await db.from("campaign_markets").update({ share_percent: pct }).eq("campaign_id", cid).eq("market", r.market);
      }
    }
    if (moved && !labels.includes(FIELD_LABEL.alloc)) labels.push(`${FIELD_LABEL.alloc} (kept at the same %)`);
  }
  return labels;
}

// Called after every read of the sheet: bring edits made in the sheet into linked tracker campaigns.
async function pullEdits(x: any, L: Links) {
  const [{ data: syncs }, { data: camps }] = await Promise.all([
    db.from("campaign_sheet_sync").select("campaign_id,due_at,sheet_row,sheet_key,sheet_fields"),
    db.from("campaigns").select("id,artist,song,po_number"),
  ]);
  const syncBy = new Map((syncs ?? []).map((r) => [r.campaign_id, r]));
  const byKey = new Map((camps ?? []).filter((c) => c.po_number).map((c) => [sheetKey(c), c.id]));
  const now = new Date().toISOString();
  const results: string[] = [];
  for (const r of x.rows ?? []) {
    const fields = readSheetFields(x.headers, r.values, x.sheet ?? "");
    // Outside the copy tab only tagged rows count (never a match by Artist + Song + PO).
    const cid = r.cid ?? (L.open ? byKey.get([fields.artist, fields.song, fields.po_number].map(norm).join("|")) : undefined);
    const sy = cid ? syncBy.get(cid) : null;
    if (!cid || !sy || !mayWrite(L, cid)) continue;
    if (!sy.sheet_fields) { await db.from("campaign_sheet_sync").update({ sheet_fields: fields, sheet_row: r.row }).eq("campaign_id", cid); continue; }
    if (same(fields, sy.sheet_fields)) continue;
    if (sy.due_at) {
      // Also changed in the platform and not sent yet: the platform's version wins and overwrites the row.
      await db.from("campaign_sheet_sync").update({ sheet_note: "Changed in the sheet and in the platform at the same time; the platform's version was kept.", sheet_note_at: now }).eq("campaign_id", cid);
      continue;
    }
    try {
      const labels = await applyFromSheet(cid, sy.sheet_fields, fields);
      await db.from("campaign_sheet_sync").update({ sheet_fields: fields, sheet_row: r.row, sheet_note: labels.length ? `Updated from the sheet: ${labels.join(", ")}` : null, sheet_note_at: labels.length ? now : null }).eq("campaign_id", cid);
      if (labels.length) results.push(`${cid}: ${labels.join(", ")}`);
    } catch (e) {
      await db.from("campaign_sheet_sync").update({ sheet_fields: fields, sheet_note: `Couldn't take the sheet's changes: ${String((e as Error).message).slice(0, 200)}`, sheet_note_at: now }).eq("campaign_id", cid);
    }
  }
  return results;
}

// POST to the Apps Script web app. It runs the request, then redirects to a one-time URL with the answer.
// While a new script version is being published Google briefly answers "Script function not found",
// so a failed call is retried once after a short pause before it counts as an error.
async function callSheet(cfg: Record<string, string>, payload: Record<string, unknown>) {
  try { return await callSheetOnce(cfg, payload); } catch (e) {
    const msg = String((e as Error).message);
    if (/Not allowed|Nothing identifies|More than one row/.test(msg)) throw e;   // real answers from the script
    await new Promise((r) => setTimeout(r, 2000));
    return await callSheetOnce(cfg, payload);
  }
}
// Outside the copy tab, make sure the script is version 2 (it knows "tab" and "tagged_only"); an older
// script would ignore the tab and write to the copy tab instead.
async function ensureScript(cfg: Record<string, string>, tab: string, otherLayout = false) {
  // A tab with another layout (e.g. "CAMPAIGN OVERVIEW 2026") can't be pinged by name; the version is enough
  // there, and the export's answer is checked against the tab name afterwards.
  const j = await callSheet(cfg, otherLayout ? { action: "ping" } : { action: "ping", tab });
  if (!(Number(j.version) >= 2) || (!otherLayout && tabNorm(j.sheet) !== tabNorm(tab))) {
    throw new Error(`The sheet script is out of date (it answered for tab "${j.sheet}"). Redeploy version 2 before using tab "${tab}".`);
  }
}
async function callSheetOnce(cfg: Record<string, string>, payload: Record<string, unknown>) {
  let res = await fetch(cfg.sheet_sync_url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: cfg.sheet_sync_secret, ...payload }),
    redirect: "manual",
  });
  const next = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && next) { await res.body?.cancel(); res = await fetch(next); }
  const text = await res.text();
  let j: any = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || !j?.ok) {
    // Google answers errors with an HTML page; keep just its message.
    const plain = text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
    throw new Error(j?.error ?? `Sheet replied ${res.status}: ${plain.slice(0, 240)}`);
  }
  return j;
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function teamMember(req: Request): Promise<boolean> {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt.startsWith("ey")) return false;
  const { data } = await db.auth.getUser(jwt);
  const email = data.user?.email?.toLowerCase();
  if (!email) return false;
  const { data: m } = await db.from("team_members").select("email").eq("email", email).maybeSingle();
  return !!m;
}

// The next free PO: one above the highest in the sheet and in the tracker.
async function nextPo(cfg: Record<string, string>, L: Links) {
  const { data } = await db.from("campaigns").select("po_number").not("po_number", "is", null);
  const inTracker = (data ?? []).map((r) => Number((String(r.po_number).match(/ST\s*(\d+)/i) ?? [])[1] ?? 0)).reduce((a, b) => Math.max(a, b), 0);
  let inSheet = 0, sheetError: string | null = null;
  try {
    if (!L.open) await ensureScript(cfg, L.tab);
    inSheet = Number((await callSheet(cfg, { action: "max_po", tab: L.tab })).max) || 0;
  } catch (e) { sheetError = String((e as Error).message); }
  const max = Math.max(inTracker, inSheet);
  return { po: max ? `#ST${max + 1}` : null, from_sheet: inSheet, from_tracker: inTracker, sheet_error: sheetError };
}

async function syncOne(row: any, cfg: Record<string, string>, L: Links) {
  if (!mayWrite(L, row.campaign_id)) {
    await db.from("campaign_sheet_sync").update({ sheet_note: `Not linked to the sheet tab "${L.tab}": this change stays in the OS.`, sheet_note_at: new Date().toISOString() }).eq("campaign_id", row.campaign_id);
    return;
  }
  const { data: c, error } = await db.from("campaign_sheet_rows").select("*").eq("id", row.campaign_id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!c) return;
  if (!c.po_number) {
    await db.from("campaign_sheet_sync").update({ last_error: "Add a PO number to send this campaign to the sheet." }).eq("campaign_id", row.campaign_id);
    return;
  }
  const key = sheetKey(c);
  // Only the payout costs changed since the last push: send just Cost and Margin, so a sheet edit made
  // in the minutes before the next pull isn't overwritten by a full push.
  let fields = buildFields(c);
  const costOnly = !!(row.cost_only && row.sheet_row);
  if (costOnly) {
    if (!("Campaign Cost" in fields)) return;
    fields = { "Campaign Cost": fields["Campaign Cost"], "Margin": fields["Margin"] };
  }
  const j = await callSheet(cfg, { action: "upsert", tab: L.tab, tagged_only: !L.open, campaign_id: row.campaign_id, key, prev_key: row.sheet_key, fields });
  if (!L.open && tabNorm(j.sheet) !== tabNorm(L.tab)) throw new Error(`The sheet answered for tab "${j.sheet}" instead of "${L.tab}".`);
  const note = j.missing?.length ? `Columns not found in the sheet: ${j.missing.join(", ")}` : null;
  await db.from("campaign_sheet_sync").update({
    sheet_row: j.row, sheet_key: key, synced_at: new Date().toISOString(), attempts: 0, last_error: note,
    // A cost-only push must not refresh the baseline: the row may hold a sheet edit the next pull still has to copy in.
    ...(j.values && j.headers && !costOnly ? { sheet_fields: readSheetFields(j.headers, j.values, j.sheet ?? "") } : {}),
  }).eq("campaign_id", row.campaign_id);
}


// ---------- official tab: export, compare, link ----------
async function cronOrTeam(req: Request, cfg: Record<string, string>): Promise<string | null> {
  if (cfg?.sheet_sync_secret && req.headers.get("x-cron-secret") === cfg.sheet_sync_secret) return "Stellar OS (scheduled)";
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt.startsWith("ey")) return null;
  const { data } = await db.auth.getUser(jwt);
  const email = data.user?.email?.toLowerCase();
  if (!email) return null;
  const { data: m } = await db.from("team_members").select("email").eq("email", email).maybeSingle();
  return m ? email : null;
}
async function adminEmail(req: Request): Promise<string | null> {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt.startsWith("ey")) return null;
  const { data } = await db.auth.getUser(jwt);
  const email = data.user?.email?.toLowerCase();
  if (!email) return null;
  const { data: m } = await db.from("team_members").select("role").eq("email", email).maybeSingle();
  return m?.role === "admin" ? email : null;
}

// Read a whole tab (read-only) and keep a copy in sheet_tab_exports.
async function exportTab(cfg: Record<string, string>, tab: string, opts: { header_row?: number; first_row?: number; purpose?: string; by?: string | null }) {
  const custom = !!(opts.header_row || opts.first_row);
  await ensureScript(cfg, tab, custom);
  const x = await callSheet(cfg, { action: "export", tab, ...(custom ? { header_row: opts.header_row ?? 2, first_row: opts.first_row ?? 3 } : {}) });
  if (tabNorm(x.sheet) !== tabNorm(tab)) throw new Error(`The sheet answered for tab "${x.sheet}" instead of "${tab}".`);
  const { data, error } = await db.from("sheet_tab_exports").insert({
    tab: x.sheet, source: "live_sheet", purpose: opts.purpose ?? "trial", taken_by: opts.by ?? null,
    header_row: x.header_row ?? 2, sections: x.sections ?? null, headers: x.headers, rows: x.rows,
  }).select("id").single();
  if (error) throw new Error(error.message);
  return { id: data.id as string, x };
}

// The campaign in the same terms as readSheetFields(), so both sides compare field by field.
function trackerFields(c: any): Record<string, any> {
  const alloc: Record<string, number> = {};
  for (const a of c.allocations ?? []) if (a.amount != null) alloc[a.market] = (alloc[a.market] ?? 0) + Number(a.amount);
  return {
    status: c.status ?? null, artist: c.artist ?? null, song: c.song ?? null, po_number: c.po_number ?? null,
    release_type: c.release_type ?? null, client: c.client ?? null, invoicing_entity: c.invoicing_entity ?? null,
    client_country: c.client_country ?? null, client_market: c.client_market ?? null,
    client_contact_name: c.client_contact_name ?? null, client_contact_email: c.client_contact_email ?? null,
    label_type: c.label_type ?? null, under_nda: c.under_nda ?? null, comms_owner: c.comms_owner ?? null,
    campaign_type: c.campaign_type ?? null, start_date: c.start_date ?? null,
    duration: duration(c.start_date, c.end_date)?.toLowerCase() ?? null,
    budget: c.budget == null ? null : Number(c.budget), currency: c.currency ?? null, alloc,
  };
}
// Tracker field → sheet column (the labels Sam sees).
const FIELD_COLUMN: Record<string, string> = {
  status: "Status", artist: "Artist Name", song: "Song Name (s) or Project Name", release_type: "Type (NR or Cat)",
  client: "Client", invoicing_entity: "Invoicing Entity", client_country: "Client Location (Country)",
  client_market: "Client Market", client_contact_name: "Client Contact Name", client_contact_email: "Client Contact eMail",
  label_type: "Major / Indie / Other", under_nda: "Under NDA?", comms_owner: "Stellar DRI", campaign_type: "Campaign Type",
  start_date: "Start Date", duration: "Duration", budget: "Price", currency: "Currency", po_number: "Stellar PO no.",
};
// Columns the OS never writes or reads; shown for information when the sheet has something in them.
const INFO_COLUMNS = ["Capcut ETA", "DELIVERABLES", "Invoice Status", "Invoice #", "Comments", "Paid", "Date Paid"];
const loose = (s: unknown) => String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9#]+/g, " ").trim();
const show = (v: unknown) => v === null || v === undefined || v === "" ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);

// Compare one campaign with its row in an export; store one review row per field.
async function linkPreview(cid: string, tab: string, exportId: string) {
  const [{ data: ex, error: e1 }, { data: c, error: e2 }] = await Promise.all([
    db.from("sheet_tab_exports").select("id,tab,source,headers,rows").eq("id", exportId).maybeSingle(),
    db.from("campaign_sheet_rows").select("*").eq("id", cid).maybeSingle(),
  ]);
  if (e1 || !ex) throw new Error(e1?.message ?? "Export not found");
  if (e2 || !c) throw new Error(e2?.message ?? "Campaign not found");
  if (tabNorm(ex.tab) !== tabNorm(tab)) throw new Error(`That copy is of tab "${ex.tab}", not "${tab}".`);
  const headers: string[] = ex.headers;
  const rows: any[] = ex.rows ?? [];
  const hIdx: Record<string, number> = {};
  headers.forEach((h, i) => { const k = norm(h); if (!(k in hIdx)) hIdx[k] = i; });
  const cell = (r: any, h: string) => { const i = hIdx[norm(h)]; return i == null ? "" : String(r.values[i] ?? "").trim(); };
  // 1) a row tagged with this campaign; 2) exact Artist + Song + PO; 3) same PO + artist, song starts the same
  //    (accents, case and anything in brackets ignored). Never the PO alone.
  let hits = rows.filter((r) => r.cid === cid);
  let how = "tag";
  if (!hits.length) { hits = rows.filter((r) => [cell(r, "Artist Name"), cell(r, "Song Name (s) or Project Name"), cell(r, "Stellar PO no.")].map(norm).join("|") === sheetKey(c)); how = "exact"; }
  if (!hits.length) {
    const la = loose(c.artist), ls = loose(c.song), lp = norm(c.po_number);
    hits = rows.filter((r) => {
      if (norm(cell(r, "Stellar PO no.")) !== lp || loose(cell(r, "Artist Name")) !== la) return false;
      const s2 = loose(cell(r, "Song Name (s) or Project Name"));
      return !!s2 && !!ls && (s2.startsWith(ls) || ls.startsWith(s2));
    });
    how = "loose";
  }
  const state = hits.length === 1 ? "one" : hits.length ? "several" : "none";
  const now = new Date().toISOString();
  const base = { campaign_id: cid, tab: ex.tab, export_id: ex.id, source: ex.source, checked_at: now, match_state: state, sheet_rows: hits.map((h) => h.row) };
  const out: any[] = [];
  const { data: old } = await db.from("sheet_link_review").select("field,os_value,sheet_value,pick,picked_by,picked_at").eq("campaign_id", cid).eq("tab", ex.tab);
  const prev = new Map((old ?? []).map((o) => [o.field, o]));
  const push = (field: string, label: string, os: string, sh: string, differs: boolean | null, osWrites: boolean) => {
    const p = prev.get(field);
    const keep = !!(p && p.pick && p.os_value === os && p.sheet_value === sh && differs);   // a pick survives only while both sides stay the same
    out.push({ ...base, position: out.length, field, label, os_value: os, sheet_value: sh, differs, os_writes: osWrites,
      pick: keep ? p.pick : null, picked_by: keep ? p.picked_by : null, picked_at: keep ? p.picked_at : null });
  };
  push("_row", "Row in the sheet", `${c.artist} | ${c.song ?? ""} | ${c.po_number ?? ""}`,
    hits.map((h) => `row ${h.row}: ${cell(h, "Artist Name")} | ${cell(h, "Song Name (s) or Project Name")} | ${cell(h, "Stellar PO no.")}`).join("; ") || "no match",
    state === "one" ? how !== "tag" && how !== "exact" : null, false);
  if (state === "one") {
    const r = hits[0];
    const sheetT = readSheetFields(headers, r.values, ex.tab);
    const osT = trackerFields(c);
    const all = buildFields(c);   // the OS side as the sheet would show it
    const asShown = (v: any) => {
      if (v && typeof v === "object" && v.date) { const [y, m, d] = String(v.date).split("-"); return `${d}/${m}/${y}`; }
      if (v && typeof v === "object" && "number" in v) return v.number == null ? "" : Number(v.number).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return v === "Select" ? "" : show(v);
    };
    for (const k of Object.keys(FIELD_COLUMN)) {
      const raw = cell(r, FIELD_COLUMN[k]);
      push(k, FIELD_COLUMN[k], asShown(all[FIELD_COLUMN[k]]), raw === "Select" ? "" : raw, !same(osT[k], sheetT[k]), true);
    }
    {
      // Campaign Market: the OS writes it from its budget split, so only the OS side can be picked.
      const raw = cell(r, "Campaign Market"), sv = raw === "Select" ? "" : raw, ov = asShown(all["Campaign Market"]);
      push("campaign_market", "Campaign Market (comes from the OS budget split)", ov, sv, norm(ov) !== norm(sv), true);
    }
    for (const m of MARKETS) {
      const a = osT.alloc[m] ?? null, b = sheetT.alloc[m] ?? null;
      if (a == null && b == null) continue;
      push(`alloc:${m}`, `Budget split: ${m}`, show(a), cell(r, m), !same(a, b), true);
    }
    if (Number(c.cost_lines) > 0) {
      const sc = cell(r, "Campaign Cost"), sn = Number(sc.replace(/[^\d.\-]/g, ""));
      push("cost", "Campaign Cost (the OS always writes its own, from payouts)", show(Number(c.cost)), sc, !(sc && Math.abs(sn - Number(c.cost)) < 0.005), true);
    }
    for (const h of INFO_COLUMNS) { const v = cell(r, h); if (v && v !== "Select") push(`info:${h}`, h, "", v, null, false); }
  }
  const { error } = await db.from("sheet_link_review").upsert(out, { onConflict: "campaign_id,tab,field" });
  if (error) throw new Error(error.message);
  // Fields from an older check that no longer apply (e.g. the row was not found this time).
  await db.from("sheet_link_review").delete().eq("campaign_id", cid).eq("tab", ex.tab).lt("checked_at", now);
  return { state, rows: base.sheet_rows, how, fields: out.length, differs: out.filter((o) => o.differs).length };
}

// Link a campaign to its row (admin, after Sam picked every differing field). Never run automatically.
async function linkCampaign(cfg: Record<string, string>, cid: string, tab: string, by: string) {
  const { data: ready, error: e0 } = await db.rpc("sheet_link_ready", { p_campaign: cid, p_tab: tab });
  if (e0) throw new Error(e0.message);
  if (!ready?.target_ok) throw new Error(`Switch the sheet tab setting to "${tab}" first.`);
  if (!ready.reviewed || !ready.live) throw new Error("Run the check against the live sheet first.");
  if (!ready.one_row) throw new Error("The check didn't find exactly one row for this campaign.");
  if (Number(ready.unpicked) > 0) throw new Error(`Pick a side for ${ready.unpicked} field(s) first.`);
  if (Date.now() - Date.parse(ready.checked_at) > 6 * 3600_000) throw new Error("The check is older than 6 hours; run it again.");
  const { data: review } = await db.from("sheet_link_review").select("field,label,pick,sheet_value,os_writes,differs").eq("campaign_id", cid).eq("tab", tab);
  if ((review ?? []).some((r) => r.field === "cost" && r.pick === "sheet")) throw new Error("Campaign Cost always comes from the OS payouts; pick the OS side.");
  if ((review ?? []).some((r) => r.field === "campaign_market" && r.pick === "sheet")) throw new Error("Campaign Market comes from the OS budget split; pick the OS side (change the split if needed).");
  const { data: c } = await db.from("campaign_sheet_rows").select("*").eq("id", cid).maybeSingle();
  if (!c) throw new Error("Campaign not found");
  const sheetRow = Number(ready.sheet_row);
  const rowInfo = (review ?? []).find((r) => r.field === "_row");
  const all = buildFields(c);
  const fields: Record<string, unknown> = {};
  const sheetPicks: string[] = [];
  for (const r of review ?? []) {
    if (!r.pick) continue;
    if (r.pick === "sheet") { sheetPicks.push(r.field); continue; }
    if (r.field === "cost") { fields["Campaign Cost"] = all["Campaign Cost"]; fields["Margin"] = all["Margin"]; continue; }
    if (r.field === "campaign_market") { fields["Campaign Market"] = all["Campaign Market"]; continue; }
    const col = r.field.startsWith("alloc:") ? r.field.slice(6) : FIELD_COLUMN[r.field];
    if (col && col in all) fields[col] = all[col];
  }
  // The row must still show what the check saw (or, on a second run, what we wrote).
  const seen = String(rowInfo?.sheet_value ?? "").replace(/^row \d+: /, "").split(" | ").map(norm).join("|");
  const keyAfter = [fields["Artist Name"] ?? seen.split("|")[0], fields["Song Name (s) or Project Name"] ?? seen.split("|")[1], fields["Stellar PO no."] ?? seen.split("|")[2]].map(norm).join("|");
  await ensureScript(cfg, tab);
  const j = await callSheet(cfg, { action: "link_row", tab, campaign_id: cid, row: sheetRow, expect_key: [seen, keyAfter], fields });
  if (tabNorm(j.sheet) !== tabNorm(tab)) throw new Error(`The sheet answered for tab "${j.sheet}" instead of "${tab}".`);
  const now = new Date().toISOString();
  // 1) baseline first, so a pull in between never mistakes the official row for sheet edits
  const after = readSheetFields(j.headers, j.values, j.sheet);
  const { error: e1 } = await db.from("campaign_sheet_sync").upsert({ campaign_id: cid, sheet_fields: after, sheet_row: j.row, sheet_key: [after.artist, after.song, after.po_number].map(norm).join("|"), last_error: null, sheet_note: `Linked to row ${j.row} of "${j.sheet}".`, sheet_note_at: now }, { onConflict: "campaign_id" });
  if (e1) throw new Error(e1.message);
  // 2) the fields Sam took from the sheet go into the campaign
  let applied: string[] = [];
  if (sheetPicks.length) {
    const prevT = trackerFields(c);
    const nowT: Record<string, any> = { ...prevT, alloc: { ...prevT.alloc } };
    for (const f of sheetPicks) {
      if (f.startsWith("alloc:")) { const m = f.slice(6); if (after.alloc[m] == null) delete nowT.alloc[m]; else nowT.alloc[m] = after.alloc[m]; }
      else if (f in after) nowT[f] = after[f];
    }
    applied = await applyFromSheet(cid, prevT, nowT);
  }
  // 3) only now may it write to (and take edits from) the tab
  const { error: e2 } = await db.from("campaign_sheet_links").upsert({ campaign_id: cid, tab: j.sheet, may_write: true, sheet_row: j.row, linked_at: now, linked_by: by, updated_at: now }, { onConflict: "campaign_id" });
  if (e2) throw new Error(e2.message);
  return { ok: true, row: j.row, wrote: Object.keys(fields), skipped: j.skipped, missing: j.missing, took_from_sheet: applied };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const { data: cfg } = await db.rpc("sheet_sync_config");
  // A signed-in team member asking for the next PO number (new campaign form).
  let body: any = {};
  try { body = await req.json(); } catch { /* scheduled calls send {} */ }
  // Mirror the sheet for the Campaign Overview page: every 5 minutes (schedule) or "Refresh" (team member).
  if (body?.action === "pull_overview") {
    const fromCron = !!cfg?.sheet_sync_secret && req.headers.get("x-cron-secret") === cfg.sheet_sync_secret;
    if (!fromCron && !(await teamMember(req))) return json({ error: "Not allowed" }, 401);
    if (!cfg?.sheet_sync_url) return json({ error: "The sheet connection isn't set up yet." }, 503);
    const now = new Date().toISOString();
    try {
      const L = await sheetLinks();
      if (!L.open) await ensureScript(cfg, L.tab);
      const x = await callSheet(cfg, { action: "export", tab: L.tab });
      if (!L.open && tabNorm(x.sheet) !== tabNorm(L.tab)) throw new Error(`The sheet answered for tab "${x.sheet}" instead of "${L.tab}".`);
      await db.from("overview_snapshot").update({ sheet: x.sheet, sections: x.sections, headers: x.headers, rows: x.rows, synced_at: now, last_attempt_at: now, last_error: null }).eq("id", 1);
      const pulled = await pullEdits(x, L);
      return json({ ok: true, rows: x.rows.length, synced_at: now, updated_from_sheet: pulled });
    } catch (e) {
      const msg = String((e as Error).message).slice(0, 300);
      await db.from("overview_snapshot").update({ last_attempt_at: now, last_error: msg }).eq("id", 1);
      return json({ error: msg }, 502);
    }
  }
  // Delete a campaign's row from the sheet (team member, from the platform's delete buttons).
  if (body?.action === "delete_row") {
    if (!(await teamMember(req))) return json({ error: "Sign in as a Stellar team member." }, 401);
    if (!cfg?.sheet_sync_url) return json({ error: "The sheet connection isn't set up yet." }, 503);
    let L: Links;
    try { L = await sheetLinks(); } catch (e) { return json({ error: String((e as Error).message) }, 500); }
    if (!L.open) return json({ error: `Rows in the sheet tab "${L.tab}" are never deleted from the OS. Delete it in the sheet if needed (untick the sheet option to delete only the campaign).` }, 409);
    if (body.campaign_id && !mayWrite(L, String(body.campaign_id))) return json({ error: "This campaign isn't linked to the sheet, so its row is left alone." }, 409);
    const keys: string[] = [];
    if (body.key) keys.push(String(body.key));
    if (body.campaign_id) {
      const [{ data: sy }, { data: c }] = await Promise.all([
        db.from("campaign_sheet_sync").select("sheet_key,sheet_row").eq("campaign_id", body.campaign_id).maybeSingle(),
        db.from("campaigns").select("artist,song,po_number").eq("id", body.campaign_id).maybeSingle(),
      ]);
      if (sy?.sheet_key) keys.push(sy.sheet_key);
      if (c?.po_number) keys.push(sheetKey(c));
      if (!body.row && sy?.sheet_row) body.row = sy.sheet_row;
    }
    try {
      const r = await callSheet(cfg, { action: "delete_row", tab: L.tab, campaign_id: body.campaign_id ?? null, keys: [...new Set(keys)], row: body.row ?? null });
      if (r.row) {
        // Rows below moved up by one.
        const { data: below } = await db.from("campaign_sheet_sync").select("campaign_id,sheet_row").gt("sheet_row", r.row);
        for (const x of below ?? []) await db.from("campaign_sheet_sync").update({ sheet_row: x.sheet_row - 1 }).eq("campaign_id", x.campaign_id);
        if (body.campaign_id) await db.from("campaign_sheet_sync").update({ sheet_row: null, sheet_key: null }).eq("campaign_id", body.campaign_id);
      }
      // Refresh the overview straight away.
      try {
        const x = await callSheet(cfg, { action: "export", tab: L.tab });
        const now = new Date().toISOString();
        await db.from("overview_snapshot").update({ sheet: x.sheet, sections: x.sections, headers: x.headers, rows: x.rows, synced_at: now, last_attempt_at: now, last_error: null }).eq("id", 1);
      } catch { /* the 5-minute refresh will catch up */ }
      return json({ ok: true, row: r.row, note: r.note ?? null });
    } catch (e) {
      return json({ error: String((e as Error).message).slice(0, 300) }, 502);
    }
  }
  // Read any tab (read-only) into sheet_tab_exports. Team member or schedule.
  if (body?.action === "export_tab") {
    const by = await cronOrTeam(req, cfg);
    if (!by) return json({ error: "Not allowed" }, 401);
    if (!cfg?.sheet_sync_url) return json({ error: "The sheet connection isn't set up yet." }, 503);
    const tab = String(body.tab ?? "").trim();
    if (!tab) return json({ error: "Name the tab." }, 400);
    const purpose = ["trial", "link_check", "freeze", "final"].includes(body.purpose) ? body.purpose : "trial";
    try {
      const { id, x } = await exportTab(cfg, tab, { header_row: Number(body.header_row) || undefined, first_row: Number(body.first_row) || undefined, purpose, by });
      return json({ ok: true, export_id: id, sheet: x.sheet, rows: x.rows.length });
    } catch (e) { return json({ error: String((e as Error).message).slice(0, 300) }, 502); }
  }
  // Compare a campaign with its row in a tab (from a stored copy, or a fresh live read). Writes nothing to the sheet.
  if (body?.action === "link_preview") {
    const by = await cronOrTeam(req, cfg);
    if (!by) return json({ error: "Not allowed" }, 401);
    const cid = String(body.campaign_id ?? ""), tab = String(body.tab ?? OFFICIAL_TAB);
    try {
      let exportId = body.export_id ? String(body.export_id) : null;
      if (!exportId) {
        if (!cfg?.sheet_sync_url) return json({ error: "The sheet connection isn't set up yet." }, 503);
        exportId = (await exportTab(cfg, tab, { purpose: "link_check", by })).id;
      }
      return json({ ok: true, export_id: exportId, ...(await linkPreview(cid, tab, exportId)) });
    } catch (e) { return json({ error: String((e as Error).message).slice(0, 300) }, 502); }
  }
  // Link a campaign to its row in the target tab. Admin only, after the review; writes the fields Sam
  // picked for the OS into the row and the fields picked for the sheet into the campaign.
  if (body?.action === "link_campaign") {
    const by = await adminEmail(req);
    if (!by) return json({ error: "Only an admin can link a campaign to the sheet." }, 401);
    if (!cfg?.sheet_sync_url) return json({ error: "The sheet connection isn't set up yet." }, 503);
    try { return json(await linkCampaign(cfg, String(body.campaign_id ?? ""), String(body.tab ?? OFFICIAL_TAB), by)); }
    catch (e) { return json({ error: String((e as Error).message).slice(0, 300) }, 409); }
  }
  if (body?.action === "next_po") {
    if (!(await teamMember(req))) return json({ error: "Sign in as a Stellar team member." }, 401);
    if (!cfg?.sheet_sync_url) return json({ po: null, sheet_error: "not configured" });
    let L: Links;
    try { L = await sheetLinks(); } catch (e) { return json({ po: null, sheet_error: String((e as Error).message) }); }
    return json(await nextPo(cfg, L));
  }
  const { data: rows, error } = await db.rpc("claim_sheet_sync", { n: 20 });
  if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  if (!rows?.length) return new Response(JSON.stringify({ synced: 0 }));
  if (!cfg?.sheet_sync_url) {
    for (const r of rows) await db.from("campaign_sheet_sync").update({ last_error: "The sheet connection isn't set up yet." }).eq("campaign_id", r.campaign_id);
    return new Response(JSON.stringify({ synced: 0, error: "not configured" }));
  }
  let ok = 0;
  const failures: string[] = [];
  let L: Links | null = null, setupError: string | null = null;
  try {
    L = await sheetLinks();
    if (!L.open) await ensureScript(cfg, L.tab);
  } catch (e) { setupError = String((e as Error).message); }
  for (const r of rows) {   // one at a time: the sheet script takes a lock anyway
    try { if (setupError || !L) throw new Error(setupError ?? "no tab"); await syncOne(r, cfg, L); ok++; } catch (e) {
      const attempts = (r.attempts ?? 0) + 1;
      const wait = Math.min(2 ** attempts, 60);    // minutes
      failures.push(String((e as Error).message));
      await db.from("campaign_sheet_sync").update({
        attempts, last_error: String((e as Error).message).slice(0, 300), cost_only: false,
        due_at: attempts <= 8 ? new Date(Date.now() + wait * 60_000).toISOString() : null,
      }).eq("campaign_id", r.campaign_id).is("due_at", null);
    }
  }
  return new Response(JSON.stringify({ synced: ok, failed: failures.length, failures }), { headers: { "Content-Type": "application/json" } });
});
