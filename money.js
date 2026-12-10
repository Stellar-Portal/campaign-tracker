// Money flags: the database compares what was sold (budget), what was invoiced and who we invoice, and raises a flag
// to the right person by itself (view campaign_money_flags). This file fetches and words them. Shown on the campaign
// page, My work and the Invoices page ("Needs attention").
// Also the vendor form dialog (send the client a one-time form from invoice@stellarmusic.dk, or copy the link).

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const money = (v, cur) => {
  if (v == null || v === "") return "–";
  try { return new Intl.NumberFormat("en", { style: "currency", currency: cur || "USD", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(v); }
  catch { return `${Number(v).toLocaleString("en")} ${cur ?? ""}`.trim(); }
};
const day = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "");
import { creditNoteDialog, outcomeDialog, onHoldDialog, outcomeLabel, campaignCreditNotesHtml, creditNotesBlock, cancelCreditNote } from "./credit-notes.js?v=20261210c";

// Everything the flags need, for one campaign or all of them. The flags themselves are worked out by the
// database (view campaign_money_flags); this only fetches them and the campaigns they belong to.
export async function loadMoney(sb, campaignId = null) {
  let cq = sb.from("campaigns").select("id,artist,song,status,budget,currency,client,client_id,client_entity_id,client_contact_email,comms_owner,created_at,start_date,end_date,outcome,status_since");
  let fq = sb.from("campaign_money_flags").select("*");
  if (campaignId) { cq = cq.eq("id", campaignId); fq = fq.eq("campaign_id", campaignId); }
  const [c, f] = await Promise.all([cq, fq]);
  const flags = {};
  for (const r of f.data ?? []) (flags[r.campaign_id] ??= []).push(r);
  return { campaigns: c.data ?? [], flags };
}

// Turns the open flags of one campaign into { key, who: "dri" | "finance", text, act, row }.
// `text` is safe HTML (everything typed by people is escaped).
export function flagsFor(c, rows = []) {
  const out = [];
  for (const r of rows ?? []) {
    const d = r.detail ?? {}, cur = r.currency || c?.currency;
    const add = (text, act) => out.push({ key: r.key, who: r.who, text, act, row: r });
    switch (r.key) {
      case "company":
        if (d.form) add(`Vendor form ${d.form.sent_to ? `sent to ${esc(d.form.sent_to)}` : "link made"} ${esc(day(d.form.created_at))}${d.form.opened_at ? ", opened" : ""}, not filled in yet.`, "vendor");
        else if (d.campaign_has_company) add("An invoice request doesn't say which company to invoice yet.", "invoices");
        else add("We don't know which company to invoice yet.", "vendor");
        break;
      case "invoice": add("Not invoiced yet.", "request"); break;
      case "returned": add(`Finance sent the invoice request back${d.finance_note ? `: “${esc(d.finance_note)}”` : "."}`, "invoices"); break;
      case "credit": add(`Invoiced ${money(d.invoiced, cur)}, but the budget is now ${money(d.budget, cur)}: check and send finance a credit note of ${money(r.amount, cur)}.`, "credit"); break;
      case "more": add(`Only ${money(d.invoiced, cur)} of the ${money(d.budget, cur)} budget is invoiced${Number(d.pending) > 0 ? ` (${money(d.pending, cur)} more requested)` : ""}.`, "request"); break;
      case "overdue": add(`Invoice ${d.invoice_number ? `#${esc(d.invoice_number)} ` : ""}was due ${esc(day(d.due_date))} and isn't marked paid.`, "invoices"); break;
      case "plan": {
        const names = (d.labels ?? []).map((x) => x || "a part");
        add(`Invoice due: ${esc(names.length > 2 ? `${names[0]} and ${names.length - 1} more` : names.join(", ") || "a part")}.`, "plan");
        break;
      }
      case "credit_to_issue": add(`Credit note of ${money(r.amount, cur)} to make for invoice ${d.invoice_number ? `#${esc(d.invoice_number)}` : "(no number)"} · ${esc(reasonText(d.reason))} · from ${esc(String(d.sent_by ?? "").split("@")[0])}`, "invoices"); break;
      case "did_it_run": add(`Ended ${esc(day(d.end_date ?? c?.end_date))}: did it run?`, "outcome"); break;
      case "on_hold_long": add(`On hold for ${esc(d.days)} days: keep the ${money(d.left, cur)} left, or close it and credit the rest`, "onhold"); break;
      default: break;
    }
  }
  return out;
}
const reasonText = (k) => ({ didnt_run: "Didn't run", stopped_early: "Stopped early", budget_lowered: "Budget lowered", other: "Other" }[k] ?? k ?? "");

// The banner on a campaign page (flags, the campaign's credit notes, and the outcome badge in the header).
export async function mountMoneyFlags(box, sb, c, { toast, requestInvoice, refresh } = {}) {
  if (!box) return;
  const [m, notes, email] = await Promise.all([
    loadMoney(sb, c.id),
    campaignCreditNotesHtml(sb, c.id).catch(() => []),
    sb.auth.getSession().then((x) => x.data.session?.user?.email?.toLowerCase() ?? null).catch(() => null),
  ]);
  const camp = m.campaigns[0];
  if (!box.isConnected || !camp) return;
  const chip = document.getElementById("outcome-chip");
  if (chip) { chip.hidden = !camp.outcome; chip.textContent = outcomeLabel(camp.outcome); chip.className = `key-chip outcome-chip oc-${camp.outcome ?? ""}`; }
  const flags = flagsFor(camp, m.flags[c.id]);
  if (!flags.length && !notes.length) { box.innerHTML = ""; return; }
  const btn = (f) => f.act === "vendor" ? `<button type="button" data-mf="vendor">Vendor form</button>`
    : f.act === "request" ? `<button type="button" data-mf="request">Request invoice</button>`
    : f.act === "plan" ? `<button type="button" data-mf="plan">Invoice plan</button>`
    : f.act === "credit" ? `<button type="button" data-mf="credit">Credit note…</button>`
    : f.act === "outcome" ? `<button type="button" data-mf="outcome">Answer</button>`
    : f.act === "onhold" ? `<button type="button" data-mf="onhold">Decide</button>`
    : `<a href="#/invoices" class="mf-link">Open in Invoices</a>`;
  box.innerHTML = `${flags.length ? `<div class="mflags" role="status">${flags.map((f, i) => `<div class="mflag ${f.who}">
    <span class="mf-who">${f.who === "finance" ? "Finance" : "To do"}</span><span class="mf-text">${f.text}</span>${btn(f).replace("<button ", `<button data-i="${i}" `)}</div>`).join("")}</div>` : ""}${creditNotesBlock(notes, email)}`;
  const again = () => mountMoneyFlags(box, sb, c, { toast, requestInvoice, refresh });
  const done = () => { again(); refresh?.(); };
  const camp2 = { ...c, ...camp };
  box.querySelectorAll('[data-mf="vendor"]').forEach((b) => (b.onclick = () => vendorFormDialog(sb, camp, { toast, onDone: again })));
  box.querySelectorAll('[data-mf="request"]').forEach((b) => (b.onclick = () => requestInvoice?.()));
  box.querySelectorAll('[data-mf="plan"]').forEach((b) => (b.onclick = () => document.getElementById("invplan")?.scrollIntoView({ behavior: "smooth", block: "nearest" })));
  box.querySelectorAll('[data-mf="credit"]').forEach((b) => (b.onclick = () => creditNoteDialog(sb, camp2, { amount: flags[b.dataset.i]?.row?.amount, reason: "budget_lowered", toast, onDone: again })));
  box.querySelectorAll('[data-mf="outcome"]').forEach((b) => (b.onclick = () => outcomeDialog(sb, camp2, { toast, onDone: done })));
  box.querySelectorAll('[data-mf="onhold"]').forEach((b) => (b.onclick = () => { const r = flags[b.dataset.i]?.row; onHoldDialog(sb, camp2, { left: r?.detail?.left != null ? Number(r.detail.left) : null, days: r?.detail?.days ?? null, toast, onDone: done }); }));
  box.querySelectorAll("[data-cn-cancel]").forEach((b) => (b.onclick = () => cancelCreditNote(sb, { id: b.dataset.cnCancel }, { toast, onDone: again })));
}

// "Vendor form": email the client a one-time form from invoice@stellarmusic.dk, or copy the link.
export async function vendorFormDialog(sb, c, { toast, onDone } = {}) {
  const { data: past } = await sb.from("vendor_requests").select("sent_to,emailed,email_error,created_at,opened_at,submitted_at,sent_by").eq("campaign_id", c.id).order("created_at", { ascending: false }).limit(5);
  const state = (v) => v.submitted_at ? "filled in" : v.opened_at ? "opened, not filled in yet" : v.email_error ? "email failed" : "not opened yet";
  const d = document.createElement("dialog");
  d.className = "po-dialog vf-dialog";
  d.innerHTML = `<form method="dialog">
    <h2>Vendor form</h2>
    <p class="muted small" style="margin:0 0 12px">The client fills in their company, ID number, address and invoice contact once. It saves to Clients and fills this campaign${c.artist ? ` (${esc(c.artist)}${c.song ? ` – ${esc(c.song)}` : ""})` : ""} by itself.</p>
    <label>Send it to <input name="to" type="email" value="${esc(c.client_contact_email ?? "")}" placeholder="name@company.com" autocomplete="off"></label>
    <label>Message <span class="muted small" style="font-weight:400">optional, added to the email</span><textarea name="note" rows="3" maxlength="1000" placeholder="e.g. Great speaking today. Here's our vendor form so we can send the invoice."></textarea></label>
    <p class="muted small" style="margin:-4px 0 0">Sent from invoice@stellarmusic.dk. Replies go to that inbox.</p>
    ${past?.length ? `<div class="vf-past"><b class="small">Sent before</b>${past.map((v) => `<div class="small"><span>${esc(v.sent_to || "Link copied")} · ${esc(day(v.created_at))}</span><span class="${v.submitted_at ? "vf-ok" : "muted"}">${esc(state(v))}</span></div>`).join("")}</div>` : ""}
    <p class="small error" id="vf-err" role="alert"></p>
    <div class="actions"><button type="submit" value="send" class="primary">Send email</button><button type="button" id="vf-copy">Copy link instead</button><button type="submit" value="cancel" formnovalidate>Cancel</button></div>
  </form>`;
  document.body.append(d);
  const f = d.querySelector("form"), err = d.querySelector("#vf-err");
  const call = async (body) => {
    const { data, error } = await sb.functions.invoke("vendor-form", { body: { campaign_id: c.id, ...body } });
    let msg = data?.error;
    if (!msg && error) msg = (await error.context?.json?.().catch(() => null))?.error ?? error.message;
    return { data, msg };
  };
  f.onsubmit = async (e) => {
    if (e.submitter?.value !== "send") return;
    e.preventDefault();
    const to = f.to.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(to)) { err.textContent = "Add the email address of the person you're talking to."; f.to.focus(); return; }
    const b = e.submitter; b.disabled = true; b.textContent = "Sending…"; err.textContent = "";
    const { data, msg } = await call({ action: "send", email: to, note: f.note.value.trim() });
    b.disabled = false; b.textContent = "Send email";
    if (!data?.url) { err.textContent = msg ?? "Couldn't send. Try again."; return; }
    if (!data.emailed) {
      try { await navigator.clipboard.writeText(data.url); } catch { /* ignore */ }
      err.textContent = `The email didn't go out (${data.error ?? "unknown error"}). The link is copied: paste it in an email yourself.`;
      return;
    }
    d.close(); toast?.(`Vendor form sent to ${to}`); onDone?.();
  };
  d.querySelector("#vf-copy").onclick = async () => {
    const { data, msg } = await call({ action: "link" });
    if (!data?.url) { err.textContent = msg ?? "Couldn't make the link."; return; }
    try { await navigator.clipboard.writeText(data.url); d.close(); toast?.("Link copied. It works once, for 60 days."); onDone?.(); }
    catch { err.textContent = data.url; }
  };
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
  d.onclose = () => d.remove();
  d.showModal();
  (f.to.value ? f.note : f.to).focus();
}

// Pick the exact invoicing company among a client's companies (used on invoice requests).
export async function entitiesOf(sb, clientId) {
  if (!clientId) return [];
  const { data } = await sb.from("client_entities").select("id,legal_name,vat_number,country,city,address,invoice_email,economic_numbers,uses_portal,portal_name,attention")
    .or(`client_id.eq.${clientId},also_clients.cs.{${clientId}}`).order("legal_name");
  return data ?? [];
}
