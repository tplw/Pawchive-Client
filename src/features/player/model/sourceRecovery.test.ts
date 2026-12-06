import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../../shared/types";
import {
  decideSourceRecovery,
  isHlsUrl,
  type SourceFailure,
  type TriedFallbacks,
} from "./sourceRecovery";

const item: QueueItem = {
  id: "patreon:1:2:/aa/bb/clip.mp4",
  url: "https://file.pawchive.pw/data/aa/bb/clip.mp4",
  filePath: "/aa/bb/clip.mp4",
  fileName: "clip.mp4",
  mediaKind: "video",
  title: "Clip",
  creatorName: "Ada",
  artwork: null,
  service: "patreon",
  creatorId: "1",
  postId: "2",
};

const localItem: QueueItem = {
  ...item,
  id: "patreon:1:2:local:/downloads/clip.mp4",
  localPath: "/downloads/clip.mp4",
};

const providerItem: QueueItem = {
  ...item,
  id: "patreon:1:3:https://cloud.example.com/s/abcdef123456",
  url: "https://cloud.example.com/s/abcdef123456",
  filePath: "https://cloud.example.com/s/abcdef123456",
  fileName: "share.mp4",
  postId: "3",
};

const hlsItem: QueueItem = {
  ...item,
  id: "patreon:1:2:/d/hash/clip.mp4",
  url: "https://t1.pawchive.pw/v/hash/master.m3u8?e=1&s=abc",
  downloadUrl: "https://t1.pawchive.pw/d/hash/clip.mp4?e=1&s=xyz",
  filePath: "/d/hash/clip.mp4",
};

const LOOPBACK = "http://127.0.0.1:1/media/current";

function tried(overrides: Partial<TriedFallbacks> = {}): TriedFallbacks {
  return {
    hls: false,
    local: false,
    provider: false,
    proxy: false,
    ...overrides,
  };
}

function failure(overrides: Partial<SourceFailure> = {}): SourceFailure {
  return {
    code: undefined,
    item,
    source: item.url,
    attempts: tried(),
    transcodeEnabled: false,
    ...overrides,
  };
}

describe("source recovery", () => {
  it("ignores an error before a source is set", () => {
    expect(decideSourceRecovery(failure({ source: null }))).toEqual({
      type: "ignore",
    });
  });

  it("prefers the direct download when the HLS manifest fails", () => {
    expect(
      decideSourceRecovery(
        failure({ item: hlsItem, source: hlsItem.url, code: 4 }),
      ),
    ).toEqual({ type: "hls", url: hlsItem.downloadUrl });
  });

  it("does not repeat the HLS fallback", () => {
    expect(
      decideSourceRecovery(
        failure({
          item: hlsItem,
          source: hlsItem.url,
          code: 4,
          attempts: tried({ hls: true }),
        }),
      ),
    ).toMatchObject({ type: "fail" });
  });

  it("refreshes a downloaded loopback source once", () => {
    expect(
      decideSourceRecovery(
        failure({ item: localItem, source: LOOPBACK, code: 2 }),
      ),
    ).toEqual({ type: "local", localPath: "/downloads/clip.mp4" });
  });

  it("does not refresh a downloaded source twice", () => {
    const action = decideSourceRecovery(
      failure({
        item: localItem,
        source: LOOPBACK,
        code: 2,
        attempts: tried({ local: true }),
      }),
    );
    expect(action).toMatchObject({ type: "fail" });
  });

  it("refreshes a provider-backed loopback source once", () => {
    expect(
      decideSourceRecovery(
        failure({ item: providerItem, source: LOOPBACK, code: 4 }),
      ),
    ).toEqual({ type: "provider", url: providerItem.url });
  });

  it("does not refresh a provider source twice", () => {
    const action = decideSourceRecovery(
      failure({
        item: providerItem,
        source: LOOPBACK,
        code: 4,
        attempts: tried({ provider: true }),
      }),
    );
    expect(action).toMatchObject({ type: "fail" });
  });

  it("proxies a direct HTTPS source after a network error", () => {
    expect(decideSourceRecovery(failure({ code: 2 }))).toEqual({
      type: "proxy",
      url: item.url,
      providerUrl: item.url,
    });
  });

  it("proxies a direct source after an aborted stream", () => {
    expect(decideSourceRecovery(failure({ code: 1 }))).toEqual({
      type: "proxy",
      url: item.url,
      providerUrl: item.url,
    });
  });

  it("does not proxy the same direct source twice", () => {
    const action = decideSourceRecovery(
      failure({ code: 2, attempts: tried({ proxy: true }) }),
    );
    expect(action).toMatchObject({ type: "fail" });
  });

  it("transcodes a codec failure from a loopback source when enabled", () => {
    expect(
      decideSourceRecovery(
        failure({ source: LOOPBACK, code: 4, transcodeEnabled: true }),
      ),
    ).toMatchObject({ type: "transcode" });
  });

  it("surfaces the unsupported message when transcoding is disabled", () => {
    const action = decideSourceRecovery(
      failure({ source: LOOPBACK, code: 4 }),
    );
    expect(action).toMatchObject({
      type: "fail",
      message: expect.stringContaining("container or codec"),
    });
  });

  it("surfaces the interrupted message for a network error", () => {
    const action = decideSourceRecovery(
      failure({ source: LOOPBACK, code: 2 }),
    );
    expect(action).toMatchObject({
      type: "fail",
      message: expect.stringContaining("stream was interrupted"),
    });
  });

  it("surfaces the decode message for a decode error", () => {
    const action = decideSourceRecovery(
      failure({ source: LOOPBACK, code: 3 }),
    );
    expect(action).toMatchObject({
      type: "fail",
      message: expect.stringContaining("could not be decoded"),
    });
  });

  it("surfaces the generic message for an unknown error", () => {
    const action = decideSourceRecovery(
      failure({ source: LOOPBACK, code: 1 }),
    );
    expect(action).toEqual({
      type: "fail",
      message: "The media could not be played.",
    });
  });

  it("does not proxy an HLS manifest without a direct fallback", () => {
    const hlsOnly: QueueItem = {
      ...hlsItem,
      downloadUrl: undefined,
    };
    const action = decideSourceRecovery(
      failure({ item: hlsOnly, source: hlsOnly.url, code: 4 }),
    );
    expect(action).toMatchObject({ type: "fail" });
  });

  it("recognizes HLS manifests with query strings", () => {
    expect(isHlsUrl("https://cdn.example/master.m3u8?e=1&s=abc")).toBe(true);
    expect(isHlsUrl("https://cdn.example/clip.mp4")).toBe(false);
  });
});
