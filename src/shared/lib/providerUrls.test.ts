import { describe, expect, it } from "vitest";
import { isNextcloudShareUrl } from "./providerUrls";

describe("Nextcloud share link detection", () => {
  it("recognises modern, subdirectory and legacy links", () => {
    expect(
      isNextcloudShareUrl("https://cloud.example.com/s/abcdef123456"),
    ).toBe(true);
    expect(
      isNextcloudShareUrl(
        "https://cloud.example.com/nextcloud/index.php/s/abcdef123456/download?path=%2Fclip.mp4",
      ),
    ).toBe(true);
    expect(
      isNextcloudShareUrl(
        "https://cloud.example.com/public.php?service=files&t=abcdef123456",
      ),
    ).toBe(true);
  });

  it("does not claim ordinary pages or known providers", () => {
    expect(isNextcloudShareUrl("https://example.com/photos/abcdef123456")).toBe(
      false,
    );
    expect(isNextcloudShareUrl("https://example.com/s/short")).toBe(false);
    expect(
      isNextcloudShareUrl("https://www.dropbox.com/s/abcdef123456"),
    ).toBe(false);
    expect(
      isNextcloudShareUrl("https://gofile.io/d/abcdef123456"),
    ).toBe(false);
  });
});
