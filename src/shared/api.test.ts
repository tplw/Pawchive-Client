import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { api } from "./api";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("serializes offline walks and delivers a fresh snapshot to overlapping callers", async () => {
  const bridge = vi.mocked(invoke);
  let finish!: () => void;
  bridge.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve([{ id: "before" }]);
  })).mockResolvedValue([{ id: "after" }]);
  const first = api.listDownloads(true);
  const later = Array.from({ length: 10 }, () => api.listDownloads(true));
  expect(bridge).toHaveBeenCalledTimes(1);
  finish();
  expect(await first).toEqual([{ id: "before" }]);
  for (const request of later) expect(await request).toEqual([{ id: "after" }]);
  expect(bridge).toHaveBeenCalledTimes(2);
});

it("does not retain a local URL beyond the server's registration capacity", async () => {
  const bridge = vi.mocked(invoke);
  bridge.mockReset().mockResolvedValueOnce("first").mockResolvedValue("fresh");
  expect(await api.localMediaUrl("/0.jpg")).toBe("first");
  for (let i = 1; i <= 256; i++) await api.localMediaUrl("/" + i + ".jpg");
  expect(await api.localMediaUrl("/0.jpg")).toBe("fresh");
});

it("asks the backend to check the local server on image retry only", async () => {
  const bridge = vi.mocked(invoke);
  bridge.mockReset().mockResolvedValueOnce("old").mockResolvedValue("renewed");
  const path = "/Downloads/69.png";
  expect(await api.localMediaUrl(path)).toBe("old");
  expect(bridge).toHaveBeenLastCalledWith("local_media_url", { path });
  expect(await api.localMediaUrl(path, { fresh: true })).toBe("renewed");
  expect(bridge).toHaveBeenLastCalledWith("local_media_url", { path, fresh: true });
  expect(await api.localMediaUrl(path)).toBe("renewed");
  expect(bridge).toHaveBeenCalledTimes(2);
});
