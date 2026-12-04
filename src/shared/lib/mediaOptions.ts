import {
  FileText,
  Film,
  Image as ImageIcon,
  Music2,
  type LucideIcon,
} from "lucide-react";
import type { MediaKind } from "../types";
import { MEDIA_LABELS } from "./constants";

export interface MediaKindOption {
  kind: MediaKind;
  label: string;
  icon: LucideIcon;
}

export function iconForMediaKind(kind: MediaKind): LucideIcon {
  return (
    MEDIA_KIND_OPTIONS.find((option) => option.kind === kind)?.icon ?? FileText
  );
}

export const MEDIA_KIND_OPTIONS: MediaKindOption[] = (
  ["image", "video", "audio", "document", "other"] as MediaKind[]
).map((kind) => ({
  kind,
  label: MEDIA_LABELS[kind],
  icon:
    kind === "image"
      ? ImageIcon
      : kind === "video"
        ? Film
        : kind === "audio"
          ? Music2
          : FileText,
}));
