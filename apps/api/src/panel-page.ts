import { brandMark, portalBase, portalHead } from "./portal-theme.js";

// @deprecated Panel viejo: lo reemplaza el dashboard en /app/ (API v1).
// Se retira cuando producción tenga API_V1=on; ver docs/deuda.md.
//
// Panel web de la operadora: se entra con Google (ADR 0020) y muestra
// pacientes, agenda, conexiones (MCP) y memoria de SU consultorio.
// Sin dependencias ni HTML dinámico: todo el texto entra con textContent.

export const panelPage = () => `<!doctype html>
<html lang="es-MX"><head>${portalHead("Panel")}
<script src="/panel.js"></script><link rel="stylesheet" href="/panel.css"></head>
<body>
<header><div class="bar">${brandMark}
<nav id="tabs" hidden><button data-tab="pacientes" aria-current="page">Pacientes</button><button data-tab="agenda">Agenda</button><button data-tab="conexiones">Conexiones</button></nav>
<button id="logout" class="ghost" hidden>Salir</button></div></header>
<main>
<p id="status" role="status" aria-live="polite">Cargando…</p>

<section id="login" class="card login" hidden>
  <h1>Entra a tu panel</h1>
  <p class="lede">Con la cuenta de Google que vinculaste desde WhatsApp. Sin enlaces de un uso.</p>
  <button id="google" class="primary" type="button">Entrar con Google</button>
  <p class="hint">¿Primera vez? Escribe <strong>Vincular Google</strong> en el chat de WhatsApp de En Corto, abre el enlace que te llega y confirma con <strong>Sí vincular</strong>.</p>
</section>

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

<section id="conexiones" hidden>
  <div class="head"><h1>Conexiones</h1></div>
  <p class="hint">Herramientas que En Corto puede consultar. Solo lee tu calendario y agenda una cita cuando la apruebas con Sí.</p>
  <ul id="conn-list" class="list"></ul>
  <p id="conn-off" class="hint" hidden>Las conexiones no están activadas en este consultorio.</p>
  <div id="confirm" class="card confirm" hidden role="alertdialog" aria-labelledby="confirm-title" aria-describedby="confirm-text">
    <h2 id="confirm-title">¿Desconectar?</h2>
    <p id="confirm-text"></p>
    <div class="row"><button id="confirm-yes" class="danger" type="button">Sí, desconectar</button><button id="confirm-no" class="ghost" type="button">Cancelar</button></div>
  </div>

  <div class="head sub"><h2>Memoria del negocio</h2></div>
  <p class="hint">Lo que aprobaste que el asistente recuerde, como montos habituales o preferencias. Olvidar borra el hecho; queda registro de quién lo olvidó y cuándo.</p>
  <ul id="facts" class="list"></ul>
  <p id="no-facts" class="hint" hidden>Aún no hay nada guardado. Se agrega desde WhatsApp cuando apruebas un «Recuerda».</p>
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
// Lo que el servidor manda al volver de Google (#login=…); nunca un secreto.
const OUTCOMES = {
  "revisa-whatsapp": "Te escribimos por WhatsApp. Responde Sí vincular y después entra aquí con Google.",
  "sin-vincular": "Esa cuenta de Google no está vinculada. Primero escribe Vincular Google en WhatsApp.",
  "ya-vinculada": "Esa cuenta de Google ya está vinculada a otra operadora. Usa otra cuenta.",
  "sin-verificar": "Tu correo de Google no está verificado. Verifícalo en Google o usa otra cuenta.",
  "vencido": "El intento venció o volvió en otro navegador. Vuelve a intentarlo.",
  "error": "Google no completó el inicio de sesión. Vuelve a intentarlo.",
  "limite": "Demasiados intentos. Espera un minuto y vuelve a intentarlo.",
};
function expired(message) { stopPolling(); for (const id of ["pacientes","agenda","conexiones","tabs","logout"]) $(id).hidden = true; $("login").hidden = false; status(message || "Tu sesión terminó. Entra de nuevo con Google."); }
async function google() {
  $("google").disabled = true;
  try {
    const r = await post("/login/start", {});
    if (r.status === 429) { const s = Number(r.headers.get("retry-after")); status("Demasiados intentos. Espera " + (Number.isSafeInteger(s) && s > 0 ? s + " segundos" : "un minuto") + " y vuelve a intentarlo."); return; }
    if (r.status === 404) { status("Entrar con Google no está activado en este consultorio."); return; }
    if (!r.ok) throw new Error();
    const {url} = await r.json();
    if (typeof url !== "string" || !url.startsWith("https://accounts.google.com/")) throw new Error();
    status("Te llevamos a Google…");
    location.assign(url);
  } catch { status("No pudimos conectar con Google. Vuelve a intentarlo."); }
  finally { $("google").disabled = false; }
}
async function guard(response) { if (response.status === 401) { expired(); throw new Error("401"); } return response; }

const TABS = ["pacientes","agenda","conexiones"];
function show(tab) {
  for (const b of document.querySelectorAll("#tabs button")) b.toggleAttribute("aria-current", b.dataset.tab === tab);
  for (const id of TABS) $(id).hidden = tab !== id;
  if (tab !== "conexiones") stopPolling();
  if (tab === "agenda") loadAgenda().catch(() => {});
  if (tab === "conexiones") { loadConnections().catch(() => {}); loadFacts().catch(() => {}); }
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
  $("confirm-no").addEventListener("click", closeConfirm);
  $("confirm-yes").addEventListener("click", () => confirmed().catch(() => {}));
  $("day").value = today();
  $("day").addEventListener("change", () => loadAgenda().catch(() => {}));
  $("logout").addEventListener("click", async () => {
    await post("/auth/logout", {}).catch(() => {});
    expired("Sesión cerrada. Entra con Google cuando quieras volver.");
  });
  $("google").addEventListener("click", () => google().catch(() => {}));
  const outcome = /^#login=([a-z-]+)(?:&codigo=(\\d{4}))?$/.exec(location.hash);
  // Código de la vinculación pendiente: la confirmación de WhatsApp debe traer el mismo.
  const code = outcome && outcome[1] === "revisa-whatsapp" && outcome[2] ? outcome[2] : "";
  const message = (key) => code ? "Te escribimos por WhatsApp. Responde Sí vincular solo si el código del mensaje es " + code + "; después entra aquí con Google." : OUTCOMES[key];
  const tab = location.hash === "#conexiones" ? "conexiones" : "pacientes";
  history.replaceState(null, "", location.pathname);
  try {
    const me = await api("/auth/me");
    if (!me.ok) { expired(outcome && Object.hasOwn(OUTCOMES, outcome[1]) ? message(outcome[1]) : "Entra con la cuenta de Google que vinculaste."); return; }
    status(code ? message("revisa-whatsapp") : "");
    $("login").hidden = true;
    $("tabs").hidden = false; $("logout").hidden = false;
    show(tab);
    await loadPatients();
  } catch (e) { if (String(e && e.message) !== "401") status("No pudimos conectar. Recarga la página."); }
});

// ---------- Conexiones
const fmtDay = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : new Intl.DateTimeFormat("es-MX", {timeZone:"America/Mexico_City", dateStyle:"medium"}).format(d); };
const STATES = {active:["Activa","ok"], closing:["Desconectando…","wait"], invalid:["Vencida","off"], disconnected:["Desconectada","off"]};
const UNCONFIRMED = "Quita el acceso de En Corto desde la configuración de seguridad de tu cuenta de Google";
let polling = null;
let pollUntil = 0;
let pending = null;
function stopPolling() { if (polling) clearTimeout(polling); polling = null; }
async function loadConnections() {
  const r = await guard(await api("/panel/api/conexiones"));
  if (!r.ok) { status("No pudimos cargar las conexiones. Recarga la página."); return; }
  const {available, connections} = await r.json();
  $("conn-off").hidden = available;
  $("conn-list").replaceChildren(...connections.map((c) => {
    const [label, tone] = STATES[c.state] || STATES.disconnected;
    const detail = c.revokeUnconfirmed ? UNCONFIRMED + (c.account ? " (" + c.account + ")" : "") + "."
      : c.state === "disconnected" ? "Sin conectar" : (c.account || "") + (c.connectedAt ? " · desde " + fmtDay(c.connectedAt) : "");
    const action = c.state === "active" ? el("button", {className:"ghost small", type:"button", textContent:"Desconectar", onclick:() => askDisconnect(c)})
      : c.state === "closing" ? ""
      : el("button", {className:"primary small", type:"button", textContent:c.state === "invalid" ? "Volver a conectar" : "Conectar " + c.name, onclick:(e) => connect(c, e.target)});
    return el("li", {className:"item"},
      el("div", {className:"who"}, el("strong", {textContent:c.name}), el("span", {className:c.revokeUnconfirmed ? "muted wrap" : "muted", textContent:detail})),
      el("span", {className:"badge " + tone, textContent:label}), action);
  }));
  // «Desconectando…» hasta que el worker confirme; se deja de preguntar a los 2 minutos.
  stopPolling();
  if (connections.some((c) => c.state === "closing")) {
    if (Date.now() < pollUntil) polling = setTimeout(() => loadConnections().catch(() => {}), 3000);
    else status("La desconexión sigue en proceso. Vuelve a abrir esta pestaña en un momento.");
  } else if (pollUntil) {
    pollUntil = 0;
    // Google puede no confirmar la revocación: entonces el permiso sigue vivo en su cuenta.
    status(connections.some((c) => c.revokeUnconfirmed)
      ? "Desconectado aquí y borramos el token, pero Google no confirmó la revocación. " + UNCONFIRMED + "."
      : "Desconectado. Revocamos el acceso con Google y borramos el token.");
  }
}
async function connect(c, button) {
  button.disabled = true;
  try {
    const r = await guard(await post("/panel/api/conexiones/conectar", {provider: c.provider}));
    if (r.status === 409) { status("Ya hay una conexión activa."); await loadConnections(); return; }
    if (!r.ok) throw new Error();
    const {url} = await r.json();
    if (typeof url !== "string" || !url.startsWith("https://accounts.google.com/")) throw new Error();
    status("Te llevamos a Google para autorizar…");
    location.assign(url);
  } catch (e) { if (String(e && e.message) !== "401") { status("No pudimos iniciar la conexión. Intenta de nuevo."); button.disabled = false; } }
}
function askDisconnect(c) {
  pending = c;
  $("confirm-title").textContent = "¿Desconectar " + c.name + "?";
  $("confirm-text").textContent = "En Corto dejará de leer tu agenda y de crear citas. Revocamos el acceso con Google y borramos el token. Puedes volver a conectar cuando quieras.";
  $("confirm").hidden = false;
  $("confirm-no").focus();
}
function closeConfirm() { pending = null; $("confirm").hidden = true; }
async function confirmed() {
  const c = pending;
  if (!c) return;
  $("confirm-yes").disabled = true;
  try {
    const r = await guard(await post("/panel/api/conexiones/desconectar", {provider: c.provider}));
    closeConfirm();
    if (r.status === 202) { pollUntil = Date.now() + 120000; status("Desconectando " + c.name + "…"); }
    else if (r.status === 409) status("Esa conexión ya no estaba activa.");
    else status("No pudimos desconectar. Intenta de nuevo.");
    await loadConnections();
  } finally { $("confirm-yes").disabled = false; }
}

// ---------- Memoria
async function loadFacts() {
  const r = await guard(await api("/panel/api/memoria"));
  if (!r.ok) { status("No pudimos cargar la memoria. Recarga la página."); return; }
  const {facts} = await r.json();
  $("facts").replaceChildren(...facts.map((f) => {
    const forget = el("button", {className:"ghost small", type:"button", textContent:"Olvidar"});
    forget.addEventListener("click", () => {
      if (forget.dataset.armed !== "1") { forget.dataset.armed = "1"; forget.textContent = "¿Olvidar? Confirmar"; forget.classList.add("danger-ghost"); return; }
      forgetFact(f, forget).catch(() => {});
    });
    forget.addEventListener("blur", () => { forget.dataset.armed = ""; forget.textContent = "Olvidar"; forget.classList.remove("danger-ghost"); });
    return el("li", {className:"item"},
      el("div", {className:"who"}, el("strong", {textContent:f.subject}), el("span", {className:"muted wrap", textContent:f.fact + " · " + fmtDay(f.approvedAt)})),
      forget);
  }));
  $("no-facts").hidden = facts.length > 0;
}
async function forgetFact(f, button) {
  button.disabled = true;
  const r = await guard(await post("/panel/api/memoria/olvidar", {id: f.id}));
  status(r.ok ? "Olvidado: " + f.subject + "." : r.status === 404 ? "Ese dato ya no estaba guardado." : "No pudimos olvidarlo. Intenta de nuevo.");
  await loadFacts();
}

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

// Tema común del portal; el panel es más ancho y tiene barra fija con pestañas.
export const panelStyle = `${portalBase}
header{position:sticky;top:0;z-index:1;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
.bar{max-width:56rem;margin:0 auto;padding:.75rem 1rem;display:flex;align-items:center;gap:1rem}
.bar .brand{margin:0}
nav{display:flex;gap:.25rem;margin-right:auto}
nav button{background:none;border:0;color:var(--ink-2);border-radius:var(--pill);padding:0 1rem;min-height:2.5rem;font-weight:600}
nav button:hover{color:var(--ink)}
nav button[aria-current]{background:var(--card-2);color:var(--ink);box-shadow:inset 0 -2px 0 var(--accent)}
main{max-width:56rem;padding:1.5rem 1rem 4rem}
.head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem;margin-bottom:1.25rem}
.head input[type=date]{width:auto}
.actions,.row{display:flex;flex-wrap:wrap;gap:.5rem}
.card{margin-bottom:1rem}
label{display:flex;flex-direction:column;gap:.375rem;font-weight:600;font-size:.9375rem;margin-bottom:.875rem}
label.check{flex-direction:row;align-items:center;gap:.625rem;font-weight:400;color:var(--ink-2)}
textarea{margin-bottom:.75rem}
#search{margin:.25rem 0 .875rem}
.hint{color:var(--ink-2);font-size:.875rem;margin:.25rem 0 .75rem}
.error{color:var(--no);font-size:.875rem;margin:.25rem 0}
.error:empty{display:none}
.list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.5rem}
.item{display:flex;align-items:center;gap:.875rem;background:var(--card);border:1px solid var(--line);border-radius:1rem;padding:.875rem 1rem;transition:border-color .2s}
.item:hover{border-color:var(--ink-3)}
.who{display:flex;flex-direction:column;min-width:0;flex:1}
.who strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.muted{color:var(--ink-2);font-size:.875rem}
.time{font-variant-numeric:tabular-nums;font-weight:700;color:var(--accent);min-width:3.2rem}
.end{display:flex;flex-direction:column;align-items:flex-end;gap:.25rem;font-variant-numeric:tabular-nums}
.badge{font-size:.75rem;font-weight:600;border-radius:var(--pill);padding:.2rem .625rem;white-space:nowrap;border:1px solid currentColor}
.badge.ok{color:var(--ok)}.badge.off{color:var(--no)}.badge.wait{color:var(--wait)}
.table-wrap{overflow-x:auto;margin:.5rem 0}
table{width:100%;border-collapse:collapse;font-size:.9375rem}
th{text-align:left;color:var(--ink-2);font-weight:600;padding:.5rem .4rem}
td{padding:.375rem .4rem;vertical-align:top;border-top:1px solid var(--line)}
td input:not([type=checkbox]){min-height:2.5rem;padding:.4rem .6rem}
tr.invalid td input{border-color:var(--no)}
td small{display:block}
.head.sub{margin:2.5rem 0 .5rem}
.wrap{overflow-wrap:anywhere}
.confirm{margin-top:1rem;border-color:var(--no)}
button.danger{display:inline-flex;align-items:center;justify-content:center;min-height:3rem;padding:0 1.25rem;border:0;border-radius:var(--pill);background:var(--no);color:var(--accent-ink);font:600 .9375rem/1 var(--text)}
button.primary.small{min-height:2.25rem;padding:0 .875rem;font-size:.875rem}
button.danger-ghost{border-color:var(--no);color:var(--no)}
.login{max-width:30rem;margin:2rem auto}
.login h1{margin-bottom:.5rem}
.login #google{width:100%;margin:.5rem 0 1rem}
#status{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--accent);color:var(--ink);border-radius:.75rem;padding:.75rem 1rem;font-weight:500;margin:0 0 1rem}
@media (max-width:560px){.bar .brand{font-size:0;gap:0}.item{flex-wrap:wrap}.item .badge{order:3}nav button{padding:0 .75rem}}`;
