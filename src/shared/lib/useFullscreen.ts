import { useCallback, useEffect, useRef, useState } from "react";
import { currentWindow } from "./window";
import { errorMessage } from "./constants";
import { useAppStore } from "../../app/store";

/** Track native window fullscreen and expose a toggle for the player bar. */
export function useFullscreen() {
  const toast = useAppStore((state) => state.toast);
  const [fullscreen, setFullscreen] = useState(false);

  const owned = useRef(false);
  const releaseFullscreen = useCallback(() => {
    if (!owned.current) return;
    owned.current = false;
    void currentWindow()?.setFullscreen(false).catch(() => undefined);
  }, []);

  useEffect(() => {
    const win = currentWindow();
    if (!win) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const sync = () => {
      void win.isFullscreen().then((value) => {
        if (disposed) return;
        if (!value) owned.current = false;
        setFullscreen(value);
      }).catch(() => undefined);
    };
    sync();
    void win
      .onResized(sync)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
      releaseFullscreen();
    };
  }, [releaseFullscreen]);

  const toggleFullscreen = useCallback(async () => {
    const win = currentWindow();
    if (!win) {
      toast(
        "info",
        "Fullscreen is unavailable",
        "This environment does not expose a desktop window.",
      );
      return;
    }
    try {
      const current = await win.isFullscreen().catch(() => fullscreen);
      const next = !current;
      await win.setFullscreen(next);
      owned.current = next;
      setFullscreen(next);
    } catch (fullscreenError) {
      toast(
        "error",
        "Could not change fullscreen",
        errorMessage(fullscreenError),
      );
    }
  }, [fullscreen, toast]);

  return { fullscreen, releaseFullscreen, toggleFullscreen };
}
