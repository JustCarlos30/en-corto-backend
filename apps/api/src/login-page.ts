import { brandMark, portalHead } from "./portal-theme.js";

// /vincular (ADR 0020): el enlace de «Vincular Google» que da el chat de la app.
// Hoy solo deja entrar con una cuenta ya vinculada: el vínculo nuevo se
// confirmaba por WhatsApp y falta hacerlo desde una sesión con código
// (docs/deuda.md).
// Igual que /conectar: el secreto viaja en el fragmento, se borra de la barra
// antes de cualquier petición y solo sale por POST del mismo origen. Con él,
// el servidor manda a Google y vuelve al dashboard (/app/#login=…).

export const linkPage = `<!doctype html>
<html lang="es-MX"><head>${portalHead("Vincular Google")}
<script src="/vincular.js"></script><link rel="stylesheet" href="/portal.css"></head>
<body><main>${brandMark}<section class="card"><h1>Vincula tu cuenta de Google</h1>
<p id="status" role="status" aria-live="polite">Preparando…</p>
<p>Si tu cuenta de Google ya está vinculada, entrarás al dashboard. Vincular una cuenta nueva todavía no está disponible: mientras, entra con tu teléfono y el código que te llega por WhatsApp.</p>
<button id="go" class="btn" hidden>Continuar con Google</button>
</section></main></body></html>`;

export const linkScript = `"use strict";
(() => {
let token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
document.addEventListener("DOMContentLoaded", () => {
  const status = document.getElementById("status");
  const go = document.getElementById("go");
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) { token = ""; status.textContent = "Enlace incompleto. Pide otro con «Vincular Google» en el chat de la app."; return; }
  go.hidden = false;
  status.textContent = "Pulsa Continuar y elige tu cuenta de Google.";
  go.addEventListener("click", async () => {
    go.disabled = true;
    try {
      const result = await fetch("/login/start", {method:"POST", credentials:"same-origin", cache:"no-store", headers:{"content-type":"application/json"}, body:JSON.stringify({token})});
      if (result.status === 429) {
        const seconds = Number(result.headers.get("retry-after"));
        status.textContent = "Demasiados intentos. Espera " + (Number.isSafeInteger(seconds) && seconds > 0 ? seconds + " segundos" : "un minuto") + " y vuelve a intentarlo.";
        go.disabled = false;
        return;
      }
      if (result.status === 410 || result.status === 400) { token = ""; go.hidden = true; status.textContent = "El enlace venció o ya se usó. Pide otro con «Vincular Google» en el chat de la app."; return; }
      if (!result.ok) throw new Error();
      token = "";
      const { url } = await result.json();
      if (typeof url !== "string" || !url.startsWith("https://accounts.google.com/")) throw new Error();
      status.textContent = "Te llevamos a Google…";
      location.assign(url);
    } catch { status.textContent = "No pudimos conectar. Vuelve a intentarlo."; go.disabled = false; }
  });
});
})();`;
