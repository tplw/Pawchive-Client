import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Attachment } from "../../../shared/types";
import { PostAttachments } from "./PostAttachments";

const locked: Attachment = {
  name: "MEGA password-protected link",
  path: "https://mega.nz/#P!protected",
  url: "https://mega.nz/#P!protected",
  downloadUrl: "https://mega.nz/#P!protected",
  thumbnailUrl: null,
  kind: "other",
  provider: "mega",
  ext: "",
  previewOnly: false,
  locked: true,
};

function renderAttachments(onUnlock: (attachment: Attachment) => void) {
  return render(
    <PostAttachments
      count={1}
      images={[]}
      playable={[]}
      documents={[locked]}
      disabled={false}
      onViewImage={() => undefined}
      onPlay={() => undefined}
      onQueue={() => undefined}
      onAddToPlaylist={() => undefined}
      onDownload={() => undefined}
      onOpenFile={() => undefined}
      onUnlock={onUnlock}
    />,
  );
}

describe("locked post attachments", () => {
  it("shows a lock action instead of playback actions", () => {
    const onUnlock = vi.fn();
    renderAttachments(onUnlock);
    expect(screen.getByText("password protected")).toBeInTheDocument();
    expect(screen.getByText("Locked")).toBeInTheDocument();
    expect(screen.queryByLabelText("Download")).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Unlock link"));
    expect(onUnlock).toHaveBeenCalledWith(locked);
  });

  it("marks unavailable files and disables their actions", () => {
    const unavailable: Attachment = {
      ...locked,
      name: "mega-7W4SFZLa",
      kind: "video",
      locked: false,
      unavailable: true,
    };
    render(
      <PostAttachments
        count={1}
        images={[]}
        playable={[unavailable]}
        documents={[]}
        disabled={false}
        onViewImage={() => undefined}
        onPlay={() => undefined}
        onQueue={() => undefined}
        onAddToPlaylist={() => undefined}
        onDownload={() => undefined}
        onOpenFile={() => undefined}
        onUnlock={() => undefined}
      />,
    );

    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.getByText("file unavailable")).toBeInTheDocument();
    expect(screen.queryByLabelText("Add to queue")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Download")).not.toBeInTheDocument();
    expect(
      screen.getByText("mega-7W4SFZLa").closest("[data-unavailable]"),
    ).toHaveAttribute("data-unavailable", "true");
  });

  it("keeps images and other providers active when Pawchive files are blocked", () => {
    const archive: Attachment = {
      ...locked,
      name: "archive.mp4",
      path: "/aa/bb/archive.mp4",
      url: "https://file.pawchive.pw/data/aa/bb/archive.mp4",
      kind: "video",
      provider: "pawchive",
      locked: false,
    };
    const archiveImage: Attachment = {
      ...archive,
      name: "archive.jpg",
      path: "/aa/bb/archive.jpg",
      url: "https://file.pawchive.pw/data/aa/bb/archive.jpg",
      kind: "image",
      ext: "jpg",
    };
    const drive: Attachment = {
      ...locked,
      name: "drive.mp4",
      path: "https://drive.google.com/file/d/abc/view",
      url: "https://drive.google.com/file/d/abc/view",
      kind: "video",
      provider: "googleDrive",
      locked: false,
    };
    render(
      <PostAttachments
        count={3}
        images={[archiveImage]}
        playable={[archive, drive]}
        documents={[]}
        disabled={false}
        isAttachmentDisabled={(attachment) =>
          attachment.provider === "pawchive" && attachment.kind !== "image"
        }
        onViewImage={() => undefined}
        onPlay={() => undefined}
        onQueue={() => undefined}
        onAddToPlaylist={() => undefined}
        onDownload={() => undefined}
        onOpenFile={() => undefined}
        onUnlock={() => undefined}
      />,
    );

    expect(
      screen.getByText("archive.mp4").closest("[data-disabled]"),
    ).toHaveAttribute("data-disabled", "true");
    expect(screen.getByText("drive.mp4").closest("[data-disabled]")).toBeNull();
    expect(
      screen.getByText("archive.jpg").closest("[data-disabled]"),
    ).toBeNull();
    expect(screen.getByLabelText("Download archive.jpg")).toBeInTheDocument();
    expect(screen.getByLabelText("Download")).toBeInTheDocument();
  });

  it("shows a loading state while provider metadata is resolving", () => {
    const onUnlock = vi.fn();
    render(
      <PostAttachments
        count={1}
        images={[]}
        playable={[]}
        documents={[{ ...locked, locked: false, resolving: true }]}
        disabled={false}
        onViewImage={() => undefined}
        onPlay={() => undefined}
        onQueue={() => undefined}
        onAddToPlaylist={() => undefined}
        onDownload={() => undefined}
        onOpenFile={() => undefined}
        onUnlock={onUnlock}
      />,
    );
    expect(screen.getByText("loading provider info…")).toBeInTheDocument();
    expect(screen.queryByLabelText("Download")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Unlock link")).not.toBeInTheDocument();
    expect(
      screen.getByText("loading provider info…").closest("[aria-busy]"),
    ).toHaveAttribute("aria-busy", "true");
  });
});
