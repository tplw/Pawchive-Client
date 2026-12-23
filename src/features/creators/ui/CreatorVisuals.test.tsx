import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { FALLBACK_CONFIG } from "../../../shared/lib/constants";
import { DeferGridImages } from "../../../shared/CardGrid";
import { CreatorAvatar, CreatorBanner } from "./CreatorVisuals";

describe("creator avatar", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps deferred artwork black and borderless during a fast scroll", () => {
    const { container } = render(
      <DeferGridImages.Provider value={true}>
        <CreatorBanner service="patreon" id="42" />
        <CreatorAvatar service="patreon" id="42" name="Ada Lovelace" />
      </DeferGridImages.Provider>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.firstElementChild).toHaveClass("bg-black");
    const avatar = screen.getByText("AL").parentElement;
    expect(avatar).toHaveClass("bg-black");
    expect(avatar).not.toHaveClass("border");
  });

  it("hides an empty image frame until the avatar has pixels", () => {
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    const { container } = render(
      <CreatorAvatar service="patreon" id="42" name="Ada Lovelace" />,
    );
    const image = container.querySelector("img")!;
    expect(image).toHaveClass("invisible", "[&:not([src])]:invisible");
    expect(screen.getByText("AL")).not.toHaveClass("invisible");
    fireEvent.load(image);
    expect(image).not.toHaveClass("invisible");
    expect(screen.getByText("AL")).toHaveClass("invisible");
  });

  it("shows initials behind a cached profile image", () => {
    useAppStore.setState({ config: FALLBACK_CONFIG });
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(
      true,
    );

    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(160);
    const { container } = render(
      <CreatorAvatar service="patreon" id="42" name="Ada Lovelace" />,
    );

    expect(screen.getByText("AL")).toBeInTheDocument();
    expect(container.querySelector("img")).toHaveClass("opacity-100");
  });

  it("falls back to initials when the image fails", () => {
    useAppStore.setState({ config: FALLBACK_CONFIG });

    const { container } = render(
      <CreatorAvatar service="patreon" id="42" name="Ada Lovelace" />,
    );
    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    fireEvent.error(image!);

    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("AL")).not.toHaveClass("invisible");
  });
});

describe("creator banner", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the fallback visible when a completed banner has no image data", () => {
    useAppStore.setState({ config: FALLBACK_CONFIG });
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);

    const { container } = render(
      <CreatorBanner service="patreon" id="42" />,
    );
    const banner = container.querySelector("img")!;

    expect(banner).toHaveClass("invisible");
    expect(banner).toHaveAttribute("alt", "");
    fireEvent.load(banner);
    expect(banner).toHaveClass("opacity-100");
    fireEvent.error(banner);
    expect(container.querySelector("img")).toBeNull();
  });
});
