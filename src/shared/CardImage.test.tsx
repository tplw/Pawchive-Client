import { render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CardImage, publicArtwork } from "./CardImage";
import { api } from "./api";
import { useAppStore } from "../app/store";

vi.mock("./api", () => ({ api: { getCardArtwork: vi.fn() } }));
const url = "https://pawchive.pw/icons/patreon/42";
const settings = useAppStore.getState().settings;
afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({ settings });
});

it("bypasses signed, external and provider URLs", () => {
  expect(publicArtwork(url)).toBe(true);
  for (const value of [url + "?token=x", url + "#key", "https://other.example/icons/id"]) {
    expect(publicArtwork(value)).toBe(false);
  }
});

it("shares a visible request until its last consumer unmounts", async () => {
  vi.stubGlobal("indexedDB", {
    open: () => {
      throw new Error("storage disabled");
    },
  });
  vi.stubGlobal("createImageBitmap", vi.fn());
  vi.mocked(api.getCardArtwork).mockImplementation(() => new Promise(() => {}));
  useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
  const first = render(<CardImage src={url} alt="first" />);
  const second = render(<CardImage src={url} alt="second" />);
  await waitFor(() => expect(api.getCardArtwork).toHaveBeenCalledTimes(1));
  const signal = vi.mocked(api.getCardArtwork).mock.calls[0][1];
  first.unmount();
  expect(signal.aborted).toBe(false);
  second.unmount();
  expect(signal.aborted).toBe(true);
});
