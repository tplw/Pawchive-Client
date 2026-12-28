import { useEffect } from "react";
import { api } from "../api";
import { isIos } from "./platform";

// The player and image viewer can coexist. Restore the status bar only
// after the last immersive view releases it.
const immersiveViews = new Set<symbol>();

export function useStatusBarHidden(hidden: boolean) {
  useEffect(() => {
    if (!isIos || !hidden) return;
    const view = Symbol();
    immersiveViews.add(view);
    if (immersiveViews.size === 1) {
      void api.setStatusBarHidden(true).catch(() => undefined);
    }
    return () => {
      immersiveViews.delete(view);
      if (immersiveViews.size === 0) {
        void api.setStatusBarHidden(false).catch(() => undefined);
      }
    };
  }, [hidden]);
}
