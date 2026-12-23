/**
 * Zero-dependency bundler for canvasxpress-dashboards.
 *
 * The source is authored as small ES modules under `src/`. This script inlines
 * them (in dependency order) into two distributable artifacts:
 *
 *   dist/canvasxpress-dashboards.esm.js  — ESM, named exports
 *   dist/canvasxpress-dashboards.umd.js  — UMD, global `CanvasXpressDashboards`
 *
 * It intentionally avoids a bundler toolchain: the module graph is small and
 * flat (no circular deps, only named exports), so inlining is a line transform.
 *
 * Run: `node scripts/build.mjs`
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

var here = dirname(fileURLToPath(import.meta.url));
var root = join(here, '..');
var srcDir = join(root, 'src');
// CXD_BUILD_OUT: build into another directory (e.g. a temp dir) and skip the server-static mirror
// below -- the UI gate (tests/browser/ui-chrome.cjs) bundles src/ this way without touching the
// committed dist/ or server/static.
var outOverride = process.env.CXD_BUILD_OUT || '';
var distDir = outOverride || join(root, 'dist');

// Dependency order — leaves first, entry last-ish. index.js only re-exports.
var MODULES = ['uiTokens.js', 'styles.js', 'spec.js', 'join.js', 'pushdown.js', 'marking.js', 'filters.js', 'comments.js', 'ask.js', 'dataStore.js', 'hash.js', 'zip.js', 'provenance.js', 'exportDashboard.js', 'gridLayout.js', 'validateSpec.js', 'ggplotDashboard.js', 'codePanelsDashboard.js', 'statInference.js', 'transforms.js', 'analysisControls.js', 'controlAdornments.js', 'markdown.js', 'renderDashboard.js', 'persistence.js', 'builderModel.js', 'wizard.js', 'suggestDashboard.js', 'insights.js', 'storyboard.js', 'demo.js', 'renderPayload.js', 'enrichment.js', 'vcf.js', 'figureComposer.js', 'builder.js'];

// Public API exposed by both bundles: exactly what src/index.js exports (the
// single source of truth; a hand-kept list drifted from it more than once).
var EXPORTS = indexExports();
checkModules();
var VERSION = readVersion();

/**
 * Strip ESM import/export syntax from a module body so it can be inlined.
 * @param {string} code - Raw module source.
 * @returns {string} Body with imports removed and `export ` prefixes dropped.
 */
function stripModule(code) {
  return code
    // Drop `import { ... } from './x.js';` lines (internal deps are inlined).
    .replace(/^\s*import\s+[^;]*;\s*$/gm, '')
    // Drop `export { ... } from '...';` re-export lines.
    .replace(/^\s*export\s+\{[^}]*\}\s+from\s+[^;]*;\s*$/gm, '')
    // Turn `export function foo` / `export var foo` into plain declarations.
    .replace(/^\s*export\s+(function|var|const|let|class)\b/gm, '$1');
}

var body = MODULES
  .map(function (name) {
    var code = readFileSync(join(srcDir, name), 'utf8');
    return '/* ==== src/' + name + ' ==== */\n' + stripModule(code).trim() + '\n';
  })
  .join('\n');

var apiObject =
  'var CanvasXpressDashboards = {\n' +
  EXPORTS.map(function (n) { return '  ' + n + ': ' + n; }).join(',\n') +
  ',\n  version: ' + JSON.stringify(VERSION) + '\n};';

mkdirSync(distDir, { recursive: true });

// --- ESM bundle ---
var esm =
  banner('ESM') +
  body +
  '\nvar version = ' + JSON.stringify(VERSION) + ';\n' +
  'export { ' + EXPORTS.join(', ') + ', version };\n' +
  'export default { ' + EXPORTS.join(', ') + ', version };\n';
writeFileSync(join(distDir, 'canvasxpress-dashboards.esm.js'), esm);

// --- UMD bundle ---
var umd =
  banner('UMD') +
  '(function (root, factory) {\n' +
  '  if (typeof define === "function" && define.amd) { define([], factory); }\n' +
  '  else if (typeof module === "object" && module.exports) { module.exports = factory(); }\n' +
  '  else { root.CanvasXpressDashboards = factory(); }\n' +
  '}(typeof self !== "undefined" ? self : this, function () {\n' +
  '"use strict";\n' +
  body + '\n' +
  apiObject + '\n' +
  'return CanvasXpressDashboards;\n' +
  '}));\n';
writeFileSync(join(distDir, 'canvasxpress-dashboards.umd.js'), umd);

// Mirror the UMD bundle into the server's static dir so the shared viewer is
// self-contained when served by cxd_server, and generate the first-class app
// shell (index.html) from the single-source dev page (examples/builder.html),
// swapping its dev asset URLs for production ones so cxd_server serves the full
// no-code app at `/`.
var serverStatic = join(root, 'server', 'src', 'cxd_server', 'static');
if (!outOverride) try {
  mkdirSync(serverStatic, { recursive: true });
  writeFileSync(join(serverStatic, 'canvasxpress-dashboards.umd.js'), umd);
  writeFileSync(join(serverStatic, 'index.html'), buildAppShell());
  // The website-style preset bridge the shell links app-root-relative (see
  // examples/builder.html): copy both next to the shell so the served app finds them.
  ['site-themes.css', 'site-theme.js'].forEach(function (f) {
    writeFileSync(join(serverStatic, f), readFileSync(join(root, 'examples', f)));
  });
  // The language wrappers ship the same bundle (r/, python/): mirror it on every build so a copy
  // can never be stale (tests/wrappers.test.js checks they are identical).
  [join(root, 'r', 'inst', 'htmlwidgets', 'lib', 'canvasxpress-dashboards'),
   join(root, 'python', 'src', 'canvasxpress_dashboards', 'assets')].forEach(function (dir) {
    if (!existsSync(dirname(dir))) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'canvasxpress-dashboards.umd.js'), umd);
  });
  // The R widget's manifest names the bundle's version: stamp it on every build so a version
  // bump can never leave it behind (tests/wrappers.test.js checks it matches package.json).
  var widgetYaml = join(root, 'r', 'inst', 'htmlwidgets', 'cxdashboard.yaml');
  if (existsSync(widgetYaml)) {
    var yamlText = readFileSync(widgetYaml, 'utf8');
    var stamped = yamlText.replace(/^(\s*version:\s*).*$/m, '$1' + VERSION);
    if (stamped !== yamlText) writeFileSync(widgetYaml, stamped);
  }
} catch (e) {
  // Server package may be absent in a slim checkout — non-fatal.
}

console.log('Built ' + (outOverride || 'dist') + '/canvasxpress-dashboards.esm.js and .umd.js (v' + VERSION + ')');

/**
 * Build the production app shell (served at `/` by cxd_server) from the
 * single-source dev page. The dev page (examples/builder.html) loads the
 * dashboards bundle from `../dist` with a cache-buster inside a CX-LIB-START…END
 * block; the served app loads the bundle from the same origin (so `/api/*` needs
 * no CORS) and gets its CanvasXpress tags from the CXD_HEAD block that cxd_server
 * fills at serve time. Only the `<head>` asset block changes; the body + app
 * logic stay identical, so there is one source of truth.
 * @returns {string} The generated index.html.
 */
function buildAppShell() {
  var devPage = readFileSync(join(root, 'examples', 'builder.html'), 'utf8');
  // cxd_server replaces the CXD_HEAD_START…END block at serve time to inject the
  // CanvasXpress license (window.cX), the configured library URL, and client
  // config. The CDN defaults inside keep the page working on a plain static host
  // (no license / default library) when it is NOT served by cxd_server.
  var prodHead =
    '  <!-- Generated from examples/builder.html by scripts/build.mjs. Do not edit. -->\n' +
    '  <!--CXD_HEAD_START-->\n' +
    '  <link href="https://www.canvasxpress.org/dist/canvasXpress.css" rel="stylesheet" />\n' +
    '  <script src="https://www.canvasxpress.org/dist/canvasXpress.min.js"></script>\n' +
    '  <!--CXD_HEAD_END-->\n' +
    '  <script src="canvasxpress-dashboards.umd.js"></script>';
  // Replace the dev asset block (the CX-LIB-START…END markers wrap the
  // CanvasXpress tags + the cache-busting document.write bundle loader).
  var shell = devPage.replace(
    /  <!--CX-LIB-START[\s\S]*?<!--CX-LIB-END-->/,
    prodHead
  );
  if (shell === devPage) {
    throw new Error('buildAppShell: dev asset block not found in examples/builder.html');
  }
  return shell;
}

/**
 * Read the package version from package.json.
 * @returns {string} The version string.
 */
function readVersion() {
  try {
    var pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch (e) {
    return '0.0.0';
  }
}

/**
 * Build a file banner comment.
 * @param {string} kind - Bundle kind label.
 * @returns {string} The banner text.
 */
function banner(kind) {
  return '/* canvasxpress-dashboards ' + VERSION + ' (' + kind + ') — generated by scripts/build.mjs. Do not edit. */\n';
}

/**
 * The names src/index.js exports (its `export { ... } from` lines).
 * @returns {string[]} Export names, in order.
 */
function indexExports() {
  var names = [];
  var code = readFileSync(join(srcDir, 'index.js'), 'utf8');
  code.replace(/export\s*\{([^}]*)\}\s*from/g, function (m, list) {
    list.split(',').map(function (n) { return n.trim(); }).filter(Boolean).forEach(function (n) {
      if (names.indexOf(n) === -1) names.push(n);
    });
    return m;
  });
  return names;
}

/**
 * Fail the build when a source module is not inlined: every src/*.js (but
 * index.js) and every module a source file imports must be in MODULES, else its
 * import line is dropped and the bundle calls an undefined function at runtime.
 * @returns {void}
 */
function checkModules() {
  var missing = [];
  readdirSync(srcDir).filter(function (f) { return /\.js$/.test(f) && f !== 'index.js'; }).forEach(function (f) {
    if (MODULES.indexOf(f) === -1) missing.push(f + ' (not listed)');
    readFileSync(join(srcDir, f), 'utf8').replace(/from\s+['"]\.\/([\w.-]+\.js)['"]/g, function (m, dep) {
      if (MODULES.indexOf(dep) === -1) missing.push(dep + ' (imported by ' + f + ')');
      else if (MODULES.indexOf(dep) > MODULES.indexOf(f) && MODULES.indexOf(f) > -1) missing.push(dep + ' (must come before ' + f + ' in MODULES)');
      return m;
    });
  });
  if (missing.length) {
    throw new Error('scripts/build.mjs MODULES is out of date: ' + missing.join('; '));
  }
  // Every module is inlined into ONE scope, so two modules declaring the same top-level name
  // collide: the ESM bundle refuses to load ("Identifier ... has already been declared") and the
  // UMD bundle silently lets the later function replace the earlier one in BOTH modules.
  var declaredIn = {};
  var clashes = [];
  MODULES.forEach(function (name) {
    var code = readFileSync(join(srcDir, name), 'utf8');
    var re = /^(?:export\s+)?(?:async\s+)?(?:function|var|const|let|class)\s+([A-Za-z_$][\w$]*)/gm;
    var m;
    while ((m = re.exec(code))) {
      if (declaredIn[m[1]] && declaredIn[m[1]] !== name) clashes.push(m[1] + ' (' + declaredIn[m[1]] + ' and ' + name + ')');
      else declaredIn[m[1]] = name;
    }
  });
  if (clashes.length) {
    throw new Error('top-level names declared in more than one module (rename one): ' + clashes.join('; '));
  }
}
