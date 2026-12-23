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
