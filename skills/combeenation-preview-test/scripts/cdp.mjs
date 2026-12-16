// Minimal Chrome DevTools Protocol driver (Node 22+, no dependencies).
//
// Usage: node cdp.mjs <cmd> [args]   (page commands need env CDP_PORT, printed by `launch`)
//   devcheck [--dev=<url>] [--entry=/src/index.ts]
//                                  project type and local-code URL parameter from ./package.json, dev server status
//   launch [--port=N] [--dir=<path>] [--chrome=<path>] [--no-gpu]
//                                  start headless Chrome (fresh profile, real GPU via ANGLE) on a free port, record
//                                  its process ids, print port and GPU
//   stop [--dir=<path>] [--keep-profile]
//                                  close the Chrome that `launch` started on CDP_PORT, end its remaining processes,
//                                  remove the profile; refuses for any Chrome it did not start
//   goto <url> [waitMs]            navigate, wait, print console output and all errors caught by the error hook,
//                                  check that local code is active, throttle rendering (not with --three/--nothrottle)
//   reload [waitMs]                like goto, reloads ignoring cache
//   errors [fromIndex]             print the errors caught by the error hook (default: since the last errors block)
//   eval <js|file.js> [waitMs]     evaluate (promises awaited), print JSON result + console output of this call
//   cmp <name...> [--full] [--max=N] [--dev=<url>]  read component values (Editor v1 via PlanCmpsAsync, v2 via
//                                  cfgr-defs from the dev server); values longer than --max chars (default 1500)
//                                  are cut unless --full
//   clickctrl <selector> <text> [waitMs] [--nth=i]  find the visible element matching selector whose label contains
//                                  text, scroll it into view, verify elementFromPoint hits it, then real-click its
//                                  center; refuses (exit 1) on no match, ambiguity or a covered target
//   shot <file.png> [w h]          screenshot; with w/h the viewport is emulated for this shot only (w < 700 = mobile)
//   click <x> <y> [waitMs]         real mouse click at viewport coordinates (for UIs ignoring synthetic events)
//   type <text> [waitMs]           insert text into the focused element as real input
//   key <Enter|Escape|Tab|Backspace> [waitMs]  real key press on the focused element
//   monitor <url> [seconds]       navigate, stream console + ping renderer every 2s (detects hangs)
//   newtab                         open a fresh tab and close the others (after a hung renderer)
//   gpu                            print the WebGL renderer (SwiftShader / Basic Render Driver = CPU rendering)
//   throttle [ms]                  cap requestAnimationFrame to one frame per ms (default 500), lowers render CPU
//   unthrottle                     restore the native requestAnimationFrame
//   freeze                         hold all rAF callbacks (render loop stops, timers and network keep running)
//   thaw                           release held callbacks; eval, shot, click, type and key thaw automatically
//   sdwait [timeoutMs] [quietMs]   wait until a ShapeDiver model has settled (needs goto/reload --three)
//
// `shot` lifts a throttle for the capture and restores it afterwards. `goto` and `reload` load a new document, which
// drops throttle and freeze; they set the default throttle again unless --three or --nothrottle is passed.
//
// `goto` and `reload` take `--three`: installs a hook before any page script runs that collects three.js scenes and
// renderers (via three's own __THREE_DEVTOOLS__ event target) and ShapeDiver requests into window.__cbnSd. It works
// whatever the project puts on window. The hook only applies to the load done by that call.
//
// `goto` and `reload` always install an error hook before any page script runs. It collects console.error calls,
// uncaught errors, failed resource loads and unhandled promise rejections into window.__cbnErrs for the whole life of
// that document, so the initial load and every later step are covered by the same mechanism. Read it per step with
// `errors <fromIndex>`, using the `total` of the previous call as the next fromIndex. A new document (goto, reload,
// a reload by the page itself) starts an empty list.
//
// Every errors block advances a read pointer on the page (window.__cbnErrsRead). `clickctrl`, `click`, `type` and
// `key` print a `--- errors (hook)` block with the errors since that pointer, so each step reports its own errors
// without a separate `errors` call.
//
// `launch` and `stop` share a working directory (--dir, env CDP_DIR, default: the OS temp directory). `launch` creates
// chrome-profile-<port> there plus a state file chrome-profile-<port>.cdp.json with the browser process id. `stop`
// acts only on a port that has such a state file and whose browser process id matches it, so it never touches a
// Chrome of another session or the user's own browser. Processes are never selected by name, path or command line.
//
// Every page command grants Local Network Access to the origin of the current page (`goto` and `monitor`: of the
// target URL) for the lifetime of its DevTools connection, so the public preview page may load from the dev server.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.CDP_PORT ?? 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const flags = process.argv.slice(2).filter(a => a.startsWith('--'));
const positional = process.argv.slice(2).filter(a => !a.startsWith('--'));
const [cmd, arg, a2, a3] = positional;
const flagValue = name => flags.find(f => f.startsWith(`--${name}=`))?.slice(name.length + 3);
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (cmd === 'launch') process.exit(await launchChrome());
if (cmd === 'stop') process.exit(await stopChrome());
if (cmd === 'devcheck') process.exit(await devCheck());

// No default port for page commands: a wrong port silently drives another session's tab
if (!process.env.CDP_PORT) {
  console.error('CDP_PORT is not set, use the port printed by `launch`');
  process.exit(1);
}

if (cmd === 'newtab') {
  const list = await (await fetch(`${BASE}/json`)).json();
  const created = await (await fetch(`${BASE}/json/new?about:blank`, { method: 'PUT' })).json();
  for (const t of list.filter(t => t.type === 'page')) {
    await fetch(`${BASE}/json/close/${t.id}`);
  }
  console.log('new tab', created.id);
  process.exit(0);
}

const page = (await (await fetch(`${BASE}/json`)).json()).find(t => t.type === 'page');
if (!page) {
  console.error('no page target, start Chrome with `launch` and set CDP_PORT');
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pending = new Map();
const events = [];
const start = Date.now();
const ts = () => ((Date.now() - start) / 1000).toFixed(1).padStart(5);

ws.addEventListener('message', e => {
  const msg = JSON.parse(e.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
    return;
  }
  if (msg.method) {
    events.push(msg);
    if (cmd === 'monitor') {
      const line = formatEvent(msg);
      if (line) console.log(`${ts()} ${line}`);
    }
  }
});

/** Every call has a timeout, so a hung renderer never blocks forever. */
const send = (method, params = {}, timeout = 15000) =>
  new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => reject(new Error(`timeout ${method} (renderer hung?)`)), timeout);
  });

// Local Network Access: Chrome asks before a public page may reach localhost (the dev server). Headless Chrome cannot
// answer the prompt and the module requests stall, so the permission is granted to the page's own origin only. Chrome
// drops the grant when this DevTools connection closes, so every call grants it again.
// Granted only if the URL has the local-code parameter.
// Names: 'loopback-network' covers this machine only. Older Chrome versions know just 'local-network-access'.
const LNA_PERMISSIONS = ['loopback-network', 'local-network-access'];
const LOCAL_PARAM = /[?&](local-dev|localcts|localcjs)=true/;
const grantLocalNetwork = async url => {
  const origin = URL.canParse(url) ? new URL(url).origin : '';
  if (!/^https?:/.test(origin)) return;
  if (!LOCAL_PARAM.test(url)) return;
  let message;
  for (const name of LNA_PERMISSIONS) {
    const result = await send('Browser.setPermission', { permission: { name }, setting: 'granted', origin }, 5000).catch(
      e => ({ error: { message: e.message } })
    );
    if (!result.error) return;
    message ??= result.error.message;
  }
  console.error(`--- local network access: not granted for ${origin} (${message})`);
};
await grantLocalNetwork(page.url);

function formatEvent(e) {
  if (e.method === 'Runtime.exceptionThrown') {
    const d = e.params.exceptionDetails;
    return `EXC ${d.exception?.description ?? d.text}`;
  }
  if (e.method === 'Runtime.consoleAPICalled') {
    return `${e.params.type} ${e.params.args.map(a => a.value ?? a.description ?? '').join(' ')}`;
  }
  return undefined;
}
const consoleLines = () => events.map(formatEvent).filter(Boolean);

const evalValue = async (expression, timeout) =>
  (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout)).result.result
    ?.value;

// rAF control lives on window, so throttle/freeze survive between separate cdp.mjs calls.
// Babylon requests every frame anew, so replacing window.requestAnimationFrame takes effect on the next frame.
// Page.setWebLifecycleState 'frozen' is not used: it leaves the tab hidden for good, rAF never resumes.
//   __cbnRaf: native rAF, __cbnRafMs: throttle interval, __cbnHeld: callbacks held while frozen
const RAF_JS = action => `(() => {
  const w = window;
  w.__cbnRaf ??= w.requestAnimationFrame.bind(w);
  const held = w.__cbnHeld;
  delete w.__cbnHeld;
  ${action}
  const ms = w.__cbnRafMs;
  w.requestAnimationFrame = w.__cbnHeld
    ? cb => (w.__cbnHeld.push(cb), 0)
    : ms
    ? cb => setTimeout(() => cb(performance.now()), ms)
    : w.__cbnRaf;
  held?.forEach(cb => w.requestAnimationFrame(cb));
  return { throttleMs: ms ?? 0, frozen: !!w.__cbnHeld };
})()`;
const rafCtl = action => evalValue(RAF_JS(action), 5000);
const THAWING_CMDS = ['eval', 'cmp', 'shot', 'click', 'clickctrl', 'type', 'key', 'sdwait'];

// window.__cbnSd: scenes, renderers, revision (three.js), requests (ShapeDiver, newest last, body up to 5000 chars),
// pending (open ShapeDiver requests), params (parameter id -> { name, type }, learned from session responses),
// sessions (ShapeDiver session id -> model name),
// frames() (sum of rendered frames), named(body) (customize body with ids replaced by names),
// customizations() (all customize requests, decoded).
const THREE_HOOK = `(() => {
  const sd = (window.__cbnSd = { scenes: [], renderers: [], revision: undefined, requests: [], pending: 0, params: {}, sessions: {} });
  const devtools = new EventTarget();
  devtools.addEventListener('register', e => (sd.revision = e.detail?.revision));
  devtools.addEventListener('observe', e => {
    const o = e.detail;
    if (o?.isScene) sd.scenes.push(o);
    else if (o?.isWebGLRenderer || o?.domElement) sd.renderers.push(o);
  });
  window.__THREE_DEVTOOLS__ = devtools;

  const isSd = url => /shapediver\\.com\\//.test(url);
  const learn = text => {
    try {
      const res = JSON.parse(text);
      if (res?.sessionId) sd.sessions[res.sessionId] = res.model?.name ?? res.model?.id;
      const params = res?.parameters;
      if (params && typeof params === 'object')
        for (const p of Object.values(params)) if (p?.id) sd.params[p.id] = { name: p.name, type: p.type };
    } catch {}
  };
  const record = (method, url, body) => {
    sd.requests.push({
      t: Math.round(performance.now()),
      method: String(method ?? 'GET').toUpperCase(),
      url: String(url).split('?')[0],
      body: typeof body === 'string' ? body.slice(0, 5000) : undefined,
    });
    if (sd.requests.length > 300) sd.requests.shift();
  };
  sd.frames = () => sd.renderers.reduce((n, r) => n + (r.info?.render?.frame ?? 0), 0);
  sd.named = body => {
    const values = typeof body === 'string' ? JSON.parse(body) : body;
    return Object.fromEntries(Object.entries(values).map(([id, v]) => [sd.params[id]?.name ?? id, v]));
  };
  sd.customizations = () =>
    sd.requests
      .filter(r => r.method === 'PUT' && /\\/session\\/[^/]+\\/output$/.test(r.url) && r.body)
      .map(r => {
        const id = r.url.split('/session/')[1].split('/')[0];
        return { t: r.t, session: sd.sessions[id] ?? id, values: sd.named(r.body) };
      });

  const xhrOpen = XMLHttpRequest.prototype.open, xhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__cbnSd = isSd(String(url)) ? { method, url: String(url) } : undefined;
    return xhrOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const info = this.__cbnSd;
    if (info) {
      record(info.method, info.url, body);
      sd.pending++;
      this.addEventListener('loadend', () => {
        sd.pending--;
        if (/\\/api\\//.test(info.url) && (this.responseType === '' || this.responseType === 'text')) learn(this.responseText);
      }, { once: true });
    }
    return xhrSend.apply(this, arguments);
  };
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (!isSd(url)) return origFetch.apply(this, arguments);
    record(init?.method ?? input?.method, url, init?.body);
    sd.pending++;
    return origFetch.apply(this, arguments).then(
      res => {
        if (/\\/api\\//.test(url)) res.clone().text().then(learn, () => {});
        sd.pending--;
        return res;
      },
      err => {
        sd.pending--;
        throw err;
      }
    );
  };
})();`;

// window.__cbnErrs: { t (ms since document start), kind, text }, kept for the whole life of the document.
// Guarded, so a second registration in the same document (e.g. a child frame sharing the window) does not wrap twice.
const ERROR_HOOK = `(() => {
  if (window.__cbnErrs) return;
  const errs = (window.__cbnErrs = []);
  const fmt = a => {
    try {
      if (a instanceof Error) return a.stack ?? a.message;
      return typeof a === 'object' && a !== null ? JSON.stringify(a) : String(a);
    } catch {
      return String(a);
    }
  };
  const push = (kind, text) => errs.push({ t: Math.round(performance.now()), kind, text: String(text).slice(0, 1000) });
  const origError = console.error;
  console.error = function (...args) {
    push('console.error', args.map(fmt).join(' '));
    return origError.apply(this, args);
  };
  // Capture phase, so resource errors (img, script, link) that do not bubble are seen as well
  window.addEventListener('error', e => {
    if (e instanceof ErrorEvent) push('error', e.error?.stack ?? e.message);
    else push('resource', (e.target?.tagName ?? '?') + ' ' + (e.target?.src ?? e.target?.href ?? ''));
  }, true);
  window.addEventListener('unhandledrejection', e => push('unhandledrejection', fmt(e.reason)));
})();`;
// from undefined = since the read pointer; every call moves the pointer to the current total
const ERRORS_JS = from => `(() => {
  const e = window.__cbnErrs;
  if (!e) return { error: 'no __cbnErrs, the page was not loaded with cdp.mjs goto/reload' };
  const from = ${from === undefined ? 'window.__cbnErrsRead ?? 0' : from};
  window.__cbnErrsRead = e.length;
  return { total: e.length, from, errors: e.slice(from) };
})()`;
const printErrors = async from => {
  const result = await evalValue(ERRORS_JS(from), 5000);
  console.log(`--- errors (hook) ${JSON.stringify(result, null, result?.errors?.length ? 1 : 0)}`);
};

// Label of a candidate: its own text plus title, aria-label, ctrl id and class names of the enclosing control.
// Ids are left out on purpose, ExtJS ids are auto-generated and say nothing about the control.
const CLICKCTRL_FIND_JS = (selector, text, nth) => `(async () => {
  const want = ${JSON.stringify(text)}.trim().toLowerCase();
  // Soft hyphens (&shy;) in captions would break the text match.
  const norm = s => String(s ?? '').replace(/\\u00ad/g, '').replace(/\\s+/g, ' ').trim();
  const labelOf = el => {
    const ctrl = el.closest('.cfgr-dataview-item, [data-ctrlid], [data-control], .cfgr-ctrl, button, label') ?? el;
    const parts = [el, ctrl].flatMap(n => [
      n.innerText, n.getAttribute('title'), n.getAttribute('aria-label'), n.getAttribute('placeholder'), n.dataset?.ctrlid,
      n.dataset?.control,
      typeof n.className === 'string' ? n.className : '',
    ]);
    // Editor v2 Custom UI: buttons inside a control (dropdown trigger, options) carry the control name of the host.
    parts.push(el.closest('[data-control]')?.dataset.control);
    return norm([...new Set(parts.filter(Boolean))].join(' | '));
  };
  const desc = h => h ? h.tagName + (typeof h.className === 'string' && h.className.trim()
    ? '.' + h.className.trim().split(/\\s+/).slice(0, 3).join('.') : '') : null;
  const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
  const visible = all.filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  let matches = visible.filter(e => labelOf(e).toLowerCase().includes(want));
  const exact = matches.filter(e => norm(e.innerText).toLowerCase() === want);
  if (exact.length === 1) matches = exact;
  const short = list => list.slice(0, 15).map(e => labelOf(e).slice(0, 100));
  if (!matches.length) return { refused: 'no visible element matches the text', found: all.length, visible: visible.length, candidates: short(visible) };
  const nth = ${nth === undefined ? 'undefined' : Number(nth)};
  if (matches.length > 1 && nth === undefined) return { refused: 'ambiguous, pass --nth=i', candidates: short(matches) };
  const el = matches[nth ?? 0];
  if (!el) return { refused: 'nth out of range', candidates: short(matches) };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  await new Promise(r => setTimeout(r, 400));
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
  const hit = document.elementFromPoint(x, y);
  if (!hit || !(hit === el || el.contains(hit)))
    return { refused: 'elementFromPoint hits another element', x, y, hit: desc(hit), hitLabel: hit ? labelOf(hit).slice(0, 100) : null, target: labelOf(el).slice(0, 100) };
  return { x, y, hit: desc(hit), label: labelOf(el).slice(0, 150), matches: matches.length };
})()`;

// Editor v1: PlanCmpsAsync controller. Editor v2: ValueComponents from cfgr-defs served by the dev server. That needs the
// local code: on the published state the import would start a second SDK client, which the platform rejects.
const CMP_JS = (names, devServer) => `(async () => {
  const names = ${JSON.stringify(names)};
  const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  let get, source;
  if (window.Cbn?.app?.getController) {
    const c = Cbn.app.getController('Cbn.controller.cfgn.PlanCmpsAsync');
    get = n => new Promise(res => c.getParsedValue(n, res));
    source = 'v1 PlanCmpsAsync';
  } else {
    if (!${LOCAL_PARAM}.test(location.href))
      return JSON.stringify({ error: 'in Editor v2 cmp works only with local code (?local-dev=true), compare the published state through the UI' });
    let d;
    try {
      d = await import(${JSON.stringify(devServer)} + '/src/typings/cfgr-defs.generated.ts');
    } catch (e) {
      return JSON.stringify({ error: 'import of cfgr-defs from the dev server failed: ' + e });
    }
    get = async n => {
      if (!d[n]?.getValue) throw new Error('not a ValueComponent export of cfgr-defs');
      return d[n].getValue();
    };
    source = 'v2 cfgr-defs';
  }
  const values = {};
  for (const n of names) {
    try { values[n] = await timeout(get(n), 10000); } catch (e) { values[n] = { error: String(e) }; }
  }
  return JSON.stringify({ source, values });
})()`;
const cutValue = (value, max) => {
  const s = JSON.stringify(value) ?? 'undefined';
  if (s.length <= max) return value;
  const shape = Array.isArray(value)
    ? { rows: value.length, keys: value[0] && typeof value[0] === 'object' ? Object.keys(value[0]) : undefined }
    : value && typeof value === 'object'
    ? { keys: Object.keys(value).slice(0, 50) }
    : {};
  return { cut: true, length: s.length, ...shape, head: s.slice(0, max) };
};

// Must run right after the load: a later `cmp` imports from the dev server and would count as a false positive.
// Editor v2 loads local code as ES modules (no <script> tag), so resource entries are checked, not document.scripts.
const LOCAL_CODE_JS = `(() => {
  const local = performance.getEntriesByType('resource').map(e => e.name)
    .filter(n => /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)[:/]/.test(n));
  return { param: ${LOCAL_PARAM}.test(location.href), count: local.length, sample: local.slice(0, 3) };
})()`;
const printLocalCode = async () => {
  const r = await evalValue(LOCAL_CODE_JS, 5000);
  if (!r) console.log('--- local code: UNKNOWN (page did not answer, renderer hung? run monitor)');
  else if (!r.param) console.log('--- local code: no local parameter in the URL, the published code runs');
  else if (r.count) console.log(`--- local code: ACTIVE (${r.count} localhost resources, e.g. ${r.sample[0]})`);
  else {
    console.log('--- local code: NOT ACTIVE (0 localhost resources): the published code runs, results are meaningless.');
    console.log('    Check the URL parameter (devcheck), the draft and the dev server before going on.');
    process.exitCode = 1;
  }
};

const realClick = async (x, y) => {
  const base = { x, y, button: 'left', clickCount: 1 };
  await send('Input.dispatchMouseEvent', { ...base, type: 'mouseMoved' });
  await send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' });
  await send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' });
};

// Waits for a new ShapeDiver request (up to graceMs), then until no request is open and no frame was rendered for
// quietMs. ShapeDiver renders on demand, so a still frame counter means the scene has settled.
const SD_WAIT_JS = (timeoutMs, quietMs, graceMs) => `(async () => {
  const sd = window.__cbnSd;
  if (!sd) return { error: 'no __cbnSd, load the page with goto/reload --three' };
  const t0 = performance.now(), n0 = sd.requests.length, elapsed = () => Math.round(performance.now() - t0);
  let frames = sd.frames(), quietSince = performance.now();
  while (elapsed() < ${timeoutMs}) {
    await new Promise(r => setTimeout(r, 100));
    const started = sd.requests.length > n0;
    if (!started && elapsed() < ${graceMs}) continue;
    const f = sd.frames();
    if (sd.pending || f !== frames) quietSince = performance.now();
    frames = f;
    if (performance.now() - quietSince >= ${quietMs})
      return { settledMs: elapsed(), newRequests: sd.requests.length - n0, ...(started ? {} : { note: 'no ShapeDiver request' }) };
  }
  return { timeout: elapsed(), pending: sd.pending, newRequests: sd.requests.length - n0 };
})()`;

try {
  await send('Runtime.enable');
  if (cmd === 'goto' || cmd === 'reload') {
    await send('Page.enable');
    const hooks = flags.includes('--three') ? { error: ERROR_HOOK, three: THREE_HOOK } : { error: ERROR_HOOK };
    for (const [name, source] of Object.entries(hooks)) {
      const { result } = await send('Page.addScriptToEvaluateOnNewDocument', { source });
      if (!result?.identifier) console.error(`${name} hook not installed`, JSON.stringify(result));
    }
  }
  // Interacting with a frozen page thaws it; a throttle stays active
  if (THAWING_CMDS.includes(cmd)) await rafCtl('');

  if (cmd === 'sdwait') {
    const timeoutMs = Number(arg ?? 30000);
    const result = await evalValue(SD_WAIT_JS(timeoutMs, Number(a2 ?? 1500), 5000), timeoutMs + 5000);
    console.log(JSON.stringify(result));
  } else if (cmd === 'goto' || cmd === 'reload') {
    if (cmd === 'goto') {
      await grantLocalNetwork(arg);
      await send('Page.navigate', { url: arg });
    } else await send('Page.reload', { ignoreCache: true });
    await sleep(Number((cmd === 'goto' ? a2 : arg) ?? 15000));
    console.log(consoleLines().slice(-60).join('\n'));
    await printErrors(0);
    await printLocalCode();
    if (!flags.includes('--three') && !flags.includes('--nothrottle')) {
      const state = await rafCtl('w.__cbnRafMs = 500;');
      console.log(`--- throttle ${JSON.stringify(state)} (unthrottle to lift)`);
    }
  } else if (cmd === 'errors') {
    await printErrors(arg === undefined ? undefined : Number(arg));
  } else if (cmd === 'cmp') {
    const names = positional.slice(1);
    if (!names.length) throw new Error('usage: cmp <name...>');
    const devServer = flagValue('dev') ?? process.env.CDP_DEVSERVER ?? 'http://localhost:5173';
    const raw = await evalValue(CMP_JS(names, devServer), 60000);
    const parsed = JSON.parse(raw ?? '{}');
    if (parsed.error) {
      console.error(`cmp failed: ${parsed.error}`);
      process.exitCode = 1;
    }
    const max = flags.includes('--full') ? Infinity : Number(flagValue('max') ?? 1500);
    for (const n of Object.keys(parsed.values ?? {})) parsed.values[n] = cutValue(parsed.values[n], max);
    if (!parsed.error) console.log(JSON.stringify(parsed, null, 1));
  } else if (cmd === 'clickctrl') {
    if (!arg || a2 === undefined) throw new Error('usage: clickctrl <selector> <text> [waitMs] [--nth=i]');
    const found = await evalValue(CLICKCTRL_FIND_JS(arg, a2, flagValue('nth')), 10000);
    if (!found || found.refused) {
      console.log(`not clicked ${JSON.stringify(found, null, 1)}`);
      process.exitCode = 1;
    } else {
      await realClick(found.x, found.y);
      await sleep(Number(a3 ?? 1500));
      console.log(`clicked ${JSON.stringify(found)}`);
      await printErrors();
    }
  } else if (cmd === 'eval') {
    const expression = existsSync(arg) ? readFileSync(arg, 'utf8') : arg;
    // Runtime.enable replays the console history of the whole document; print only what this call produced
    const mark = events.length;
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 60000);
    await sleep(Number(a2 ?? 0));
    console.log(JSON.stringify(result.result?.value ?? result.exceptionDetails ?? result, null, 1));
    const lines = events.slice(mark).map(formatEvent).filter(Boolean);
    if (lines.length) console.log('--- console\n' + lines.join('\n'));
  } else if (cmd === 'shot') {
    if (a2) {
      const width = Number(a2);
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height: Number(a3 ?? 900),
        deviceScaleFactor: 1,
        mobile: width < 700,
      });
      await sleep(1500);
    }
    // Render at full rate for a moment so the capture shows the current scene state
    const { throttleMs } = await rafCtl('');
    if (throttleMs) {
      await rafCtl('delete w.__cbnRafMs;');
      await sleep(500);
    }
    const { result } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true }, 30000);
    writeFileSync(arg, Buffer.from(result.data, 'base64'));
    if (throttleMs) await rafCtl(`w.__cbnRafMs = ${throttleMs};`);
    // Drop the emulated viewport again, otherwise later commands keep running in that size (e.g. mobile layout)
    if (a2) {
      await send('Emulation.clearDeviceMetricsOverride');
      await sleep(1500);
    }
    console.log('saved', arg);
  } else if (cmd === 'click') {
    await realClick(Number(arg), Number(a2));
    await sleep(Number(a3 ?? 1000));
    console.log('clicked', Number(arg), Number(a2));
    await printErrors();
  } else if (cmd === 'type') {
    await send('Input.insertText', { text: arg });
    await sleep(Number(a2 ?? 300));
    console.log('typed', arg);
    await printErrors();
  } else if (cmd === 'key') {
    // Enter, Escape, Tab, Backspace; real key events for inputs that ignore synthetic ones
    const codes = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8 };
    const key = { key: arg, code: arg, windowsVirtualKeyCode: codes[arg] ?? 0, text: arg === 'Enter' ? String.fromCharCode(13) : undefined };
    await send('Input.dispatchKeyEvent', { ...key, type: 'keyDown' });
    await send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    await sleep(Number(a2 ?? 300));
    console.log('key', arg);
    await printErrors();
  } else if (cmd === 'monitor') {
    await grantLocalNetwork(arg);
    await send('Page.navigate', { url: arg });
    const pings = new Map();
    const timer = setInterval(() => {
      const i = ++id;
      pings.set(i, Date.now());
      pending.set(i, () => {
        console.log(`${ts()} pong ${Date.now() - pings.get(i)}ms`);
        pings.delete(i);
      });
      ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: '1' } }));
    }, 2000);
    await sleep(Number(a2 ?? 30) * 1000);
    clearInterval(timer);
    console.log(`${ts()} unanswered pings: ${pings.size}${pings.size ? ' (renderer hung)' : ''}`);
  } else if (cmd === 'gpu') {
    console.log(
      await evalValue(`(() => {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
        if (!gl) return 'no WebGL';
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
      })()`)
    );
  } else if (cmd === 'throttle') {
    console.log(JSON.stringify(await rafCtl(`w.__cbnRafMs = ${Number(arg ?? 500)};`)));
  } else if (cmd === 'unthrottle') {
    console.log(JSON.stringify(await rafCtl('delete w.__cbnRafMs;')));
  } else if (cmd === 'freeze') {
    console.log(JSON.stringify(await rafCtl('w.__cbnHeld = [];')));
  } else if (cmd === 'thaw') {
    console.log(JSON.stringify(await rafCtl('')));
  } else {
    console.error('unknown command, see header of cdp.mjs');
  }
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}

ws.close();
process.exit();

// ---------------------------------------------------------------------------------------------------------------
// launch / stop
// ---------------------------------------------------------------------------------------------------------------

/** Starts headless Chrome on a free port and records its browser process id. Returns the exit code. */
async function launchChrome() {
  const chrome = flagValue('chrome') ?? process.env.CHROME_PATH ?? _findChrome();
  if (!chrome || !existsSync(chrome)) {
    console.error(`Chrome not found${chrome ? ` at ${chrome}` : ''}, pass --chrome=<path> or set CHROME_PATH`);
    return 1;
  }
  const dir = _workDir();
  mkdirSync(dir, { recursive: true });
  const port = await _pickPort(dir);
  if (!port) return 1;

  const profile = _profileDir(dir, port);
  const child = spawn(chrome, _chromeArgs(port, profile), { detached: true, stdio: 'ignore', windowsHide: true });
  let spawnError;
  child.once('error', e => (spawnError = e));
  child.unref();

  const deadline = Date.now() + 20000;
  let version;
  while (!version && !spawnError && child.exitCode === null && Date.now() < deadline) {
    await sleep(300);
    version = await _version(port);
  }
  if (!version) {
    console.error(
      `Chrome did not open port ${port}: ${spawnError ?? (child.exitCode !== null ? `exit code ${child.exitCode}` : 'timeout')}`
    );
    if (child.exitCode === null && !spawnError) _kill(child.pid);
    _removeProfile(profile);
    return 1;
  }

  // The spawned process is the browser on Windows and macOS; on Linux a wrapper script may exec into it. Chrome's
  // own process list is the authority, the spawned pid is the fallback.
  const browserPid = (await _processList(port))?.find(p => p.type === 'browser')?.id ?? child.pid;
  const state = { port, pid: browserPid, profile, chrome, started: new Date().toISOString() };
  writeFileSync(_statePath(dir, port), JSON.stringify(state, null, 1));

  console.log(`launched ${JSON.stringify(state)}`);
  console.log(`use CDP_PORT=${port} for every further call${flagValue('dir') ? ` and pass the same --dir to stop` : ''}`);
  const gpu = _gpuName(port);
  console.log(`gpu: ${gpu}`);
  if (/swiftshader|basic render|llvmpipe|software/i.test(gpu)) {
    console.log('note: software rendering, keep the render loop throttled');
  }
  return 0;
}

/** Closes the Chrome that `launch` started on CDP_PORT and removes its profile. Returns the exit code. */
async function stopChrome() {
  const dir = _workDir();
  const statePath = _statePath(dir, PORT);
  if (!existsSync(statePath)) {
    console.error(`no launch state for port ${PORT} in ${dir}; only a Chrome started with launch can be stopped`);
    return 1;
  }
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const processes = await _processList(PORT);
  const listedBrowser = processes?.find(p => p.type === 'browser')?.id;
  if (listedBrowser !== undefined && listedBrowser !== state.pid) {
    console.error(`port ${PORT} answers with browser pid ${listedBrowser}, not ${state.pid}; not stopping it`);
    return 1;
  }

  const answering = (await _version(PORT)) !== undefined;
  if (!answering && _alive(state.pid)) {
    // Port closed but the pid exists: it may have been reused by an unrelated process after a crash
    console.error(`port ${PORT} does not answer but pid ${state.pid} exists; not stopping it, check it manually`);
    return 1;
  }

  const pids = [...new Set([state.pid, ...(processes ?? []).map(p => p.id)])];
  if (answering) {
    await _browserCall(PORT, 'Browser.close').catch(() => {});
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && (_alive(state.pid) || (await _version(PORT)) !== undefined)) await sleep(300);
  }
  // Only processes Chrome itself listed for this browser are ended here
  for (const pid of pids.filter(_alive)) {
    console.log(`left pid=${pid}, ending it`);
    _kill(pid);
  }
  await sleep(1000);

  const portOpen = (await _version(PORT)) !== undefined;
  const left = pids.filter(_alive);
  console.log(`stopped ${JSON.stringify({ port: PORT, pid: state.pid, portOpen, left })}`);
  if (portOpen || left.length) return 1;

  if (flags.includes('--keep-profile')) {
    console.log(`profile kept: ${state.profile}`);
  } else if (!_removeProfile(state.profile)) {
    console.log(`profile not removed: ${state.profile}`);
  }
  rmSync(statePath, { force: true });
  return 0;
}

function _workDir() {
  return flagValue('dir') ?? process.env.CDP_DIR ?? tmpdir();
}

function _profileDir(dir, port) {
  return join(dir, `chrome-profile-${port}`);
}

function _statePath(dir, port) {
  return join(dir, `chrome-profile-${port}.cdp.json`);
}

function _findChrome() {
  const env = process.env;
  if (process.platform === 'win32') {
    return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
      .filter(Boolean)
      .map(base => join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      .find(p => existsSync(p));
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ].find(p => existsSync(p));
  }
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
    .flatMap(name => dirs.map(d => join(d, name)))
    .find(p => existsSync(p));
}

/** A fixed port (--port or CDP_PORT) must be free; otherwise the first free port from 9333 is used. */
async function _pickPort(dir) {
  const fixed = flagValue('port') ?? process.env.CDP_PORT;
  const candidates = fixed ? [Number(fixed)] : Array.from({ length: 20 }, (_, i) => 9333 + i);
  for (const port of candidates) {
    // A leftover profile may belong to a Chrome of another session that is still starting or shutting down
    if (existsSync(_profileDir(dir, port)) || existsSync(_statePath(dir, port))) {
      if (fixed) console.error(`profile or state for port ${port} exists in ${dir}, pick another port`);
      continue;
    }
    if (await _portFree(port)) return port;
    if (fixed) console.error(`port ${port} is in use (another session?), pick another port`);
  }
  if (!fixed) console.error(`no free port in ${candidates[0]}-${candidates.at(-1)}`);
  return undefined;
}

function _portFree(port) {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function _chromeArgs(port, profile) {
  const gpu = flags.includes('--no-gpu')
    ? ['--disable-gpu']
    : [
        '--enable-gpu-rasterization',
        '--ignore-gpu-blocklist',
        ...({ win32: ['--use-angle=d3d11'], darwin: ['--use-angle=metal'] }[process.platform] ?? []),
      ];
  return [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--window-size=1280,800',
    '--force-device-scale-factor=1',
    ...gpu,
    'about:blank',
  ];
}

async function _version(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

/** Processes of the browser as Chrome reports them: [{ type: 'browser' | 'renderer' | 'GPU' | ..., id: pid }]. */
async function _processList(port) {
  try {
    return (await _browserCall(port, 'SystemInfo.getProcessInfo'))?.processInfo;
  } catch {
    return undefined;
  }
}

/** One call on the browser target (not a page). */
async function _browserCall(port, method, params = {}) {
  const version = await _version(port);
  if (!version) throw new Error(`port ${port} does not answer`);
  const sock = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    sock.addEventListener('open', resolve, { once: true });
    sock.addEventListener('error', reject, { once: true });
  });
  try {
    return await new Promise((resolve, reject) => {
      sock.addEventListener('message', e => {
        const msg = JSON.parse(e.data);
        if (msg.id === 1) (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result));
      });
      sock.addEventListener('close', () => reject(new Error('socket closed')), { once: true });
      sock.send(JSON.stringify({ id: 1, method, params }));
      setTimeout(() => reject(new Error(`timeout ${method}`)), 10000);
    });
  } finally {
    sock.close();
  }
}

function _gpuName(port) {
  try {
    const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'gpu'], {
      env: { ...process.env, CDP_PORT: String(port) },
      encoding: 'utf8',
      timeout: 30000,
    });
    return out.trim();
  } catch (e) {
    return `unknown (${String(e.message ?? e).split('\n')[0]})`;
  }
}

function _alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function _kill(pid) {
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
}

/** The profile holds paths longer than 260 characters on Windows; Node's fs handles them, retries cover file locks. */
function _removeProfile(profile) {
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// devcheck

/** Project type from the Combeenation package (never from build tool or URL shape) and dev server status. */
async function devCheck() {
  const pkgPath = resolve('package.json');
  if (!existsSync(pkgPath)) {
    console.error(`no package.json in ${process.cwd()}, run devcheck from the project root`);
    return 1;
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const types = [
    ['@combeenation/custom-code-sdk', 'Editor v2 Custom Code', 'local-dev=true'],
    ['@combeenation/custom-code-utils', 'Editor v1 Custom Code', 'localcts=true'],
    ['@combeenation/custom-js-utils', 'Editor v1 CustomJS', 'localcjs=true'],
  ];
  const type = types.find(([p]) => deps[p]);
  const devServer = flagValue('dev') ?? process.env.CDP_DEVSERVER ?? 'http://localhost:5173';
  const entry = flagValue('entry') ?? '/src/index.ts';
  let status = 0;
  try {
    status = (await fetch(devServer + entry, { signal: AbortSignal.timeout(5000) })).status;
  } catch {}
  const projectType = type ? `${type[1]} (${type[0]})` : 'unknown, no Combeenation package in package.json';
  console.log(
    JSON.stringify({ projectType, urlParam: type ? `?${type[2]}` : undefined, devServer: { url: devServer + entry, status } }, null, 1)
  );
  if (status === 200) console.log('dev server: up');
  else if (status) console.log(`dev server: something listens (HTTP ${status}), check --entry if no local code loads`);
  else console.log('dev server: DOWN, start the dev script in the background and run devcheck again');
  return status ? 0 : 1;
}
