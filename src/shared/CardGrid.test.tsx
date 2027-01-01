import { useContext } from "react";
import { act, fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CardGrid, DeferGridImages } from "./CardGrid";

it("bounds mounted cards, keeps complete rows and handles deep scroll and filtering", () => {
  const items = Array.from({ length: 1200 }, (_, i) => i);
  const grid = (count: number) => (
    <div id="main-scroll">
      <CardGrid
        items={items.slice(0, count)}
        minColumnWidth={200}
        gap={10}
        itemHeight={100}
        renderItem={(n) => <button>{n}</button>}
      />
    </div>
  );
  const view = render(grid(1200));
  const root = view.container.firstElementChild as HTMLElement;
  const list = root.firstElementChild as HTMLElement;
  Object.defineProperty(root, "clientHeight", { value: 400 });
  Object.defineProperty(list, "clientWidth", { value: 410 });
  list.getBoundingClientRect = () => new DOMRect(0, -root.scrollTop, 410, 66000);
  fireEvent(window, new Event("resize"));
  expect(list.childElementCount).toBeLessThan(40);
  expect(view.getByText("0")).toBeVisible();
  root.scrollTop = 33000;
  fireEvent.scroll(root);
  expect(view.queryByText("0")).toBeNull();
  expect(view.getByText("600")).toBeVisible();
  expect(view.getByText("601")).toBeVisible();
  root.scrollTop = 65600;
  fireEvent.scroll(root);
  expect(view.getByText("1199")).toBeVisible();
  view.rerender(grid(3));
  expect(view.getByText("0")).toBeVisible();
  expect(view.getByText("2")).toBeVisible();
});

function Thumbnail({ id }: { id: number }) {
  const defer = useContext(DeferGridImages);
  return defer ? null : <img alt={String(id)} />;
}

it("defers thumbnails during large jumps, then restores them and reflows on resize", () => {
  vi.useFakeTimers();
  try {
    const view = render(
      <div id="main-scroll">
        <CardGrid
          items={Array.from({ length: 1000 }, (_, i) => i)}
          minColumnWidth={200}
          gap={0}
          itemHeight={(width) => width}
          renderItem={(id) => <Thumbnail id={id} />}
        />
      </div>,
    );
    const root = view.container.firstElementChild as HTMLElement;
    const list = root.firstElementChild as HTMLElement;
    let width = 400;
    Object.defineProperty(root, "clientHeight", { value: 400 });
    Object.defineProperty(list, "clientWidth", { get: () => width });
    list.getBoundingClientRect = () => new DOMRect(0, -root.scrollTop, width, 100000);
    fireEvent(window, new Event("resize"));
    root.scrollTop = 4000;
    fireEvent.scroll(root);
    expect(view.queryAllByRole("img")).toHaveLength(0);
    act(() => vi.advanceTimersByTime(100));
    expect(view.getByAltText("40")).toBeVisible();
    width = 200;
    fireEvent(window, new Event("resize"));
    expect(view.getByAltText("20")).toBeVisible();
    expect(view.queryByAltText("40")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps overlapping cards mounted without rendering them again and leads the scroll", ({ onTestFinished }) => {
  // The 16 ms movement starts at mount, independent of how long jsdom takes.
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => { clock.mockRestore(); });
  const renderItem = vi.fn((id: number) => <span>{id}</span>);
  const view = render(<div id="main-scroll">
    <CardGrid items={Array.from({length: 500}, (_, i) => i)} singleColumn
      itemHeight={100} gap={0} renderItem={renderItem} />
  </div>);
  const root = view.container.firstElementChild as HTMLElement;
  const grid = root.firstElementChild as HTMLElement;
  Object.defineProperty(root, "clientHeight", {value: 400});
  Object.defineProperty(grid, "clientWidth", {value: 400});
  grid.getBoundingClientRect = () => new DOMRect(0, -root.scrollTop, 400, 50000);
  root.scrollTop = 2000;
  fireEvent(window, new Event("resize"));
  renderItem.mockClear();
  clock.mockReturnValue(16);
  root.scrollTop += 100;
  fireEvent.scroll(root);
  clock.mockReturnValue(32);
  expect(renderItem.mock.calls.map(([id]) => id)).toEqual([27, 28, 29]);
  expect(view.getByText("28")).toBeVisible();
  root.scrollTop -= 100;
  fireEvent.scroll(root);
  expect(view.getByText("16")).toBeVisible();
});

it("uses the measured grid origin while scrolling and refreshes it on layout changes", () => {
  const view = render(<div id="main-scroll">
    <CardGrid items={Array.from({ length: 500 }, (_, i) => i)}
      singleColumn itemHeight={100} gap={0} renderItem={id => <span>{id}</span>} />
  </div>);
  const root = view.container.firstElementChild as HTMLElement;
  const grid = root.firstElementChild as HTMLElement;
  Object.defineProperty(root, "clientHeight", { value: 400 });
  Object.defineProperty(grid, "clientWidth", { value: 400 });
  let header = 200;
  const bounds = vi.fn(() => new DOMRect(0, header - root.scrollTop, 400, 50000));
  grid.getBoundingClientRect = bounds;
  fireEvent(window, new Event("resize"));
  bounds.mockClear();
  for (let i = 1; i <= 40; i++) {
    root.scrollTop = i * 55;
    fireEvent.scroll(root);
  }
  expect(view.getByText("20")).toBeVisible();
  expect(bounds).not.toHaveBeenCalled();
  header = 1200;
  fireEvent(window, new Event("resize"));
  expect(view.getByText("10")).toBeVisible();
  expect(view.queryByText("20")).toBeNull();
});

it("does not swap buffered rows for small changes in scroll direction", () => {
  const renderItem = vi.fn((id: number) => <span>{id}</span>);
  const view = render(<div id="main-scroll">
    <CardGrid items={Array.from({ length: 500 }, (_, i) => i)}
      singleColumn itemHeight={100} gap={0} renderItem={renderItem} />
  </div>);
  const root = view.container.firstElementChild as HTMLElement;
  const grid = root.firstElementChild as HTMLElement;
  Object.defineProperty(root, "clientHeight", { value: 400 });
  Object.defineProperty(grid, "clientWidth", { value: 400 });
  root.scrollTop = 2050;
  grid.getBoundingClientRect = () => new DOMRect(0, -root.scrollTop, 400, 50000);
  fireEvent(window, new Event("resize"));
  renderItem.mockClear();
  for (const offset of [2054, 2051, 2056, 2052]) {
    root.scrollTop = offset;
    fireEvent.scroll(root);
  }
  expect(renderItem).not.toHaveBeenCalled();
});
