import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CreatorFilterModal } from "./CreatorFilterModal";

const filter = {
  audioOnly: false,
  mediaFilter: "all" as const,
  hideUnavailable: false,
  overrideGlobalKeywords: false,
  keywords: [],
};

describe("creator filter modal", () => {
  it("groups the controls under clear headings", () => {
    render(
      <CreatorFilterModal
        open
        onClose={() => undefined}
        name="Test creator"
        filter={filter}
        keywordText=""
        autoAudioOnly={false}
        effectiveFilter={filter}
        onUpdateFilter={() => undefined}
        onClear={() => undefined}
        onKeywordsChange={() => undefined}
      />,
    );

    expect(screen.getByText("Creator")).toBeInTheDocument();
    expect(screen.getByText("Posts")).toBeInTheDocument();
    expect(screen.getByText("Comic mode")).toBeInTheDocument();
    expect(screen.getByText("Keywords")).toBeInTheDocument();
    expect(screen.queryByText("ASMR creator")).not.toBeInTheDocument();
    expect(screen.getAllByDisplayValue("Use main setting")).toHaveLength(5);
  });

  it("uses main settings until Post media and unavailable are overridden", () => {
    const onUpdateFilter = vi.fn();
    render(
      <CreatorFilterModal
        open
        onClose={() => undefined}
        name="Test creator"
        filter={filter}
        keywordText=""
        autoAudioOnly={false}
        effectiveFilter={{ ...filter, hideUnavailable: true }}
        onUpdateFilter={onUpdateFilter}
        onClear={() => undefined}
        onKeywordsChange={() => undefined}
      />,
    );

    const media = screen
      .getByText("Post media")
      .closest("label")
      ?.querySelector("select");
    expect(media).toHaveDisplayValue("Use main setting");
    fireEvent.change(media!, { target: { value: "filesOnly" } });
    expect(onUpdateFilter).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaFilter: "filesOnly",
        mediaFilterOverride: true,
      }),
    );

    const hide = screen.getByRole("switch", {
      name: "Hide unavailable posts",
    });
    expect(hide).toHaveAttribute("aria-checked", "true");
    fireEvent.click(hide);
    expect(onUpdateFilter).toHaveBeenCalledWith(
      expect.objectContaining({
        hideUnavailable: false,
        hideUnavailableOverride: true,
      }),
    );

    const showFiltered = screen
      .getByText("Show filtered posts")
      .closest("label")
      ?.querySelector("select");
    expect(showFiltered).not.toBeNull();
    fireEvent.change(showFiltered!, { target: { value: "on" } });
    expect(onUpdateFilter).toHaveBeenCalledWith(
      expect.objectContaining({ showFilteredPosts: true }),
    );
  });

  it("stores a per-creator cloud drive override", () => {
    const onUpdateFilter = vi.fn();
    render(
      <CreatorFilterModal
        open
        onClose={() => undefined}
        name="Test creator"
        filter={filter}
        keywordText=""
        autoAudioOnly={false}
        effectiveFilter={filter}
        onUpdateFilter={onUpdateFilter}
        onClear={() => undefined}
        onKeywordsChange={() => undefined}
      />,
    );

    const select = screen
      .getByText("Cloud drive info")
      .closest("label")
      ?.querySelector("select");
    expect(select).not.toBeNull();
    fireEvent.change(select!, { target: { value: "on" } });

    expect(onUpdateFilter).toHaveBeenCalledWith(
      expect.objectContaining({ fetchDriveInfo: true }),
    );
  });
});
