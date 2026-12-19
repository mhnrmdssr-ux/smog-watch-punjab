/**
 * Automated navigation invariant check for Smog Watch Punjab dashboard.
 * Verifies that exactly 1 navigation item is active at all times across:
 * - Desktop & Mobile viewports
 * - Clicking every nav item sequentially
 * - Quick-view links & keyboard navigation
 * - Hovering another tab while one is active
 * - Browser Back/Forward and full page reload
 *
 * Usage:
 *   node scripts/verify_dashboard_nav.mjs [baseUrl]
 *   node scripts/verify_dashboard_nav.mjs --serve
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const arg = process.argv[2];
const USE_LOCAL_SERVER = arg === "--serve";
let BASE_URL = (!USE_LOCAL_SERVER && arg) ? arg : "http://localhost:8080";
const PORT = 9225;
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);

const chromePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chromePath) {
  console.error("Chrome/Edge executable not found. Set CHROME_BIN.");
  process.exit(1);
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "smog-nav-verify-"));
const chrome = spawn(
  chromePath,
  [
    "--headless=new",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "about:blank",
  ],
  { stdio: "ignore" }
);

async function waitForWsUrl() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page");
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Timed out waiting for CDP WebSocket URL");
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(JSON.stringify(res.exceptionDetails));
    }
    return res.result?.value;
  }
}

async function waitForDashboardReady(cdp) {
  for (let i = 0; i < 60; i++) {
    const ready = await cdp.eval(`(() => {
      return document.readyState === "complete"
        && /^#\\/(overview|map|analytics|alerts)$/.test(window.location.hash)
        && Boolean(document.querySelector('.sidebar-nav .nav-link.active'));
    })()`);
    if (ready) {
      await new Promise((r) => setTimeout(r, 350));
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Dashboard DOM/app.js did not initialize in time");
}

async function assertSingleActiveNav(cdp, expectedView, label) {
  await new Promise((r) => setTimeout(r, 320));
  const s = await cdp.eval(`(() => {
    const links = Array.from(document.querySelectorAll('.sidebar-nav .nav-link')).map(el => {
      const before = getComputedStyle(el, '::before');
      const cs = getComputedStyle(el);
      return {
        view: el.dataset.view,
        active: el.classList.contains('active'),
        ariaCurrent: el.getAttribute('aria-current'),
        beforeOpacity: Number(before.opacity),
        bg: cs.backgroundColor,
      };
    });
    const panels = Array.from(document.querySelectorAll('.view-panel')).map(p => ({
      view: p.dataset.view,
      active: p.classList.contains('active'),
      hidden: p.classList.contains('hidden'),
    }));
    return {
      hash: window.location.hash,
      title: document.getElementById('viewTitle')?.textContent,
      links,
      panels,
    };
  })()`);

  const activeLinks = s.links.filter((l) => l.active);
  const ariaCurrentLinks = s.links.filter((l) => l.ariaCurrent === "page");
  const visibleBars = s.links.filter((l) => l.beforeOpacity > 0.1);
  const activePanels = s.panels.filter((p) => p.active && !p.hidden);

  assert.equal(activeLinks.length, 1, `[${label}] expected 1 .nav-link.active, got ${activeLinks.length}`);
  assert.equal(activeLinks[0].view, expectedView, `[${label}] active nav mismatch`);
  assert.equal(ariaCurrentLinks.length, 1, `[${label}] expected 1 aria-current="page", got ${ariaCurrentLinks.length}`);
  assert.equal(ariaCurrentLinks[0].view, expectedView, `[${label}] aria-current mismatch`);
  assert.equal(visibleBars.length, 1, `[${label}] expected 1 ::before active indicator, got ${visibleBars.length} (${visibleBars.map((v) => v.view).join(",")})`);
  assert.equal(activePanels.length, 1, `[${label}] expected 1 active view panel, got ${activePanels.length}`);
  assert.equal(activePanels[0].view, expectedView, `[${label}] active panel mismatch`);
  assert.equal(s.hash, `#/${expectedView}`, `[${label}] hash mismatch`);
  console.log(`PASS [${label}] -> active=${expectedView} (activeLinks=1, ariaCurrent=1, indicatorBars=1, activePanels=1)`);
}

let ws;
let localServer;
try {
  if (USE_LOCAL_SERVER) {
    const root = path.resolve("dashboard");
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".png": "image/png",
      ".ico": "image/x-icon",
    };
    localServer = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath.startsWith("/api/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(urlPath === "/api/stats" ? '{"tables":{},"batches_by_status":{}}' : "[]");
        return;
      }
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const fp = path.join(root, rel);
      if (!fp.startsWith(root) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": mime[path.extname(fp)] || "application/octet-stream" });
      fs.createReadStream(fp).pipe(res);
    });
    await new Promise((resolve) => localServer.listen(0, "127.0.0.1", resolve));
    const addr = localServer.address();
    BASE_URL = `http://127.0.0.1:${addr.port}`;
  }

  const wsUrl = await waitForWsUrl();
  ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", rej);
  });
  const cdp = new CDP(ws);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");

  // 1. Desktop flow
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.send("Page.navigate", { url: `${BASE_URL}/` });
  await waitForDashboardReady(cdp);
  await assertSingleActiveNav(cdp, "overview", "desktop initial");

  for (const view of ["map", "analytics", "alerts", "overview"]) {
    const box = await cdp.eval(`(() => {
      const r = document.querySelector('.sidebar-nav .nav-link[data-view="${view}"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await assertSingleActiveNav(cdp, view, `desktop click ${view}`);
  }

  // Hover another nav item while overview is active -> must still have only 1 active & 1 indicator bar
  const mapBox = await cdp.eval(`(() => {
    const r = document.querySelector('.sidebar-nav .nav-link[data-view="map"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: mapBox.x, y: mapBox.y });
  await assertSingleActiveNav(cdp, "overview", "desktop hover map while overview active");

  // Quick-view link inside Overview -> Map
  await cdp.eval(`document.querySelector('[data-go-view="map"]').click()`);
  await assertSingleActiveNav(cdp, "map", "desktop quick-link to map");

  // Desktop sidebar collapse & expand preserves single active nav item
  await cdp.eval(`document.getElementById('sidebarToggleBtn').click()`);
  await new Promise((r) => setTimeout(r, 300));
  const collapsed = await cdp.eval(`document.querySelector('.app-shell').classList.contains('sidebar-collapsed')`);
  assert.equal(collapsed, true, "desktop sidebar should collapse");
  await assertSingleActiveNav(cdp, "map", "desktop sidebar collapsed");
  await cdp.eval(`document.getElementById('sidebarToggleBtn').click()`);
  await new Promise((r) => setTimeout(r, 300));
  const expanded = await cdp.eval(`!document.querySelector('.app-shell').classList.contains('sidebar-collapsed')`);
  assert.equal(expanded, true, "desktop sidebar should expand");
  await assertSingleActiveNav(cdp, "map", "desktop sidebar expanded");

  // Keyboard ArrowDown navigation + Enter
  await cdp.eval(`document.querySelector('.sidebar-nav .nav-link[data-view="map"]').focus()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
  const focusedView = await cdp.eval(`document.activeElement?.dataset?.view`);
  assert.equal(focusedView, "analytics", "ArrowDown from map should focus analytics");
  await cdp.eval(`document.activeElement.click()`);
  await assertSingleActiveNav(cdp, "analytics", "desktop keyboard ArrowDown + activate analytics");

  // Navigate to alerts for back/forward sequence
  await cdp.eval(`document.querySelector('.sidebar-nav .nav-link[data-view="alerts"]').click()`);
  await assertSingleActiveNav(cdp, "alerts", "desktop click alerts before history test");

  // Back & Forward
  await cdp.eval(`window.history.back()`);
  await assertSingleActiveNav(cdp, "analytics", "desktop back -> analytics");
  await cdp.eval(`window.history.back()`);
  await assertSingleActiveNav(cdp, "map", "desktop back -> map");
  await cdp.eval(`window.history.forward()`);
  await assertSingleActiveNav(cdp, "analytics", "desktop forward -> analytics");
  await cdp.eval(`window.history.forward()`);
  await assertSingleActiveNav(cdp, "alerts", "desktop forward -> alerts");

  // Reload preserves active tab
  await cdp.send("Page.reload");
  await waitForDashboardReady(cdp);
  await assertSingleActiveNav(cdp, "alerts", "desktop reload #/alerts");

  // 2. Mobile flow (375x812)
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 375,
    height: 812,
    deviceScaleFactor: 2,
    mobile: true,
    hasTouch: true,
  });
  await cdp.send("Page.navigate", { url: `${BASE_URL}/#/overview` });
  await waitForDashboardReady(cdp);
  await assertSingleActiveNav(cdp, "overview", "mobile initial");

  for (const view of ["map", "analytics", "alerts", "overview"]) {
    await cdp.eval(`document.getElementById('sidebarToggleBtn').click()`);
    await new Promise((r) => setTimeout(r, 300));
    await cdp.eval(`document.querySelector('.sidebar-nav .nav-link[data-view="${view}"]').click()`);
    await assertSingleActiveNav(cdp, view, `mobile tap ${view}`);
    const drawerOpen = await cdp.eval(`document.getElementById('sidebar').classList.contains('open')`);
    assert.equal(drawerOpen, false, `[mobile tap ${view}] drawer should close after navigation`);
  }

  console.log("ALL NAVIGATION INVARIANT CHECKS PASSED");
} finally {
  if (ws) ws.close();
  if (localServer) localServer.close();
  chrome.kill();
  setTimeout(() => {
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }, 300);
}
