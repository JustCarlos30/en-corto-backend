import { signupPage, signupScript, signupStyle } from "../../signup-page.js";
import type { Route } from "../types.js";

const ASSETS = ["/alta", "/alta.js", "/alta.css"];

// GET /alta(.js|.css): página de alta estática con CSP estricta y sin referrer.
export function signupPageRoute(): Route {
  return async (req, res, path) => {
    if (req.method !== "GET" || !ASSETS.includes(path)) return false;
    const html = path === "/alta";
    const script = path.endsWith(".js");
    res.writeHead(200, {
      "content-type": html
        ? "text/html; charset=utf-8"
        : script
          ? "text/javascript; charset=utf-8"
          : "text/css; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    });
    res.end(html ? signupPage : script ? signupScript : signupStyle);
    return true;
  };
}
