import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import type { DownloadRecord } from "../../../shared/types";
import { DownloadRow } from "./DownloadRow";

const device = vi.hoisted(() => ({ ios: true }));
vi.mock("../../../shared/lib/platform", async importOriginal => ({
  ...await importOriginal<typeof import("../../../shared/lib/platform")>(),
  isMobile: true, isDesktop: false,
  get isIos() { return device.ios; },
  get isAndroid() { return !device.ios; },
}));

const record: DownloadRecord = {
  id: "dl", url: "https://file.pawchive.pw/data/photo.jpg",
  thumbnailUrl: "https://img.pawchive.pw/thumbnail/data/photo.jpg",
  filePath: "/Downloads/photo.jpg", fileName: "photo.jpg", title: "Photo",
  mediaKind: "image", creatorName: "Ada", service: "fanbox", creatorId: "7", postId: "99",
  playlistId: null, totalBytes: 4096, downloadedBytes: 4096, status: "completed",
  error: null, createdAt: 1, updatedAt: 1,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["iOS", "Android"])("opens the downloaded original and renews expired links on %s", async platform => {
  device.ios = platform === "iOS";
  const old = "http://127.0.0.1:1234/media/expired";
  const fresh = "http://127.0.0.1:1234/media/original";
  const local = vi.spyOn(api, "localMediaUrl").mockImplementation(async (_, options) => options?.fresh ? fresh : old);
  vi.spyOn(api, "setActiveMedia").mockResolvedValue(undefined);
  vi.spyOn(api, "setMediaRotation").mockResolvedValue(undefined);
  vi.spyOn(api, "setStatusBarHidden").mockResolvedValue(undefined);
  const request = vi.fn();
  vi.stubGlobal("XMLHttpRequest", class {
    open(_method: string, src: string) { request(src); }
    send() {}
    abort() {}
  });
  render(<QueryClientProvider client={new QueryClient()}><DownloadRow record={record} /></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "View image" }));
  const viewer = within(await screen.findByRole("dialog", { name: "Image viewer" }));
  await waitFor(() => expect(viewer.getByAltText("Photo")).toHaveAttribute("src", old));
  fireEvent.error(viewer.getByAltText("Photo"));
  await waitFor(() => expect(viewer.getByAltText("Photo")).toHaveAttribute("src", fresh));
  expect(local).toHaveBeenCalledWith(record.filePath, { fresh: true });
  fireEvent.error(viewer.getByAltText("Photo"));
  expect(viewer.getByText("This image could not be loaded")).toBeVisible();
  const resumed = "http://127.0.0.1:5678/media/resumed";
  local.mockResolvedValue(resumed);
  fireEvent(window, new Event("pawchive:rebound"));
  await waitFor(() => expect(viewer.getByAltText("Photo")).toHaveAttribute("src", resumed));
  fireEvent.load(viewer.getByAltText("Photo"));
  expect(viewer.getByAltText("Photo")).toBeVisible();
  expect(request).not.toHaveBeenCalled();
});
