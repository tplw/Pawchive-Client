import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { Tracks } from "./Tracks";
import { usePlayerStore } from "../model/store";

vi.mock("../../../shared/api", () => ({ api: { nativeTracks: vi.fn() } }));
const props = {
  videoRef: { current: null },
  native: true,
  sessionId: "active",
  source: "file",
  expanded: true,
  controlsVisible: false,
  open: true,
  close: vi.fn(),
};

it("loads native tracks only on demand and scopes choices to this session", async () => {
  const tracks = [
    { kind: "audio" as const, index: 2, label: "Original", selected: true },
    { kind: "audio" as const, index: 4, label: "Dub", selected: false },
  ];
  vi.mocked(api.nativeTracks)
    .mockResolvedValueOnce(tracks)
    .mockResolvedValueOnce(tracks.map((t) => ({ ...t, selected: !t.selected })));
  const { rerender } = render(<Tracks {...props} open={false} />);
  expect(api.nativeTracks).not.toHaveBeenCalled();
  rerender(<Tracks {...props} />);
  await screen.findByText("Dub");
  const audio = screen.getByRole("combobox", { name: "Audio" });
  expect(audio).toHaveValue("2");
  fireEvent.change(audio, { target: { value: "4" } });
  await waitFor(() => expect(audio).toHaveValue("4"));
  expect(api.nativeTracks).toHaveBeenCalledWith("active", { kind: "audio", index: 4 });
});

it("renders local subtitles as text, follows playback and discards them on item change", async () => {
  usePlayerStore.setState({ currentTime: 5 });
  const { rerender } = render(<Tracks key="a" {...props} native={false} />);
  const file = {
    name: "test.srt",
    size: 80,
    text: async () => "1\n00:00:04,000 --> 00:00:06,000\nTest <b>caption</b>",
  };
  fireEvent.change(screen.getByLabelText("Subtitle file"), { target: { files: [file] } });
  await screen.findByText("Test caption");
  rerender(<Tracks key="a" {...props} native={false} open={false} />);
  act(() => usePlayerStore.setState({ currentTime: 7 }));
  expect(screen.queryByText("Test caption")).toBeNull();
  act(() => usePlayerStore.setState({ currentTime: 5 }));
  expect(screen.getByText("Test caption")).toBeVisible();
  rerender(<Tracks key="b" {...props} native={false} open={false} />);
  expect(screen.queryByText("Test caption")).toBeNull();
});

it("rejects oversized sidecars before reading", () => {
  render(<Tracks {...props} native={false} />);
  const file = { name: "too-big.vtt", size: 6 * 1024 * 1024, text: vi.fn() };
  fireEvent.change(screen.getByLabelText("Subtitle file"), { target: { files: [file] } });
  expect(screen.getByRole("alert")).toHaveTextContent("5 MiB");
  expect(file.text).not.toHaveBeenCalled();
});
