import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../../app/store";
import { skip } from "../model/skip";

interface TouchPoint { x: number; y: number; width: number }

export function GestureSurface({ gestures, onClick }: { gestures: boolean; onClick: () => void }) {
  const start = useRef<TouchPoint | null>(null);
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
        start.current = { x, y: clientY, width };
      }}
      onTouchMove={(event) => {
        const point = start.current;
        if (!point || event.touches.length !== 1) return cancel();
        const dx = event.touches[0].clientX - event.currentTarget.getBoundingClientRect().left - point.x;
        const dy = event.touches[0].clientY - point.y;
        if (Math.hypot(dx, dy) >= 12) cancel();
      }}
      onTouchCancel={cancel}
      onTouchEnd={() => {
        const point = start.current;
        start.current = null;
        if (!point) return;
        const direction = point.x < point.width * 0.4 ? -1 : point.x > point.width * 0.6 ? 1 : 0;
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
