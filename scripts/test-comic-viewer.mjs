/* global document */
// Optional real-browser test. Run from the repository root with Playwright,
// WebKit, Chromium and OpenSSL installed. Everything runs on loopback.
import process from "node:process";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const turns = Number(process.env.PAW_TURNS ?? 4);
assert(Number.isInteger(turns) && turns >= 4);
const source = `
  import { createRoot } from "react-dom/client";
  import { useState } from "react";
  import { ImageViewer } from "./src/features/media/ui/ImageViewer";

  const images = Array.from({ length: ${turns + 4} }, (_, i) => ({
    name: "page" + i, path: "/page" + i, url: location.origin + "/p" + i + ".svg",
    thumbnailUrl: i === 0 ? location.origin + "/p0.svg" : null, kind: "image", provider: "external", ext: "svg", previewOnly: false,
  }));
  function Reader() {
    const [index, setIndex] = useState(0);
    return <ImageViewer images={images} comicMode prefetchCount={2}
      index={index} onIndexChange={setIndex} onClose={() => {}} />;
  }
  createRoot(document.getElementById("app")).render(<Reader />);
`;
const code = await build({
  write: false, stdin: { loader: "tsx", contents: source, resolveDir: process.cwd() },
  jsx: "automatic", minify: true, bundle: true, define: { "import.meta.env.DEV": "false" },
});

// A disposable, in-memory certificate keeps the real HTTPS prefetch path
// active. Only this isolated test context accepts the local certificate.
const pem = execFileSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
  "-subj", "/CN=127.0.0.1", "-keyout", "-", "-out", "-",
], { stdio: ["ignore", "pipe", "ignore"] });
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="128"><rect width="100" height="128" fill="#555"/></svg>';
const requests = new Map();
let policy;
const server = createServer({ key: pem, cert: pem }, async (req, res) => {
  const path = req.url;
  if (path === "/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end('<div id="app"></div><script src="/app.js"></script>');
  } else if (path === "/app.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    res.end(code.outputFiles[0].contents);
  } else if (path.endsWith(".svg")) {
    requests.set(path, (requests.get(path) ?? 0) + 1);
    res.writeHead(200, {
      "Content-Type": "image/svg+xml", "Content-Length": Buffer.byteLength(image), "Cache-Control": policy,
    });
    res.flushHeaders();
    // Start a page turn while p1 is still loading, after p2 has finished.
    await delay(path === "/p1.svg" ? 700 : 80);
    res.end(image);
  } else {
    res.writeHead(404);
    res.end();
  }
});

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
try {
  for (const engine of [webkit, chromium]) {
    const browser = await engine.launch({ headless: true });
    try {
      for (policy of ["public, max-age=60", "no-store"]) {
        requests.clear();
        const context = await browser.newContext({
          ignoreHTTPSErrors: true, viewport: { width: 412, height: 848 }, isMobile: true, hasTouch: true,
        });
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.goto(`https://127.0.0.1:${server.address().port}/`, { waitUntil: "domcontentloaded" });
        const loaded = index => page.waitForFunction(i => {
          const node = document.querySelector("img[alt=page" + i + "]");
          return node?.complete && node.naturalWidth === 100;
        }, index);
        await loaded(0);
        assert.equal(requests.get("/p1.svg"), 1, "the reader should already be preloading page 1");
        for (let i = 1; i <= turns; ++i) {
          await page.keyboard.press("ArrowRight");
          await loaded(i);
        }
        await delay(150);
        for (let i = 0; i < turns + 3; ++i) {
          assert.equal(requests.get(`/p${i}.svg`), 1, `${engine.name()} ${policy}, page ${i}`);
        }
        assert.equal(requests.size, turns + 3, "the reader exceeded the selected lookahead");
        console.log(engine.name(), policy, turns + 3, "originals,", requests.size, "requests");
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  server.closeAllConnections();
  server.close();
}
