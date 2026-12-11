// Tema común del portal (/alta, /vincular, /conectar, /panel): los mismos tokens
// que la landing (oscura, un solo acento lima), sin fuentes ni recursos externos
// para respetar la CSP estricta (nada de @import ni url()).

/** Marca de la landing: burbuja lima con flecha, texto «en corto». */
export const brandMark = `<p class="brand"><svg aria-hidden="true" viewBox="0 0 32 32"><path d="M9 4h14a7 7 0 0 1 7 7v7a7 7 0 0 1-7 7h-7.2L9.6 29.6c-.7.5-1.6 0-1.6-.8V25A7 7 0 0 1 2 18v-7a7 7 0 0 1 7-7Z" fill="currentColor"/><path d="M10 14.5h11.5M17 10l4.5 4.5L17 19" fill="none" stroke="#0b0b0c" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>en corto</p>`;

/** Metas comunes del <head>: tema oscuro y sin referrer. */
export const portalHead = (title: string) =>
  `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#0b0b0c">
<title>${title} · En Corto</title>`;

export const portalBase = `:root{--bg:#0b0b0c;--bg-2:#131315;--card:#1a1a1d;--card-2:#222226;--ink:#f4f4f0;--ink-2:#9c9c96;--ink-3:#85857f;--line:#26262a;--accent:#c8f135;--accent-hover:#d8ff52;--accent-ink:#0a0a0a;--ok:#25d366;--no:#ff6b5b;--wait:#ffd279;--pill:62.4375rem;--display:"Bricolage Grotesque","Helvetica Neue",Arial,sans-serif;--text:"Geist Sans","Geist",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color-scheme:dark}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:400 1.0625rem/1.55 var(--text);-webkit-font-smoothing:antialiased}
::selection{background:var(--accent);color:var(--accent-ink)}
a{color:inherit;text-underline-offset:.2em}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
main{max-width:30rem;margin:0 auto;padding:1.5rem 1rem 3rem}
.brand{display:flex;align-items:center;gap:.625rem;margin:0 0 1.25rem;font:700 1.1875rem/1 var(--display);letter-spacing:-.02em}
.brand svg{width:1.75rem;height:1.75rem;color:var(--accent)}
.card{background:var(--card);border:1px solid var(--line);border-radius:1.25rem;padding:1.5rem 1.25rem}
h1{font:700 1.75rem/1.1 var(--display);letter-spacing:-.03em;margin:0;text-wrap:balance}
h2{font:700 1.25rem/1.2 var(--display);letter-spacing:-.02em;margin:0 0 .75rem}
h1:focus{outline:none}
.lede,.card p{color:var(--ink-2)}
.lede{margin:.5rem 0 1.25rem}
strong{color:var(--ink);font-weight:600}
button{font:inherit;cursor:pointer}
.btn,button.primary{display:inline-flex;align-items:center;justify-content:center;gap:.5rem;min-height:3.25rem;padding:0 1.625rem;border:0;border-radius:var(--pill);background:var(--accent);color:var(--accent-ink);font:600 1rem/1 var(--text);text-decoration:none;transition:background-color .2s}
.btn:hover,button.primary:hover{background:var(--accent-hover)}
button.ghost,.btn.ghost{display:inline-flex;align-items:center;justify-content:center;min-height:3rem;padding:0 1.25rem;border:1px solid var(--line);border-radius:var(--pill);background:transparent;color:var(--ink);font:600 .9375rem/1 var(--text);text-decoration:none;transition:border-color .2s,background-color .2s}
button.ghost:hover,.btn.ghost:hover{border-color:var(--ink-3);background:var(--card-2)}
button.small{min-height:2.25rem;padding:0 .875rem;font-size:.875rem}
button:disabled,.btn:disabled{opacity:.6;cursor:wait}
input:not([type=checkbox]),textarea{width:100%;min-height:3rem;padding:.625rem .875rem;font:inherit;font-size:1rem;color:var(--ink);background:var(--card-2);border:1px solid var(--line);border-radius:.75rem;transition:border-color .2s}
textarea{resize:vertical}
input::placeholder,textarea::placeholder{color:var(--ink-3)}
input:hover,textarea:hover{border-color:var(--ink-3)}
input:focus-visible,textarea:focus-visible{border-color:var(--accent)}
input[type=checkbox]{width:1.25rem;height:1.25rem;accent-color:var(--accent)}
input[type=date]{color-scheme:dark}
[role=status]{color:var(--ink-2)}
[role=status]:empty{display:none}
[hidden]{display:none!important}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}`;

/** /portal.css: páginas de una tarjeta (/vincular, /conectar). */
export const portalCardStyle = `${portalBase}
.card h1{margin-bottom:.75rem}
.card p{margin:.75rem 0}
#go{width:100%;margin-top:1rem}`;
