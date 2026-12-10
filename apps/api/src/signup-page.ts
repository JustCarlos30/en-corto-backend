// Página de alta de En Corto (ADR 0017): tres recursos estáticos con CSP estricta,
// sin scripts ni estilos en línea. El token de un solo uso llega en el fragmento.
const field = (
  id: string,
  label: string,
  input: string,
  hint?: string,
) => `<div class="field">
<label for="${id}">${label}</label>${hint ? `\n<p class="hint" id="${id}-hint">${hint}</p>` : ""}
${input}
<p class="err" id="${id}-err" hidden></p>
</div>`;

const describedBy = (id: string, hint = false) =>
  `aria-describedby="${hint ? `${id}-hint ` : ""}${id}-err"`;

export const signupPage = `<!doctype html>
<html lang="es-MX"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#0b0b0c">
<title>Crea tu consultorio · En Corto</title>
<script src="/alta.js"></script><link rel="stylesheet" href="/alta.css"></head>
<body><main>
<p class="brand"><svg aria-hidden="true" viewBox="0 0 32 32"><path d="M9 4h14a7 7 0 0 1 7 7v7a7 7 0 0 1-7 7h-7.2L9.6 29.6c-.7.5-1.6 0-1.6-.8V25A7 7 0 0 1 2 18v-7a7 7 0 0 1 7-7Z" fill="currentColor"/><path d="M10 14.5h11.5M17 10l4.5 4.5L17 19" fill="none" stroke="#0b0b0c" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>en corto</p>
<ol class="steps" aria-label="Pasos para empezar">
<li class="done"><span>1</span> Hablaste con el bot</li>
<li aria-current="step"><span>2</span> Tu consultorio</li>
<li><span>3</span> Cobra por WhatsApp</li>
</ol>
<section class="card" id="form-view" hidden>
<h1>Tu consultorio en un minuto</h1>
<p class="lede">Cobra tus consultas por CoDi y confirma tu agenda cuando pagan.</p>
<form id="signup" novalidate>
${field("nombre", "Tu nombre", `<input id="nombre" name="nombre" autocomplete="name" required minlength="2" maxlength="60" ${describedBy("nombre")}>`)}
${field("consultorio", "Nombre del consultorio", `<input id="consultorio" name="consultorio" autocomplete="organization" required minlength="2" maxlength="60" ${describedBy("consultorio")}>`)}
${field("especialidad", 'Especialidad <span class="opt">(opcional)</span>', `<input id="especialidad" name="especialidad" maxlength="40" placeholder="Nutrición, Psicología…" ${describedBy("especialidad")}>`)}
<div class="pair">
${field("precio", "Precio de consulta", `<div class="money"><span aria-hidden="true">$</span><input id="precio" name="precio" inputmode="decimal" autocomplete="off" required placeholder="800" ${describedBy("precio")}><span aria-hidden="true">MXN</span></div>`)}
${field("anticipo", 'Anticipo <span class="opt">(opcional)</span>', `<div class="money"><span aria-hidden="true">$</span><input id="anticipo" name="anticipo" inputmode="decimal" autocomplete="off" placeholder="200" ${describedBy("anticipo", true)}><span aria-hidden="true">MXN</span></div>`, "Se cobra por CoDi al agendar; la cita se confirma cuando cae.")}
</div>
${field("clabe", "CLABE para recibir tus cobros", `<input id="clabe" name="clabe" inputmode="numeric" autocomplete="off" required maxlength="22" spellcheck="false" placeholder="18 dígitos" ${describedBy("clabe")}>`)}
${field("titular", "Titular de la cuenta", `<input id="titular" name="titular" autocomplete="off" required minlength="2" maxlength="80" ${describedBy("titular")}>`)}
<div class="field check">
<input type="checkbox" id="acepto" name="acepto" required ${describedBy("acepto")}>
<label for="acepto">Acepto el aviso de privacidad y que mis pacientes reciban cobros por CoDi a mi nombre.</label>
<p class="err" id="acepto-err" hidden></p>
</div>
<p class="alert" id="form-status" role="alert" aria-live="assertive"></p>
<button class="btn" id="submit" type="submit">Crear mi consultorio</button>
</form>
</section>
<section class="card state" id="invalid-view" hidden>
<h1>Este enlace ya no sirve</h1>
<p>Este enlace no es válido o ya se usó. Escríbele de nuevo al bot por WhatsApp.</p>
</section>
<section class="card state" id="done-view" hidden>
<h1 id="done-title">¡Listo!</h1>
<p id="done-text"></p>
<p>Tu CLABE quedó registrada; Banxico la activa en hasta 5 días hábiles. Mientras, tus cobros de prueba funcionan igual.</p>
<a class="btn" id="back" href="https://wa.me/" rel="noreferrer">Volver a WhatsApp</a>
</section>
<noscript><p class="card">Activa JavaScript para crear tu consultorio.</p></noscript>
</main></body></html>`;

// Lee el token del fragmento y lo borra del historial antes de cualquier otra cosa.
export const signupScript = `"use strict";
(() => {
const raw = new URLSearchParams(location.hash.slice(1)).get("t") || "";
history.replaceState(null, "", location.pathname);
let token = /^[A-Za-z0-9_-]{43}$/.test(raw) ? raw : "";
const GENERIC = "Algo falló, intenta de nuevo en un momento.";
function clabeOk(value) {
  if (!/^\\d{18}$/.test(value)) return false;
  const weights = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (Number(value[i]) * weights[i % 3]) % 10;
  return (10 - (sum % 10)) % 10 === Number(value[17]);
}
function pesos(value) {
  const clean = value.replace(/[\\s$,]/g, "");
  if (!/^\\d+(\\.\\d{1,2})?$/.test(clean)) return NaN;
  return Number(clean);
}
document.addEventListener("DOMContentLoaded", () => {
  const $ = (id) => document.getElementById(id);
  const views = { form: $("form-view"), invalid: $("invalid-view"), done: $("done-view") };
  function show(name) {
    for (const key in views) views[key].hidden = key !== name;
    if (name !== "form") { token = ""; const heading = views[name].querySelector("h1"); heading.tabIndex = -1; heading.focus(); }
  }
  if (!token) { show("invalid"); return; }
  show("form");
  const form = $("signup");
  const submit = $("submit");
  const status = $("form-status");
  function setError(id, message) {
    const input = $(id);
    const err = $(id + "-err");
    err.textContent = message || "";
    err.hidden = !message;
    if (message) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }
  function text(id, min, max, message) {
    const value = $(id).value.trim().replace(/\\s+/g, " ");
    setError(id, value.length < min || value.length > max ? message : "");
    return value;
  }
  function validate() {
    const data = {
      nombre: text("nombre", 2, 60, "Escribe tu nombre (2 a 60 letras)."),
      consultorio: text("consultorio", 2, 60, "Escribe el nombre de tu consultorio (2 a 60 letras)."),
      especialidad: text("especialidad", 0, 40, "Máximo 40 letras."),
      titular: text("titular", 2, 80, "Escribe el nombre del titular (2 a 80 letras)."),
    };
    const precio = pesos($("precio").value);
    const precioOk = precio >= 1 && precio <= 100000;
    setError("precio", precioOk ? "" : "Pon un precio entre $1 y $100,000 (hasta 2 decimales).");
    const anticipoRaw = $("anticipo").value.trim();
    const anticipo = anticipoRaw ? pesos(anticipoRaw) : 0;
    const anticipoOk = anticipo >= 0 && (!precioOk || anticipo <= precio);
    setError("anticipo", anticipoOk ? "" : "El anticipo va de $0 hasta el precio de la consulta.");
    const clabe = $("clabe").value.replace(/[\\s-]/g, "");
    setError("clabe", clabeOk(clabe) ? "" : /^\\d{18}$/.test(clabe) ? "Revisa tu CLABE" : "Revisa tu CLABE: son 18 dígitos.");
    setError("acepto", $("acepto").checked ? "" : "Necesitamos tu aceptación para crear la cuenta.");
    const first = form.querySelector("[aria-invalid=true]");
    if (first) { first.focus(); return null; }
    return { ...data, precio, anticipo, clabe };
  }
  form.addEventListener("input", (event) => {
    const id = event.target.id;
    if (event.target.getAttribute("aria-invalid") === "true") setError(id, "");
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    status.textContent = "";
    const data = validate();
    if (!data) { status.textContent = "Revisa los campos marcados."; return; }
    submit.disabled = true;
    submit.textContent = "Creando tu cuenta…";
    try {
      const result = await fetch("/alta/cuenta", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ token, nombre: data.nombre, consultorio: data.consultorio, especialidad: data.especialidad, precio: data.precio, anticipo: data.anticipo, clabe: data.clabe, titular: data.titular }),
      });
      if (result.status === 201) {
        const body = await result.json().catch(() => ({}));
        const digits = String(body.bot || "").replace(/\\D/g, "");
        $("done-title").textContent = "¡Listo, " + data.nombre + "!";
        $("done-text").textContent = "Tu consultorio " + data.consultorio + " ya está creado.";
        const back = $("back");
        if (digits) back.href = "https://wa.me/" + digits + "?text=Hola";
        else back.hidden = true;
        show("done");
        return;
      }
      if (result.status === 410) { show("invalid"); return; }
      if (result.status === 400) {
        const body = await result.json().catch(() => ({}));
        status.textContent = typeof body.error === "string" && body.error ? body.error : GENERIC;
        return;
      }
      status.textContent = GENERIC;
    } catch { status.textContent = GENERIC; }
    finally { submit.disabled = false; submit.textContent = "Crear mi consultorio"; }
  });
});
})();`;

// Mismos tokens que la landing (oscura, un solo acento lima), sin fuentes externas.
export const signupStyle = `:root{--bg:#0b0b0c;--card:#1a1a1d;--card-2:#222226;--ink:#f4f4f0;--ink-2:#9c9c96;--ink-3:#85857f;--line:#26262a;--accent:#c8f135;--accent-hover:#d8ff52;--accent-ink:#0a0a0a;--no:#ff6b5b;--pill:62.4375rem;--display:"Helvetica Neue",Arial,sans-serif;--text:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color-scheme:dark}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:400 1.0625rem/1.55 var(--text);-webkit-font-smoothing:antialiased}
::selection{background:var(--accent);color:var(--accent-ink)}
main{max-width:30rem;margin:0 auto;padding:1.5rem 1rem 3rem}
.brand{display:flex;align-items:center;gap:.625rem;margin:0 0 1.25rem;font:700 1.1875rem/1 var(--display);letter-spacing:-.02em}
.brand svg{width:1.75rem;height:1.75rem;color:var(--accent)}
.steps{list-style:none;display:flex;gap:.375rem;margin:0 0 1rem;padding:0;font-size:.8125rem;color:var(--ink-3)}
.steps li{flex:1;display:flex;flex-direction:column;gap:.375rem;padding-top:.5rem;border-top:3px solid var(--line);line-height:1.25}
.steps span{font-weight:700}
.steps .done{border-color:var(--ink-3);color:var(--ink-2)}
.steps [aria-current]{border-color:var(--accent);color:var(--ink);font-weight:600}
.steps [aria-current] span{color:var(--accent)}
.card{background:var(--card);border:1px solid var(--line);border-radius:1.25rem;padding:1.5rem 1.25rem}
h1{font:700 1.75rem/1.1 var(--display);letter-spacing:-.03em;margin:0;text-wrap:balance}
h1:focus{outline:none}
.lede{color:var(--ink-2);margin:.5rem 0 1.25rem}
.state p{color:var(--ink-2);margin:.75rem 0 0}
.state .btn{margin-top:1.5rem;width:100%}
form{display:flex;flex-direction:column;gap:1rem}
.field{display:flex;flex-direction:column;gap:.375rem}
.pair{display:grid;gap:1rem}
@media (min-width:26rem){.pair{grid-template-columns:1fr 1fr;align-items:start}}
label{font-weight:600;font-size:.9375rem}
.opt{font-weight:400;color:var(--ink-3)}
.hint{margin:0;font-size:.8125rem;line-height:1.4;color:var(--ink-2);order:3}
input:not([type=checkbox]){width:100%;min-height:3rem;padding:.625rem .875rem;font:inherit;font-size:1rem;color:var(--ink);background:var(--card-2);border:1px solid var(--line);border-radius:.75rem;transition:border-color .2s}
input::placeholder{color:var(--ink-3)}
input:hover{border-color:var(--ink-3)}
input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
input:focus-visible{border-color:var(--accent)}
input[aria-invalid=true]{border-color:var(--no)}
.money{display:flex;align-items:center;gap:.5rem;background:var(--card-2);border:1px solid var(--line);border-radius:.75rem;padding:0 .875rem;color:var(--ink-3)}
.money:has(input:focus-visible){outline:2px solid var(--accent);outline-offset:3px;border-color:var(--accent)}
.money:has(input[aria-invalid=true]){border-color:var(--no)}
.money input:not([type=checkbox]){border:0;background:none;padding:.625rem 0;min-width:0}
.money input:focus-visible{outline:none}
.err{margin:0;font-size:.875rem;color:var(--no);order:4}
.check{flex-direction:row;flex-wrap:wrap;align-items:flex-start;gap:.75rem}
.check input{flex:none;width:1.375rem;height:1.375rem;margin:.125rem 0 0;accent-color:var(--accent)}
.check label{flex:1;font-weight:400;font-size:.9375rem;color:var(--ink-2)}
.check .err{flex-basis:100%}
.alert{margin:0;color:var(--no);font-weight:600}
.alert:empty{display:none}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:3.25rem;padding:0 1.625rem;border:0;border-radius:var(--pill);background:var(--accent);color:var(--accent-ink);font:600 1rem/1 var(--text);text-decoration:none;cursor:pointer;transition:background-color .2s}
.btn:hover{background:var(--accent-hover)}
.btn:disabled{opacity:.6;cursor:wait}
#back{min-height:3.75rem;font-size:1.0625rem}
noscript p{color:var(--ink-2)}
[hidden]{display:none!important}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}`;
