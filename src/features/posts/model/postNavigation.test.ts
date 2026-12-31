import { beforeEach, describe, expect, it } from "vitest";
import type { PostSummary } from "../../../shared/types";
import {
  activeFeedHasMore,
  clearPostFeeds,
  filterReasonInActiveFeed,
  comicWindow,
  neighborForPost,
  nextPostsInActiveFeed,
  postMayHaveImages,
  previousPostsInActiveFeed,
  rememberActivePostFeed,
  rememberPostFeed,
} from "./postNavigation";

function post(id: string): PostSummary {
  return {
    id,
    service: "patreon",
    user: "creator",
    title: id,
  } as PostSummary;
}

describe("filtered post navigation", () => {
  beforeEach(() => clearPostFeeds());

  it("finds the filter reason for the exact post in the active feed", () => {
    rememberActivePostFeed([{ ...post("a"), filteredOut: true, filterReason: "No audio" }, post("b")], false);
    expect(filterReasonInActiveFeed({ service: "patreon", creatorId: "creator", postId: "a" })).toBe("No audio");
    expect(filterReasonInActiveFeed({ service: "patreon", creatorId: "creator", postId: "b" })).toBeUndefined();
    expect(filterReasonInActiveFeed({ service: "fanbox", creatorId: "creator", postId: "a" })).toBeUndefined();
  });

  it("releases distant comic pages at whole-post boundaries in either direction", () => {
    const groups = Array.from({ length: 1500 }, (_, i) => ({
      service: "fanbox", creatorId: "a", postId: String(i),
    }));
    const pages = groups.flatMap(entry => Array.from({ length: 7 }, () => entry));
    for (const index of [0, 94, 5000, pages.length - 1]) {
      const { start, end } = comicWindow(pages, index);
      expect(start).toBeLessThanOrEqual(index);
      expect(end).toBeGreaterThan(index);
      expect(end - start).toBeLessThan(300);
      expect(start % 7).toBe(0);
      expect(end % 7).toBe(0);
      expect(pages.slice(start, end)[index - start]).toBe(pages[index]);
    }
    const singlePost = new Array(1000).fill(groups[0]);
    expect(comicWindow(singlePost, 732)).toEqual({ start: 0, end: 1000 });
  });

  it("requests bounded windows in feed order and forgets positions after a filter change", () => {
    const all = Array.from({ length: 100_001 }, (_, i) => post(String(i)));
    const mid = { service: "patreon", creatorId: "creator", postId: "50000" };
    rememberActivePostFeed(all, true);
    expect(nextPostsInActiveFeed(mid, 8).length).toBe(8);
    expect(previousPostsInActiveFeed(mid, 8).length).toBe(8);
    expect(previousPostsInActiveFeed(mid, 2)).toEqual(all.slice(49998, 50000));
    expect(nextPostsInActiveFeed(mid, 2)).toEqual(all.slice(50001, 50003));
    expect(nextPostsInActiveFeed({ ...mid, postId: "100000" }, 8)).toEqual([]);
    rememberActivePostFeed([all[50000], all[3]], false);
    expect(nextPostsInActiveFeed(mid, 8)).toEqual([all[3]]);
    expect(previousPostsInActiveFeed(mid, 8)).toEqual([]);
  });

  it("bounds retained IDs across large inactive feeds without trimming the current creator", () => {
    const all = Array.from({ length: 10_001 }, (_, i) => post(String(i)));
    for (let i = 0; i < 11; i++) {
      rememberPostFeed({ service: "fanbox", creatorId: String(i), visible: all, all, hasMore: false });
    }
    const next = (creatorId: string) => neighborForPost({
      service: "fanbox", creatorId, postId: "0", direction: 1, fallbackId: null,
    });
    expect(next("0")).toBeNull();
    expect(next("10")).toBe("1");
  });

  it("skips posts hidden by the creator feed", () => {
    rememberPostFeed({
      service: "patreon",
      creatorId: "creator",
      visible: [post("a"), post("c")],
      all: [post("a"), post("b"), post("c")],
      hasMore: false,
    });

    expect(
      neighborForPost({
        service: "patreon",
        creatorId: "creator",
        postId: "a",
        direction: 1,
        fallbackId: "b",
      }),
    ).toBe("c");
  });

  it("does not fall back to a known hidden neighbor", () => {
    rememberPostFeed({
      service: "patreon",
      creatorId: "creator",
      visible: [post("a")],
      all: [post("a"), post("b")],
      hasMore: false,
    });

    expect(
      neighborForPost({
        service: "patreon",
        creatorId: "creator",
        postId: "a",
        direction: 1,
        fallbackId: "b",
      }),
    ).toBeNull();
  });

  it("allows an archive neighbor beyond the loaded page", () => {
    rememberPostFeed({
      service: "patreon",
      creatorId: "creator",
      visible: [post("a")],
      all: [post("a")],
      hasMore: true,
    });

    expect(
      neighborForPost({
        service: "patreon",
        creatorId: "creator",
        postId: "a",
        direction: 1,
        fallbackId: "z",
      }),
    ).toBe("z");
  });

  it("uses the raw neighbor when no filtered feed is available", () => {
    expect(
      neighborForPost({
        service: "patreon",
        creatorId: "creator",
        postId: "a",
        direction: -1,
        fallbackId: "z",
      }),
    ).toBe("z");
  });

  it("returns the visible posts after the current post", () => {
    rememberActivePostFeed([post("a"), post("b"), post("c")], true);

    expect(
      nextPostsInActiveFeed({
        service: "patreon",
        creatorId: "creator",
        postId: "b",
      }).map((entry) => entry.id),
    ).toEqual(["c"]);
    expect(
      nextPostsInActiveFeed({
        service: "patreon",
        creatorId: "creator",
        postId: "missing",
      }),
    ).toEqual([]);
    expect(activeFeedHasMore()).toBe(true);
  });

  it("returns the visible posts before the current post", () => {
    rememberActivePostFeed([post("new"), post("current"), post("old")], false);

    expect(
      previousPostsInActiveFeed({
        service: "patreon",
        creatorId: "creator",
        postId: "current",
      }).map((entry) => entry.id),
    ).toEqual(["new"]);
    expect(
      previousPostsInActiveFeed({
        service: "patreon",
        creatorId: "creator",
        postId: "new",
      }),
    ).toEqual([]);
    expect(
      previousPostsInActiveFeed({
        service: "patreon",
        creatorId: "creator",
        postId: "missing",
      }),
    ).toEqual([]);
  });

  it("skips posts that cannot contain images", () => {
    expect(
      postMayHaveImages({
        ...post("a"),
        attachmentCount: 0,
        mediaKinds: [],
      }),
    ).toBe(false);
    expect(
      postMayHaveImages({
        ...post("b"),
        attachmentCount: 2,
        mediaKinds: ["audio"],
      }),
    ).toBe(false);
    expect(
      postMayHaveImages({
        ...post("c"),
        attachmentCount: 2,
        mediaKinds: [],
      }),
    ).toBe(true);
    expect(
      postMayHaveImages({
        ...post("d"),
        attachmentCount: 2,
        mediaKinds: ["image", "audio"],
      }),
    ).toBe(true);
    expect(
      postMayHaveImages({
        ...post("e"),
        attachmentCount: 2,
        mediaKinds: ["image"],
        unavailable: true,
      }),
    ).toBe(false);
  });

  it("treats the filtered creator feed as the active feed", () => {
    rememberPostFeed({
      service: "patreon",
      creatorId: "creator",
      visible: [post("a"), post("c")],
      all: [post("a"), post("b"), post("c")],
      hasMore: false,
    });

    expect(
      nextPostsInActiveFeed({
        service: "patreon",
        creatorId: "creator",
        postId: "a",
      }).map((entry) => entry.id),
    ).toEqual(["c"]);
    expect(activeFeedHasMore()).toBe(false);
  });
});
