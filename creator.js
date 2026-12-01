// Creator portal (creator.html#t=<token>): a creator's personal page for one campaign folder.
// One box per video (as many as on the creator's payout row, plus replacement boxes the team adds). Each box:
// send a draft → feedback from Stellar, or the client if client review is on (changes = the same box opens
// again) → approved → send that video's posted link (it lands in the campaign folder in Stellar OS) → locked.
// Then payment details if missing.
// Talks only to the `creator-portal` function; draft videos upload straight to private storage with a signed link.
import { SUPABASE_URL } from "./config.js?v=20261201a";
import { COUNTRIES as countries } from "./countries.js?v=20261201a";

const FN = `${SUPABASE_URL}/functions/v1/creator-portal`;
const card = document.getElementById("card");
const token = (new URLSearchParams(location.hash.slice(1)).get("t") || "").trim().toLowerCase();
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const EMAIL = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[a-z]{2,}$/i;
const day = (d) => new Date(d).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const MB = 1024 * 1024;

async function call(body) {
  // text/plain keeps this a simple request (no preflight); the function reads JSON either way.
  const res = await fetch(FN, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ token, ...body }) });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}
function message(title, text) {
  card.innerHTML = `<div class="done"><h1>${esc(title)}</h1><p class="sub" style="margin:0">${text}</p></div>`;
}

let st = null, busy = false;
async function load() {
  try { st = await call({ action: "status" }); }
  catch (e) { message("Couldn't open your page", esc(e.message)); return; }
  if (st.state !== "open") { message("This link doesn't work any more", "Ask Stellar for a new link."); return; }
  draw();
}

// The page is one box per video. Each box: send a draft → wait for approval → send the posted link → locked.
const titleOf = (x) => x.kind === "replacement" ? `Replacement video${x.replaces ? ` (instead of video ${x.replaces})` : ""}` : `Video ${x.number}`;
function draw() {
  const c = st.campaign, slots = st.slots ?? [];
  const videos = slots.filter((x) => x.kind === "video"), posted = slots.filter((x) => x.state === "posted").length;
  const approved = slots.filter((x) => ["link", "posted"].includes(x.state)).length;
  const steps = [
    ...(c.drafts ? [[`Drafts approved ${approved}/${slots.length}`, approved === slots.length]] : []),
    [`Videos posted ${posted}/${slots.length}`, posted === slots.length],
    ["Payment details", st.payment.has],
  ];
  const next = steps.findIndex(([, done]) => !done);
  card.innerHTML = `
    <h1>Hi @${esc(st.handle)}</h1>
    <p class="sub">${esc(c.artist)}${c.song ? ` – ${esc(c.song)}` : ""}${st.folder ? ` · ${esc(st.folder)}` : ""}. ${videos.length === 1 ? "Your video" : `Your ${videos.length} videos`} for this campaign ${c.drafts ? "go through this page: send each draft, and once it's approved, post it and send the link." : "go through this page: post each video and send its link."} Keep the link.</p>
    <div class="steps">${steps.map(([s, done], i) => `<span class="${done ? "ok" : i === next ? "on" : ""}">${done ? "✓ " : ""}${s}</span>`).join("")}</div>
    ${c.brief ? `<div class="brief">${esc(c.brief)}</div>` : ""}
    ${c.finished ? `<p class="locked">This campaign is finished. Thank you!</p>` : ""}
    <h2>Your videos</h2>
    ${slots.map(boxHtml).join("")}
    <p class="err" id="d-err" role="alert"></p>

    <h2>How you get paid</h2>
    ${st.payment.has ? `<p class="locked">✓ We have your payment details${st.payment.paypal ? ` (PayPal ${esc(st.payment.paypal)})` : ""}. To change them, contact Stellar.</p>` : payForm()}

    <p class="fine">Stellar keeps your drafts only for this campaign. <a href="privacy.html" target="_blank" rel="noopener">Privacy policy</a></p>`;
  bind();
}
function boxHtml(x) {
  const c = st.campaign, d = x.draft, open = !c.finished;
  const who = c.client_review ? "Stellar and the client" : "Stellar";
  let pill, body = "";
  const notes = d ? `${d.team_note ? `<div class="note"><b>Stellar:</b> ${esc(d.team_note)}</div>` : ""}${d.client_note ? `<div class="note client"><b>The client:</b> ${esc(d.client_note)}</div>` : ""}` : "";
  const drop = (label) => open ? `<label class="drop">${label}<input type="file" accept="video/*" data-slot="${esc(x.id)}"></label>
    <label class="slim">Note for Stellar <span class="hint">Optional</span><textarea data-note="${esc(x.id)}" rows="1" maxlength="1000" placeholder="Anything we should know?"></textarea></label>
    <div class="up" data-up="${esc(x.id)}" hidden><div class="muted"></div><div class="bar"><i></i></div></div>` : "";
  if (x.state === "draft") { pill = ["", x.reopened === "draft" ? "Send a new draft" : "Send your draft"]; body = drop("＋ Send the draft video"); }
  else if (x.state === "review") {
    pill = ["wait", c.client_review ? "Waiting for approval" : "Waiting for review"];
    body = `<div class="muted">${esc(d.file_name)} · sent ${day(d.created_at)}. ${esc(who)} will check it: the answer shows up here.</div>
      ${d.status === "submitted" && open ? `<button type="button" class="linkbtn" data-withdraw="${esc(d.id)}">Take it back</button>` : ""}`;
  } else if (x.state === "redo") { pill = ["fix", "Changes needed"]; body = notes + drop("＋ Send a new version"); }
  else if (x.state === "link") {
    pill = ["ok", x.needs_draft ? "Approved: post it" : "Post it"];
    body = (x.needs_draft ? notes : "") + (open ? `<form class="inline pf" data-slot="${esc(x.id)}" novalidate><input name="url" type="url" inputmode="url" placeholder="Paste the link of this video" aria-label="Link to ${esc(titleOf(x))}"><button type="submit">Send</button></form>` : "");
  } else {
    const p = x.post;
    pill = p.status === "done" ? ["ok", "Sent ✓"] : p.status === "failed" ? ["bad", "Couldn't add it"] : ["wait", "Checking…"];
    body = `<div class="muted ellip">${esc(p.url.replace(/^https?:\/\/(www\.)?/, ""))}</div>${p.status === "failed" && p.error ? `<div class="note">${esc(p.error)}</div>` : ""}<div class="muted">Locked. To change it, contact Stellar.</div>`;
  }
  return `<div class="item box ${x.state}"><div class="item-h"><b>${esc(titleOf(x))}</b><span class="pill ${pill[0]}">${pill[1]}</span></div>
    ${x.kind === "replacement" && x.reason ? `<div class="muted">${esc(x.reason)}</div>` : ""}${body}</div>`;
}
function postPill(p) {
  if (p.status === "done") return `<span class="pill ok">Added ✓</span>`;
  if (p.status === "failed") return `<span class="pill bad">Couldn't add it</span>`;
  return `<span class="pill wait">Checking…</span>`;
}
function payForm() {
  return `<form id="pay" novalidate>
    <p class="muted" style="margin:0 0 12px">Stellar pays through PayPal. Fill this in once; it's saved for future campaigns too.</p>
    <label>Full name<span class="hint">As on your PayPal account</span><input name="legal_name" maxlength="120" autocomplete="name"></label>
    <label>Country you live in<select name="country"><option value="">Choose a country</option>${countries.map((x) => `<option value="${x.c}">${esc(x.n)}</option>`).join("")}</select></label>
    <label>PayPal email<input name="paypal_email" type="email" maxlength="200" autocomplete="email"></label>
    <label>PayPal username<span class="hint">Optional, e.g. paypal.me/yourname</span><input name="paypal_username" maxlength="80"></label>
    <p class="err" id="pay-err" role="alert"></p>
    <button type="submit">Save payment details</button></form>`;
}

// Upload straight to storage with the signed link, with a progress bar.
function put(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", url);
    x.setRequestHeader("Content-Type", file.type || "video/mp4");
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => (x.status >= 200 && x.status < 300 ? resolve() : reject(new Error(x.status === 413 ? "The video is too big." : "The upload didn't go through. Please try again.")));
    x.onerror = () => reject(new Error("The connection dropped. Please try again."));
    x.send(file);
  });
}
async function sendDraft(slot, file) {
  const err = document.getElementById("d-err");
  if (busy || !file) return;
  if (!/^video\//.test(file.type)) { err.textContent = "Please choose a video file."; return; }
  if (file.size > 500 * MB) { err.textContent = "The video is too big. Please send one under 500 MB."; return; }
  busy = true; err.textContent = "";
  card.querySelectorAll("input[type=file]").forEach((i) => (i.disabled = true));
  const up = card.querySelector(`[data-up="${slot}"]`), bar = up?.querySelector("i");
  if (up) { up.hidden = false; up.querySelector(".muted").textContent = `Sending ${file.name} (${Math.round(file.size / MB)} MB)…`; }
  try {
    const u = await call({ action: "upload_url", slot, name: file.name, size: file.size, type: file.type });
    await put(u.url, file, (f) => { if (bar) bar.style.width = `${Math.round(f * 100)}%`; });
    await call({ action: "draft_done", slot, path: u.path, name: file.name, size: file.size, type: file.type, note: card.querySelector(`[data-note="${slot}"]`)?.value ?? "" });
    busy = false; await load();
  } catch (e) {
    busy = false; if (up) up.hidden = true; err.textContent = e.message;
    card.querySelectorAll("input[type=file]").forEach((i) => (i.disabled = false));
  }
}

function bind() {
  card.querySelectorAll("input[type=file][data-slot]").forEach((i) => i.addEventListener("change", (e) => sendDraft(i.dataset.slot, e.target.files[0])));
  card.querySelectorAll("[data-withdraw]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await call({ action: "withdraw", draft_id: b.dataset.withdraw }); await load(); }
    catch (e) { document.getElementById("d-err").textContent = e.message; b.disabled = false; }
  }));
  card.querySelectorAll("form.pf").forEach((pf) => (pf.onsubmit = async (e) => {
    e.preventDefault();
    const err = document.getElementById("d-err"), url = pf.url.value.trim(), btn = pf.querySelector("button");
    if (!/^https?:\/\//i.test(url)) { err.textContent = "Paste the full link, starting with https://"; return; }
    btn.disabled = true; err.textContent = "";
    try { await call({ action: "post_link", slot: pf.dataset.slot, url }); await load(); setTimeout(load, 15000); }
    catch (x) { err.textContent = x.message; btn.disabled = false; }
  }));
  const pay = document.getElementById("pay");
  if (pay) pay.onsubmit = async (e) => {
    e.preventDefault();
    const err = document.getElementById("pay-err"), v = Object.fromEntries(new FormData(pay));
    const miss = [v.legal_name.trim().length < 2 && "your full name", !v.country && "your country", !EMAIL.test(v.paypal_email.trim()) && "a valid PayPal email"].filter(Boolean);
    if (miss.length) { err.textContent = `Please add ${miss.join(", ")}.`; return; }
    const btn = pay.querySelector("button"); btn.disabled = true; err.textContent = "";
    try { await call({ action: "payment", ...v }); await load(); }
    catch (x) { err.textContent = x.message; btn.disabled = false; }
  };
}

if (!token) message("This link is missing a part", "Open the full link Stellar sent you.");
else load();
