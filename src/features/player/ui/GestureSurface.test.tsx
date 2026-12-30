import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../model/store";
import { useAppStore } from "../../../app/store";
import { GestureSurface } from "./GestureSurface";

function surface(onDismiss?: () => void) {
  const toggle = vi.fn();
  render(<GestureSurface onClick={toggle} gestures onDismiss={onDismiss} />);
  const target = screen.getByLabelText("Toggle player controls");
  vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
    left: 0,
    width: 400,
    height: 600,
  } as DOMRect);
  return { target, toggle };
}
beforeEach(() => usePlayerStore.setState({ currentTime: 40, duration: 180, volume: 0.5, muted: false }));

it("double taps use the configured skip duration without toggling the overlay", () => {
  const { target, toggle } = surface();
  for (let i = 0; i < 2; i++) {
    fireEvent.touchStart(target, { touches: [{ clientX: 340, clientY: 170 }] });
    fireEvent.touchEnd(target, { changedTouches: [{ clientX: 340, clientY: 170 }] });
    fireEvent.click(target, { detail: 1 });
  }
  expect(usePlayerStore.getState().currentTime).toBe(40 + useAppStore.getState().settings.skipSeconds);
  expect(toggle).not.toHaveBeenCalled();
});

it("cancels short, diagonal, reversed and interrupted dismissal gestures", () => {
  const dismiss = vi.fn();
  const { target, toggle } = surface(dismiss);
  for (const [x, y, endY] of [[180, 125, 125], [310, 220, 220], [180, 260, 105], [180, 270, 0]]) {
    fireEvent.touchStart(target, { touches: [{ clientX: 180, clientY: 100 }] });
    fireEvent.touchMove(target, { touches: [{ clientX: x, clientY: y }] });
    if (!endY) fireEvent.touchCancel(target);
    else fireEvent.touchEnd(target, { changedTouches: [{ clientX: x, clientY: endY }] });
  }
  expect(dismiss).not.toHaveBeenCalled();
  expect(toggle).not.toHaveBeenCalled();
});

it("ignores horizontal and vertical drags", () => {
  const { target } = surface();
  fireEvent.touchStart(target, { touches: [{ clientX: 140, clientY: 170 }] });
  fireEvent.touchMove(target, { touches: [{ clientX: 240, clientY: 170 }] });
  expect(usePlayerStore.getState().currentTime).toBe(40);
  fireEvent.touchEnd(target);
  expect(usePlayerStore.getState().currentTime).toBe(40);
  fireEvent.touchStart(target, { touches: [{ clientX: 340, clientY: 350 }] });
  fireEvent.touchMove(target, { touches: [{ clientX: 340, clientY: 110 }] });
  expect(usePlayerStore.getState().volume).toBe(0.5);
  fireEvent.touchEnd(target);
});

it("cancels edge and interrupted swipes", () => {
  const { target } = surface();
  fireEvent.touchStart(target, { touches: [{ clientX: 12, clientY: 170 }] });
  fireEvent.touchMove(target, { touches: [{ clientX: 240, clientY: 170 }] });
  fireEvent.touchEnd(target);
  fireEvent.touchStart(target, { touches: [{ clientX: 140, clientY: 170 }] });
  fireEvent.touchMove(target, { touches: [{ clientX: 240, clientY: 170 }] });
  fireEvent.touchCancel(target);
  expect(usePlayerStore.getState().currentTime).toBe(40);
});
