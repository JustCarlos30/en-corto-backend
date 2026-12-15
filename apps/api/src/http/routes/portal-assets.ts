import { portalCardStyle } from "../../portal-theme.js";
import type { Route } from "../types.js";

// GET /portal.css: estilo de las páginas de una tarjeta (regreso de /oauth/callback).
export function portalAssetsRoute(): Route {
  return async (req, res, path) => {
    if (req.method !== "GET" || path !== "/portal.css") return false;
    res.writeHead(200, {
      "content-type": "text/css; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    });
    res.end(portalCardStyle);
    return true;
  };
}
