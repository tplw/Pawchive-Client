/* global document, window */
// Optional Playwright benchmark. Real Player and decoder, simulated IPC latency.
import { build } from "esbuild";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
const { chromium } = createRequire(import.meta.url)("playwright");
const clip = execFileSync("ffmpeg", ["-loglevel","error","-f","lavfi","-i",
  "testsrc2=size=640x360:rate=24","-t","3","-c:v","libvpx","-deadline","realtime","-f","webm","-"]);
const source = `
import { createRoot } from "react-dom/client";
import { Player } from "./src/features/player/ui/Player";
import { AttachmentMeta } from "./src/features/posts/ui/AttachmentMeta";
import { usePlayerStore } from "./src/features/player/model/store";
import { useAppStore } from "./src/app/store";
import { api } from "./src/shared/api";
window.__TAURI_INTERNALS__ = {transformCallback:()=>1, invoke:async()=>1};
const url = "https://cloud.example.com/s/abcdef123456";
const item = {id:"probe", filePath:url, url, fileName:"clip.webm",mediaKind:"video", title:"clip",creatorName:"Test"};
const clip = URL.createObjectURL(new Blob([Uint8Array.from(atob("${Buffer.from(clip).toString("base64")}"), c=>c.charCodeAt(0))],{type:"video/webm"}));
let calls = 0;
Object.assign(api, {
  resolveMedia: async () => {
    calls++;
    await new Promise(r=>setTimeout(r,100));
    return {url:clip,size:100000};
  },
  getProgress: async () => null,
  saveProgress: async () => {},
  setActiveMedia: async () => {},
});
useAppStore.setState({settings:{...useAppStore.getState().settings,cacheMedia:false,playbackEngine:"webView"}});
usePlayerStore.setState({muted:true});
function play() {
  const start = performance.now();
  const before = calls;
  const observe = new MutationObserver(check);
  function check() {
    const video = document.querySelector("video");
    if (!video) return;
    observe.disconnect();
    video.requestVideoFrameCallback((now, frame)=>{
      window.result = [Math.round(frame.expectedDisplayTime-start),calls-before];
    });
  }
  observe.observe(document.body,{subtree:true,childList:true});
  check();
  usePlayerStore.getState().playItems([item]);
}
createRoot(document.getElementById("app")).render(<>
  <button onClick={play}>Play</button>
  <AttachmentMeta attachment={{...item,kind:"video"}}/>
  <Player/>
</>);
`;
const bundle = await build({write:false,loader:{".svg":"dataurl"},stdin:{contents:source,resolveDir:process.cwd(),loader:"tsx"},
  jsx:"automatic",bundle:true,minify:true,define:{"import.meta.env.DEV":"false"}});
const browser = await chromium.launch();
try {
  const times = [];
  for (let i=0;i<9;i++) {
    const page = await browser.newPage();
    page.on("pageerror", e=>{ throw e; });
    await page.route("**/*", route=>route.fulfill({contentType:"text/html",body:'<div id="app"></div>'}));
    await page.goto("http://localhost/");
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    await page.waitForFunction(()=>document.body.innerText.includes("640"),null,{timeout:4000});
    await page.locator("button").first().click();
    const result = await page.waitForFunction(()=>window.result,null,{timeout:4000});
    const [ms, calls] = await result.jsonValue();
    assert(ms>=0);
    times.push(ms);
    console.log({ms,calls});
    await page.close();
  }
  console.log("Median ms", times.sort((a,b)=>a-b)[4]);
} finally {
  await browser.close();
}
