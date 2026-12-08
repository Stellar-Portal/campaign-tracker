// Credit notes, "Did it run?" and "On hold": the screens for the money flow (to-do 14).
// The OS only PREPARES a credit note; a person clicks "Send to finance", and finance makes it in e-conomic.
// Nothing here is ever sent automatically.
import { confirmDialog } from "./dialog.js?v=20261208a";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (v, cur) => {
  if (v == null || v === "") return "–";
  try { return new Intl.NumberFormat("en", { style: "currency", currency: cur || "USD", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(v); }
  catch { return `${Number(v).toLocaleString("en")} ${cur ?? ""}`.trim(); }
};
const day = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "");
const ago = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s < 3600 ? `${Math.max(1, Math.round(s / 60))} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : day(iso); };
const num = (v) => { const x = parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, "")); return Number.isFinite(x) ? x : null; };
const r2 = (v) => Math.round(v * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);
const label = (c) => `${c?.artist ?? "Untitled"}${c?.song ? ` – ${c.song}` : ""}`;
const refOf = (r) => `REQ-${String(r.ref).padStart(4, "0")}`;

export const REASONS = [["didnt_run", "The campaign didn't run"], ["stopped_early", "The campaign stopped early"], ["budget_lowered", "The budget was lowered"], ["other", "Something else (say what)"]];
export const reasonLabel = (k) => (REASONS.find(([x]) => x === k) ?? [k, k ?? ""])[1];
const REASON_SHORT = { didnt_run: "Didn't run", stopped_early: "Stopped early", budget_lowered: "Budget lowered", other: "Other" };
export const reasonShort = (k) => REASON_SHORT[k] ?? k ?? "";

export const OUTCOMES = { ran: "Ran", didnt_run: "Didn't run", stopped_early: "Stopped early" };
export const outcomeLabel = (o) => OUTCOMES[o] ?? "";
export const outcomeBadge = (o) => (OUTCOMES[o] ? `<span class="oc-badge ${esc(o)}">${esc(OUTCOMES[o])}</span>` : "");

const who = async (sb) => (await sb.auth.getSession()).data.session?.user?.email?.toLowerCase() ?? null;
async function isFinance(sb) {
  const email = await who(sb);
  const { data } = await sb.from("team_members").select("role").eq("email", email).maybeSingle();
  return ["admin", "finance"].includes(data?.role);
}

// ---------- Credit note: pick the invoice, the amount and why; "Send to finance" ----------
// opts: { requestId, amount, reason, note, toast, onDone }. `amount` is the wanted credit (it is cut down to what is left on the invoice).
export async function creditNoteDialog(sb, c, opts = {}) {
  const { toast, onDone } = opts;
  const [rq, cn] = await Promise.all([
    sb.from("invoice_requests").select("id,ref,status,amount,currency,invoice_number,invoice_date").eq("campaign_id", c.id).in("status", ["invoiced", "paid"]).order("requested_at"),
    sb.from("credit_notes").select("invoice_request_id,amount,status").eq("campaign_id", c.id).neq("status", "cancelled"),
  ]);
  const credited = {};
  for (const n of cn.data ?? []) credited[n.invoice_request_id] = r2((credited[n.invoice_request_id] ?? 0) + Number(n.amount));
  const reqs = (rq.data ?? []).map((r) => ({ ...r, done: credited[r.id] ?? 0, left: r2(Number(r.amount) - (credited[r.id] ?? 0)) })).filter((r) => r.left > 0);
  const d = document.createElement("dialog");
  d.className = "po-dialog cn-dialog";
  if (!reqs.length) {
    d.innerHTML = `<form method="dialog"><h2>Credit note</h2><p class="muted small" style="margin:0 0 10px">${esc(label(c))}</p>
      <p>${(rq.data ?? []).length ? "Every invoice on this campaign is already fully credited." : "No invoice has gone out for this campaign yet, so there is nothing to credit."}</p>
      <div class="actions"><button type="submit" value="cancel" class="primary">OK</button></div></form>`;
    document.body.append(d);
    d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
    d.onclose = () => d.remove();
    d.showModal();
    return;
  }
  const id = crypto.randomUUID();   // made once per dialog: a double click can never send two
  const st = { reqId: reqs.find((r) => r.id === opts.requestId)?.id ?? reqs[0].id, edited: false };
  const reqOf = () => reqs.find((r) => r.id === st.reqId);
  const suggest = () => {
    const r = reqOf();
    const want = opts.amount != null && Number(opts.amount) > 0 ? Number(opts.amount) : (opts.reason === "stopped_early" ? null : r.left);
    return want == null ? "" : Math.min(want, r.left);
  };
  d.innerHTML = `<form method="dialog">
    <h2>Credit note</h2>
    <p class="muted small" style="margin:0 0 10px">${esc(label(c))}</p>
    <p class="muted small" style="margin:0 0 4px">Finance makes the credit note in e-conomic. Nothing goes to them until you click <b>Send to finance</b>.</p>
    <label>Which invoice <select name="req">${reqs.map((r) => `<option value="${esc(r.id)}"${r.id === st.reqId ? " selected" : ""}>${esc(refOf(r))}${r.invoice_number ? ` · #${esc(r.invoice_number)}` : ""} · ${esc(money(r.amount, r.currency))}${r.done ? ` · ${esc(money(r.done, r.currency))} already credited` : ""}</option>`).join("")}</select></label>
    <p class="inv-quiet" id="cn-left"></p>
    <label>Amount to credit <span class="inv-amt"><input name="amount" inputmode="decimal" autocomplete="off" required><b class="cn-cur" id="cn-cur"></b></span></label>
    <label>Why <select name="reason">${REASONS.map(([k, l]) => `<option value="${k}"${k === (opts.reason ?? "budget_lowered") ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
    <label>Note for finance <span class="muted small" style="font-weight:400" id="cn-note-hint">optional</span><textarea name="note" rows="2" maxlength="500" placeholder="Anything finance should know">${esc(opts.note ?? "")}</textarea></label>
    <p class="small error" id="cn-err" role="alert" hidden></p>
    <div class="actions"><button type="submit" value="ok" class="primary">Send to finance</button><button type="submit" value="cancel" formnovalidate>Cancel</button></div>
  </form>`;
  document.body.append(d);
  const f = d.querySelector("form"), err = d.querySelector("#cn-err");
  const fail = (m) => { err.hidden = !m; err.textContent = m ?? ""; };
  const sync = (reset) => {
    const r = reqOf();
    d.querySelector("#cn-cur").textContent = r.currency;
    d.querySelector("#cn-left").textContent = `${money(r.left, r.currency)} left to credit on this invoice${r.done ? ` (${money(r.done, r.currency)} already credited)` : ""}.`;
    if (reset || !st.edited) f.amount.value = suggest();
  };
  const hint = () => { d.querySelector("#cn-note-hint").textContent = f.reason.value === "other" ? "needed: say what happened" : "optional"; };
  f.req.onchange = () => { st.reqId = f.req.value; sync(false); };
  f.amount.addEventListener("input", () => { st.edited = true; });
  f.reason.onchange = hint;
  sync(true); hint();
  let sending = false;
  f.onsubmit = async (e) => {
    if (e.submitter?.value !== "ok") return;
    e.preventDefault();
    if (sending) return;
    const r = reqOf(), amount = num(f.amount.value), note = f.note.value.trim();
    if (!amount || amount <= 0) { fail("Enter how much to credit."); f.amount.focus(); return; }
    if (amount > r.left + 0.001) { fail(`That's more than is left on this invoice (${money(r.left, r.currency)}).`); f.amount.focus(); return; }
    if (f.reason.value === "other" && !note) { fail("Say in a few words what happened."); f.note.focus(); return; }
    fail("");
    sending = true;
    const btn = f.querySelector("[value=ok]"); btn.disabled = true;
    const { error } = await sb.from("credit_notes").insert({ id, invoice_request_id: r.id, amount, currency: r.currency, reason: f.reason.value, note: note || null });
    // A duplicate (23505) means this very credit note was already sent: that is a success, not a second one.
    if (error && error.code !== "23505") { btn.disabled = false; sending = false; fail(error.message); return; }
    d.close();
    toast?.(`Credit note of ${money(amount, r.currency)} sent to finance`);
    onDone?.();
  };
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
  d.onclose = () => d.remove();
  d.showModal();
  f.amount.focus();
}

// ---------- Did it run? ----------
// Sets campaigns.outcome (only that field). Didn't run / stopped early on an invoiced campaign offers a credit note.
export async function outcomeDialog(sb, c, { toast, onDone } = {}) {
  const d = document.createElement("dialog");
  d.className = "po-dialog oc-dialog";
  d.innerHTML = `<form method="dialog">
    <h2>Did it run?</h2>
    <p class="muted small" style="margin:0 0 12px">${esc(label(c))}</p>
    <div class="oc-opts">
      <button type="submit" value="ran"><b>Ran</b><span class="muted small">It went out as planned</span></button>
      <button type="submit" value="didnt_run"><b>Didn't run</b><span class="muted small">It never went live</span></button>
      <button type="submit" value="stopped_early"><b>Stopped early</b><span class="muted small">It started, then ended before the plan</span></button>
    </div>
    <p class="small error" id="oc-err" role="alert" hidden></p>
    <div class="actions"><button type="submit" value="cancel" formnovalidate>Not now</button></div>
  </form>`;
  document.body.append(d);
  const f = d.querySelector("form"), err = d.querySelector("#oc-err");
  let busy = false;
  f.onsubmit = async (e) => {
    const pick = e.submitter?.value;
    if (!OUTCOMES[pick]) return;
    e.preventDefault();
    if (busy) return;
    busy = true; f.querySelectorAll("button").forEach((b) => (b.disabled = true));
    const { error } = await sb.from("campaigns").update({ outcome: pick }).eq("id", c.id);
    if (error) { busy = false; f.querySelectorAll("button").forEach((b) => (b.disabled = false)); err.hidden = false; err.textContent = error.message; return; }
    d.close();
    toast?.(`${c.artist ?? "Campaign"}: ${OUTCOMES[pick].toLowerCase()}`);
    if (pick !== "ran") {
      const { count } = await sb.from("invoice_requests").select("id", { count: "exact", head: true }).eq("campaign_id", c.id).in("status", ["invoiced", "paid"]);
      if (count) {
        const yes = await confirmDialog({ title: "Prepare a credit note?", body: esc(`${label(c)} was invoiced. If the client shouldn't pay for all of it, finance needs a credit note. You'll check the amount before anything is sent.`), confirm: "Prepare credit note", danger: false });
        if (yes) { await creditNoteDialog(sb, c, { reason: pick, toast, onDone }); onDone?.(pick); return; }
      }
    }
    onDone?.(pick);
  };
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
  d.onclose = () => d.remove();
  d.showModal();
}

// ---------- On hold: keep the leftover budget, or close it and credit the rest ----------
// Nothing changes until a button is clicked. `left` = what is left of the budget (from the flag, else worked out here).
export async function onHoldDialog(sb, c, { left = null, days = null, toast, onDone } = {}) {
  let cur = c.currency || "USD";
  if (left == null) {
    const { data } = await sb.from("campaign_money").select("budget,invoiced,currency").eq("campaign_id", c.id).maybeSingle();
    if (data) { cur = data.currency || cur; if (data.budget != null) left = r2(Number(data.budget) - Number(data.invoiced ?? 0)); }
  }
  const d = document.createElement("dialog");
  d.className = "po-dialog oc-dialog";
  d.innerHTML = `<form method="dialog">
    <h2>Keep the leftover budget?</h2>
    <p class="muted small" style="margin:0 0 12px">${esc(label(c))}${days != null ? ` · on hold for ${esc(days)} days` : ""}</p>
    <p style="margin:0 0 12px">${left > 0 ? `${esc(money(left, cur))} of the budget is still left.` : "The budget is fully used or invoiced."} Keep it for when the campaign starts again, or close the campaign and send finance a credit note for the rest.</p>
    <div class="oc-opts">
      <button type="submit" value="keep"><b>Keep the leftover budget</b><span class="muted small">Nothing changes. The campaign stays on hold.</span></button>
      <button type="submit" value="close"><b>Close it and credit the rest</b><span class="muted small">Marks it Completed as "stopped early", then you check the credit note.</span></button>
    </div>
    <p class="small error" id="oh-err" role="alert" hidden></p>
    <div class="actions"><button type="submit" value="cancel" formnovalidate>Decide later</button></div>
  </form>`;
  document.body.append(d);
  const f = d.querySelector("form"), err = d.querySelector("#oh-err");
  let busy = false;
  f.onsubmit = async (e) => {
    const pick = e.submitter?.value;
    if (pick !== "keep" && pick !== "close") return;
    e.preventDefault();
    if (pick === "keep") { d.close(); return; }
    if (busy) return;
    busy = true; f.querySelectorAll("button").forEach((b) => (b.disabled = true));
    const { error } = await sb.from("campaigns").update({ status: "finished", outcome: "stopped_early" }).eq("id", c.id);
    if (error) { busy = false; f.querySelectorAll("button").forEach((b) => (b.disabled = false)); err.hidden = false; err.textContent = error.message; return; }
    d.close();
    toast?.(`${c.artist ?? "Campaign"} closed (stopped early)`);
    const { count } = await sb.from("invoice_requests").select("id", { count: "exact", head: true }).eq("campaign_id", c.id).in("status", ["invoiced", "paid"]);
    if (count) await creditNoteDialog(sb, c, { reason: "stopped_early", amount: left > 0 ? left : null, toast, onDone });
    else toast?.("Nothing was invoiced, so there is no credit note to make.");
    onDone?.("closed");
  };
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
  d.onclose = () => d.remove();
  d.showModal();
}

// After a status change was saved: Finished asks "Did it run?" (if not answered), On hold asks what to do with the leftover budget.
export async function afterStatusChange(sb, c, from, to, { toast, onDone } = {}) {
  if (from === to) return;
  if (to === "finished") {
    const { data } = await sb.from("campaigns").select("outcome").eq("id", c.id).maybeSingle();
    if (!data?.outcome) await outcomeDialog(sb, c, { toast, onDone });
  } else if (to === "on_hold") {
    await onHoldDialog(sb, c, { toast, onDone });
  }
}

// ---------- A small note box (used to cancel a credit note) ----------
function noteDialog(title, hint, button) {
  return new Promise((resolve) => {
    const d = document.createElement("dialog"); d.className = "po-dialog cn-dialog";
    d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><p class="muted small">${esc(hint)}</p><textarea name="t" rows="3" maxlength="500" required></textarea>
      <div class="actions"><button type="submit" value="ok" class="primary">${esc(button)}</button><button type="submit" value="cancel" formnovalidate>Back</button></div></form>`;
    document.body.append(d);
    d.onclose = () => { const v = d.returnValue === "ok" ? d.querySelector("textarea").value.trim() : ""; d.remove(); resolve(v || null); };
    d.showModal();
  });
}

// Finance: "Made" = number from e-conomic + date.
function madeDialog(n, cur) {
  return new Promise((resolve) => {
    const d = document.createElement("dialog"); d.className = "po-dialog cn-dialog";
    d.innerHTML = `<form method="dialog"><h2>Credit note made</h2>
      <p class="muted small" style="margin:0 0 6px">${esc(money(n.amount, cur))} · fill in what e-conomic gave you.</p>
      <label>Credit note number <input name="no" required autocomplete="off" placeholder="e.g. 1201"></label>
      <label>Credit note date <input type="date" name="date" value="${today()}" required></label>
      <p class="muted small" style="margin:8px 0 0">The credit note counts in the quarter of this date.</p>
      <div class="actions"><button type="submit" value="ok" class="primary">Mark as made</button><button type="submit" value="cancel" formnovalidate>Back</button></div></form>`;
    document.body.append(d);
    d.onclose = () => { const f = d.querySelector("form"), v = d.returnValue === "ok" ? { no: f.no.value.trim(), date: f.date.value } : null; d.remove(); resolve(v?.no ? v : null); };
    d.showModal();
  });
}

export async function cancelCreditNote(sb, n, { toast, onDone, byFinance = false } = {}) {
  const note = await noteDialog("Cancel this credit note?", byFinance ? "Say why. The person who sent it will see this." : "Say why. Finance will see this.", "Cancel credit note");
  if (!note) return false;
  const { error } = await sb.from("credit_notes").update({ status: "cancelled", cancel_note: note }).eq("id", n.id);
  if (error) { toast?.(error.message); return false; }
  toast?.("Credit note cancelled");
  onDone?.();
  return true;
}

// ---------- On a campaign page: that campaign's credit notes and where they stand ----------
export const cnPill = (n) => n.status === "issued" ? `<span class="inv-pill s-paid">Made${n.credit_note_number ? ` · #${esc(n.credit_note_number)}` : ""}</span>`
  : n.status === "cancelled" ? `<span class="inv-pill s-cancelled">Cancelled</span>` : `<span class="inv-pill s-requested">Sent to finance</span>`;

export async function campaignCreditNotesHtml(sb, campaignId) {
  const { data } = await sb.from("credit_notes").select("id,amount,currency,reason,note,status,sent_by,sent_at,credit_note_number,credit_note_date,cancel_note").eq("campaign_id", campaignId).order("sent_at", { ascending: false });
  return data ?? [];
}
export function creditNotesBlock(notes, email) {
  if (!notes.length) return "";
  return `<div class="cn-mini"><b class="small">Credit notes</b>${notes.map((n) => `<div class="cn-mini-row">
      <span class="cn-mini-main">${esc(money(n.amount, n.currency))} · ${esc(reasonShort(n.reason))}<span class="muted small"> · sent ${esc(ago(n.sent_at))}${n.status === "issued" && n.credit_note_date ? ` · made ${esc(day(n.credit_note_date))}` : ""}${n.status === "cancelled" && n.cancel_note ? ` · “${esc(n.cancel_note)}”` : ""}</span></span>
      ${cnPill(n)}${n.status === "sent" && n.sent_by === email ? `<button type="button" class="link-btn small" data-cn-cancel="${esc(n.id)}">Cancel</button>` : ""}</div>`).join("")}</div>`;
}

// ---------- Invoices page, for finance and admins: the credit notes to make ----------
export async function mountCreditNotes(box, sb, { toast, nameOf, onChange }) {
  if (!box) return;
  if (!(await isFinance(sb))) { box.innerHTML = ""; return; }
  const [cn, rq] = await Promise.all([
    sb.from("credit_notes").select("id,invoice_request_id,campaign_id,amount,currency,reason,note,status,sent_by,sent_at,credit_note_number,credit_note_date,issued_by,issued_at").order("sent_at", { ascending: false }).limit(200),
    sb.from("invoice_requests").select("id,ref,invoice_number,client").in("status", ["invoiced", "paid"]),
  ]);
  if (!box.isConnected) return;
  const reqs = Object.fromEntries((rq.data ?? []).map((r) => [r.id, r]));
  const all = cn.data ?? [], open = all.filter((n) => n.status === "sent"), made = all.filter((n) => n.status === "issued").slice(0, 8);
  if (!open.length && !made.length) { box.innerHTML = ""; return; }
  const row = (n, acts) => {
    const r = reqs[n.invoice_request_id];
    return `<div class="cn-row">
      <div class="cn-main"><b>${esc(nameOf(n.campaign_id))}</b>
        <span class="muted small">${r ? `${esc(refOf(r))}${r.invoice_number ? ` · invoice #${esc(r.invoice_number)}` : ""} · ` : ""}${esc(reasonShort(n.reason))}${n.note ? ` · “${esc(n.note)}”` : ""} · from ${esc(String(n.sent_by ?? "").split("@")[0])}, ${esc(ago(n.sent_at))}</span></div>
      <b class="cn-amt">${esc(money(n.amount, n.currency))}</b>${acts}</div>`;
  };
  box.innerHTML = `<details class="panel cn-sec"${open.length ? " open" : ""}>
    <summary><b>Credit notes</b> ${open.length ? `<span class="inv-count">${open.length}</span>` : ""}<span class="muted small"> · ${open.length ? "sent by campaign managers, waiting for you to make them in e-conomic" : "nothing waiting"}</span></summary>
    ${open.length ? `<div class="cn-list"><h4>To make</h4>${open.map((n) => row(n, `<span class="cn-acts"><button type="button" class="primary" data-cn-made="${esc(n.id)}">Made…</button><button type="button" class="danger-lite" data-cn-no="${esc(n.id)}">Cancel…</button></span>`)).join("")}</div>` : ""}
    ${made.length ? `<div class="cn-list"><h4>Recently made</h4>${made.map((n) => row(n, `<span class="cn-acts">${cnPill(n)}<span class="muted small">${esc(day(n.credit_note_date))}</span></span>`)).join("")}</div>` : ""}
  </details>`;
  const byId = Object.fromEntries(all.map((n) => [n.id, n]));
  const again = () => { mountCreditNotes(box, sb, { toast, nameOf, onChange }); onChange?.(); };
  box.querySelectorAll("[data-cn-made]").forEach((b) => (b.onclick = async () => {
    const n = byId[b.dataset.cnMade], v = await madeDialog(n, n.currency);
    if (!v) return;
    b.disabled = true;
    const { error } = await sb.from("credit_notes").update({ status: "issued", credit_note_number: v.no, credit_note_date: v.date || undefined }).eq("id", n.id);
    if (error) { b.disabled = false; toast?.(error.message); return; }
    toast?.("Marked as made. The sender is told.");
    again();
  }));
  box.querySelectorAll("[data-cn-no]").forEach((b) => (b.onclick = () => cancelCreditNote(sb, byId[b.dataset.cnNo], { toast, onDone: again, byFinance: true })));
}
