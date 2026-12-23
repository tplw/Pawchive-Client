import { expect, it } from "vitest";
import { cachedProgress, clearProgressCache, rememberProgress } from "./progress";

it("bounds long sessions and keeps recently updated playback positions", () => {
  clearProgressCache();
  const save = (filePath: string) =>
    rememberProgress({ filePath, position: 10, duration: 60, updatedAt: 1 });
  for (let i = 0; i < 512; i++) save(String(i));
  save("0");
  save("512");
  expect(cachedProgress("1")).toBeNull();
  expect(cachedProgress("0")?.position).toBe(10);
  clearProgressCache();
});
