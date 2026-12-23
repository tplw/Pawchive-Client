import type { PostCardSize } from "../types";

// Reserve the thumbnail aspect ratio and space for clamped text and badges.
const square = (width: number) => Math.ceil(width);
const medium = (width: number) => Math.ceil(width * 10 / 16) + 180;
const large = (width: number) => Math.ceil(width * 9 / 16) + 216;

export function postGridMetrics(size: PostCardSize): {
  rowHeight: (width: number) => number;
  minColumnWidth: number;
} {
  switch (size) {
    case "small":
      return { rowHeight: square, minColumnWidth: 150 };
    case "large":
      return { rowHeight: large, minColumnWidth: 320 };
    default:
      return { rowHeight: medium, minColumnWidth: 280 };
  }
}

export function creatorGridMetrics(size: PostCardSize): {
  rowHeight: number;
  minColumnWidth: number;
} {
  switch (size) {
    case "small":
      return { rowHeight: 76, minColumnWidth: 280 };
    case "large":
      return { rowHeight: 250, minColumnWidth: 280 };
    default:
      return { rowHeight: 250, minColumnWidth: 250 };
  }
}
