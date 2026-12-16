# Headless Chrome: launch and stop

## `launch`

```sh
node <driver> launch [--dir=<path>] [--port=N] [--chrome=<path>] [--no-gpu]
```

- `--dir` (or env `CDP_DIR`): working directory for the profile and the state file, default the OS temp directory. Use a temporary directory outside the repository and pass the same value to `stop`.
- `--port` (or env `CDP_PORT`): fixed debugging port. It must be free, otherwise `launch` refuses. Without it, `launch` takes the first free port from 9333 upwards and skips ports whose profile or state file already exists in the working directory.
- `--chrome` (or env `CHROME_PATH`): Chrome or Chromium binary. Without it, `launch` looks in the standard install locations on Windows and macOS and for `google-chrome`, `google-chrome-stable`, `chromium` and `chromium-browser` on the `PATH` on Linux.
- `--no-gpu`: start with `--disable-gpu`. Use it only if the GPU variant fails to start or renders broken output.

`launch` writes `chrome-profile-<port>/` and `chrome-profile-<port>.cdp.json` (port, browser process id, profile path) into the working directory and prints `launched {...}`, the port to use and the WebGL renderer.

## Flags set by `launch`

- `--headless=new`, a fresh `--user-data-dir` per port, `--remote-debugging-port`.
- GPU: `--enable-gpu-rasterization --ignore-gpu-blocklist` plus the ANGLE backend of the operating system (`d3d11` on Windows, `metal` on macOS, the default on Linux). Without GPU, WebGL renders in software and keeps the CPU busy.
- `--window-size=1280,800 --force-device-scale-factor=1`: keeps rendering cost moderate. Configurator layouts often switch to a tablet or mobile variant below 1024 or 1200 px, so a smaller window would test the wrong UI. Use `shot <file> <w> <h>` for a larger capture.

## Local network access

Chrome asks for permission before a public page (the portal preview) may send requests to `localhost` (the dev server). Headless Chrome cannot answer the prompt, so the module requests stall: only the entry file loads, the app never starts or the renderer hangs. No Chrome security feature is switched off for this. Instead a page command grants the permission `loopback-network` (this machine only, not the local network) through the DevTools protocol, only to the origin of the page it drives (`goto` and `monitor`: the target URL), and only if the URL has the local-code parameter. Chrome versions that do not know `loopback-network` get the older `local-network-access` instead. Chrome drops the grant when the command ends, so between two commands the page cannot reach `localhost`.

If Chrome accepts neither permission name, the page command prints `--- local network access: not granted for <origin>`. Older Chrome versions without these checks still work; if the local code does not load, update Chrome.

## `stop`

```sh
CDP_PORT=<port> node <driver> stop [--dir=<path>] [--keep-profile]
```

`stop` acts only if the working directory holds a state file for that port and the browser answering on the port reports the recorded process id. It then closes the browser through the DevTools protocol, ends any of the processes Chrome listed for that browser that are still running, removes the profile (unless `--keep-profile`) and the state file, and prints `stopped {port, pid, portOpen, left}`.

It refuses, with exit code 1, when:

- there is no state file for the port: that Chrome was not started by `launch` in this directory,
- the port answers with another browser process id: the port now belongs to someone else,
- the port is closed but the recorded process id exists: the id may have been reused by an unrelated process.

Report a refusal as it is. Do not end processes by name, executable path or command line (`chrome`, the profile folder, `--headless`): such filters also match the headless Chrome of other sessions and the user's own browser. If the profile could not be removed, `stop` names its path; report it.

## When `launch` fails

- `Chrome not found`: pass `--chrome=<path>` or set `CHROME_PATH`.
- `Chrome did not open port`: the binary exited or did not answer within 20 s. Retry once with `--no-gpu`. On Linux in a container, Chrome may need `--no-sandbox`, which `launch` does not set; report this to the user instead of working around it.
- `port ... is in use`: another session uses that port. Drop `--port` and let `launch` pick one.
- No free port: earlier runs left profiles or state files behind. Stop those instances with `stop`, or ask the user before removing anything.
