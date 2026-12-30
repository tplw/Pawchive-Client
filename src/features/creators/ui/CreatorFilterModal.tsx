import type { CreatorFilter } from "../../../shared/lib/creatorFilters";
import type { AsmrMode, MediaFilter } from "../../../shared/types";
import type { ReactNode } from "react";
import { Button, Field, Modal, Toggle } from "../../../shared/ui";

export function CreatorFilterModal({
  open,
  onClose,
  name,
  filter,
  keywordText,
  asmrExplanation,
  asmrMode,
  asmrHiddenCount,
  effectiveFilter,
  onUpdateFilter,
  onClear,
  onKeywordsChange,
}: {
  open: boolean;
  onClose: () => void;
  name: string;
  filter: CreatorFilter;
  keywordText: string;
  asmrExplanation?: string;
  asmrMode?: AsmrMode;
  asmrHiddenCount?: number;
  effectiveFilter: CreatorFilter;
  onUpdateFilter: (filter: CreatorFilter) => void;
  onClear: () => void;
  onKeywordsChange: (value: string) => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Creator filters"
      description={`Customize which posts appear for ${name}.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClear}>
            Clear filters
          </Button>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <FilterGroup title="Creator">
        <Field label="ASMR creator" hint={asmrExplanation}>
          <select
            aria-label="ASMR creator"
            className="h-9 w-full rounded-lg border border-line bg-base px-2.5 text-xs text-ink"
            value={filter.asmrOverride === undefined ? "auto" : filter.asmrOverride ? "always" : "never"}
            onChange={event => onUpdateFilter({
              ...filter,
              asmrOverride: event.target.value === "auto" ? undefined : event.target.value === "always",
            })}
          >
            <option value="auto">Automatic</option>
            <option value="always">Always mark as ASMR</option>
            <option value="never">Never mark as ASMR</option>
          </select>
        </Field>
        {asmrMode && <p className="text-xs text-muted">
          {asmrMode === "badgeOnly" ? "ASMR badge only" : asmrMode === "preferAudio" ? "Audio posts appear first" :
            `${asmrMode === "audioOnly" ? "Audio only" : "Audio and video"} · ${asmrHiddenCount} loaded posts filtered`}
        </p>}
        {asmrMode !== "audioOnly" && (
          <Toggle
            checked={filter.audioOnly}
            onChange={audioOnly => onUpdateFilter({ ...filter, audioOnly })}
            label="Audio only"
            description="Only show posts that include an audio attachment."
          />
        )}
        <Field
          label="Cloud drive info"
          hint="Follows the main Settings option until you override it here. ASMR media filters and Audio only also resolve pending posts."
        >
          <select
            value={
              filter.fetchDriveInfo === undefined
                ? "default"
                : filter.fetchDriveInfo
                  ? "on"
                  : "off"
            }
            onChange={(event) => {
              const value = event.target.value;
              onUpdateFilter({
                ...filter,
                fetchDriveInfo:
                  value === "default" ? undefined : value === "on",
              });
            }}
            className="h-9 w-full rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
          >
            <option value="default">Use main setting</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </Field>
        </FilterGroup>
        <FilterGroup title="Posts">
        <Field
          label="Post media"
          hint="Follows the main Settings option until you override it here."
        >
          <select
            value={filter.mediaFilterOverride ? filter.mediaFilter : "default"}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "default") {
                onUpdateFilter({ ...filter, mediaFilterOverride: undefined });
              } else {
                onUpdateFilter({
                  ...filter,
                  mediaFilter: value as MediaFilter,
                  mediaFilterOverride: true,
                });
              }
            }}
            className="h-9 w-full rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
          >
            <option value="default">Use main setting</option>
            <option value="all">All posts</option>
            <option value="filesAndPictures">Files and pictures</option>
            <option value="filesOnly">Files only</option>
          </select>
        </Field>
        <Toggle
          checked={effectiveFilter.hideUnavailable === true}
          onChange={(checked) =>
            onUpdateFilter({
              ...filter,
              hideUnavailable: checked,
              hideUnavailableOverride: true,
            })
          }
          label="Hide unavailable posts"
          description="Follows the main Settings option until you toggle it here. Posts with playable or downloadable non-image files stay visible."
        />
        <Field
          label="Show filtered posts"
          hint="Follows the main Settings option until you override it here."
        >
          <select
            value={
              filter.showFilteredPosts === undefined
                ? "default"
                : filter.showFilteredPosts
                  ? "on"
                  : "off"
            }
            onChange={(event) => {
              const value = event.target.value;
              onUpdateFilter({
                ...filter,
                showFilteredPosts:
                  value === "default" ? undefined : value === "on",
              });
            }}
            className="h-9 w-full rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
          >
            <option value="default">Use main setting</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </Field>
        </FilterGroup>
        <FilterGroup title="Comic mode">
        <Field
          label="Auto-enable Comic mode"
          hint="Start Comic mode when opening an image from this creator."
        >
          <select
            value={
              filter.autoComicMode === undefined
                ? "default"
                : filter.autoComicMode
                  ? "on"
                  : "off"
            }
            onChange={(event) => {
              const value = event.target.value;
              onUpdateFilter({
                ...filter,
                autoComicMode:
                  value === "default" ? undefined : value === "on",
              });
            }}
            className="h-9 w-full rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
          >
            <option value="default">Use main setting</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </Field>
        <Field
          label="Comic mode images"
          hint="Follows the main Settings value until you override it here."
        >
          <select
            value={
              filter.firstImageOnly === undefined
                ? "default"
                : filter.firstImageOnly
                  ? "first"
                  : "all"
            }
            onChange={(event) => {
              const value = event.target.value;
              onUpdateFilter({
                ...filter,
                firstImageOnly:
                  value === "default" ? undefined : value === "first",
              });
            }}
            className="h-9 w-full rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
          >
            <option value="default">Use main setting</option>
            <option value="first">First image only</option>
            <option value="all">All images</option>
          </select>
        </Field>
        </FilterGroup>
        <FilterGroup title="Keywords">
        <Toggle
          checked={filter.overrideGlobalKeywords}
          onChange={(checked) =>
            onUpdateFilter({ ...filter, overrideGlobalKeywords: checked })
          }
          label="Override global keywords"
          description="Ignore the global hidden keywords for this creator."
        />
        <Field
          label="Hide keywords"
          hint="Separate with commas or new lines. Quote a word or phrase for an exact match."
        >
          <textarea
            value={keywordText}
            onChange={(event) => onKeywordsChange(event.target.value)}
            rows={3}
            placeholder="sketch, commission, teaser"
            className="w-full resize-y rounded-lg border border-line bg-base px-3 py-2 text-sm text-ink outline-none transition placeholder:text-dim focus:border-accent/70 focus:ring-2 focus:ring-accent/15"
          />
        </Field>
        </FilterGroup>
        <p className="text-[10px] leading-relaxed text-dim">
          Filters are saved on this device and apply to this creator's post
          list. Direct post links still open normally.
        </p>
      </div>
    </Modal>
  );
}

function FilterGroup({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-3 border-t border-line/60 pt-4 first:border-t-0 first:pt-0">
      <h3 className="text-[10px] font-bold uppercase tracking-[0.16em] text-accent">
        {title}
      </h3>
      <div className="space-y-3">{children}</div>
    </section>
  );
}
