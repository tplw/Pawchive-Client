import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AddToQueueButton } from "./AddToQueueButton";

it("confirms accepted queue actions and resets after the latest click", () => {
  vi.useFakeTimers();
  try {
    const onQueue = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    render(<AddToQueueButton onQueue={onQueue} />);
    const button = screen.getByLabelText("Add to queue");
    fireEvent.click(button);
    expect(button).toHaveAccessibleName("Add to queue");
    fireEvent.click(button);
    expect(button).toHaveAccessibleName("Queued");
    act(() => vi.advanceTimersByTime(700));
    fireEvent.click(button);
    act(() => vi.advanceTimersByTime(700));
    expect(button).toHaveAccessibleName("Queued");
    act(() => vi.advanceTimersByTime(600));
    expect(button).toHaveAccessibleName("Add to queue");
    expect(onQueue).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
