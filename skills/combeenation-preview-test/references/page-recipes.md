# Page recipes

Snippets for `cdp.mjs eval <file.js>`. Save them as files in a temporary working directory outside the repo, adapt names, keep the
try/catch + `JSON.stringify` wrapper so errors come back readable.

## Script skeleton

```js
(async () => {
  try {
    const result = {}; // fill in
    return JSON.stringify(result);
  } catch (e) {
    return JSON.stringify({ error: String(e), stack: e.stack });
  }
})();
```

## Reading component values

For plain reads use `cdp.mjs cmp <name...>`, it covers both editor versions. The snippets below are for page
scripts that need values as input for further logic.

### Editor v1 (`?localcts=true` / `?localcjs=true`)

Generic, works for any component including tables:

```js
const getCmp = (name) =>
  new Promise((resolve) =>
    Cbn.app
      .getController("Cbn.controller.cfgn.PlanCmpsAsync")
      .getParsedValue(name, resolve),
  );
const value = await getCmp("TB_ArticleData");
```

Via the project's generated typings, served by the local dev server (Custom Code v1 with Vite):

```js
const defs =
  await import("http://localhost:5173/src/typings/cfgr-defs.generated.ts");
```

`window.CbnCustomCode` exposes whatever the project puts there (seen: `getUnit`, `getUnits`, `CfgrUtils`,
`CtrlUtils`, but not `CmpUtils`). List it with `Object.keys(window.CbnCustomCode ?? {})` before relying on it.

### Editor v2 (`?local-dev=true`)

The generated typings from the dev server give the same `ValueComponent` instances the app uses:

```js
const d =
  await import("http://localhost:5173/src/typings/cfgr-defs.generated.ts");
const value = await d.SomeCmp.getValue(); // async: without await you get a Promise, serialized as {}
await d.SomeInput.setInput(2); // then wait for the round trip (a few seconds) before reading results
```

Large tables came back as an empty array from `getValue()`. Subscribing like the app does returned the full value:

```js
const rows = await new Promise((res) =>
  d.SomeTbl.onValueChanged((v) => res(v), true),
);
```

To select a product, set the input components in the order the UI uses (mode first, then the filters), with a short
pause between them, and read them back with `await getValue()`. Select values come back as `{ Key, Label }`.

### Project modules in general

With local code active, any project module can be imported from the dev server, e.g.
`await import('http://localhost:5173/src/<path>.ts')`. Vite usually returns the same module instance the app uses,
so module-level stores can be read directly.

## Reading the result of `eval`

`cdp.mjs eval` prints the JSON result first and the console output after it. With chatty configurators pipe through
`| head -1` to get only the result. For long waits inside the script (`setTimeout` of 15 s and more), raise the command
timeout of your agent's shell tool, the eval itself waits for the promise.

## Measuring a Babylon scene (`@combeenation/3d-viewer`)

The scene is not on `window`. Import the viewer's engine store chunk, it exports the Babylon `EngineStore` as `t`:

```js
const url = performance
  .getEntriesByType("resource")
  .map((e) => e.name)
  .find((n) => /engineStore/i.test(n));
const scene = (await import(url)).t.LastCreatedScene;
const root = scene.transformNodes.find((n) => n.name === "<root node name>");
```

Bounding boxes ignore morph targets, so compute morphed vertices yourself and convert them into the coordinates of a
reference node (e.g. the model root), in mm:

```js
root.computeWorldMatrix(true);
const inv = root.getWorldMatrix().clone().invert();
const V = root.position.constructor; // Vector3 without importing Babylon
const points = (mesh) => {
  mesh.computeWorldMatrix(true);
  const base = mesh.getVerticesData("position");
  const p = Float32Array.from(base);
  const mgr = mesh.morphTargetManager;
  for (let i = 0; mgr && i < mgr.numTargets; i++) {
    const t = mgr.getTarget(i),
      tp = t.getPositions();
    if (t.influence && tp)
      for (let j = 0; j < p.length; j++)
        p[j] += t.influence * (tp[j] - base[j]);
  }
  const m = mesh.getWorldMatrix().multiply(inv);
  const out = [];
  for (let j = 0; j < p.length; j += 3) {
    const v = V.TransformCoordinates(new V(p[j], p[j + 1], p[j + 2]), m);
    out.push([v.x * 1000, v.y * 1000, v.z * 1000]);
  }
  return out;
};
```

Clones made as instances work the same way (`getVerticesData` delegates to the source mesh). Find them through their
clone root: `root.getChildren(n => n.name.startsWith('<clone name>'), true).flatMap(r => r.getChildMeshes(false))`.
To find edges, lips and wall thicknesses, return histograms of rounded coordinates (e.g. `x|z` pairs filtered to a
region, or the x and y range per rounded z level), not the vertex lists.

## ShapeDiver viewer (three.js)

Load with `goto <url> [waitMs] --three`, then `sdwait` after every change. Everything below reads
`window.__cbnSd`, filled by the hook:

| Field                             | Content                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| `scenes`, `renderers`, `revision` | three.js scenes and `WebGLRenderer`s in creation order, three.js revision                       |
| `requests`                        | ShapeDiver requests `{ t, method, url, body }`, newest last, at most 300, body up to 5000 chars |
| `pending`                         | ShapeDiver requests still open                                                                  |
| `params`                          | parameter id to `{ name, type }`, from the session responses (`POST /api/v2/ticket/...`)        |
| `sessions`                        | ShapeDiver session id to model name                                                             |
| `frames()`                        | rendered frames, summed over all renderers                                                      |
| `named(body)`                     | a customize body (`{ <param id>: <value> }`) with ids replaced by names                         |
| `customizations()`                | all `PUT /api/v2/session/<id>/output` requests as `{ t, session: <model name>, values }`        |

### Parameters sent to ShapeDiver

The customize requests carry the complete parameter set of a session, values as strings. The last one per model is
the current state:

```js
const last = {};
for (const c of window.__cbnSd.customizations()) last[c.session] = c.values;
return JSON.stringify(last); // { '<model name>': { width: '1200', has_door: 'true', ... } }
```

To see what one change sent, remember `__cbnSd.requests.length` before it and look only at newer entries. Comparing
these values with what the project computes (e.g. a parameter builder in the new code) checks the logic without
measuring geometry.

### Measuring the three.js scene

The scene with the model is usually the one with the most meshes (the other one may be a small helper scene). The
three objects have no names, the ShapeDiver node names are only in the viewer API's scene tree. Group by the
hierarchy instead: under the model root there is one child per output. Coordinates are in model units (often mm),
Z up, and include the transformations the project applies on the viewer side, unlike the GLB files.

```js
const sd = window.__cbnSd;
const meshCount = (o) => {
  let n = 0;
  o.traverse((c) => c.isMesh && n++);
  return n;
};
const scene = [...sd.scenes].sort((a, b) => meshCount(b) - meshCount(a))[0];
let any;
scene.traverse((c) => {
  if (!any && c.isMesh) any = c;
});
const V = any.position.constructor; // Vector3 without importing three
const box = (o) => {
  const min = new V(Infinity, Infinity, Infinity),
    max = new V(-Infinity, -Infinity, -Infinity),
    v = new V();
  o.updateWorldMatrix(true, true);
  o.traverse((m) => {
    if (!m.isMesh || !m.visible) return;
    const p = m.geometry.attributes.position;
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld);
      min.min(v);
      max.max(v);
    }
  });
  return [
    min.toArray().map((x) => +x.toFixed(1)),
    max.toArray().map((x) => +x.toFixed(1)),
  ];
};
// The scene also holds a helper group (grid, ground plane), the model root is the child with the most meshes
const root = [...scene.children].sort((a, b) => meshCount(b) - meshCount(a))[0];
return JSON.stringify(
  root.children.map((g, i) => ({
    i,
    visible: g.visible,
    meshes: meshCount(g),
    box: box(g),
  })),
);
```

`visible: false` groups are outputs the project has hidden, `box` skips invisible meshes. Morph targets are ignored
like in the Babylon recipe. `renderer.info.render` (`calls`, `triangles`, `frame`) shows whether something was drawn.

### Reading output GLBs

The GLB files are the fallback when no `--three` load is possible, or to look at an output without the viewer-side
transformations:

1. Before the change: `performance.setResourceTimingBufferSize(10000); performance.clearResourceTimings();`. The
   default buffer holds 250 entries and is full after the page load, new entries are then dropped silently.
2. Make a change that really changes the session's output. An unchanged output is not downloaded again, so after a
   clear it simply does not show up.
3. Collect `.glb` URLs from `performance.getEntriesByType('resource')`. The path segment after `cdn-asset-outputs/`
   identifies the model and stays the same across loads, the session id in `/api/v2/session/<id>/output` changes. The
   last URL per model is the current output.
4. The URLs are signed: use them only inside the page script and never print or store them, return just the model
   segment and the measured values. `fetch` the URL in the page and parse it: glTF 2.0 binary, JSON chunk length at byte
   12, JSON from byte 20, BIN chunk data 8 bytes after the JSON, positions as Float32 via accessor > bufferView offsets.
   Outputs written by `ShapeDiverGltfV1Writer` are glTF 1 (`meshes` is an object, not an array), skip or handle them
   separately.
5. ShapeDiver models are Z up (root node `TransformZUpToYUp`). Transformations the custom code adds on the viewer side
   (translations of an output) are not in the GLB, take them from the project code.

Keep the parsed data on `window` and analyse it in later `eval` calls instead of downloading again.

Legacy product selection can depend on derived controls: setting the product record key may change the value without
a redraw. Then drive the controls the product is derived from (dropdowns via real clicks) and confirm by the product
text on the page or a screenshot.

## Driving controls (Editor v1, ExtJS)

Combobox:

```js
const input = [...document.querySelectorAll("input")].find(
  (i) => /* match label/name */ true,
);
const cmb = Ext.getCmp(input.dataset.componentid);
const rec = cmb.getStore().findRecord(cmb.displayField, "Option text");
cmb.setValue(rec);
cmb.fireEvent("select", cmb, rec);
```

Textbox (plain input):

```js
input.focus();
input.value = "1200";
input.dispatchEvent(new Event("input", { bubbles: true }));
input.dispatchEvent(new Event("change", { bubbles: true }));
input.dispatchEvent(
  new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }),
);
input.blur();
```

Option dataviews (image/tile selections) ignore synthetic `click()`. Get the coordinates and use a real click:

```js
const r = el.getBoundingClientRect();
return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
```

then `node cdp.mjs click <x> <y> 1500`.

Plain buttons can usually be found by text and clicked synthetically:
`[...document.querySelectorAll('button, a, div')].find(e => e.innerText?.trim() === 'Start calculation')?.click()`.

## Capturing console output

`cdp.mjs` prints console messages, but objects arrive as "Object". Install a hook that keeps serialized copies:

```js
window.__logs = [];
const orig = console.log;
console.log = (...args) => {
  window.__logs.push(
    args.map((a) => {
      try {
        return JSON.parse(JSON.stringify(a));
      } catch {
        return String(a);
      }
    }),
  );
  orig(...args);
};
```

Read later with `eval "JSON.stringify(window.__logs)"`. The hook is lost on reload.

## Watching server round trips (SignalR)

Shows whether a value sent from the UI was actually accepted by the server:

```js
window.__ws = [];
const origSend = WebSocket.prototype.send;
WebSocket.prototype.send = function (data) {
  window.__ws.push({ dir: "out", data: String(data).slice(0, 2000) });
  if (!this.__hooked) {
    this.__hooked = true;
    this.addEventListener("message", (e) =>
      window.__ws.push({ dir: "in", data: String(e.data).slice(0, 2000) }),
    );
  }
  return origSend.call(this, data);
};
```

Look for `ChangeConfigurationValue` going out and the following `cspdUpdate` coming in. If the value was sent but
the update still shows the old value, the problem is on the Hive/server side, not in the UI code.

## Comparing with the published state

Load the URL without the local parameter, repeat the same inputs, and diff the same component values or a slice of
`document.body.innerText` (e.g. from a result panel heading onward). Expand collapsed panels first, collapsed
content is not in `innerText`.
