// Run against the local production preview only. Playwright is optional
// development tooling and may be installed outside the project.
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { preview } from "vite";

const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const browserType = createRequire(import.meta.url)("playwright")[engine];
const boundary = process.argv.includes("--boundary");
const scrolling = boundary || process.argv.includes("--scroll");
const pageDelay = boundary ? Number(process.env.PAW_PAGE_MS ?? 550) : 0;
const imageDelay = Number(process.env.PAW_IMAGE_MS ?? 360);
const revisit = process.argv.includes("--revisit");
const posts = revisit || scrolling || process.argv.includes("--posts");
const pages = process.argv.includes("--long") ? 200 : 20;
const artwork = revisit || process.argv.includes("--artwork");
const port = Number(process.env.PAWCHIVE_BENCH_PORT ?? 15443);
const origin = `http://127.0.0.1:${port}`;

/* global window, document, requestAnimationFrame, performance */
function archiveFixture({size, pages, artwork, pageDelay}) {
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    unregisterCallback() {},
    async invoke(command, args) {
      switch (command) {
        case "get_settings":
          return {
            mobileTabs: ["home", "discover", "search", "downloads", "settings"],
            cacheMedia: artwork, sidebarVisible: true, postCardSize: size, resumePlayback: true, loadAheadPages: 1,
            autoCheckUpdates: false, hiddenKeywords: [], blockedCreators: [], accentColor: "#d6aea8",
            mediaFilter: "all", volume: 1, playbackSpeed: 1,
          };
        case "get_config":
          return {
            apiBase: "https://example.org", staticBase: artwork ? "https://pawchive.pw" : "https://example.org",
            imageBase: "https://example.org", fileBase: "https://example.org", appVersion: "1.0.9",
          };
        case "get_creator_index_status":
          return { count: 100000, syncedAt: Date.now() / 1000 };
        case "get_card_artwork": {
          window.artworkRequests ??= {};
          window.artworkRequests[args.url] = (window.artworkRequests[args.url] ?? 0) + 1;
          const canvas = document.createElement("canvas");
          canvas.width = 1024;
          canvas.height = 512;
          return (await new Promise(resolve => canvas.toBlob(resolve))).arrayBuffer();
        }
        case "get_creator":
          return { id: args.creatorId, name: "Profile " + args.creatorId, service: "patreon" };
        case "get_creator_profile": return null;
        case "get_creator_posts": return { items: [], offset: 0, hasMore: false };
        case "list_creators":
          return {
            items: Array.from({ length: 60 }, (_, i) => ({
              id: String(args.offset + i + 1), name: "Test " + (args.offset + i),
              service: "patreon", is_favorite: false, updated: 1763039000, favorited: 132,
            })),
            offset: args.offset, hasMore: args.offset < (pages-1)*60, total: pages*60, synced: true,
          };
        case "get_account_state": return { loggedIn: false };
        case "get_popular_posts":
          if (pageDelay && args.offset) await new Promise(resolve => window.setTimeout(resolve, pageDelay));
          return {
            items: Array.from({ length: 50 }, (_, i) => ({
              id: String(args.offset + i + 1), title: "Test " + (args.offset + i),
              service: "patreon", user: "1", creatorName: "Test creator",
              excerpt: "Sample excerpt ".repeat(20), published: 1763039000,
              thumbnailUrl: (artwork ? "https://img.pawchive.pw/thumbnail/data/" : "https://example.org/") + (args.offset + i),
              mediaKinds: ["video"], attachmentCount: 1, imported: true,
            })),
            offset: args.offset, hasMore: args.offset < (pages-1)*50,
          };
        case "media_cache_usage": return { files: 0, bytes: 0, temporaryBytes: 0 };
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
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") || route.request().url().startsWith("blob:")
    ? route.continue()
    : (scrolling ? delay(imageDelay) : Promise.resolve()).then(() => route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>',
      })));
  const size = process.argv.find(arg => ["small", "large"].includes(arg)) ?? "medium";
  const pageSize = posts ? 50 : 60;
  await page.addInitScript(archiveFixture, {size, pages, artwork, pageDelay});
  await page.goto(origin + (posts ? "/#/discover" : "/#/creators"));
  await page.waitForSelector(".card-grid-item");
  const avatarAt = index => `.card-grid-item [aria-label="Open Test ${index}"] img[alt=""]:not(.site-icon):not([aria-hidden="true"] img)`;
  const taskMs = async () => session
    ? (await session.send("Performance.getMetrics")).metrics.find(m => m.name === "TaskDuration").value * 1000
    : 0;
  if (revisit) {
    // Warm two non-overlapping windows, then alternate between them.
    // Count main-thread time separately from time spent waiting for paint.
    const target = width === 390 ? 18 : 36;
    const jump = index => page.evaluate(async index => {
      const root = document.getElementById("main-scroll");
      const grid = root.querySelector("[data-grid-count]");
      const style = window.getComputedStyle(grid);
      const stride = parseFloat(style.gridAutoRows) + parseFloat(style.rowGap);
      const columns = style.gridTemplateColumns.split(" ").length;
      const start = performance.now();
      root.scrollTop += grid.getBoundingClientRect().top - root.getBoundingClientRect().top
        + Math.floor(index / columns) * stride;
      while (performance.now() - start < 5000) {
        await new Promise(requestAnimationFrame);
        const image = grid.querySelector(`[aria-label="Open Test ${index}"] img.object-cover`);
        if (image?.naturalWidth && Number(window.getComputedStyle(image).opacity) >= 0.99) {
          return performance.now() - start;
        }
      }
      throw new Error("Post preview did not appear");
    }, index);
    for (const i of [0, target]) {
      await jump(i);
      await delay(500);
    }
    const requests = () => page.evaluate(() => Object.values(window.artworkRequests ?? {}).reduce((a, b) => a + b, 0));
    const before = await requests();
    await session?.send("Performance.enable");
    const initial = await taskMs();
    const samples = [];
    for (let i = 0; i < 12; i++) {
      samples.push(await jump(i % 2 ? target : 0));
      await delay(Math.max(0, 600 - samples[i]));
    }
    samples.sort((a, b) => a - b);
    console.log({ engine, width, medianMs: samples[6].toFixed(1),
      taskMs: session ? (await taskMs() - initial).toFixed(1) : null, extraRequests: await requests() - before });
    await page.close();
    return;
  }
  if (artwork && !posts) {
    const avatar = avatarAt(0);
    await page.waitForFunction(selector => document.querySelector(selector)?.naturalWidth === 160, avatar);
    // Image display and the asynchronous cache write finish independently.
    await page.waitForFunction(() => new Promise(resolve => {
      const open = window.indexedDB.open("pawchive-artwork");
      open.onsuccess = () => {
        const db = open.result;
        const read = db.transaction("images").objectStore("images")
          .getKey("https://pawchive.pw/icons/patreon/1");
        read.onsuccess = () => resolve(Boolean(read.result));
        db.close();
      };
    }), undefined, {timeout: 5000});
    await page.reload();
    await page.waitForFunction(selector => document.querySelector(selector)?.naturalWidth === 160, avatar);
    if (await page.evaluate(() => window.artworkRequests?.["https://pawchive.pw/icons/patreon/1"])) {
      throw new Error("Duplicate fetch after reload");
    }
  }
  if (scrolling) {
    await page.waitForSelector(".card-grid-item img.opacity-100");
    if (boundary) {
      await page.locator("#main-scroll").evaluate(root => {
        const style = window.getComputedStyle(root.querySelector("[data-grid-count]"));
        const stride = parseFloat(style.gridAutoRows) + parseFloat(style.rowGap);
        root.scrollTop = root.scrollHeight - root.clientHeight - 8 * stride;
      });
    }
    await delay(Math.max(600, imageDelay + 200));
    await session?.send("Performance.enable");
    const initial = await taskMs();
    const samples = await page.evaluate(async () => {
      const root = document.getElementById("main-scroll");
      const grid = root.querySelector("[data-grid-count]");
      const style = window.getComputedStyle(grid);
      const stride = parseFloat(style.gridAutoRows) + parseFloat(style.rowGap);
      const viewport = root.getBoundingClientRect();
      let visible = 0;
      let missing = 0;
      let stalled = 0;
      for (let i = 0; i < 120; i++) {
        const top = root.scrollTop;
        root.scrollTop += stride / 10;
        await new Promise(requestAnimationFrame);
        if (root.scrollTop === top) stalled++;
        for (const card of grid.querySelectorAll(".card-grid-item")) {
          const image = card.querySelector("img.object-cover");
          const rect = (image ?? card).getBoundingClientRect();
          if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
          visible++;
          if (!image?.naturalWidth || !image.classList.contains("opacity-100")) missing++;
        }
      }
      return { stride, visible, missing, stalled, posts: Number(grid.dataset.gridCount) };
    });
    if (!samples.stride || !samples.visible) throw new Error("No visible grid samples");
    if (boundary && samples.posts <= 50) throw new Error("Did not load the second page");
    console.log({ engine, width, imageDelay, pageDelay, ...samples,
      taskMs: session ? (await taskMs() - initial).toFixed(1) : null });
    await page.close();
    return;
  }
  const startupMs = Math.round(await page.evaluate(() => performance.now()));
  const startHeapMiB = await heapMiB();
  for (let i = 1; i < pages; i++) {
    await page.locator("#main-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForFunction(n =>
      Number(document.querySelector("[data-grid-count]")?.dataset.gridCount) > n, i * pageSize);
  }
  await page.locator("#main-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForSelector(`[aria-label="Open Test ${pages * pageSize - 1}"]`);
  // The first mounted row may be above the viewport and intentionally unloaded.
  await page.waitForSelector(posts ? ".card-grid-item img" : avatarAt(pages * pageSize - 1));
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
  await page.waitForSelector(posts ? ".card-grid-item img" : avatarAt(0));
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
  const middle = `[aria-label="Open Test ${pages / 2 * pageSize}"]`;
  await page.waitForSelector(middle);
  await page.evaluate(() => { window.location.hash = "#/settings"; });
  await page.waitForSelector("[data-grid-count]", { state: "detached" });
  await page.goBack();
  await page.waitForSelector(middle);
  await page.waitForFunction(y =>
    Math.abs(document.getElementById("main-scroll").scrollTop - y) <= 1, saved);
  if (pages === 200 && !posts) {
    for (let i = 1; i <= 100; i++) {
      await page.evaluate(n => { window.location.hash = "#/creator/patreon/" + n; }, i);
      await page.getByText("Profile " + i, { exact: true }).first().waitFor();
      await page.goBack();
      await page.waitForSelector(middle);
    }
  }
  console.log({ engine, pages, posts, size, width, startupMs, startHeapMiB, endHeapMiB, ...timings });
  await page.close();
}

const server = await preview({ preview: { host: "127.0.0.1", port, strictPort: true } });
let browser;
try {
  browser = await browserType.launch();
  await measure(browser, 1280, 800);
  await measure(browser, 390, 844);
} finally {
  await browser?.close();
  await server.close();
}
