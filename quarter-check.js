// The quarterly check (#/quarter-check): each DRI confirms, once a quarter, that every campaign ran as planned.
// Answers only record what the DRI says; they never change a campaign. Admin and finance also see everyone's answers
// and close the check. A sign-in dialog asks people with open items to start (once per browser session).
// The check itself is switched on and off in the database; with no open check every list here is simply empty.
import { freshRead } from "./instant.js?v=20261208a";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (v, cur) => {
  if (v == null || v === "") return "–";
  try { return new Intl.NumberFormat("en", { style: "currency", currency: cur || "USD", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(v); }
  catch { return `${Number(v).toLocaleString("en")} ${cur ?? ""}`.trim(); }
};
const day = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const labelOf = (s) => `${s?.artist ?? "Untitled"}${s?.song ? ` – ${s.song}` : ""}`;

export const ANSWERS = [["no_changes", "No changes"], ["didnt_run", "Didn't run"], ["stopped_early", "Stopped early"], ["budget_changed", "Budget changed"], ["on_hold", "On hold"], ["other", "Something else"]];
const answerText = (k) => (ANSWERS.find(([x]) => x === k) ?? [k, k ?? ""])[1];

async function whoAmI(sb) {
  const email = (await sb.auth.getSession()).data.session?.user?.email?.toLowerCase() ?? null;
  const { data } = await sb.from("team_members").select("email,name,role").eq("email", email).maybeSingle();
  return { email, name: data?.name ?? email, role: data?.role ?? "member", admin: data?.role === "admin", finance: ["admin", "finance"].includes(data?.role) };
}

// Open checks (not closed yet) and their items.
async function loadChecks(sb, fresh = false) {
  const f = (q) => (fresh ? freshRead(q) : q);
  const { data: checks } = await f(sb.from("quarter_checks").select("*").order("quarter_start", { ascending: false }).limit(6));
  const list = checks ?? [];
  if (!list.length) return { checks: [], items: [] };
  const { data: items } = await f(sb.from("quarter_check_items").select("*").in("check_id", list.map((c) => c.id)));
  return { checks: list, items: items ?? [] };
}
// Items this person still has to answer (admins also get the ones nobody owns).
const mineOpen = (items, checks, me) => {
  const open = new Set(checks.filter((c) => !c.recap_done_at).map((c) => c.id));
  return items.filter((i) => i.answer == null && open.has(i.check_id) && (i.dri_email?.toLowerCase() === me.email || (me.admin && !i.dri_email)));
};

// For My work and the sign-in dialog: { n, label } or null.
export async function openItemsFor(sb, fresh = false) {
  try {
    const me = await whoAmI(sb);
    const { checks, items } = await loadChecks(sb, fresh);
    const mine = mineOpen(items, checks, me);
    if (!mine.length) return null;
    const first = checks.find((c) => c.id === mine[0].check_id);
    return { n: mine.length, label: first?.quarter_label ?? "" };
  } catch { return null; }
}

// After sign-in: if there is something to confirm, ask once per browser session (and once per page load).
let asked = false;
export async function quarterCheckPrompt(sb, { go }) {
  if (asked) return;
  try { if (sessionStorage.getItem("qc-later") === "1") return; } catch { /* ignore */ }
  if (/^#\/quarter-check/.test(location.hash) || document.querySelector("dialog[open], .dlg-back")) return;
  asked = true;
  const open = await openItemsFor(sb, true);   // never from kept answers: a new check must show up at once
  if (!open) return;
  const d = document.createElement("dialog");
  d.className = "po-dialog qc-dialog";
  d.innerHTML = `<form method="dialog">
    <h2>Quarterly check: ${esc(plural(open.n, "campaign", "campaigns"))} to confirm</h2>
    <p>${open.label ? `It's time to close ${esc(open.label)}. ` : ""}For each of your campaigns, tell us if it ran as planned. It takes a minute, and it keeps the numbers right.</p>
    <div class="actions"><button type="submit" value="start" class="primary">Start</button><button type="submit" value="later">Later</button></div>
  </form>`;
  document.body.append(d);
  d.onclose = () => {
    if (d.returnValue === "start") go("#/quarter-check");
    else { try { sessionStorage.setItem("qc-later", "1"); } catch { /* ignore */ } }
    d.remove();
  };
  d.showModal();
}

// ---------- the page ----------
export async function renderQuarterCheck(app, sb, { isCurrent, toast }) {
  app.innerHTML = `<p class="muted pad">Loading the quarterly check…</p>`;
  const me = await whoAmI(sb);
  const { checks, items } = await loadChecks(sb);
  if (!isCurrent()) return;
  const current = checks.find((c) => !c.recap_done_at) ?? checks[0] ?? null;
  const byCheck = (c) => items.filter((i) => i.check_id === c.id);

  const draw = () => {
    const open = mineOpen(items, checks, me);
    const myAnswered = items.filter((i) => i.answer != null && current && i.check_id === current.id && (i.dri_email?.toLowerCase() === me.email || (me.admin && !i.dri_email)));
    app.innerHTML = `<div class="page-head"><div><h1>Quarterly check</h1>
      <p class="muted small" style="margin:6px 0 0">${current ? `${esc(current.quarter_label)} · did each campaign run as planned? Your answers don't change the campaigns.` : "Once a quarter, each DRI confirms that their campaigns ran as planned."}</p></div></div>
      ${!current ? `<div class="panel"><p class="muted" style="margin:0">There is no quarterly check right now. When one opens, you'll get an alert here.</p></div>` : `
      <section class="qc-sec"><div class="mw-head"><h2>Yours to confirm ${open.length ? `<span class="inv-count">${open.length}</span>` : ""}</h2></div>
        ${open.length ? `<div class="qc-list">${open.map(itemHtml).join("")}</div>` : `<div class="panel"><p class="muted" style="margin:0">${myAnswered.length ? `Thank you. You've answered all ${myAnswered.length}.` : "Nothing to confirm from you."}</p></div>`}
        ${myAnswered.length ? `<details class="qc-done"><summary class="small muted">Your answered campaigns (${myAnswered.length})</summary><div class="qc-list">${myAnswered.map(itemHtml).join("")}</div></details>` : ""}
      </section>
      ${me.finance ? recapHtml() : ""}`}`;
    bind();
  };

  function itemHtml(i) {
    const s = i.snapshot ?? {}, cur = s.currency;
    const closed = !!checks.find((c) => c.id === i.check_id)?.recap_done_at;
    return `<div class="qc-item${i.answer ? " done" : ""}" data-item="${esc(i.id)}">
      <div class="qc-top"><div><a href="#/c/${esc(i.campaign_id)}"><b>${esc(labelOf(s))}</b></a>
        <span class="muted small">${[s.client, s.status ? ({ active: "Active", on_hold: "On hold", finished: "Completed", draft: "Upcoming" }[s.status] ?? s.status) : "", s.budget != null ? `budget ${money(s.budget, cur)}` : "", s.invoiced != null ? `invoiced ${money(s.invoiced, cur)}` : ""].filter(Boolean).map(esc).join(" · ")}</span></div>
        ${i.answer ? `<span class="qc-ans">${esc(answerText(i.answer))}</span>` : ""}</div>
      ${i.answer && i.note ? `<p class="muted small qc-note">“${esc(i.note)}”</p>` : ""}
      ${closed ? "" : `<div class="qc-btns" role="group" aria-label="Answer for ${esc(labelOf(s))}">${ANSWERS.map(([k, l]) => `<button type="button" data-ans="${k}" aria-pressed="${i.answer === k}">${esc(l)}</button>`).join("")}</div>
      <label class="qc-notebox">Note <span class="muted small" style="font-weight:400">${i.answer === "other" ? "needed" : "optional; needed for “Something else”"}</span><input name="note" maxlength="300" value="${esc(i.note ?? "")}" autocomplete="off"></label>
      <p class="small error" data-err hidden></p>`}</div>`;
  }

  function recapHtml() {
    if (!current) return "";
    const rows = byCheck(current);
    const answered = rows.filter((i) => i.answer != null), waiting = rows.filter((i) => i.answer == null);
    const changes = answered.filter((i) => i.answer !== "no_changes");
    const closed = !!current.recap_done_at;
    return `<section class="qc-sec"><div class="mw-head"><h2>Everyone's answers · ${esc(current.quarter_label)}</h2>
        ${closed ? `<span class="inv-pill s-paid">Closed ${esc(day(current.recap_done_at))}</span>` : `<button type="button" class="primary" id="qc-close">Close the check</button>`}</div>
      <p class="muted small" style="margin:-4px 0 10px">${esc(plural(rows.length, "campaign", "campaigns"))} · ${answered.length - changes.length} with no changes · ${changes.length} with changes · ${waiting.length} not answered yet${closed ? "" : ". Closing it stops further answers."}</p>
      ${rows.length ? `<div class="table-wrap"><table class="qc-table"><thead><tr><th>Campaign</th><th>DRI</th><th>Answer</th><th>Note</th><th>Answered</th></tr></thead><tbody>
        ${[...waiting, ...changes, ...answered.filter((i) => i.answer === "no_changes")].map((i) => `<tr><td><a href="#/c/${esc(i.campaign_id)}">${esc(labelOf(i.snapshot))}</a></td><td>${esc(i.dri ?? "No DRI")}</td>
          <td>${i.answer ? esc(answerText(i.answer)) : `<span class="qc-wait">Not answered</span>`}</td><td>${esc(i.note ?? "")}</td><td class="muted small">${i.answered_at ? `${esc(String(i.answered_by ?? "").split("@")[0])} · ${esc(day(i.answered_at))}` : ""}</td></tr>`).join("")}</tbody></table></div>` : `<div class="panel"><p class="muted" style="margin:0">No campaigns in this check.</p></div>`}
    </section>`;
  }

  function bind() {
    app.querySelectorAll(".qc-item").forEach((row) => {
      const item = items.find((i) => i.id === row.dataset.item);
      const err = row.querySelector("[data-err]"), input = row.querySelector("[name=note]");
      const fail = (m) => { if (err) { err.hidden = !m; err.textContent = m ?? ""; } };
      row.querySelectorAll("[data-ans]").forEach((b) => (b.onclick = async () => {
        const ans = b.dataset.ans, note = input?.value.trim() ?? "";
        if (ans === "other" && !note) { fail("Add a short note so we know what happened."); input?.focus(); return; }
        fail("");
        row.querySelectorAll("button").forEach((x) => (x.disabled = true));
        const { data, error } = await sb.rpc("quarter_check_answer", { p_item: item.id, p_answer: ans, p_note: note || null });
        if (error) { row.querySelectorAll("button").forEach((x) => (x.disabled = false)); fail(error.message); return; }
        Object.assign(item, { answer: ans, note: note || null, answered_by: data?.answered_by ?? me.email, answered_at: data?.answered_at ?? new Date().toISOString() });
        toast?.("Saved");
        draw();
      }));
    });
    app.querySelector("#qc-close")?.addEventListener("click", async (e) => {
      const b = e.currentTarget; b.disabled = true;
      const { data, error } = await sb.rpc("quarter_check_close", { p_check: current.id });
      if (error) { b.disabled = false; toast?.(error.message); return; }
      Object.assign(current, data ?? { recap_done_at: new Date().toISOString() });
      toast?.("Quarterly check closed");
      draw();
    });
  }
  draw();
}
