import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SeekBar } from "./Controls";

it("previews a long drag locally, commits once, and leaves keyboard changes immediate", () => {
  const seek = vi.fn();
  render(<SeekBar compact={false} value={12} max={3600} buffered={35} onSeek={seek} />);
  const range = screen.getByLabelText("Seek");
  fireEvent.pointerDown(range);
  for (let i = 1; i <= 30; i++) fireEvent.change(range, { target: { value: i * 10 } });
  expect(seek).not.toHaveBeenCalled();
  expect(screen.getByText("5:00")).toBeVisible();
  fireEvent.pointerUp(range);
  expect(seek.mock.calls).toEqual([[300]]);
  fireEvent.change(range, { target: { value: 70 } });
  expect(seek.mock.calls).toEqual([[300], [70]]);
});

it("cancels scrubbing without losing the latest playback position", () => {
  const seek = vi.fn();
  const bar = (value: number) => <SeekBar compact value={value} max={300} buffered={65} onSeek={seek} />;
  const { rerender } = render(bar(30));
  const range = screen.getByLabelText("Seek");
  fireEvent.pointerDown(range);
  fireEvent.change(range, { target: { value: 120 } });
  rerender(bar(31));
  expect(range).toHaveValue("120");
  fireEvent.pointerCancel(range);
  expect(range).toHaveValue("31");
  expect(seek).not.toHaveBeenCalled();
});
