import { appScript } from "./app.ts"
import { libScript } from "./lib.ts"
import { consoleStyle } from "./style.ts"

/** The page's script: the pure logic first, then the DOM code that uses it. */
export const consoleScript = libScript + "\n" + appScript

/**
 * Hashes for a strict CSP. They cover the exact text between the tags below. A test recomputes them, so editing
 * the script or style without updating these fails the suite instead of silently blocking the page in production.
 */
export const consoleScriptSha256 = "/ntkfYfrNhbKe+Z1k+bwr6HBC9ZXiAO/+/PNTm4JQnA="
export const consoleStyleSha256 = "wtoU1ldTKamNhD9LCgVxfkv2nu5RFIngVB5jM/BBoFo="

/** Content-Security-Policy header value for the page. No inline attributes, no eval, no third-party origins. */
export const consoleCsp =
  "default-src 'none'; script-src 'sha256-" + consoleScriptSha256 + "'; style-src 'sha256-" + consoleStyleSha256 +
  "'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'"

/** The whole console: one HTML document, no build step, no network fetch of anything but the API it is served beside. */
export const consoleHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>cf-ci</title>
<style>${consoleStyle}</style>
</head>
<body>
<header class="top">
<a class="brand" href="#/runs">cf-ci</a>
<nav aria-label="Main"><a href="#/runs" data-view="runs">Runs</a><a href="#/dispatch" data-view="dispatch">Run</a><a href="#/schedules" data-view="schedules">Schedules</a><a href="#/caches" data-view="caches">Caches</a><a href="#/stats" data-view="stats">Stats</a><a href="#/audit" data-view="audit">Audit</a></nav>
<button id="signout" type="button" hidden>Sign out</button>
</header>
<main id="main" tabindex="-1"></main>
<p id="notice" role="status" class="muted"></p>
<script type="module">${consoleScript}</script>
</body>
</html>
`
