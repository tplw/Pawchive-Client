// Run against the local production preview only. Playwright is optional
// development tooling and may be installed outside the project.
import { createRequire } from "node:module";
import { preview } from "vite";

const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const browserType = createRequire(import.meta.url)("playwright")[engine];
const posts = process.argv.includes("--posts");
const origin = "http://127.0.0.1:15443";

/* global window, document, requestAnimationFrame, performance */
function archiveFixture(size) {
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    unregisterCallback() {},
    async invoke(command, args) {
      switch (command) {
        case "get_settings":
          return {
            sidebarVisible: true, postCardSize: size, resumePlayback: true, loadAheadPages: 1,
            autoCheckUpdates: false, hiddenKeywords: [], blockedCreators: [], accentColor: "#d6aea8",
            mediaFilter: "all", volume: 1, playbackSpeed: 1,
          };
        case "get_config":
          return {
            apiBase: "https://example.org", staticBase: "https://example.org",
            imageBase: "https://example.org", fileBase: "https://example.org", appVersion: "1.0.9",
          };
        case "get_creator_index_status":
          return { count: 100000, syncedAt: Date.now() / 1000 };
        case "list_creators":
          return {
            items: Array.from({ length: 60 }, (_, i) => ({
              id: String(args.offset + i + 1), name: "Test " + (args.offset + i),
              service: "patreon", is_favorite: false, updated: 1763039000, favorited: 132,
            })),
            offset: args.offset, hasMore: args.offset < 1140, total: 1200, synced: true,
          };
        case "get_account_state": return { loggedIn: false };
        case "get_popular_posts":
          return {
            items: Array.from({ length: 50 }, (_, i) => ({
              id: String(args.offset + i + 1), title: "Test " + (args.offset + i),
              service: "patreon", user: "1", creatorName: "Test creator",
              excerpt: "Sample excerpt ".repeat(20), published: 1763039000,
              thumbnailUrl: "https://example.org/" + (args.offset + i),
              mediaKinds: ["video"], attachmentCount: 1, imported: true,
            })),
            offset: args.offset, hasMore: args.offset < 950,
          };
        case "can_transcode": return false;
        default: return [];
      }
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
}

async function measure(browser, width, height) {
  const page = await browser.newPage({
    viewport: { width, height }, userAgent: width === 390 ? "iPhone" : "Macintosh",
  });
  const session = engine === "chromium" ? await page.context().newCDPSession(page) : null;
  async function heapMiB() {
    if (!session) return null;
    await session.send("HeapProfiler.collectGarbage");
    const { usedSize } = await session.send("Runtime.getHeapUsage");
    return Number((usedSize / 1048576).toFixed(1));
  }
  await page.route("**/*", route => route.request().url().startsWith(origin + "/")
    ? route.continue()
    : route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>',
      }));
  const size = process.argv.find(arg => ["small", "large"].includes(arg)) ?? "medium";
  const pageSize = posts ? 50 : 60;
  await page.addInitScript(archiveFixture, size);
  await page.goto(origin + (posts ? "/#/discover" : "/#/creators"));
  await page.waitForSelector(".card-grid-item");
  const startupMs = Math.round(await page.evaluate(() => performance.now()));
  const startHeapMiB = await heapMiB();
  for (let i = 1; i < 20; i++) {
    await page.locator("#main-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForFunction(n =>
      Number(document.querySelector("[data-grid-count]")?.dataset.gridCount) > n, i * pageSize);
  }
  await page.locator("#main-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForSelector(`[aria-label="Open Test ${20 * pageSize - 1}"]`);
  await page.waitForSelector(".card-grid-item img");
  const endHeapMiB = await heapMiB();
  const timings = await page.evaluate(async () => {
    const el = document.getElementById("main-scroll");
    const frames = [];
    let cards = 0;
    let last = performance.now();
    for (let i = 0; i < 100; i++) {
      el.scrollTop = (el.scrollHeight - el.clientHeight) * (1 - i / 99);
      await new Promise(requestAnimationFrame);
      cards = Math.max(cards, document.querySelectorAll(".card-grid-item").length);
      const now = performance.now();
      frames.push(now - last);
      last = now;
    }
    frames.sort((a, b) => a - b);
    return {
      p50Ms: frames[50].toFixed(1), p95Ms: frames[94].toFixed(1),
      cards,
      overflow: el.scrollWidth - el.clientWidth,
    };
  });
  await page.waitForSelector('[aria-label="Open Test 0"]');
  await page.waitForSelector(".card-grid-item img");
  if (timings.cards > 120) throw new Error("Too many mounted cards");
  if (timings.overflow > 0) throw new Error("Grid overflow");
  // Returning from a different route must restore the same card and offset,
  // even when the grid initially mounts only its first few rows.
  const saved = await page.locator("#main-scroll").evaluate(async el => {
    el.scrollTop = Math.floor(el.scrollHeight / 2);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return el.scrollTop;
  });
  const middle = `[aria-label="Open Test ${10 * pageSize}"]`;
  await page.waitForSelector(middle);
  await page.evaluate(() => { window.location.hash = "#/settings"; });
  await page.waitForSelector("[data-grid-count]", { state: "detached" });
  await page.goBack();
  await page.waitForSelector(middle);
  await page.waitForFunction(y =>
    Math.abs(document.getElementById("main-scroll").scrollTop - y) <= 1, saved);
  console.log({ engine, posts, size, width, startupMs, startHeapMiB, endHeapMiB, ...timings });
  await page.close();
}

const server = await preview({ preview: { host: "127.0.0.1", port: 15443, strictPort: true } });
let browser;
try {
  browser = await browserType.launch();
  await measure(browser, 1280, 800);
  await measure(browser, 390, 844);
} finally {
  await browser?.close();
  await server.close();
}
