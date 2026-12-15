import { brandMark, portalHead } from "./portal-theme.js";

// Página de una tarjeta para un regreso de Google que no corresponde a
// ninguna conexión en curso (ADR 0015, D8).
const shell = (title: string, body: string) => `<!doctype html>
<html lang="es-MX"><head>${portalHead(title)}
<link rel="stylesheet" href="/portal.css"></head>
<body><main>${brandMark}<section class="card"><h1>${title}</h1>${body}</section></main></body></html>`;

export const connectResult = () =>
  shell(
    "No se conectó",
    '<p>La autorización venció, ya se usó o no corresponde a esta conexión. Vuelve a intentarlo desde <strong>Conexiones</strong>, en la app o en el dashboard.</p><a class="btn" href="/app/">Ir a En Corto</a>',
  );
