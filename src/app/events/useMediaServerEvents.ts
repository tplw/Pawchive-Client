import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { clearLocalMediaUrlCache } from "../../shared/api";

/** The loopback media server rebinds on resume; cached URLs must follow. */
export function useMediaServerEvents() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<string>("media-server://rebound", () => {
      clearLocalMediaUrlCache();
      window.dispatchEvent(new Event("pawchive:rebound"));
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
