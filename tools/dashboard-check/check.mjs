// Built dashboard proof for the strict content security policy (Story 1.13, AC2, NFR8).
// The server sends `script-src 'self'; style-src 'self'` with no `unsafe-inline` and no
// `unsafe-eval` (apps/server/src/static-route.ts). This check looks at the BUILT files in
// `dist/apps/dashboard` and fails when anything would need an exception to that policy:
//   - an inline script, an inline <style>, a style="" attribute, an on...="" event attribute
//   - a javascript: URL, or any script, stylesheet or other link that is not a local path
//   - an iframe, object, embed or base element
//   - `eval(` or `new Function(` in a JavaScript file, or a remote url() in a stylesheet
// Like the other checks it first proves itself: every broken variant below must be caught and the
// control must stay clean. A missing build is a failure, because `npm run verify` builds first.
// Exit code 0 means the built dashboard needs no CSP exception.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = 'dist/apps/dashboard';

const isLocalPath = (value) => /^\/(?!\/)/.test(value);

/** Returns the list of problems found in one built `index.html`. */
export function checkIndexHtml(html) {
  const problems = [];
  for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
    const src = /\bsrc\s*=\s*["']([^"']*)["']/i.exec(match[1]);
    if (src === null) problems.push('inline script (a script element without src)');
    else if (!isLocalPath(src[1])) problems.push(`script from a non-local source: ${src[1]}`);
  }
  if (/<style\b/i.test(html)) problems.push('inline <style> element');
  if (/\sstyle\s*=/i.test(html)) problems.push('style attribute');
  if (/\son[a-z]+\s*=/i.test(html)) problems.push('inline event handler attribute');
  if (/javascript:/i.test(html)) problems.push('javascript: URL');
  if (/<(iframe|object|embed|base)\b/i.test(html))
    problems.push('iframe, object, embed or base element');
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const href = /\bhref\s*=\s*["']([^"']*)["']/i.exec(match[1]);
    if (href !== null && !isLocalPath(href[1]))
      problems.push(`link to a non-local target: ${href[1]}`);
  }
  for (const match of html.matchAll(/<(?:img|source|audio|video)\b([^>]*)>/gi)) {
    const src = /\bsrc\s*=\s*["']([^"']*)["']/i.exec(match[1]);
    if (src !== null && !isLocalPath(src[1]))
      problems.push(`media from a non-local source: ${src[1]}`);
  }
  return problems;
}

/** Returns the list of problems found in one built JavaScript file. */
export function checkJavaScript(text) {
  const problems = [];
  if (/\beval\s*\(/.test(text)) problems.push('eval( call');
  if (/\bnew\s+Function\s*\(/.test(text)) problems.push('new Function( call');
  return problems;
}

/** Returns the list of problems found in one built stylesheet. */
export function checkCss(text) {
  return /url\(\s*["']?(?:https?:)?\/\//i.test(text) ||
    /@import\s+(?:url\()?\s*["']?(?:https?:)?\/\//i.test(text)
    ? ['remote url() or @import in a stylesheet']
    : [];
}

function selfTest() {
  const control =
    '<!doctype html><html><head><script type="module" crossorigin src="/assets/a.js"></script>' +
    '<link rel="stylesheet" href="/assets/a.css"></head><body><div id="app"></div></body></html>';
  const brokenHtml = {
    'inline script': control.replace('src="/assets/a.js"></script>', '>alert(1)</script>'),
    'remote script': control.replace('/assets/a.js', 'https://cdn.example/a.js'),
    'protocol-relative script': control.replace('/assets/a.js', '//cdn.example/a.js'),
    'inline style element': control.replace('</head>', '<style>a{}</style></head>'),
    'style attribute': control.replace('<div id="app">', '<div id="app" style="color:red">'),
    'event handler': control.replace('<div id="app">', '<div id="app" onclick="x()">'),
    'javascript url': control.replace('<div id="app">', '<a href="javascript:x()">'),
    'remote stylesheet': control.replace('/assets/a.css', 'https://fonts.example/a.css'),
    iframe: control.replace('<div id="app">', '<iframe src="/x"></iframe><div id="app">'),
    'base element': control.replace('</head>', '<base href="/"></head>'),
    'remote image': control.replace(
      '<div id="app">',
      '<img src="http://x.example/a.png"><div id="app">',
    ),
  };
  const failures = [];
  if (checkIndexHtml(control).length > 0) failures.push('the clean index.html control was flagged');
  for (const [name, html] of Object.entries(brokenHtml)) {
    if (checkIndexHtml(html).length === 0) failures.push(`not caught: ${name}`);
  }
  if (checkJavaScript('console.log(1)').length > 0) failures.push('clean JavaScript was flagged');
  if (checkJavaScript('eval("1")').length === 0) failures.push('not caught: eval');
  if (checkJavaScript('x = new Function("return 1")').length === 0)
    failures.push('not caught: new Function');
  if (checkCss('body{color:red}').length > 0) failures.push('clean CSS was flagged');
  if (checkCss('a{background:url(https://x.example/a.png)}').length === 0)
    failures.push('not caught: remote url()');
  if (checkCss('@import "//x.example/a.css";').length === 0)
    failures.push('not caught: remote @import');
  if (failures.length > 0) {
    console.error(
      'FAIL: the dashboard check does not catch what it should:\n' +
        failures.map((f) => `  - ${f}`).join('\n'),
    );
    process.exit(1);
  }
  return Object.keys(brokenHtml).length + 4;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const caught = selfTest();

if (!existsSync(join(root, 'index.html'))) {
  console.error(
    `FAIL: ${root}/index.html does not exist. Build the dashboard first (npm run build).`,
  );
  process.exit(1);
}

const problems = [];
for (const file of walk(root)) {
  const rel = file.split('\\').join('/');
  const text = readFileSync(file, 'utf8');
  if (rel.endsWith('/index.html'))
    for (const p of checkIndexHtml(text)) problems.push(`${rel}: ${p}`);
  else if (/\.(js|mjs)$/.test(rel))
    for (const p of checkJavaScript(text)) problems.push(`${rel}: ${p}`);
  else if (rel.endsWith('.css')) for (const p of checkCss(text)) problems.push(`${rel}: ${p}`);
}

if (problems.length > 0) {
  console.error(
    'FAIL: the built dashboard needs a content security policy exception:\n' +
      problems.map((p) => `  - ${p}`).join('\n'),
  );
  process.exit(1);
}
console.log(
  `OK: the built dashboard needs no CSP exception; all ${caught} broken variants were caught and the controls stayed clean.`,
);
