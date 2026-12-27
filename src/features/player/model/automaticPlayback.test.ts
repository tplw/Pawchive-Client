import { afterEach, describe, expect, it, vi } from "vitest";
import { AutomaticPlan } from "./automaticPlayback";

function file(id: string, extension = "mkv") {
  return {
    id, fileName: "Private title." + extension, mediaKind: "video" as const,
    url: "https://drive.google.com/file/d/" + id + "?key=private",
  };
}

function played(seconds: number, videoWidth = 640) {
  return { videoWidth, seeking: false, played: { length: 1, start: () => 100, end: () => 100 + seconds } };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.useRealTimers();
});

describe("Automatic playback", () => {
  it("needs a displayed frame and a real interval of playback to remember a file", () => {
    const item = file("one", "mp4");
    const plan = new AutomaticPlan(item);
    plan.confirm(played(10, 0));
    plan.confirm(played(0.5));
    plan.confirm({ ...played(30), seeking: true });
    expect(new AutomaticPlan(item).webFirst).toBe(false);
    plan.confirm(played(6));
    expect(new AutomaticPlan(item).webFirst).toBe(true);
    expect(plan.webFirst).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it("needs distinct files for a provider hint, stores only its expiry and revokes a bad hint", () => {
    vi.useFakeTimers();
    const a = file("a");
    const b = file("b");
    const c = file("c");
    for (let i = 0; i < 3; ++i) new AutomaticPlan(a).confirm(played(8));
    expect(new AutomaticPlan(b).webFirst).toBe(false);
    new AutomaticPlan(b).confirm(played(8));
    expect(new AutomaticPlan(c).webFirst).toBe(true);
    expect(new AutomaticPlan({ ...c, url: "https://www.dropbox.com/d/other" }).webFirst).toBe(false);
    expect(new AutomaticPlan(file("d", "mp4")).webFirst).toBe(false);
    expect(new AutomaticPlan({ ...a, localPath: "/downloads/foo.mkv" }).webFirst).toBe(false);
    expect(localStorage.length).toBe(1);
    const key = localStorage.key(0)!;
    expect(key).toMatch(/^pawchive-engine-hint:[^:]+:googleDrive:video:mkv$/);
    expect(localStorage.getItem(key)).toEqual(String(Date.now() + 7 * 86400000));
    new AutomaticPlan(c).reject();
    expect(new AutomaticPlan(c).webFirst).toBe(false);
    expect(new AutomaticPlan(a).webFirst).toBe(true);
    expect(localStorage.length).toBe(0);
    new AutomaticPlan(a).reject();
    expect(new AutomaticPlan(a).webFirst).toBe(false);
  });

  it("expires stale hints and keeps storage failures nonfatal", () => {
    vi.useFakeTimers();
    new AutomaticPlan(file("e", "avi")).confirm(played(6));
    new AutomaticPlan(file("f", "avi")).confirm(played(6));
    expect(new AutomaticPlan(file("g", "avi")).webFirst).toBe(true);
    vi.advanceTimersByTime(8 * 86400000);
    expect(new AutomaticPlan(file("g", "avi")).webFirst).toBe(false);
    expect(new AutomaticPlan(file("e", "avi")).webFirst).toBe(false);
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw Error("private"); });
    const plan = new AutomaticPlan(file("h", "avi"));
    expect(plan.webFirst).toBe(false);
    plan.confirm(played(8));
    plan.reject();
  });
});
