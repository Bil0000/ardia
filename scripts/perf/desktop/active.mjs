#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { forgetApps } from "../../lib/launchservices.mjs";
import { gpuiSeedSession, writeGpuiAccess } from "./driver.mjs";
import { connect, positiveInteger, rotation, summarize, wholeSeconds } from "./speedometer.mjs";
import { cloneTree } from "./template-cache.mjs";
import { selectBrowsers } from "./vitals/browsers.mjs";
import { startFixture } from "./vitals/fixture.mjs";
import { removeProfiles, until, withInstance } from "./vitals/instance.mjs";
import { footprint, parseStat, processProbe, usageDelta } from "./vitals/probes/process.mjs";
import { compareRounds, describeComparison } from "./vitals/stats.mjs";

const mac = process.platform === "darwin";
const ORDER = ["idle", "spinner", "animation", "video", "hover", "scroll", "fast-scroll", "typing", "download", "switch"];

const help = `What Ardia costs while it is used: CPU, wakeups, memory and presented frames per state

  node scripts/perf/desktop/active.mjs --browser ardia-control=<app> [--browser ardia-next=<app>] [options]

  --browser name=path   One or two builds, named ardia or ardia-<tag>. First is control
  --states a,b          Default ${ORDER.join(",")}
  --tabs N              Tabs in the sidebar, restored asleep (default 120)
  --rounds N            Rounds, the order alternates (default 6)
  --hold S              Measured seconds per state (default 12)
  --settle S            Seconds after launch before the first state (default 20)
  --out DIR             active.json and active.md (default target/active)

One instance per build and round goes through every state. A state counts only when its own counter moved
(requests held, frames drawn or decoded, queries run, bytes sent). Exit 2 means a state failed.
The table says how each state got its input: "real" is an X11 pointer, wheel or keyboard event (xdotool, Linux),
"synthetic" a control socket request, after which Ardia redraws its window whether or not anything changed.
fast-scroll turns the wheel 60 times a second, as an estimate for a touchpad.
Linux needs a display (xvfb-run) with a window manager, xdotool, and ffmpeg for video. Its wakeups are scheduler switches of all threads.
"CPU % without software drawing" leaves out the browser process's llvmpipe and swapchain copy threads,
which do a graphics card's work on a machine that has none.`;

const { values } = parseArgs({ options: {
  browser: { type: "string", multiple: true, default: [] }, states: { type: "string", default: ORDER.join(",") },
  tabs: { type: "string", default: "120" }, rounds: { type: "string", default: "6" }, hold: { type: "string", default: "12" },
  settle: { type: "string", default: "20" }, out: { type: "string", default: "target/active" }, help: { type: "boolean", short: "h" },
} });

const ANIMATION = `<!doctype html><title>Animation</title><style>@keyframes s{to{transform:rotate(360deg)}}
div{width:80px;height:80px;margin:40px;background:#c35;animation:s 1s linear infinite}</style><div></div>
<script>let n=0;(function f(){n++;requestAnimationFrame(f)})();window.progress=()=>n</script>`;
const VIDEO = `<!doctype html><title>Video</title><style>body{margin:0}video{width:100vw}</style>
<video src="/video.mp4" autoplay muted loop playsinline></video>
<script>window.progress=()=>document.querySelector("video").getVideoPlaybackQuality().totalVideoFrames</script>`;

async function startPages(video) {
  const held = new Set();
  const pages = { held, sent: 0 };
  const server = createServer((req, res) => {
    const html = { "/animation": ANIMATION, "/video": VIDEO }[req.url];
    if (html) return res.writeHead(200, { "Content-Type": "text/html" }).end(html);
    if (req.url === "/video.mp4") return createReadStream(video).pipe(res.writeHead(200, { "Content-Type": "video/mp4" }));
    if (req.url !== "/spinner" && req.url !== "/download") return res.writeHead(404).end();
    held.add(res);
    res.on("close", () => held.delete(res));
    if (req.url === "/spinner") return;
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 2 ** 30, "Content-Disposition": "attachment; filename=bench.bin" });
    const chunk = Buffer.alloc(2 ** 18);
    const timer = setInterval(() => (res.write(chunk), pages.sent += chunk.length), 100);
    res.on("close", () => clearInterval(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const release = () => held.forEach((res) => res.destroy());
  return Object.assign(pages, {
    origin: `http://127.0.0.1:${server.address().port}`, release,
    close: () => (release(), server.closeAllConnections(), server.close()),
  });
}

const input = (s, ...actions) => s.ctl.must("input", { actions });
const presented = async (s) => (await s.ctl.must("profile")).frames.main.frames;

async function pageProgress(s, path) {
  const url = s.pages.origin + path;
  const target = await until(async () => (await s.app.pages()).find((p) => p.url === url), url);
  const page = await connect(target.webSocketDebuggerUrl);
  try {
    return await until(() => page.evaluate("document.visibilityState === 'visible' && window.progress?.()"), `${path} to move`);
  } finally {
    page.close();
  }
}

async function xdotool(args) {
  const [code] = await once(spawn("xdotool", args, { stdio: "ignore" }), "exit");
  if (code !== 0) throw new Error(`xdotool ${args[0]} exited with ${code}`);
}

function mainWindow(pid) {
  if (mac) return null;
  const run = (...args) => execFileSync("xdotool", args, { encoding: "utf8", timeout: 5000 }).trim().split("\n");
  const windows = run("search", "--onlyvisible", "--pid", String(pid)).map((id) => {
    const at = Object.fromEntries(run("getwindowgeometry", "--shell", id).map((line) => line.split("=")));
    return { id, x: +at.X, y: +at.Y, area: at.WIDTH * at.HEIGHT };
  });
  return windows.sort((a, b) => b.area - a.area)[0];
}

const open = (s, path) => s.ctl.must("new_tab", { url: s.pages.origin + path });
const page = (path) => ({ start: (s) => open(s, path), progress: (s) => pageProgress(s, path) });

const TEXT = "daily briefi";
const at = (s, x, y) => ["mousemove", String(s.window.x + x), String(s.window.y + y)];
const wheel = (every) => ({
  every, progress: presented, start: (s) => mac || xdotool(at(s, 120, 420)),
  real: (s, i) => ["click", "--delay", "0", Math.floor(i * every / 1920) % 2 ? "4" : "5"],
  synthetic: (s, i) => input(s, { type: "scroll", x: 120, y: 420, dx: 0, dy: (Math.floor(i * every / 1920) % 2 ? 1.1 : -1.1) * every }),
});
const clickRow = (s, i) => [...at(s, 100, 250 + (i % 8) * 40), "click", "1"];
const press = (s, i) => (mac ? s.ctl.must("activate_tab", { tab: s.tabs[i % 8] }) : xdotool(clickRow(s, i)));

export const STATES = {
  idle: { progress: () => performance.now() },
  spinner: { start: (s) => open(s, "/spinner"), progress: (s) => (s.pages.held.size ? performance.now() : 0) },
  animation: page("/animation"),
  video: page("/video"),
  hover: {
    every: 16, progress: presented, real: (s, i) => at(s, 120, 180 + (i * 9) % 470),
    synthetic: (s, i) => input(s, { type: "move", x: 120, y: 180 + (i * 9) % 470 }),
  },
  scroll: wheel(48),
  "fast-scroll": wheel(16),
  typing: {
    every: 100, progress: async (s) => (await s.ctl.must("profile")).spans["omnibox.query"].count,
    start: (s) => (mac ? input(s, { type: "key", key: "cmd-l" }) : xdotool(["windowfocus", "--sync", s.window.id, "key", "ctrl+l"])),
    real: (s, i) => ["key", "--delay", "0", i % 24 < 12 ? TEXT[i % 24].replace(" ", "space") : "BackSpace"],
    synthetic: (s, i) => input(s, i % 24 < 12 ? { type: "text", text: TEXT[i % 24] } : { type: "key", key: "backspace" }),
    stop: (s) => (mac ? input(s, { type: "key", key: "escape" }, { type: "key", key: "escape" }) : xdotool(["key", "Escape", "key", "Escape"])),
  },
  download: { start: (s) => open(s, "/download"), progress: (s) => s.pages.sent },
  switch: {
    every: 500, progress: presented, real: clickRow, synthetic: press,
    start: async (s) => {
      for (let i = 0; i < 8; i++) {
        await press(s, i);
        await sleep(1000);
      }
    },
  },
};

export const inputOf = (state) => (state.every ? (mac ? "synthetic" : "real") : "none");

function browserThreads(pid) {
  const cpu = {};
  if (mac) return cpu;
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try {
      const line = readFileSync(`/proc/${pid}/task/${tid}/stat`, "utf8");
      cpu[tid] = { name: line.slice(line.indexOf("(") + 1, line.lastIndexOf(")")).replace(/-?\d+$/, ""), ticks: parseStat(line).ticks };
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    }
  }
  return cpu;
}

export function threadCpu(before, after, secs, hz) {
  const names = {};
  for (const [tid, { name, ticks }] of Object.entries(after)) {
    names[name] = (names[name] ?? 0) + (ticks - (before[tid]?.name === name ? before[tid].ticks : 0)) * 100 / hz / secs;
  }
  return Object.fromEntries(Object.entries(names).filter(([, cpu]) => cpu >= 0.05).sort((a, b) => b[1] - a[1]));
}

export function inputScript(s, { every, real }, ms) {
  return Array.from({ length: Math.round(ms / every) }, (_, i) => [...real(s, i), "sleep", String((every - 0.5) / 1000)]).flat();
}

async function hold(s, state, ms) {
  if (!state.every) return sleep(ms).then(() => 0);
  if (!mac) return xdotool(inputScript(s, state, ms)).then(() => Math.round(ms / state.every));
  const start = performance.now();
  let steps = 0;
  while (performance.now() - start < ms) {
    await state.synthetic(s, steps++);
    await sleep(Math.max(0, start + steps * state.every - performance.now()));
  }
  return steps;
}

async function reset(s) {
  s.pages.release();
  await s.ctl.must("activate_tab", { tab: s.tabs[0] });
  await (mac ? input(s, { type: "leave", x: 0, y: 0 }) : xdotool(["mousemove", "0", "0"]));
  const [window] = await s.ctl.must("windows");
  for (const { id } of window.tabs) if (!s.tabs.includes(id)) await s.ctl.must("close_tab", { tab: id });
  await sleep(3000);
}

async function measure(s, name, ms) {
  const state = STATES[name];
  await state.start?.(s);
  await sleep(3000);
  const drawn = async () => (await s.ctl.must("profile")).frames.main;
  const from = { progress: await state.progress(s), ...(await drawn()) };
  const threads = browserThreads(s.app.pid), before = s.usage();
  const steps = await hold(s, state, ms);
  const after = s.usage(), threadsAfter = browserThreads(s.app.pid);
  const to = { progress: await state.progress(s), ...(await drawn()) };
  await state.stop?.(s);
  if (!(to.progress > from.progress)) throw new Error(`${name} made no progress (${from.progress} to ${to.progress})`);
  const { total, kinds } = usageDelta(before, after);
  const secs = (after[0].at - before[0].at) / 1000;
  const byThread = mac ? null : threadCpu(threads, threadsAfter, secs, s.hz);
  const drawing = byThread && Object.keys(byThread).filter((n) => /^(llvmpipe|WSI swapchain)/.test(n)).reduce((sum, n) => sum + byThread[n], 0);
  const frames = to.frames - from.frames;
  const perFrame = (phase) => (frames ? (to[phase].total_ms - from[phase].total_ms) / frames : undefined);
  return { input: inputOf(state), drawMs: perFrame("draw"), layoutMs: perFrame("layout"), cpu: total.cpu, ownCpu: byThread ? total.cpu - drawing : undefined, threads: byThread, wakeups: total.wakeups, mw: total.milliwatts, fps: frames / secs, memory: footprint(after).totalMB, steps, kinds };
}

function writeSession(home, urls) {
  const session = gpuiSeedSession(urls[0], { restoreSession: true, warnBeforeQuitting: false });
  const [seed] = session.tabs;
  session.tabs = urls.map((url, i) => ({ ...seed, id: i ? `t-${i}` : seed.id, url, title: `Daily briefing ${i}` }));
  session.windows[0].tabIds = session.tabs.map((t) => t.id);
  session.windows[0].frame = [40, 40, 1280, 900];
  mkdirSync(join(home, "data"), { recursive: true });
  writeFileSync(join(home, "data/session.json"), JSON.stringify(session));
  writeFileSync(join(home, "data/onboarding.json"), JSON.stringify({ version: 1, completedAt: 1 }));
  if (mac) writeGpuiAccess(join(home, "data"));
  return session.windows[0].tabIds;
}

const METRICS = { cpu: "CPU %", ownCpu: "CPU % without software drawing", wakeups: "wakeups/s", fps: "frames/s", drawMs: "draw ms per frame", layoutMs: "layout ms per frame", memory: "MiB", mw: "mW" };
const fmt = (x) => Number(x.toFixed(x < 10 ? 2 : 1));

export function markdown(names, states, samples) {
  const lines = [`| State | Input | Metric | ${names.join(" | ")} | Paired change |`, `|---|---|---|${"---|".repeat(names.length + 1)}`];
  for (const state of states) for (const [metric, unit] of Object.entries(METRICS)) {
    const series = Object.fromEntries(names.map((name) => [name, new Map(samples.filter((r) => r.name === name).map((r) => [r.round, r.states[state]?.[metric]]))]));
    const cells = names.map((name) => summarize([...series[name].values()]));
    if (!cells.some((c) => c.n)) continue;
    const change = compareRounds(series)[names[1]];
    if (metric === "fps" && change && change.outcome !== "NOISE") change.outcome = "CHANGE";
    lines.push(`| ${state} | ${inputOf(STATES[state])} | ${unit} | ${cells.map((c) => (c.n ? `${fmt(c.median)} [${fmt(c.min)}–${fmt(c.max)}] n=${c.n}` : "—")).join(" | ")} | ${change ? describeComparison(change) : "—"} |`);
  }
  for (const state of states) for (const name of names) {
    const runs = samples.filter((r) => r.name === name && r.states[state]).map((r) => r.states[state].kinds);
    const kinds = [...new Set(runs.flatMap(Object.keys))].map((k) => [k, summarize(runs.map((r) => r[k]?.cpu ?? 0)).median, summarize(runs.map((r) => r[k]?.wakeups ?? 0)).median]);
    lines.push(...(state === states[0] && name === names[0] ? ["", "CPU % and wakeups/s by process kind, medians", ""] : []),
      `- ${state} · ${name} · ${kinds.sort((a, b) => b[1] - a[1]).map(([k, cpu, wakeups]) => `${k} ${fmt(cpu)} % ${fmt(wakeups)}/s`).join(", ")}`);
  }
  if (!mac) lines.push("", "CPU % by browser process thread, medians", "");
  for (const state of mac ? [] : states) for (const name of names) {
    const runs = samples.filter((r) => r.name === name && r.states[state]).map((r) => r.states[state].threads);
    const threads = [...new Set(runs.flatMap(Object.keys))].map((t) => [t, summarize(runs.map((r) => r[t] ?? 0)).median]);
    lines.push(`- ${state} · ${name} · ${threads.sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t, cpu]) => `${t} ${fmt(cpu)}`).join(", ")}`);
  }
  for (const r of samples) for (const e of r.errors) lines.push(`- **FAILED** ${r.name} round ${r.round + 1} · ${e}`);
  return lines.join("\n") + "\n";
}

async function main() {
  if (values.help) return console.log(help);
  const selected = selectBrowsers(values.browser, "dev");
  const names = Object.keys(selected);
  const states = values.states.split(",");
  if (!names.length || names.length > 2 || names.some((n) => !n.startsWith("ardia"))) throw new Error("Pass one or two --browser ardia[-tag]=path");
  if (states.some((s) => !Object.hasOwn(STATES, s))) throw new Error(`--states takes ${ORDER.join(", ")}`);
  const tabs = positiveInteger("tabs", values.tabs, 1000), rounds = positiveInteger("rounds", values.rounds, 100);
  const holdMs = positiveInteger("hold", values.hold, 600) * 1000, settleMs = wholeSeconds("settle", values.settle, 600) * 1000;
  if (states.includes("switch") && tabs < 8) throw new Error("the switch state needs --tabs 8 or more");
  process.umask(0o022);
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const scratch = mkdtempSync(join(out, ".a-"));
  const acperfBin = mac ? join(scratch, "acperf") : null;
  if (mac) execFileSync("swiftc", ["-O", join(import.meta.dirname, "acperf.swift"), "-o", acperfBin]);
  const video = join(scratch, "video.mp4");
  if (states.includes("video")) {
    if (mac) execFileSync(acperfBin, ["makevideo", video]);
    else execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=10", "-pix_fmt", "yuv420p", "-movflags", "+faststart", video]);
  }
  const probe = processProbe({ acperf: (...args) => execFileSync(acperfBin, args, { encoding: "utf8", timeout: 10000 }) });
  const hz = mac ? null : Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
  const fixture = await startFixture(), pages = await startPages(video);
  const urls = Array.from({ length: tabs }, (_, i) => fixture.url(i));
  const apps = {}, samples = [];
  try {
    for (const name of names) {
      const dir = join(scratch, name);
      mkdirSync(dir);
      const app = mac ? join(dir, "Browser.app") : selected[name];
      if (mac) cloneTree(selected[name], app);
      apps[name] = { name, app, acperfBin, home: join(dir, "seed") };
      writeSession(apps[name].home, urls.slice(0, 1));
      await withInstance(apps[name], () => sleep(20_000));
      for (const file of ["SingletonLock", "SingletonSocket", "SingletonCookie", "ardia-profile-owner"]) rmSync(join(dir, "seed/data/Chromium", file), { force: true });
    }
    for (let round = 0; round < rounds; round++) for (const name of rotation(names, round)) {
      console.error(`Round ${round + 1}/${rounds} · ${name}`);
      const sample = { name, round, states: {}, errors: [] };
      samples.push(sample);
      const home = join(scratch, name, "run");
      try {
        cloneTree(apps[name].home, home);
        const ids = writeSession(home, urls);
        await withInstance(apps[name], async (app) => {
          const s = { app, pages, hz, tabs: ids, window: mainWindow(app.pid), ctl: await app.control(), usage: () => probe(app.pid, apps[name].app) };
          await sleep(settleMs);
          sample.status = await s.ctl.must("status");
          for (const state of states) {
            await measure(s, state, holdMs).then((r) => (sample.states[state] = r), (e) => sample.errors.push(`${state}: ${e.message}`));
            await reset(s);
          }
        }, { home });
      } catch (error) {
        sample.errors.push(error.message);
      } finally {
        removeProfiles(home, [apps[name]]);
      }
      writeFileSync(join(out, "active.json"), JSON.stringify({ platform: process.platform, options: values, browsers: selected, samples }, null, 2) + "\n");
      writeFileSync(join(out, "active.md"), markdown(names, states, samples));
    }
    process.stdout.write(markdown(names, states, samples));
    if (samples.some((r) => r.errors.length)) process.exitCode = 2;
  } finally {
    pages.close();
    await fixture.close();
    if (mac) forgetApps(Object.values(apps).map((a) => a.app));
    removeProfiles(scratch, Object.values(apps));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
