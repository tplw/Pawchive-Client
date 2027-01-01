import { useEffect, useState } from "react";

export function useLocalImageRetry(path: string | null | undefined, failed: boolean) {
  const [attempt, setAttempt] = useState<{ path: string; fresh: boolean }>();

  useEffect(() => {
    if (!path) return;
    // The app clears the URL cache before dispatching this event. Let the
    // viewer and thumbnail share the new registration, even mid-request.
    const rebound = () => setAttempt({ path, fresh: false });
    const resume = () => {
      if (document.visibilityState === "visible") setAttempt({ path, fresh: true });
    };
    window.addEventListener("pawchive:rebound", rebound);
    if (failed) document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("pawchive:rebound", rebound);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [path, failed]);

  return {
    attempt: attempt?.path === path ? attempt : undefined,
    retry: () => path && setAttempt({ path, fresh: true }),
  };
}
