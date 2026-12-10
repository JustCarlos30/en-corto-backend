export const accessPage = (
  chatPhone?: string,
  panel = false,
) => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Acceso a tu empresa · Ya Cayó</title>
<script src="/acceso.js"></script><link rel="stylesheet" href="/acceso.css"></head>
<body><main><h1>Acceso a tu empresa</h1>
<p id="status" role="status" aria-live="polite">Comprobando sesión…</p>
<button id="enter" hidden>Entrar</button>
<section id="business" hidden>
${panel ? '<a class="cta" href="/panel">Abrir mi panel de pacientes y agenda</a>' : ""}
${chatPhone && /^\+[1-9]\d{1,14}$/.test(chatPhone) ? `<p>Continúa en la conversación para operar tu empresa.</p><a href="https://wa.me/${chatPhone.slice(1)}" rel="noreferrer">Volver al chat de WhatsApp del negocio</a>` : "<p>Cierra esta página y vuelve a la conversación</p>"}
<p>En WhatsApp, escribe <strong>Ayuda</strong> para ver qué puedes pedir.</p>
<button id="logout">Cerrar sesión</button></section></main></body></html>`;

// Capture and erase the fragment before any request or DOM initialization.
export const accessScript = `"use strict";
(() => {
let token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
document.addEventListener("DOMContentLoaded", () => {
  const status = document.getElementById("status");
  const enter = document.getElementById("enter");
  const business = document.getElementById("business");
  const logout = document.getElementById("logout");
  const request = (path, options = {}) => fetch(path, {credentials:"same-origin", cache:"no-store", ...options});
  function showSuccess() {
    token = "";
    enter.hidden = true;
    business.hidden = false;
    status.textContent = "Ya puedes volver al chat de WhatsApp";
  }
  async function showBusiness() {
    const me = await request("/auth/me");
    if (!me.ok) { business.hidden = true; enter.hidden = !token; status.textContent = token ? "Pulsa Entrar para usar tu enlace de acceso." : "Envía Entrar por WhatsApp para recibir un enlace de acceso."; return; }
    showSuccess();
  }
  enter.addEventListener("click", async () => {
    enter.disabled = true;
    try {
      const result = await request("/auth/exchange", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({token})});
      if (result.status === 429) {
        const seconds = Number(result.headers.get("retry-after"));
        status.textContent = Number.isSafeInteger(seconds) && seconds > 0
          ? "Demasiados intentos. Espera " + seconds + " segundos y pulsa Entrar para volver a intentarlo."
          : "Demasiados intentos. Espera un minuto y pulsa Entrar para volver a intentarlo.";
        return;
      }
      if (result.status === 503) { status.textContent = "El acceso no está disponible. Espera un momento y pulsa Entrar para volver a intentarlo."; return; }
      token = "";
      if (!result.ok) { enter.hidden = true; status.textContent = "El enlace ya no es válido. Envía Entrar por WhatsApp para solicitar otro."; return; }
      showSuccess();
    } catch { status.textContent = "No pudimos conectar. Vuelve a intentarlo."; }
    finally { enter.disabled = false; }
  });
  logout.addEventListener("click", async () => {
    logout.disabled = true;
    try {
      const result = await request("/auth/logout", {method:"POST"});
      if (!result.ok) throw new Error();
      business.hidden = true;
      status.textContent = "Sesión cerrada. Envía Entrar por WhatsApp cuando quieras volver.";
    } catch { status.textContent = "No pudimos cerrar la sesión. Vuelve a intentarlo."; }
    finally { logout.disabled = false; }
  });
   showBusiness().catch(() => { enter.hidden = !token; status.textContent = "No pudimos comprobar la sesión. Recarga la página o pulsa Entrar si tienes un enlace."; });
});
})();`;

export const accessStyle =
  ":root{font-family:system-ui,sans-serif;color:#183c32;background:#f4f8f5;color-scheme:light}*{box-sizing:border-box}body{margin:0}main{max-width:36rem;margin:0 auto;padding:3rem 1.25rem}h1{font-size:1.9rem;line-height:1.2}p{line-height:1.6}button{font:inherit;font-weight:600;min-height:48px;padding:.75rem 1rem;border:0;border-radius:8px;background:#185c45;color:white;cursor:pointer}button:hover{background:#104533}button:focus-visible,a:focus-visible{outline:3px solid #975215;outline-offset:4px}button:disabled{opacity:.6;cursor:wait}section{margin-top:2rem}a{display:block;width:fit-content;padding:.75rem 0;margin-bottom:1.5rem;color:#185c45;text-underline-offset:.2em;overflow-wrap:anywhere}a:hover{color:#104533}a.cta{display:inline-block;background:#185c45;color:#fff;text-decoration:none;font-weight:600;padding:.85rem 1.2rem;border-radius:8px}a.cta:hover{background:#104533;color:#fff}::selection{background:#c2e5d2;color:#183c32}[hidden]{display:none}";
