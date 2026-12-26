import { useEffect, useRef, useState } from "react";
import { formatDuration } from "../../../shared/lib/format";
import { useAppStore } from "../../../app/store";
import { usePlayerStore } from "../model/store";
import { skip } from "../model/skip";

interface Swipe {
  x: number;
  y: number;
  width: number;
  height: number;
  position: number;
  volume: number;
  target?: number;
  axis?: "x" | "y";
}

export function GestureSurface({ gestures, onClick }: { gestures: boolean; onClick: () => void }) {
  const start = useRef<Swipe | null>(null);
  const tap = useRef<{ direction: number; timer: number } | null>(null);
  const suppress = useRef(false);
  const fade = useRef<number | undefined>(undefined);
  const [hint, setHint] = useState("");
  const clearTap = () => {
    window.clearTimeout(tap.current?.timer);
    tap.current = null;
  };
  useEffect(() => {
    return () => {
      clearTap();
      window.clearTimeout(fade.current);
    };
  }, []);
  const cancel = () => {
    start.current = null;
    clearTap();
    setHint("");
  };
  const hideLater = () => {
    window.clearTimeout(fade.current);
    fade.current = window.setTimeout(() => setHint(""), 700);
  };
  return (
    <button
      type="button"
      aria-label="Toggle player controls"
      className="absolute inset-0 z-10 cursor-default touch-none"
      onClick={(event) => {
        if (event.detail && suppress.current) {
          suppress.current = false;
          return;
        }
        onClick();
      }}
      onTouchStart={(event) => {
        if (!gestures) return;
        suppress.current = true;
        if (event.touches.length !== 1) return cancel();
        const { width, height, left } = event.currentTarget.getBoundingClientRect();
        const { clientX, clientY } = event.touches[0];
        const x = clientX - left;
        if (x <= 28 || width - x <= 28 || !height) return cancel();
        window.clearTimeout(fade.current);
        setHint("");
        const { currentTime, volume, muted } = usePlayerStore.getState();
        start.current = {
          x,
          y: clientY,
          width,
          height,
          position: currentTime,
          volume: muted ? 0 : volume,
        };
      }}
      onTouchMove={(event) => {
        const swipe = start.current;
        if (!swipe || event.touches.length !== 1) return;
        const dx = event.touches[0].clientX - event.currentTarget.getBoundingClientRect().left - swipe.x;
        const dy = event.touches[0].clientY - swipe.y;
        if (!swipe.axis && Math.max(Math.abs(dx), Math.abs(dy)) < 12) return;
        clearTap();
        swipe.axis ??= Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        const state = usePlayerStore.getState();
        if (swipe.axis === "x" && state.duration > 0) {
          const offset = (dx / swipe.width) * Math.min(state.duration, 120);
          swipe.target = Math.max(0, Math.min(state.duration, swipe.position + offset));
          setHint(formatDuration(swipe.target));
        } else if (swipe.axis === "y" && swipe.x > swipe.width / 2) {
          const value = Math.max(0, Math.min(1, swipe.volume - dy / swipe.height));
          state.setVolume(value);
          setHint("Volume " + Math.round(value * 100) + "%");
        }
      }}
      onTouchCancel={cancel}
      onTouchEnd={() => {
        const swipe = start.current;
        start.current = null;
        if (!swipe) return;
        if (swipe.axis) {
          if (swipe.target != null) usePlayerStore.getState().seek(swipe.target);
          hideLater();
          return;
        }
        const direction = swipe.x < swipe.width * 0.4 ? -1 : swipe.x > swipe.width * 0.6 ? 1 : 0;
        if (direction && tap.current?.direction === direction) {
          clearTap();
          skip(direction);
          setHint((direction < 0 ? "−" : "+") + useAppStore.getState().settings.skipSeconds + " s");
          hideLater();
        } else {
          clearTap();
          if (!direction) return onClick();
          tap.current = {
            direction,
            timer: window.setTimeout(() => {
              tap.current = null;
              onClick();
            }, 280),
          };
        }
      }}
    >
      {hint && (
        <span role="status" className="rounded-lg bg-black/75 px-3 py-2 text-sm tabular-nums text-white">
          {hint}
        </span>
      )}
    </button>
  );
}
