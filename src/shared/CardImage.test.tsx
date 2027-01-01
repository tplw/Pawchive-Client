import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAppStore } from "../app/store";
import { CardImage } from "./CardImage";

const settings = useAppStore.getState().settings;
afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({ settings });
});

it.each([
  "https://pawchive.pw/icons/patreon/42",
  "https://pawchive.pw/banners/patreon/42",
  "https://img.pawchive.pw/thumbnail/data/cover.jpg",
])("loads %s directly with viewed-media caching enabled", (src) => {
  const open = vi.fn();
  vi.stubGlobal("indexedDB", { open });
  vi.stubGlobal("createImageBitmap", vi.fn());
  useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
  const { getByRole } = render(<CardImage src={src} alt="Artwork" />);
  expect(getByRole("img").getAttribute("src")).toBe(src);
  expect(open).not.toHaveBeenCalled();
});
