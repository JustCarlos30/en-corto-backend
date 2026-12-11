import { brandMark, portalBase, portalHead } from "./portal-theme.js";

export const accessPage = (
  chatPhone?: string,
  panel = false,
) => `<!doctype html>
<html lang="es-MX"><head>${portalHead("Acceso a tu empresa")}
<script src="/acceso.js"></script><link rel="stylesheet" href="/acceso.css"></head>
<body><main>${brandMark}
<section class="card"><h1>Acceso a tu empresa</h1>
<p id="status" role="status" aria-live="polite">Comprobando sesión…</p>
<button id="enter" class="btn" hidden>Entrar</button>
<section id="business" hidden>
${panel ? '<a class="btn" href="/panel">Abrir mi panel de pacientes y agenda</a>' : ""}
${chatPhone && /^\+[1-9]\d{1,14}$/.test(chatPhone) ? `<p>Continúa en la conversación para operar tu empresa.</p><a class="btn${panel ? " ghost" : ""}" href="https://wa.me/${chatPhone.slice(1)}" rel="noreferrer">Volver al chat de WhatsApp</a>` : "<p>Cierra esta página y vuelve a la conversación de WhatsApp.</p>"}
<p>En WhatsApp, escribe <strong>Ayuda</strong> para ver qué puedes pedir.</p>
<button id="logout" class="ghost small">Cerrar sesión</button></section></section></main></body></html>`;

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

// /acceso.css también lo usa /conectar: tema común del portal más su layout.
export const accessStyle = `${portalBase}
.card h1{margin-bottom:.75rem}
.card p{margin:.75rem 0}
#business{display:flex;flex-direction:column;align-items:stretch;gap:.75rem;margin-top:1.25rem}
#business p{margin:0}
#business .btn{width:100%}
#enter,#go{width:100%;margin-top:1rem}
#logout{align-self:flex-start;margin-top:.5rem}`;
