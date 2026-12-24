import { act, render, waitFor } from "@testing-library/react";
import { usePlayerStore } from "../../player/model/store";
import { describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import type { Attachment } from "../../../shared/types";
import { AttachmentMeta } from "./AttachmentMeta";

vi.mock("../../../shared/api", () => ({
  api: { resolveMedia: vi.fn(), localMediaUrl: vi.fn(), getMediaSize: vi.fn().mockResolvedValue(null), getImageDimensions: vi.fn().mockResolvedValue(null) },
}));

const attachment: Attachment = {
  url: "https://file.pawchive.pw/data/clip.mp4", path: "clip.mp4", name: "Clip",
  provider: "pawchive", kind: "video", ext: "mp4", previewOnly: false, thumbnailUrl: null,
};

describe("attachment dimensions", () => {
  it("releases background video probes during playback and resumes them on pause", () => {
    const create = vi.spyOn(document, "createElement");
    const videos = () => create.mock.results.map(({ value }) => value)
      .filter((value) => value instanceof HTMLVideoElement);
    try {
      render(<AttachmentMeta attachment={attachment} />);
      const first = videos()[0];
      expect(first.src).toBe(attachment.url);
      act(() => usePlayerStore.getState().setPlaying(true));
      expect(first.hasAttribute("src")).toBe(false);
      expect(videos()).toHaveLength(1);
      act(() => usePlayerStore.getState().setPlaying(false));
      expect(videos()[1].src).toBe(attachment.url);
    } finally {
      act(() => usePlayerStore.getState().setPlaying(false));
      create.mockRestore();
    }
  });

  it("skips unavailable media", () => {
    render(<AttachmentMeta attachment={{ ...attachment, unavailable: true, kind: "image" }} />);
    expect(api.getImageDimensions).not.toHaveBeenCalled();
  });

  it("releases a pending video decoder when unmounted", () => {
    const create = vi.spyOn(document, "createElement");
    try {
      const { unmount } = render(<AttachmentMeta attachment={attachment} />);
      const video = create.mock.results.find(({ value }) => value instanceof HTMLVideoElement)?.value;
      expect(video.src).toBe(attachment.url);
      unmount();
      expect(video.hasAttribute("src")).toBe(false);
      expect(video.onloadedmetadata).toBeNull();
    } finally {
      create.mockRestore();
    }
  });
});

it("does not probe offscreen attachments", () => {
  vi.clearAllMocks();
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  try {
    render(<AttachmentMeta attachment={{ ...attachment, kind: "image", url: "https://example.org/off.jpg" }} />);
    expect(api.getMediaSize).not.toHaveBeenCalled();
    expect(api.getImageDimensions).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("bounds simultaneous decoders on large posts", () => {
  const create = vi.spyOn(document, "createElement");
  try {
    render(<>{Array.from({ length: 12 }, (_, i) =>
      <AttachmentMeta key={i} attachment={{ ...attachment, url: attachment.url + i }} />)}</>);
    expect(create.mock.results.filter(({ value }) => value instanceof HTMLVideoElement).length).toBeLessThanOrEqual(4);
  } finally {
    create.mockRestore();
  }
});

it("reads downloaded image dimensions and size locally", async () => {
  const localPath = "/Downloads/image.jpg";
  const source = "http://127.0.0.1:80/media/download";
  vi.clearAllMocks();
  vi.mocked(api.localMediaUrl).mockResolvedValue(source);
  vi.mocked(api.getImageDimensions).mockResolvedValueOnce({ width: 800, height: 600 });
  const head = vi.fn().mockResolvedValue(new Response(null, { headers: { "content-length": "1024" } }));
  vi.stubGlobal("fetch", head);
  try {
    const view = render(<AttachmentMeta attachment={{ ...attachment, kind: "image", localPath }} />);
    await waitFor(() => expect(view.container.textContent).toContain("800×600"));
    expect(head).toHaveBeenCalledWith(source, expect.objectContaining({ method: "HEAD" }));
    expect(api.getImageDimensions).toHaveBeenCalledWith(attachment.url, expect.any(AbortSignal), localPath);
    expect(api.getMediaSize).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  ["pawchive", "https://file.pawchive.pw/data/751875697.mp4"],
  ["googleDrive", "https://drive.google.com/file/d/video/view"],
] as const)("shows %s video size during playback without starting a decoder", async (provider, url) => {
  vi.clearAllMocks();
  vi.mocked(api.getMediaSize).mockResolvedValueOnce(45313034);
  usePlayerStore.getState().setPlaying(true);
  const create = vi.spyOn(document, "createElement");
  const view = render(<AttachmentMeta attachment={{ ...attachment, provider, url }} />);
  try {
    await waitFor(() => expect(view.container.textContent).toContain("43.2 MB"));
    expect(api.getMediaSize).toHaveBeenCalledWith(url, expect.any(AbortSignal));
    expect(api.resolveMedia).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalledWith("video");
  } finally {
    view.unmount();
    create.mockRestore();
    usePlayerStore.getState().setPlaying(false);
    vi.mocked(api.getMediaSize).mockReset().mockResolvedValue(null);
  }
});

it("shows the download size while video dimensions are still pending", async () => {
  const downloadUrl = "https://file.pawchive.pw/data/original.mp4";
  vi.mocked(api.getMediaSize).mockResolvedValueOnce(2048);
  const view = render(<AttachmentMeta attachment={{ ...attachment, downloadUrl }} />);
  await waitFor(() => expect(view.container.textContent).toContain("2.00 KB"));
  expect(api.getMediaSize).toHaveBeenCalledWith(downloadUrl, expect.any(AbortSignal));
});

it("reuses the cloud file size from video resolution without a separate size request", async () => {
  vi.clearAllMocks();
  const url = "https://drive.google.com/file/d/another/view";
  vi.mocked(api.resolveMedia).mockResolvedValueOnce({
    url: "http://127.0.0.1/media/cloud", name: "clip.mp4", size: 4096,
    provider: "googleDrive", kind: "video",
  });
  const view = render(<AttachmentMeta attachment={{ ...attachment, url, provider: "googleDrive" }} />);
  await waitFor(() => expect(view.container.textContent).toContain("4.00 KB"));
  expect(api.getMediaSize).not.toHaveBeenCalled();
});
