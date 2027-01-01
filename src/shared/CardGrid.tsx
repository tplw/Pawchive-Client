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

function bufferRows(columns: number) {
  return columns >= 5 ? 2 : 3;
}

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
  const lead = useRef(0);
  const [jumping, setJumping] = useState(false);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    const root = document.getElementById("main-scroll");
    if (!grid || !root || !itemHeight) {
      setRange({ first: 0, end: count, columns: 1, height: 0 });
      return;
    }
    let previous = root.scrollTop;
    let leadOrigin = previous;
    let lastScroll = performance.now();
    let timer: number | undefined;
    let layout: {
      columns: number; height: number; viewport: number; top: number;
      first: number; end: number;
    } | undefined;

    // The grid origin in scroll coordinates only changes on layout, not
    // when we replace whole rows with an equal amount of padding.
    const updateWindow = (scrollTop: number) => {
      if (!layout) return;
      const { columns, height, viewport, top } = layout;
      const stride = height + gap;
      const overscan = bufferRows(columns);
      const bias = Math.sign(lead.current) * Math.min(overscan - 1, Math.abs(lead.current));
      const offset = scrollTop - top;
      const rows = Math.ceil(count / columns);
      const first = Math.max(0, Math.min(rows - 1, Math.floor(offset / stride)) - overscan + bias);
      const end = Math.min(
        rows,
        Math.max(1, Math.ceil((offset + viewport) / stride)) + overscan + bias,
      );
      // Drop trailing rows together with the next insertion instead of
      // committing a second grid update just to shrink the window.
      if (first >= layout.first && end <= layout.end) return;
      layout.first = first;
      layout.end = end;
      setRange(prev => prev.first === first && prev.end === end &&
        prev.columns === columns && prev.height === height
        ? prev : { first, end, columns, height });
    };
    const measure = () => {
      const width = grid.clientWidth;
      const viewport = root.clientHeight;
      if (!width || !viewport) {
        layout = undefined;
        // A hidden WebView can temporarily report zero width. Keep its
        // previous window until the resize observer sees a usable layout.
        if (typeof ResizeObserver === "undefined") {
          setRange({ first: 0, end: count, columns: 1, height: 0 });
        }
        return;
      }
      const columns = singleColumn ? 1 : Math.max(1, Math.floor((width + gap) / (minColumnWidth + gap)));
      const columnWidth = (width - gap * (columns - 1)) / columns;
      const height = typeof itemHeight === "function" ? itemHeight(columnWidth) : itemHeight;
      const scrollTop = root.scrollTop;
      previous = scrollTop;
      leadOrigin = scrollTop;
      const top = scrollTop + grid.getBoundingClientRect().top - root.getBoundingClientRect().top;
      layout = { columns, height, viewport, top, first: -1, end: -1 };
      updateWindow(scrollTop);
    };
    // During scrollbar drags whole screens can pass between frames. Avoid
    // starting requests for images that disappear before they can decode.
    const scroll = () => {
      const scrollTop = root.scrollTop;
      const delta = scrollTop - previous;
      const now = performance.now();
      // Trackpad jitter should not repeatedly swap the forward and rear
      // buffers. Accumulate small movements and use separate speed cutoffs.
      const travel = scrollTop - leadOrigin;
      if (Math.abs(travel) >= 16) {
        const speed = Math.abs(travel) / Math.max(16, now - lastScroll);
        const fast = speed > 1.5 || (Math.abs(lead.current) === 2 && speed > 1);
        lead.current = Math.sign(travel) * (fast ? 2 : 1);
        leadOrigin = scrollTop;
        lastScroll = now;
      }
      if (layout && (Math.abs(delta) > layout.viewport / 2 ||
        (layout.columns >= 5 && Math.abs(delta) > layout.height + gap))) {
        setJumping(true);
        window.clearTimeout(timer);
        timer = window.setTimeout(() => setJumping(false), 48);
      }
      previous = scrollTop;
      updateWindow(scrollTop);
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

  // Get the next page before its first row enters the forward render
  // window. Otherwise its thumbnails cannot start until the user catches up.
  const forwardRows = 2 * bufferRows(range.columns) - 1;
  const loadMargin = loadAheadPages * 800 + (range.height ? forwardRows * (range.height + gap) : 0);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !onEndReached) return;
    if (typeof IntersectionObserver === "undefined") return;
    const root = document.getElementById("main-scroll");
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onEndReached();
      },
      { root, rootMargin: `${loadMargin}px 0px` },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [items.length, loadMargin, onEndReached]);

  const { first, end, columns, height } = range;
  const start = columns ? first * columns : 0;
  // Measure before mounting cards so the first pass starts no stray loads.
  const stop = end * columns;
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
