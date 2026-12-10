import {
  accessPage,
  accessScript,
  accessStyle,
} from "../../business-access-page.js";
import type { BusinessApiAccess } from "../../business-access.js";
import type { Route } from "../types.js";

const ASSETS = ["/acceso", "/acceso.js", "/acceso.css"];

// GET /acceso(.js|.css): página estática con CSP estricta y sin referrer.
export function accessPageRoute(
  business: BusinessApiAccess,
  panel = false,
): Route {
  return async (req, res, path) => {
    if (req.method !== "GET" || !ASSETS.includes(path)) return false;
    const html = path === "/acceso";
    res.writeHead(200, {
      "content-type": html
        ? "text/html; charset=utf-8"
        : path.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : "text/css; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    });
    res.end(
      html
        ? accessPage(business.chatPhone, panel)
        : path.endsWith(".js")
          ? accessScript
          : accessStyle,
    );
    return true;
  };
}
