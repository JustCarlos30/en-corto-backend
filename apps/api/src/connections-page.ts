import { brandMark, portalHead } from "./portal-theme.js";

// Página de conexión (ADR 0015). Igual que /vincular: el secreto viaja en el
// fragmento, se borra de la barra antes de cualquier petición y solo se
// envía por POST del mismo origen, con la sesión de la operadora.
const shell = (title: string, body: string, script = false) => `<!doctype html>
<html lang="es-MX"><head>${portalHead(title)}
${script ? '<script src="/conectar.js"></script>' : ""}<link rel="stylesheet" href="/portal.css"></head>
<body><main>${brandMark}<section class="card"><h1>${title}</h1>${body}</section></main></body></html>`;

export const connectPage = shell(
  "Conectar una herramienta",
  `<p id="status" role="status" aria-live="polite">Preparando la conexión…</p>
<p>En Corto solo pedirá permiso de <strong>lectura</strong>. Puedes quitarlo cuando quieras en <strong>Conexiones</strong>, en la app o en el dashboard.</p>
<button id="go" class="btn" hidden>Continuar con Google</button>`,
  true,
);

export const connectScript = `"use strict";
(() => {
let token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
document.addEventListener("DOMContentLoaded", () => {
  const status = document.getElementById("status");
  const go = document.getElementById("go");
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) { status.textContent = "Enlace incompleto. Pide otro desde Conexiones en la app de En Corto."; return; }
  go.hidden = false;
  status.textContent = "Pulsa Continuar para autorizar el acceso a tu calendario.";
  go.addEventListener("click", async () => {
    go.disabled = true;
    try {
      const result = await fetch("/oauth/start", {method:"POST", credentials:"same-origin", cache:"no-store", headers:{"content-type":"application/json"}, body:JSON.stringify({token})});
      token = "";
      if (result.status === 401) { go.hidden = true; status.textContent = "Primero entra a En Corto en este navegador (" + location.origin + "/app/). Luego pide de nuevo Conectar calendario."; return; }
      if (!result.ok) { go.hidden = true; status.textContent = "El enlace ya no es válido. Pide otro desde Conexiones en la app de En Corto."; return; }
      const { url } = await result.json();
      if (typeof url !== "string" || !url.startsWith("https://accounts.google.com/")) throw new Error();
      location.assign(url);
    } catch { status.textContent = "No pudimos iniciar la conexión. Vuelve a intentarlo."; go.disabled = false; }
  });
});
})();`;

export const connectResult = (result: "connected" | "rejected" | "failed") =>
  result === "connected"
    ? shell(
        "Conexión lista",
        '<p>Conectamos tu calendario. En Corto lo lee y solo agenda citas que apruebes con Sí. Puedes verla o quitarla en <strong>Conexiones</strong>, en la app o en el dashboard.</p><a class="btn" href="/app/">Ir a En Corto</a>',
      )
    : shell(
        "No se conectó",
        `<p>${result === "failed" ? "Google no completó la autorización." : "El enlace venció, ya se usó o se abrió en otro navegador."} Vuelve a intentarlo desde <strong>Conexiones</strong>, en la app o en el dashboard.</p><a class="btn" href="/app/">Ir a En Corto</a>`,
      );
