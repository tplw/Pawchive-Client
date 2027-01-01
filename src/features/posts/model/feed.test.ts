import { describe, expect, it } from "vitest";
import type { CreatorSummary, PostSummary } from "../../../shared/types";
import { visibleCreators } from "../../creators/model/feed";
import { discoverItems, visiblePosts } from "./feed";

function post(id: string, title: string): PostSummary {
  return {
    id,
    service: "patreon",
    user: "creator",
    title,
  } as PostSummary;
}

function creator(id: string, name: string): CreatorSummary {
  return { id, service: "patreon", name } as CreatorSummary;
}

const blocked = [{ service: "patreon", id: "blocked", name: "Blocked" }];

describe("visible feed helpers", () => {
  it("reuses Discover order for unchanged pages and respects block and service changes", () => {
    const one = post("1", "first");
    const two = { ...post("2", "second"), service: "fanbox", user: "blocked" };
    const pages = [{ items: [one, two], offset: 0, hasMore: false }];
    const items = discoverItems(pages, blocked, "");
    expect(items).toEqual([one, two]);
    expect(discoverItems(pages, blocked, "")).toBe(items);
    expect(discoverItems(pages, blocked, "fanbox")).toEqual([two]);
    const updated = [{ ...blocked[0], service: "FanBox", id: "BLOCKED" }];
    expect(discoverItems(pages, updated, "fanbox")).toEqual([]);
    expect(discoverItems([{ ...pages[0], items: [one] }], updated, "")).toEqual([one]);
  });

  it("removes blocked posts and keeps the last duplicate", () => {
    expect(
      visiblePosts(
        [post("1", "first"), post("2", "second"), post("1", "last")],
        blocked,
      ).map((item) => item.title),
    ).toEqual(["last", "second"]);
  });

  it("removes blocked creators and deduplicates by id", () => {
    expect(
      visibleCreators(
        [creator("creator", "One"), creator("blocked", "Blocked"), creator("creator", "Two")],
        blocked,
      ).map((item) => item.name),
    ).toEqual(["Two"]);
  });
});
