import { useEffect, useState } from "react";

/** Per-creator session state keyed by `<prefix><service>:<creatorId>`. */
export function useSessionValue<T extends string>({
  prefix,
  service,
  creatorId,
  allowed,
  fallback,
}: {
  prefix: string;
  service: string;
  creatorId: string;
  allowed: readonly T[];
  fallback: T;
}): readonly [T, (next: T) => void] {
  const key = `${prefix}${service}:${creatorId}`;
  const [value, setValue] = useState<T>(() =>
    loadSessionValue(key, allowed, fallback),
  );

  useEffect(() => {
    setValue(loadSessionValue(key, allowed, fallback));
  }, [key, allowed, fallback]);

  const update = (next: T) => {
    setValue(next);
    try {
      window.sessionStorage.setItem(key, next);
    } catch {
      // Session storage can be unavailable in restricted webviews.
    }
  };

  return [value, update] as const;
}

export function loadSessionValue<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  try {
    const value = window.sessionStorage.getItem(key) as T | null;
    return value && allowed.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}
