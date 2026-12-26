import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SeekBar } from "./Controls";

afterEach(() => vi.unstubAllGlobals());

it("ignores dragging and supports clicks and keyboard seeking", () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const seek = vi.fn();
  render(<SeekBar compact={false} value={12} max={3600} buffered={35} onSeek={seek} />);
  const range = screen.getByLabelText("Seek");
  vi.spyOn(range, "getBoundingClientRect").mockReturnValue({ left: 0, width: 400 } as DOMRect);
  fireEvent.pointerDown(range, { clientX: 10 });
  fireEvent.pointerMove(range, { clientX: 240 });
  fireEvent.pointerUp(range, { clientX: 240 });
  expect(seek).not.toHaveBeenCalled();
  fireEvent.pointerDown(range, { clientX: 100 });
  fireEvent.pointerUp(range, { clientX: 100 });
  fireEvent.change(range, { target: { value: 70 } });
  expect(seek.mock.calls).toEqual([[900], [70]]);
});
