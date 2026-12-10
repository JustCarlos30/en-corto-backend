// Panel web de la operadora detrás del enlace de acceso: pacientes y agenda.
// Sin dependencias ni HTML dinámico: todo el texto entra con textContent.

export const panelPage = () => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Panel · En Corto</title>
<script src="/panel.js"></script><link rel="stylesheet" href="/panel.css"></head>
<body>
<header><div class="bar"><strong class="brand">En Corto</strong>
<nav id="tabs" hidden><button data-tab="pacientes" aria-current="page">Pacientes</button><button data-tab="agenda">Agenda</button></nav>
<button id="logout" class="ghost" hidden>Salir</button></div></header>
<main>
<p id="status" role="status" aria-live="polite">Cargando…</p>

<section id="pacientes" hidden>
  <div class="head"><h1>Pacientes</h1>
    <div class="actions"><button id="new" class="primary">Agregar</button><button id="import" class="ghost">Importar lista</button></div></div>

  <form id="form" class="card" hidden novalidate>
    <h2 id="form-title">Nuevo paciente</h2>
    <label>Nombre<input id="f-alias" maxlength="80" autocomplete="off" required></label>
    <label>Teléfono (10 dígitos)<input id="f-phone" inputmode="tel" maxlength="20" autocomplete="off" required></label>
    <label class="check"><input id="f-consent" type="checkbox"> Aceptó recibir cobros y recordatorios por WhatsApp</label>
    <p class="hint">Sin consentimiento no se le puede cobrar ni escribir.</p>
    <p id="f-error" class="error" role="alert"></p>
    <div class="row"><button class="primary" type="submit">Guardar</button><button id="f-cancel" type="button" class="ghost">Cancelar</button></div>
  </form>

  <div id="importer" class="card" hidden>
    <h2>Importar lista</h2>
    <p class="hint">Pega una línea por paciente: nombre y teléfono, en cualquier orden. Sirve copiar de Excel, notas o contactos.</p>
    <textarea id="paste" rows="6" placeholder="Ana López, 55 1234 5678&#10;Luis Peña 348-133-2885"></textarea>
    <div class="row"><button id="review" class="primary" type="button">Revisar</button><button id="i-cancel" type="button" class="ghost">Cancelar</button></div>
    <div id="preview" hidden>
      <p id="p-summary" class="hint"></p>
      <label class="check"><input id="p-all" type="checkbox"> Todos aceptaron cobros y recordatorios</label>
      <div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Teléfono</th><th>Acepta</th><th></th></tr></thead><tbody id="p-rows"></tbody></table></div>
      <p id="p-error" class="error" role="alert"></p>
      <button id="save-all" class="primary" type="button">Guardar</button>
    </div>
  </div>

  <input id="search" type="search" placeholder="Buscar por nombre o teléfono" aria-label="Buscar paciente">
  <ul id="list" class="list"></ul>
  <p id="empty" class="hint" hidden>Aún no hay pacientes. Agrégalos aquí o por WhatsApp.</p>
</section>

<section id="agenda" hidden>
  <div class="head"><h1>Agenda</h1><input id="day" type="date" aria-label="Día"></div>
  <ul id="charges" class="list"></ul>
  <p id="no-charges" class="hint" hidden>Sin citas ni cobros este día.</p>
</section>
</main></body></html>`;

export const panelScript = `"use strict";
(() => {
const $ = (id) => document.getElementById(id);
const api = (path, options = {}) => fetch(path, {credentials:"same-origin", cache:"no-store", ...options});
const post = (path, body) => api(path, {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body)});
const el = (tag, props = {}, ...kids) => { const n = document.createElement(tag); Object.assign(n, props); for (const k of kids) n.append(k); return n; };
const fmtPhone = (p) => p.replace(/^(\\d{2})(\\d{4})(\\d{4})$/, "$1 $2 $3");
const normPhone = (raw) => { const d = String(raw).replace(/\\D/g, "").replace(/^52(1)?(?=\\d{10}$)/, ""); return /^\\d{10}$/.test(d) ? d : null; };
const today = () => new Intl.DateTimeFormat("en-CA", {timeZone:"America/Mexico_City"}).format(new Date());
const hour = (iso) => { const d = new Date(iso); return isNaN(d) ? iso : new Intl.DateTimeFormat("es-MX", {timeZone:"America/Mexico_City", hour:"2-digit", minute:"2-digit", hour12:false}).format(d); };
let patients = [];
let editing = null;

function status(text) { $("status").textContent = text; $("status").hidden = !text; }
function expired() { for (const id of ["pacientes","agenda","tabs","logout"]) $(id).hidden = true; status("Tu sesión terminó. Escribe Entrar en WhatsApp para recibir un enlace nuevo."); }
async function guard(response) { if (response.status === 401) { expired(); throw new Error("401"); } return response; }

function show(tab) {
  for (const b of document.querySelectorAll("#tabs button")) b.toggleAttribute("aria-current", b.dataset.tab === tab);
  $("pacientes").hidden = tab !== "pacientes";
  $("agenda").hidden = tab !== "agenda";
  if (tab === "agenda") loadAgenda().catch(() => {});
}

// ---------- Pacientes
async function loadPatients() {
  const r = await guard(await api("/panel/api/pacientes"));
  if (!r.ok) { status("No pudimos cargar los pacientes. Recarga la página."); return; }
  patients = (await r.json()).patients;
  render();
}
function render() {
  const q = $("search").value.trim().toLowerCase().normalize("NFD").replace(/\\p{M}/gu, "");
  const digits = q.replace(/\\D/g, "");
  const shown = patients.filter((p) => !q || p.alias.toLowerCase().normalize("NFD").replace(/\\p{M}/gu, "").includes(q) || (digits && p.phone.includes(digits)));
  $("list").replaceChildren(...shown.map((p) => el("li", {className:"item"},
    el("div", {className:"who"}, el("strong", {textContent:p.alias}), el("span", {className:"muted", textContent:fmtPhone(p.phone)})),
    el("span", {className:"badge " + (p.consent ? "ok" : "off"), textContent:p.consent ? "Acepta cobros" : "Sin consentimiento"}),
    el("button", {className:"ghost small", textContent:"Editar", onclick:() => openForm(p)}))));
  $("empty").hidden = patients.length > 0;
}
function openForm(p) {
  editing = p || null;
  $("importer").hidden = true;
  $("form").hidden = false;
  $("form-title").textContent = p ? "Editar paciente" : "Nuevo paciente";
  $("f-alias").value = p ? p.alias : "";
  $("f-phone").value = p ? fmtPhone(p.phone) : "";
  $("f-consent").checked = p ? p.consent : false;
  $("f-error").textContent = "";
  $("f-alias").focus();
}
async function savePatients(rows) {
  const r = await guard(await post("/panel/api/pacientes", {patients: rows}));
  const body = await r.json().catch(() => ({}));
  if (r.ok) { await loadPatients(); return {saved: body.saved}; }
  return {errors: body.errors || [{row:0, error:"No se pudo guardar. Intenta de nuevo."}]};
}

// ---------- Importar
function parseLines(text) {
  return text.split(/\\r?\\n|;/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const m = line.match(/\\+?\\d[\\d\\s().-]{8,}\\d/);
    const phone = m ? normPhone(m[0]) : null;
    const alias = (m ? line.replace(m[0], " ") : line).replace(/[,|\\t]+/g, " ").replace(/\\s+/g, " ").replace(/^[\\s-]+|[\\s-]+$/g, "").slice(0, 80);
    return {alias, phone: phone || (m ? m[0] : ""), consent: false};
  }).filter((r) => r.alias || r.phone);
}
let draft = [];
function renderPreview(errors = []) {
  const bad = new Map(errors.map((e) => [e.row, e.error]));
  $("p-rows").replaceChildren(...draft.map((r, i) => {
    const reason = bad.get(i + 1) || (!r.alias ? "Falta el nombre" : !normPhone(r.phone) ? "Teléfono de 10 dígitos" : "");
    const tr = el("tr", {className: reason ? "invalid" : ""},
      el("td", {}, el("input", {value:r.alias, maxLength:80, ariaLabel:"Nombre", oninput:(e) => { r.alias = e.target.value; }, onchange:() => renderPreview()})),
      el("td", {}, el("input", {value:normPhone(r.phone) ? fmtPhone(normPhone(r.phone)) : r.phone, inputMode:"tel", ariaLabel:"Teléfono", oninput:(e) => { r.phone = e.target.value; }, onchange:() => renderPreview()}),
        reason ? el("small", {className:"error", textContent:reason}) : ""),
      el("td", {}, el("input", {type:"checkbox", checked:r.consent, ariaLabel:"Acepta cobros", onchange:(e) => { r.consent = e.target.checked; }})),
      el("td", {}, el("button", {className:"ghost small", type:"button", textContent:"Quitar", onclick:() => { draft.splice(i, 1); renderPreview(); }})));
    return tr;
  }));
  const ok = draft.filter((r) => r.alias && normPhone(r.phone)).length;
  $("p-summary").textContent = draft.length + " paciente(s) detectados" + (ok < draft.length ? ", " + (draft.length - ok) + " por corregir." : ". Revisa y corrige antes de guardar.");
  $("save-all").textContent = "Guardar " + draft.length;
  $("save-all").disabled = draft.length === 0;
  $("preview").hidden = draft.length === 0;
}

document.addEventListener("DOMContentLoaded", async () => {
  for (const b of document.querySelectorAll("#tabs button")) b.addEventListener("click", () => show(b.dataset.tab));
  $("search").addEventListener("input", render);
  $("new").addEventListener("click", () => openForm(null));
  $("f-cancel").addEventListener("click", () => { $("form").hidden = true; });
  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const phone = normPhone($("f-phone").value);
    const alias = $("f-alias").value.trim();
    if (!alias) { $("f-error").textContent = "Escribe el nombre."; return; }
    if (!phone) { $("f-error").textContent = "El teléfono debe tener 10 dígitos."; return; }
    const result = await savePatients([{alias, phone, consent: $("f-consent").checked}]);
    if (result.errors) { $("f-error").textContent = result.errors.map((x) => x.error).join(". "); return; }
    $("form").hidden = true;
    status(editing ? "Cambios guardados." : "Paciente guardado.");
  });
  $("import").addEventListener("click", () => { $("form").hidden = true; $("importer").hidden = false; $("paste").focus(); });
  $("i-cancel").addEventListener("click", () => { $("importer").hidden = true; draft = []; renderPreview(); $("paste").value = ""; });
  $("review").addEventListener("click", () => { draft = parseLines($("paste").value).slice(0, 200); $("p-all").checked = false; $("p-error").textContent = draft.length ? "" : "No encontré pacientes en el texto."; renderPreview(); });
  $("p-all").addEventListener("change", (e) => { for (const r of draft) r.consent = e.target.checked; renderPreview(); });
  $("save-all").addEventListener("click", async () => {
    $("save-all").disabled = true;
    try {
      const rows = draft.map((r) => ({alias: r.alias.trim(), phone: normPhone(r.phone) || r.phone, consent: r.consent}));
      const result = await savePatients(rows);
      if (result.errors) { $("p-error").textContent = "Corrige las filas marcadas; no se guardó ninguna."; renderPreview(result.errors); return; }
      status(result.saved + " paciente(s) guardados.");
      draft = []; $("paste").value = ""; $("importer").hidden = true; renderPreview();
    } finally { $("save-all").disabled = draft.length === 0; }
  });
  $("day").value = today();
  $("day").addEventListener("change", () => loadAgenda().catch(() => {}));
  $("logout").addEventListener("click", async () => {
    await post("/auth/logout", {}).catch(() => {});
    expired();
    status("Sesión cerrada. Escribe Entrar en WhatsApp cuando quieras volver.");
  });
  try {
    const me = await api("/auth/me");
    if (!me.ok) { expired(); return; }
    status("");
    $("tabs").hidden = false; $("logout").hidden = false;
    show("pacientes");
    await loadPatients();
  } catch (e) { if (String(e && e.message) !== "401") status("No pudimos conectar. Recarga la página."); }
});

// ---------- Agenda
async function loadAgenda() {
  const r = await guard(await api("/panel/api/agenda?day=" + encodeURIComponent($("day").value || today())));
  if (!r.ok) { $("charges").replaceChildren(); $("no-charges").hidden = false; return; }
  const {charges} = await r.json();
  $("charges").replaceChildren(...charges.map((c) => el("li", {className:"item"},
    el("span", {className:"time", textContent:hour(c.at)}),
    el("div", {className:"who"}, el("strong", {textContent:c.alias}), el("span", {className:"muted", textContent:c.concept + " · ··" + c.phoneEnd + " · " + c.attendance})),
    el("div", {className:"end"}, el("strong", {textContent:"$" + c.amount}), el("span", {className:"badge " + (c.status === "verified" ? "ok" : ["expired","rejected","cancelled"].includes(c.status) ? "off" : "wait"), textContent:c.statusLabel})))));
  $("no-charges").hidden = charges.length > 0;
}
})();`;

export const panelStyle = `:root{--ink:#183c32;--muted:#5b7068;--bg:#f4f8f5;--card:#fff;--line:#dbe6df;--brand:#185c45;--brand-2:#104533;--ok:#1d7a52;--okbg:#e2f4ea;--off:#8a3b2b;--offbg:#f8e6e1;--wait:#7a5a12;--waitbg:#fbf1d9;--focus:#975215;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg);color-scheme:light}
*{box-sizing:border-box}body{margin:0;background:var(--bg)}
header{position:sticky;top:0;z-index:1;background:var(--card);border-bottom:1px solid var(--line)}
.bar{max-width:56rem;margin:0 auto;padding:.6rem 1rem;display:flex;align-items:center;gap:1rem}
.brand{font-size:1.1rem;color:var(--brand)}
nav{display:flex;gap:.25rem;margin-right:auto}
nav button{background:none;color:var(--muted);border-radius:999px;padding:.45rem .9rem;min-height:40px;font-weight:600}
nav button[aria-current]{background:var(--okbg);color:var(--brand)}
main{max-width:56rem;margin:0 auto;padding:1.25rem 1rem 4rem}
h1{font-size:1.6rem;margin:0}h2{font-size:1.15rem;margin:0 0 .75rem}
.head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem;margin-bottom:1rem}
.actions,.row{display:flex;flex-wrap:wrap;gap:.5rem}
button{font:inherit;border:0;cursor:pointer;border-radius:10px}
button.primary{background:var(--brand);color:#fff;font-weight:600;min-height:44px;padding:.6rem 1.1rem}
button.primary:hover{background:var(--brand-2)}
button.ghost{background:transparent;color:var(--brand);font-weight:600;min-height:44px;padding:.6rem .9rem;border:1px solid var(--line)}
button.ghost:hover{background:var(--okbg)}
button.small{min-height:36px;padding:.35rem .7rem;font-size:.9rem}
button:disabled{opacity:.55;cursor:wait}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:1.1rem;margin-bottom:1rem}
label{display:flex;flex-direction:column;gap:.3rem;font-weight:600;margin-bottom:.8rem}
label.check{flex-direction:row;align-items:center;gap:.6rem;font-weight:500}
input,textarea{font:inherit;color:inherit;border:1px solid var(--line);border-radius:10px;padding:.65rem .75rem;background:#fff;width:100%}
input[type=checkbox]{width:1.2rem;height:1.2rem;accent-color:var(--brand)}
input[type=date]{width:auto}
textarea{resize:vertical;margin-bottom:.75rem}
#search{margin:.25rem 0 .75rem}
.hint{color:var(--muted);font-size:.92rem;margin:.25rem 0 .75rem}
.error{color:var(--off);font-size:.9rem;margin:.25rem 0}
.error:empty{display:none}
.list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.5rem}
.item{display:flex;align-items:center;gap:.8rem;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:.75rem .9rem}
.who{display:flex;flex-direction:column;min-width:0;flex:1}
.who strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.muted{color:var(--muted);font-size:.9rem}
.time{font-variant-numeric:tabular-nums;font-weight:700;color:var(--brand);min-width:3.2rem}
.end{display:flex;flex-direction:column;align-items:flex-end;gap:.25rem}
.badge{font-size:.78rem;font-weight:700;border-radius:999px;padding:.2rem .6rem;white-space:nowrap}
.badge.ok{background:var(--okbg);color:var(--ok)}.badge.off{background:var(--offbg);color:var(--off)}.badge.wait{background:var(--waitbg);color:var(--wait)}
.table-wrap{overflow-x:auto;margin:.5rem 0}
table{width:100%;border-collapse:collapse;font-size:.95rem}
th{text-align:left;color:var(--muted);font-weight:600;padding:.4rem}
td{padding:.35rem .4rem;vertical-align:top;border-top:1px solid var(--line)}
td input{padding:.45rem .55rem}
tr.invalid td input{border-color:var(--off);background:var(--offbg)}
td small{display:block}
#status{background:var(--okbg);color:var(--brand);border-radius:10px;padding:.7rem .9rem;font-weight:600}
#status:empty{display:none}
[hidden]{display:none!important}
@media (max-width:560px){.item{flex-wrap:wrap}.item .badge{order:3}nav button{padding:.4rem .7rem}}`;
