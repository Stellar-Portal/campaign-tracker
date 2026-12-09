// sheet-import: trial (and later final) run of the read-only campaign records from the Campaign Overview
// sheet's tab copies (sheet_tab_exports) and e-conomic's invoice list (economic_invoices).
// Writes only sheet_import_runs, sheet_records, sheet_invoice_matches and sheet_invoice_review.
// Never touches campaigns, invoice requests or credit notes, never sends anything.
// Called by the schedule secret (x-cron-secret, same as sheet-sync) or a signed-in admin.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { run, TAB_FY, TAB_2026, TAB_2025 } from "./lib.ts";

function serviceKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) { try { const k = JSON.parse(raw); const v = k.default ?? Object.values(k)[0]; if (v) return String(v); } catch { /* ignore */ } }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}
const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(), { auth: { persistSession: false } });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

async function caller(req: Request): Promise<string | null> {
  const { data: cfg } = await db.rpc("sheet_sync_config");
  if (cfg?.sheet_sync_secret && req.headers.get("x-cron-secret") === cfg.sheet_sync_secret) return "Stellar OS (scheduled)";
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt.startsWith("ey")) return null;
  const { data } = await db.auth.getUser(jwt);
  const email = data.user?.email?.toLowerCase();
  if (!email) return null;
  const { data: m } = await db.from("team_members").select("role").eq("email", email).maybeSingle();
  return m?.role === "admin" ? email : null;
}
async function latestExport(tab: string, id?: string) {
  let q = db.from("sheet_tab_exports").select("id,tab,source,taken_at,headers,rows").eq("tab", tab);
  q = id ? q.eq("id", id) : q.order("taken_at", { ascending: false }).limit(1);
  const { data, error } = await q;
  if (error || !data?.length) throw new Error(`No copy of tab "${tab}" found`);
  return data[0];
}
async function insertAll(table: string, rows: any[]) {
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await db.from(table).insert(rows.slice(i, i + 200));
    if (error) throw new Error(`${table}: ${error.message}`);
  }
}

Deno.serve(async (req) => {
  const by = await caller(req);
  if (!by) return json({ error: "Not allowed" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { /* empty */ }
  if (body.action !== "trial" && body.action !== "final") return json({ error: "Unknown action" }, 400);
  const [fy, t26] = await Promise.all([latestExport(TAB_FY, body.fy_export_id), latestExport(TAB_2026, body.t26_export_id)]);
  const t25 = body.skip_2025 ? null : await latestExport(TAB_2025, body.t25_export_id).catch(() => null);   // optional third source
  const [{ data: invoices }, { data: clients }, { data: entities }, { data: camps }, { data: reqs }, { data: overrides }] = await Promise.all([
    db.from("economic_invoices").select("invoice_no,invoice_date,customer_no,customer,title,currency,amount"),
    db.from("clients").select("id,name,aliases,group_id"),
    db.from("client_entities").select("id,client_id,legal_name,aliases,economic_numbers"),
    db.from("campaigns").select("id,artist,song,po_number"),
    db.from("invoice_requests").select("campaign_id,invoice_date,status"),
    db.from("sheet_import_overrides").select("kind,source_tab,row_key,row_occurrence,invoice_no,client_id,value").eq("active", true),
  ]);
  // ECB rates (units per USD) for splitting shared invoices by each row's price in USD at the invoice date
  const rates: Record<string, [string, number][]> = {};
  for (let from = 0; ; from += 1000) {
    const { data: fx } = await db.from("fx_rate_history").select("currency,rate_date,per_usd").gte("rate_date", "2025-10-01").order("rate_date").range(from, from + 999);
    for (const r of fx ?? []) (rates[r.currency] ??= []).push([r.rate_date, Number(r.per_usd)]);
    if (!fx || fx.length < 1000) break;
  }
  const dated = new Set((reqs ?? []).filter((r) => r.invoice_date && r.status !== "cancelled").map((r) => r.campaign_id));
  const { data: runRow, error: e0 } = await db.from("sheet_import_runs").insert({
    kind: body.action, started_by: by,
    sources: { [TAB_FY]: { export_id: fy.id, source: fy.source, taken_at: fy.taken_at, rows: fy.rows.length }, [TAB_2026]: { export_id: t26.id, source: t26.source, taken_at: t26.taken_at, rows: t26.rows.length }, ...(t25 ? { [TAB_2025]: { export_id: t25.id, source: t25.source, taken_at: t25.taken_at, rows: t25.rows.length } } : {}), invoices: (invoices ?? []).length },
  }).select("id").single();
  if (e0) return json({ error: e0.message }, 500);
  const runId = runRow.id as string;
  try {
    const out = run({
      fy: fy as any, t26: t26 as any, t25: t25 as any, invoices: (invoices ?? []).map((i) => ({ ...i, amount: Number(i.amount) })) as any,
      clients: clients ?? [], entities: entities ?? [],
      campaigns: (camps ?? []).map((c) => ({ ...c, has_invoice_date: dated.has(c.id) })), overrides: (overrides ?? []) as any, rates,
      newId: () => crypto.randomUUID(),
    });
    const cols = ["id", "source_tab", "source_row", "row_key", "row_occurrence", "disposition", "disposition_note", "os_campaign_id", "duplicate_of", "sheet_status", "artist", "song", "release_type",
      "client_text", "client_id", "client_match", "client_candidates", "invoicing_entity_text", "client_entity_id", "client_country", "client_market", "client_market_raw", "contact_name", "contact_email",
      "label_type", "under_nda", "dri", "communication", "campaign_region", "campaign_region_raw", "campaign_type", "start_date", "end_date", "duration", "capcut_eta", "deliverables", "posts", "allocations",
      "price", "currency", "po_number", "campaign_cost", "margin_pct", "sheet_invoice_state", "sheet_invoice_status_raw", "sheet_invoice_numbers", "sheet_invoice_date", "paid_raw", "date_paid", "notes",
      "notes_before", "comments", "invoice_state", "invoiced_net", "invoiced_currency", "invoice_count", "money_date", "money_date_source", "money_estimated", "flags", "raw"];
    await insertAll("sheet_records", out.recs.map((r) => { const o: any = { run_id: runId }; for (const c of cols) o[c] = r[c] ?? (c === "flags" ? [] : c === "money_estimated" ? false : c === "invoice_count" ? 0 : null); return o; }));
    await insertAll("sheet_invoice_matches", out.matches.map((m) => ({ run_id: runId, invoice_no: m.invoice_no, record_id: m.record_id ?? null, campaign_id: m.campaign_id ?? null, role: m.role, method: m.method, confidence: m.confidence, score: m.score, counted: m.counted, shared: m.shared, share: m.share ?? null, note: m.note })));
    await insertAll("sheet_invoice_review", out.review.map((v) => ({ run_id: runId, ...v })));
    const { data: summary, error: e1 } = await db.rpc("sheet_import_summarize", { p_run: runId });
    if (e1) throw new Error(e1.message);
    await db.from("sheet_import_runs").update({ status: "done", finished_at: new Date().toISOString() }).eq("id", runId);
    return json({ ok: true, run_id: runId, records: out.recs.length, matches: out.matches.length, summary });
  } catch (e) {
    await db.from("sheet_import_runs").update({ status: "failed", error: String((e as Error).message).slice(0, 500), finished_at: new Date().toISOString() }).eq("id", runId);
    return json({ error: String((e as Error).message) }, 500);
  }
});
