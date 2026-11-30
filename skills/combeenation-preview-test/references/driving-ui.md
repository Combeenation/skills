# Driving the UI

## General

- Prefer setting values through the platform (component API, ExtJS `setValue` plus event) over DOM manipulation.
- Option dataviews and some buttons react only to real input. Use `clickctrl` or `click`, not a synthetic `element.click()`.
- `type` and `key` send real keyboard input to the focused element.

## `clickctrl`

`clickctrl <selector> <text>` picks the visible element matching `selector` whose label contains `text`. Label means text, `title`, `aria-label`, `placeholder`, `data-ctrlid`, `data-control`, and the class names of the element and its enclosing control; soft hyphens are ignored. It prefers an exact text match, scrolls the element into view, checks `document.elementFromPoint` at its center and clicks only if the hit is that element or inside it. Otherwise it prints `not clicked` with the reason and the candidates and exits with 1.

- `text` must name the intended control: its caption, label, or a descriptive class or control id. Never use an auto-generated id.
- Use a specific selector: `[data-ctrlid=<ctrl>]` for Editor v1 controls, `[data-control=<ctrl>]` for Custom UI controls that carry it, the item class (`.cfgr-dataview-item` or a project class) for tiles. Never `*`.
- On `ambiguous`, pick from the printed candidates with `--nth=i`.
- The printed `clicked {...}` line is the evidence for the report.
- Chain the click and the read-back in one shell command, for example `clickctrl ... 2000` followed by `cmp <name>`.

## Raw `click`

Use it only when `clickctrl` cannot address the target, and for the 3D canvas.

For a DOM target:

1. Read the target's rectangle and run `document.elementFromPoint(x, y)` in the same viewport. Do not take an emulated-size `shot` in between.
2. Read the result before deciding. Run the check and the click as two separate steps, never chained in one command.
3. The hit must identify the intended control by class, id or label text. If it is generic (an image or input inside a tile, an auto-generated id, empty text), walk up to the enclosing control (closest dataview item or `cfgr-ctrl`) and use its caption, label or a descriptive class name. If nothing on that path names the intended control, do not click; find another way to locate it.
4. Quote the elementFromPoint result in the report next to the click. Checking the effect afterwards does not replace the check before the click.

This applies to every click outside the 3D canvas, including coordinates computed from text positions or layout offsets. For the 3D canvas, `elementFromPoint` only returns the canvas, so verify the effect afterwards (component value, state).

## Screenshots

`shot <file.png> [w h]` captures the page. A width below 700 emulates mobile; the emulated size applies to that shot only. View the image file only when an expectation is visual or a `clickctrl` refusal cannot be resolved from the printed candidates. Every viewed image stays in your context.

## Babylon render loop (`@combeenation/3d-viewer`)

Babylon renders continuously (about 60 fps) even when nothing changes.

- After the local-code check, run `throttle` (one frame per 500 ms by default). Server round trips and component reads are unaffected, and `shot` lifts the throttle for the capture. Other `requestAnimationFrame` code (transitions, ExtJS layouts) also slows down: if a click seems to have no effect, raise `waitMs` or `unthrottle` for that step.
- During longer pauses between steps, run `freeze`. It holds all rAF callbacks while timers and the SignalR connection keep running. The next `eval`, `shot`, `click`, `type` or `key` thaws automatically; `thaw` does it explicitly. A throttle survives freeze and thaw.
- `goto` and `reload` load a new document; run `throttle` again afterwards.
- Do not use the DevTools command `Page.setWebLifecycleState` with `frozen`: the tab stays hidden, rAF never resumes, and only a new tab recovers, losing the configurator state.

## ShapeDiver viewer (three.js)

Applies to configurators that show a ShapeDiver viewer (`@shapediver/viewer`). A hidden viewer used only for downloads is not worth testing this way.

- Load with `goto <url> [waitMs] --three` (or `reload --three`). The hook fills `window.__cbnSd` with three.js scenes and renderers, ShapeDiver requests, parameter names from the session responses, and the decoded customize requests. It depends only on three.js and the ShapeDiver REST traffic, not on project code, and applies only to the load done by that call.
- After a change, run `sdwait [timeoutMs] [quietMs]` instead of a fixed wait. It waits for the first new ShapeDiver request (up to 5 s), then until no request is open and no frame was rendered for `quietMs` (default 1500). `note: 'no ShapeDiver request'` means nothing was sent: either the input did not change any parameter or the change did not reach the viewer code. Find out which before going on.
- ShapeDiver renders on demand, so `throttle` and `freeze` are rarely needed.
- The viewer API (sessions, scene tree) is usually bundled into the project code and not reachable. A project may expose it on a global of its own choosing, and a viewer loaded from a CDN script is `window.SDV`. List the candidates before relying on one. The hook works without them.

Recipes for reading `__cbnSd` are in [page-recipes.md](page-recipes.md).
