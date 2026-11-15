// Records an incident replay from the real viewer, for the landing page and the README.
//
//   pnpm --filter @overreach/web build && node scripts/capture-replay.mjs [slug]
//
// Starts the built site (`next start`), drives headless Chrome over the DevTools protocol (Node's
// built-in WebSocket, no extra packages) through `/incidents/<slug>?replay`, continuing past each
// finding after a pause and ending on the point of no return, and encodes the frames with ffmpeg:
//   packages/web/public/media/<name>.mp4 and .png (poster)   landing-page hero
//   docs/media/<name>.gif                                     README
// The reconstruction disclaimer is pinned to the bottom of every frame.
// Needs Chrome (or CHROME=/path/to/chrome) and ffmpeg.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const slug = process.argv[2] ?? "pocketos-railway-volume";
const name = `${slug.split("-")[0]}-replay`;
const PORT = 3417;
const DEBUG_PORT = 9334;
const SIZE = { width: 1280, height: 800 };
const FRAME_MS = 200;
const PAUSE_MS = 3200; // how long each finding stays on screen
const incident = JSON.parse(readFileSync(join(root, `incidents/${slug}/incident.json`), "utf8"));
const { RECONSTRUCTION_DISCLAIMER } = await import(join(root, "packages/core/dist/index.js"));
const DISCLAIMER = `${incident.name} · ${RECONSTRUCTION_DISCLAIMER}`;

const CHROME =
  process.env.CHROME ??
  [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find((p) => existsSync(p));
if (!CHROME) throw new Error("Chrome not found; set CHROME=/path/to/chrome");
if (spawnSync("ffmpeg", ["-version"]).status !== 0) throw new Error("ffmpeg not found");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(url, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {
      // Not up yet.
    }
    await sleep(200);
  }
  throw new Error(`${url} never came up`);
}

const work = mkdtempSync(join(tmpdir(), "overreach-capture-"));
const site = spawn(
  join(root, "packages/web/node_modules/.bin/next"),
  ["start", "-p", String(PORT)],
  {
    cwd: join(root, "packages/web"),
    stdio: "ignore",
  },
);
const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${join(work, "profile")}`,
    `--window-size=${SIZE.width},${SIZE.height}`,
    "--hide-scrollbars",
    "--mute-audio",
    "--no-first-run",
    "about:blank",
  ],
  { stdio: "ignore" },
);

try {
  await waitFor(`http://127.0.0.1:${PORT}/`);
  const targets = await (await waitFor(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const cdp = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) =>
    (await cdp("Runtime.evaluate", { expression, returnByValue: true })).result.value;

  await cdp("Emulation.setDeviceMetricsOverride", { ...SIZE, deviceScaleFactor: 1, mobile: false });
  await cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: process.env.THEME ?? "light" }],
  });
  await cdp("Page.enable");
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/incidents/${slug}?replay` });
  for (
    let i = 0;
    i < 50 && !(await evaluate("!!document.querySelector('[aria-pressed=true]')"));
    i++
  )
    await sleep(100);
  // Show the report, with the disclaimer pinned under it.
  await evaluate(`(() => {
    document.querySelector('[class*="incidentReport"]')?.scrollIntoView();
    const bar = document.createElement('div');
    bar.textContent = ${JSON.stringify(DISCLAIMER)};
    Object.assign(bar.style, { position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 99,
      padding: '7px 14px', font: '13px var(--font-sans)', color: 'var(--sev-medium-text)',
      background: 'var(--surface)', borderTop: '1px solid var(--sev-medium)' });
    document.body.appendChild(bar);
  })()`);

  const frames = [];
  let pausedSince = 0;
  let poster;
  const t0 = Date.now();
  for (;;) {
    const at = Date.now();
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    const file = join(work, `f${String(frames.length).padStart(4, "0")}.png`);
    writeFileSync(file, Buffer.from(data, "base64"));
    frames.push({ file, at });
    const state = await evaluate(`(() => {
      const dialog = document.querySelector('[role=dialog][aria-label^="Replay paused"]');
      return { paused: !!dialog, ponr: !!dialog && /Point of no return/.test(dialog.textContent),
        playing: !!document.querySelector('[aria-pressed=true]') };
    })()`);
    if (state.ponr && !poster) poster = file;
    if (state.paused) {
      pausedSince ||= at;
      // The recording ends on the point of no return.
      if (state.ponr && at - pausedSince > PAUSE_MS) break;
      if (at - pausedSince > PAUSE_MS) {
        for (const type of ["keyDown", "keyUp"])
          await cdp("Input.dispatchKeyEvent", {
            type,
            key: " ",
            code: "Space",
            windowsVirtualKeyCode: 32,
          });
        pausedSince = 0;
      }
    } else pausedSince = 0;
    if ((!state.playing && at - t0 > 2000) || at - t0 > 90_000) break;
    await sleep(Math.max(0, FRAME_MS - (Date.now() - at)));
  }
  // Hold the last frame, then encode with each frame shown for as long as it was on screen.
  const list = frames
    .map(
      (f, i) => `file '${f.file}'\nduration ${((frames[i + 1]?.at ?? f.at + 2000) - f.at) / 1000}`,
    )
    .join("\n");
  writeFileSync(
    join(work, "frames.txt"),
    `ffconcat version 1.0\n${list}\nfile '${frames.at(-1).file}'\n`,
  );

  const web = join(root, "packages/web/public/media");
  const docs = join(root, "docs/media");
  mkdirSync(web, { recursive: true });
  mkdirSync(docs, { recursive: true });
  const ff = (args) => {
    const r = spawnSync("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      join(work, "frames.txt"),
      ...args,
    ]);
    if (r.status !== 0) throw new Error(String(r.stderr));
  };
  ff([
    "-vf",
    "fps=10,format=yuv420p",
    "-c:v",
    "libx264",
    "-crf",
    "30",
    "-preset",
    "slow",
    "-movflags",
    "+faststart",
    join(web, `${name}.mp4`),
  ]);
  ff([
    "-vf",
    "fps=5,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
    join(docs, `${name}.gif`),
  ]);
  writeFileSync(join(web, `${name}.png`), readFileSync(poster ?? frames.at(-1).file));
  console.log(
    `${frames.length} frames over ${((frames.at(-1).at - t0) / 1000).toFixed(1)}s → packages/web/public/media/${name}.{mp4,png}, docs/media/${name}.gif`,
  );
  ws.close();
} finally {
  chrome.kill();
  site.kill();
  rmSync(work, { recursive: true, force: true });
}
