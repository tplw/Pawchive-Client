// Node 22.12+: node --expose-gc --experimental-strip-types scripts/benchmark-posts.mjs
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  clearPostFeeds, neighborForPost, nextPostsInActiveFeed, previousPostsInActiveFeed, rememberPostFeed,
} from "../src/features/posts/model/postNavigation.ts";

const service = "patreon";
const count = 100_001;
function load(creatorId, size) {
  const all = Array.from({ length: size }, (_, i) => ({
    id: String(i), service, user: creatorId, title: "Post " + i, mediaKinds: ["image"],
    attachmentCount: 1, thumbnailUrl: "https://example.org/" + i + ".jpg",
  }));
  rememberPostFeed({ service, creatorId, all, visible: all, hasMore: false });
}
function heap() {
  globalThis.gc?.();
  return process.memoryUsage().heapUsed;
}
const before = heap();
load("first", count);
const loaded = heap();
const iterations = 500;
const started = performance.now();
let copied = 0;
for (let i = 0; i < iterations; i++) {
  const postId = String(50000 + i);
  const anchor = { service, creatorId: "first", postId };
  const next = nextPostsInActiveFeed(anchor, 8);
  const previous = previousPostsInActiveFeed(anchor, 8);
  copied += next.length + previous.length;
  assert.equal(next[0].id, String(50001 + i));
  assert.equal(previous.at(-1).id, String(49999 + i));
  assert.equal(neighborForPost({ ...anchor, direction: 1, fallbackId: null }), next[0].id);
}
const ms = performance.now() - started;
load("next", 10);
const retained = heap() - before;
assert.equal(neighborForPost({ service, creatorId: "first", postId: "5", direction: -1, fallbackId: null }), "4");
clearPostFeeds();
const mib = n => (n / 1048576).toFixed(2);
console.log(`${count} posts, ${iterations} turns in ${ms.toFixed(2)} ms, ${copied} candidate references`);
if (globalThis.gc) console.log(`Active ${mib(loaded - before)} MiB, after switching feeds ${mib(retained)} MiB`);
assert.equal(copied, 2 * 8 * iterations, "reading copied more than the two eight-post windows");
// Allow substantial headroom for slower CI. Catch whole-feed retention
// and repeated scanning as well as unbounded slices.
if (globalThis.gc) assert.ok(retained < 12 * 1048576, "navigation retained too much of the previous feed");
assert.ok(ms < 350, "navigation time exceeded the regression budget");
