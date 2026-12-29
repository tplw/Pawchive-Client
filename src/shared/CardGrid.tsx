import {
  createContext,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { cn } from "./lib/format";
import { useAppStore } from "../app/store";

interface CardGridProps<T> {
  items: T[];
  renderItem: (item: T, index: number) => ReactNode;
  getKey?: (item: T) => string;
  minColumnWidth?: number;
  singleColumn?: boolean;
  gap?: number;
  itemHeight?: number | ((columnWidth: number) => number);
  className?: string;
  onEndReached?: () => void;
}

// Preserve unchanged cards when only the visible window moves.
function Cell<T>({ item, index, renderItem }: {
  item: T;
  index: number;
  renderItem: CardGridProps<T>["renderItem"];
}) {
  return <div className="card-grid-item min-w-0">{renderItem(item, index)}</div>;
}
const GridCell = memo(Cell) as typeof Cell;

export const DeferGridImages = createContext(false);

// Keep whole rows in document flow. Padding represents the skipped rows so
// pagination and route scroll restoration see the full height on every frame.

export function CardGrid<T>({
  items,
  renderItem,
  getKey,
  minColumnWidth = 160,
  singleColumn = false,
  gap = 16,
  itemHeight,
  className,
  onEndReached,
}: CardGridProps<T>) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ first: 0, end: 0, columns: 0, height: 0 });
  const count = items.length;
  const [jumping, setJumping] = useState(false);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    const root = document.getElementById("main-scroll");
    if (!grid || !root || !itemHeight) {
      setRange({ first: 0, end: count, columns: 1, height: 0 });
      return;
    }
    let previous = root.scrollTop;
    let lastScroll = performance.now();
    let lead = 0;
    let jumpThreshold = root.clientHeight / 2;
    let timer: number | undefined;
    const measure = () => {
      const width = grid.clientWidth;
      if (!width || !root.clientHeight) {
        setRange((prev) =>
          prev.height || prev.end !== count
            ? { first: 0, end: count, columns: 1, height: 0 }
            : prev,
        );
        return;
      }
      const columns = singleColumn ? 1 : Math.max(1, Math.floor((width + gap) / (minColumnWidth + gap)));
      const columnWidth = (width - gap * (columns - 1)) / columns;
      const height = typeof itemHeight === "function" ? itemHeight(columnWidth) : itemHeight;
      const stride = height + gap;
      const overscan = columns >= 5 ? 2 : 3;
      // Move the existing row budget ahead of travel, retaining a row
      // behind for reversals. Large jumps defer network work separately.
      const bias = Math.sign(lead) * Math.min(overscan - 1, Math.abs(lead));
      // Dense grids replace several images with every row crossed.
      jumpThreshold = Math.min(root.clientHeight / 2, columns >= 5 ? stride : Infinity);
      const offset = root.getBoundingClientRect().top - grid.getBoundingClientRect().top;
      const rows = Math.ceil(count / columns);
      const first = Math.max(0, Math.min(rows - 1, Math.floor(offset / stride)) - overscan + bias);
      const end = Math.min(
        rows,
        Math.max(1, Math.ceil((offset + root.clientHeight) / stride)) + overscan + bias,
      );
      setRange((prev) =>
        prev.first === first &&
        prev.end === end &&
        prev.columns === columns &&
        prev.height === height
          ? prev
          : { first, end, columns, height },
      );
    };
    // During scrollbar drags whole screens can pass between frames. Avoid
    // starting requests for images that disappear before they can decode.
    const scroll = () => {
      const delta = root.scrollTop - previous;
      const now = performance.now();
      if (delta) {
        const speed = Math.abs(delta) / Math.max(16, now - lastScroll);
        lead = Math.sign(delta) * (speed > 1.5 ? 2 : 1);
        lastScroll = now;
      }
      if (Math.abs(delta) > jumpThreshold) {
        setJumping(true);
        window.clearTimeout(timer);
        timer = window.setTimeout(() => setJumping(false), 48);
      }
      previous = root.scrollTop;
      measure();
    };
    setJumping(false);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(root);
    observer?.observe(grid);
    if (root.firstElementChild) observer?.observe(root.firstElementChild);
    root.addEventListener("scroll", scroll, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      window.clearTimeout(timer);
      observer?.disconnect();
      root.removeEventListener("scroll", scroll);
      window.removeEventListener("resize", measure);
    };
  }, [count, gap, itemHeight, minColumnWidth, singleColumn]);

  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadAheadPages = useAppStore((state) => state.settings.loadAheadPages ?? 1);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !onEndReached) return;
    if (typeof IntersectionObserver === "undefined") return;
    const root = document.getElementById("main-scroll");
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onEndReached();
      },
      { root, rootMargin: `${loadAheadPages * 800}px 0px` },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [items.length, loadAheadPages, onEndReached]);

  const { first, end, columns, height } = range;
  const start = columns ? first * columns : 0;
  // Avoid mounting an entire restored feed before the first layout pass.
  const stop = columns ? end * columns : singleColumn ? 0 : Math.min(count, 24);
  const rows = columns ? Math.ceil(count / columns) : 0;
  return (
    <div
      ref={gridRef}
      data-grid-count={count}
      className={cn("relative grid", className)}
      style={{
        gridTemplateColumns: singleColumn ? "minmax(0, 1fr)" : height
          ? `repeat(${columns}, minmax(0, 1fr))`
          : `repeat(auto-fill, minmax(min(100%, ${minColumnWidth}px), 1fr))`,
        gridAutoRows: height || undefined,
        paddingTop: first * (height + gap),
        paddingBottom: Math.max(0, rows - end) * (height + gap),
        overflowAnchor: "none",
        gap,
      }}
    >
      <DeferGridImages value={jumping}>
        {items.slice(start, stop).map((item, index) => (
          <GridCell key={getKey ? getKey(item) : start + index}
            item={item} index={start + index} renderItem={renderItem} />
        ))}
      </DeferGridImages>
      <div ref={sentinelRef} className="absolute bottom-0 h-px w-px" aria-hidden="true" />
    </div>
  );
}
