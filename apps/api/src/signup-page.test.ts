import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signupPageRoute } from "./http/routes/signup-page.js";
import { signupPage, signupScript, signupStyle } from "./signup-page.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

async function serve() {
  const route = signupPageRoute();
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    if (!(await route(req, res, path))) {
      res.writeHead(404);
      res.end();
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return (path: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${port}${path}`, init);
}

// Ejecuta el script con un DOM mínimo para comprobar el fragmento.
function runScript(hash: string) {
  const elements = new Map<string, Record<string, unknown>>();
  const element = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = {
        hidden: true,
        addEventListener: () => {},
        querySelector: () => ({ focus: () => {} }),
      };
      elements.set(id, el);
    }
    return el;
  };
  let ready = () => {};
  const replaceState = vi.fn();
  runInNewContext(signupScript, {
    location: { hash, pathname: "/alta" },
    history: { replaceState },
    URLSearchParams,
    document: {
      getElementById: element,
      addEventListener: (_: string, fn: () => void) => {
        ready = fn;
      },
    },
  });
  ready();
  return { replaceState, element };
}

describe("página de alta (ADR 0017)", () => {
  it("sirve HTML, JS y CSS con CSP estricta", async () => {
    const request = await serve();
    for (const [path, type, body] of [
      ["/alta", "text/html", signupPage],
      ["/alta.js", "text/javascript", signupScript],
      ["/alta.css", "text/css", signupStyle],
    ] as const) {
      const res = await request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain(type);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const csp = res.headers.get("content-security-policy") ?? "";
      for (const directive of [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "connect-src 'self'",
        "form-action 'none'",
      ])
        expect(csp).toContain(directive);
      expect(await res.text()).toBe(body);
    }
  });

  it("no atiende otros métodos ni rutas", async () => {
    const request = await serve();
    expect((await request("/alta", { method: "POST" })).status).toBe(404);
    expect((await request("/alta/cuenta")).status).toBe(404);
    expect((await request("/alta.json")).status).toBe(404);
  });

  it("el HTML no tiene scripts ni estilos en línea", () => {
    const scripts = signupPage.match(/<script\b[^>]*>/gi) ?? [];
    expect(scripts).toEqual(['<script src="/alta.js">']);
    // Un <script> con contenido (en línea), en cualquier combinación de mayúsculas.
    expect(signupPage).not.toMatch(/<script\b[^>]*>\s*[^\s<]/i);
    expect(signupPage).not.toMatch(/<style\b/i);
    expect(signupPage).not.toMatch(/\sstyle=/i);
    expect(signupPage).not.toMatch(/\son[a-z]+=/i);
    expect(signupPage).not.toMatch(/javascript:/i);
    expect(signupPage).toContain('<link rel="stylesheet" href="/alta.css">');
    expect(signupPage).not.toMatch(/https?:\/\/(?!wa\.me\/)/);
    expect(signupStyle).not.toMatch(/@import|url\(/);
  });

  it("borra el fragmento y muestra el formulario con un token válido", () => {
    const token = Buffer.alloc(32, 7).toString("base64url");
    const { replaceState, element } = runScript(`#t=${token}`);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/alta");
    expect(element("form-view").hidden).toBe(false);
    expect(element("invalid-view").hidden).toBe(true);
  });

  it("muestra el aviso de enlace inválido sin token o con uno malformado", () => {
    for (const hash of ["", "#t=corto", "#x=abc"]) {
      const { replaceState, element } = runScript(hash);
      expect(replaceState).toHaveBeenCalledWith(null, "", "/alta");
      expect(element("invalid-view").hidden).toBe(false);
      expect(element("form-view").hidden).toBe(true);
    }
    expect(signupPage).toContain(
      "Este enlace no es válido o ya se usó. Escríbele de nuevo al bot por WhatsApp.",
    );
  });
});
