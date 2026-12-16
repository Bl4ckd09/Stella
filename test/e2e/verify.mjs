/**
 * Hermetic end-to-end check. Installs nothing. Boots Next on :3200,
 * drives / and /hq, writes tmp/verify-e2e/<timestamp>/.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = 3200;
const BASE = `http://127.0.0.1:${PORT}`;
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(root, "tmp", "verify-e2e", stamp);
const blockLog = path.join(outDir, "server-blocked.log");
const fixture = path.join(root, "test", "e2e", "fixtures", "businesses.json");

const CHROME = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((p) => existsSync(p));

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

function assert(list, name, ok, detail = "") {
  list.push(detail ? { name, ok, detail } : { name, ok });
  if (!ok) throw new Error(detail ? `${name}: ${detail}` : name);
}

const STRIP = /SECRET|TOKEN|API_KEY|PRIVATE|PASSWORD|DATABASE_URL|SUPABASE|MODAL|ELEVEN|NEBIUS|MISTRAL|TWILIO|ANTHROPIC|OPENAI|RESEND|WASSIST|PAYPAL|VOXTRAL|LLM_|HQ_PASSWORD|CRON_SECRET|^VERCEL/i;

function childEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (STRIP.test(key)) delete env[key];
  }
  env.STELLA_E2E_FIXTURE = fixture;
  env.STELLA_E2E_BLOCK_LOG = blockLog;
  env.NEXT_TELEMETRY_DISABLED = "1";
  env.NODE_ENV = "development";
  const preload = path.join(root, "test", "e2e", "hermetic-preload.cjs");
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--require ${preload}`].filter(Boolean).join(" ");
  return env;
}

function startServer() {
  const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");
  const logs = [];
  const child = spawn(process.execPath, [nextBin, "dev", "-p", String(PORT), "-H", "127.0.0.1"], {
    cwd: root,
    env: childEnv(),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const push = (buf) => {
    for (const line of buf.toString().split("\n")) {
      if (!line) continue;
      logs.push(line);
      if (logs.length > 200) logs.shift();
    }
  };
  child.stdout.on("data", push);
  child.stderr.on("data", push);
  return { child, logs };
}

function killServer(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

async function waitExit(child) {
  if (!child?.pid || child.exitCode !== null) return;
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    sleep(5000).then(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }),
  ]);
}

async function waitReady(logs) {
  const deadline = Date.now() + 180000;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(BASE + "/", { signal: AbortSignal.timeout(90000) });
      const text = await res.text();
      if (res.status === 200 && text.includes("Stella")) return;
      last = `status ${res.status}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    await sleep(400);
  }
  throw new Error(`server not ready (${last})\n${logs.slice(-30).join("\n")}`);
}

function localHost(url) {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

async function shot(page, file) {
  await page.screenshot({ path: file, fullPage: true });
}

async function verifyHome(page, dir) {
  const assertions = [];
  const file = path.join(dir, "home.png");
  try {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    // dev mode hydrates late: typing before hydration never reaches React state
    await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
    assert(assertions, "home heading", (await page.getByRole("heading", { name: "Stella" }).count()) === 1);
    assert(assertions, "voice launcher visible", (await page.getByRole("button", { name: "Talk to Stella" }).count()) === 1);
    const check = page.getByRole("button", { name: "Check what I can claim" });
    assert(assertions, "search disabled until both fields are set", await check.isDisabled());
    await page.getByPlaceholder("e.g. The Daily Grind Coffee").fill("Pebble Lane Coffee");
    await page.getByPlaceholder("EC1N 7TE").fill("NOTAPOSTCODE");
    const enabled = await page.waitForFunction((el) => !el.disabled, await check.elementHandle(), { timeout: 5_000 }).then(() => true, () => false);
    assert(assertions, "search enabled with a name and postcode", enabled);
    await check.click();
    await page.getByText("Invalid postcode").waitFor({ timeout: 20000 });
    assert(assertions, "invalid postcode shows an error", true);

    await page.getByPlaceholder("EC1N 7TE").fill("ZZ99 9ZZ");
    await check.click();
    await page.getByText("which is yours?").waitFor({ timeout: 20000 });
    assert(assertions, "two fake premises to pick", (await page.locator(".picker-item").count()) === 2);
    const row = page.locator(".picker-item", { hasText: "1 Pebble Lane" });
    await row.getByRole("button", { name: "This is mine" }).click();
    await page.locator(".headline-figure").waitFor({ timeout: 20000 });
    const figure = await page.locator(".headline-figure").innerText();
    assert(assertions, "annual saving shown", /£[\d,]+\/yr/.test(figure), figure);
    const body = await page.locator("body").innerText();
    assert(assertions, "fixture address shown", body.includes("1 Pebble Lane, London"));
    assert(assertions, "companies house note from fixture", body.includes("Name and postcode match Companies House records."));
    assert(assertions, "fixture council email shown", body.includes("rates@pebbleton.example"));

    await page.getByRole("button", { name: "Generate claim letter" }).click();
    await page.locator("pre.letter").waitFor({ timeout: 20000 });
    const letter = await page.locator("pre.letter").innerText();
    assert(assertions, "claim letter names the fixture UARN", letter.includes("UARN FAKE-0001"), letter.slice(0, 180));
    await shot(page, file);
    return { path: "/", ok: true, screenshot: "home.png", assertions };
  } catch (e) {
    await shot(page, file).catch(() => {});
    const message = e instanceof Error ? e.message : String(e);
    if (!assertions.some((a) => !a.ok)) assertions.push({ name: "home flow", ok: false, detail: message });
    return { path: "/", ok: false, screenshot: "home.png", assertions, error: message };
  }
}

async function verifyHq(page, dir) {
  const assertions = [];
  const file = path.join(dir, "hq.png");
  try {
    await page.goto(BASE + "/hq", { waitUntil: "domcontentloaded" });
    // dev mode hydrates late: typing before hydration never reaches React state
    await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
    await page.getByRole("heading", { name: /Hands-Off HQ/ }).waitFor({ timeout: 20000 });
    assert(assertions, "hq heading", true);
    assert(assertions, "revenue kpi", (await page.getByText("Revenue booked").count()) === 1);
    await page.getByRole("button", { name: "Step" }).click();
    await page.locator(".hq-event").first().waitFor({ timeout: 20000 });
    assert(assertions, "step writes a live event", true);
    const chip = page.locator(".hq-chip").first();
    await chip.waitFor({ timeout: 20000 });
    const dealName = (await chip.locator(".n").innerText()).trim();
    await chip.click();
    await page.locator(".hq-drawer").waitFor({ timeout: 10000 });
    const drawer = await page.locator(".hq-drawer").innerText();
    assert(assertions, "deal drawer opens", drawer.includes(dealName), dealName);
    await page.locator(".hq-drawer").getByRole("button", { name: "×" }).click();
    await page.locator(".hq-drawer").waitFor({ state: "hidden", timeout: 10000 });
    assert(assertions, "deal drawer closes", true);
    await page.getByRole("button", { name: "supervised", exact: true }).click();
    await page.getByText("You approve every customer/council-facing action.").waitFor({ timeout: 10000 });
    assert(assertions, "autonomy supervised", true);
    await page.getByRole("button", { name: /History/ }).click();
    await page.getByText("Persistent history is off").waitFor({ timeout: 20000 });
    assert(assertions, "history stays off without a database", true);
    await page.getByRole("button", { name: /Live control/ }).click();
    await page.getByText("Revenue booked").waitFor({ timeout: 10000 });
    assert(assertions, "back to live control", true);
    await page.getByRole("link", { name: /scanner/ }).click();
    await page.getByRole("heading", { name: "Stella" }).waitFor({ timeout: 20000 });
    assert(assertions, "scanner link returns home", true);
    await page.goto(BASE + "/hq", { waitUntil: "domcontentloaded" });
    // dev mode hydrates late: typing before hydration never reaches React state
    await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
    await page.getByRole("heading", { name: /Hands-Off HQ/ }).waitFor({ timeout: 20000 });
    await shot(page, file);
    return { path: "/hq", ok: true, screenshot: "hq.png", assertions };
  } catch (e) {
    await shot(page, file).catch(() => {});
    const message = e instanceof Error ? e.message : String(e);
    if (!assertions.some((a) => !a.ok)) assertions.push({ name: "hq flow", ok: false, detail: message });
    return { path: "/hq", ok: false, screenshot: "hq.png", assertions, error: message };
  }
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(blockLog, "");
  if (!CHROME) {
    writeFileSync(path.join(outDir, "report.json"), JSON.stringify({ ok: false, error: "Chrome not found" }, null, 2));
    console.error("Chrome not found");
    process.exit(1);
  }
  if (!(await portFree(PORT))) {
    console.error(`port ${PORT} is already in use`);
    process.exit(1);
  }

  const { child, logs } = startServer();
  let browser;
  const externalRequests = [];
  const report = {
    ok: false,
    baseUrl: BASE,
    externalRequests,
    serverBlocked: [],
    pages: [],
  };

  const stop = () => killServer(child);
  process.once("SIGINT", () => {
    stop();
    process.exit(1);
  });
  process.once("SIGTERM", () => {
    stop();
    process.exit(1);
  });

  try {
    await waitReady(logs);
    browser = await chromium.launch({
      headless: true,
      executablePath: CHROME,
      args: [
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-sync",
        "--disable-domain-reliability",
        "--no-first-run",
        "--no-default-browser-check",
        "--safebrowsing-disable-auto-update",
        "--disable-features=Translate,OptimizationHints,MediaRouter,OptimizationGuideModelDownloading",
      ],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-GB" });
    await context.route("**/*", (route) => {
      const url = route.request().url();
      if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) return route.continue();
      if (localHost(url)) return route.continue();
      externalRequests.push(url);
      return route.abort("blockedbyclient");
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    report.pages.push(await verifyHome(page, outDir));
    report.pages.push(await verifyHq(page, outDir));
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e);
  } finally {
    await browser?.close().catch(() => {});
    killServer(child);
    await waitExit(child);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !(await portFree(PORT))) await sleep(200);
  }

  const blocked = readFileSync(blockLog, "utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  // Next.js dev checks npm advisories (experimental.agentUpgrade). That is Next's own
  // tooling, not app code, and the preload already blocked it, so record it apart.
  const isNextTooling = (u) => u.startsWith("https://registry.npmjs.org/-/npm/v1/security/advisories/");
  report.toolingBlocked = [...new Set(blocked.filter(isNextTooling))];
  report.serverBlocked = [...new Set(blocked.filter((u) => !isNextTooling(u)))];
  report.externalRequests = [...new Set(externalRequests)];
  const pagesOk = report.pages.length === 2 && report.pages.every((p) => p.ok);
  report.ok = pagesOk && report.externalRequests.length === 0 && report.serverBlocked.length === 0 && !report.error;
  if (!report.ok) report.serverLogTail = logs.slice(-40);
  writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
  console.log(report.ok ? "verify:e2e ok" : "verify:e2e FAILED");
  console.log(outDir);
  for (const p of report.pages) {
    const failed = p.assertions.filter((a) => !a.ok).map((a) => a.name);
    console.log(`${p.path} ${p.ok ? "ok" : "FAIL"} ${failed.join(", ")}`.trim());
  }
  console.log(`externalRequests ${report.externalRequests.length}`);
  console.log(`serverBlocked ${report.serverBlocked.length}`);
  if (!report.ok) {
    if (report.error) console.error(report.error);
    for (const line of report.externalRequests) console.error("external " + line);
    for (const line of report.serverBlocked) console.error("blocked " + line);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
