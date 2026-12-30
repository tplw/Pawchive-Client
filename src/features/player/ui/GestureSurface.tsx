import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../../app/store";
import { skip } from "../model/skip";

interface TouchPoint {
  x: number;
  y: number;
  width: number;
  height: number;
  started: number;
  distance: number;
}

export function GestureSurface({ gestures, onClick, onDismiss }: {
  gestures: boolean;
  onClick: () => void;
  onDismiss?: () => void;
}) {
  const dragging = useRef<HTMLElement | null>(null);
  const resetDrag = () => {
    dragging.current?.style.removeProperty("--player-drag");
    dragging.current?.removeAttribute("data-dragging");
    dragging.current = null;
  };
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
      start.current = null;
      resetDrag();
      clearTap();
      window.clearTimeout(fade.current);
    };
  }, [gestures, onDismiss]);
  const cancel = () => {
    resetDrag();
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
        if (!gestures && !onDismiss) return;
        suppress.current = true;
        if (event.touches.length !== 1) return cancel();
        const { width, height, left } = event.currentTarget.getBoundingClientRect();
        const { clientX, clientY } = event.touches[0];
        const x = clientX - left;
        if (x <= 28 || width - x <= 28 || !height) return cancel();
        window.clearTimeout(fade.current);
        setHint("");
        start.current = { x, y: clientY, width, height, started: event.timeStamp, distance: 0 };
      }}
      onTouchMove={(event) => {
        const point = start.current;
        if (!point || event.touches.length !== 1) return cancel();
        const dx = event.touches[0].clientX - event.currentTarget.getBoundingClientRect().left - point.x;
        const dy = event.touches[0].clientY - point.y;
        if (!point.distance && Math.hypot(dx, dy) < 12) return;
        if (!onDismiss || dy <= 0 || dy < Math.abs(dx) * 1.4) return cancel();
        clearTap();
        point.distance = dy;
        if (useAppStore.getState().settings.reduceMotion) return;
        const root = event.currentTarget.closest<HTMLElement>("[data-player]");
        if (root) {
          dragging.current = root;
          root.dataset.dragging = "true";
          root.style.setProperty("--player-drag", Math.min(150, dy * 0.66) + "px");
        }
      }}
      onTouchCancel={cancel}
      onTouchEnd={(event) => {
        const point = start.current;
        start.current = null;
        if (!point) return;
        if (point.distance) {
          const end = event.changedTouches?.[0];
          if (end) point.distance = end.clientY - point.y;
          const threshold = Math.max(64, Math.min(125, point.height * 0.18));
          const flick = point.distance >= 48 && event.timeStamp - point.started < 220;
          resetDrag();
          if (point.distance >= threshold || flick) onDismiss?.();
          return;
        }
        if (!gestures) return onClick();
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
