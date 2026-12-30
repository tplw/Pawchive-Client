import { useEffect, useRef, useState, type RefObject } from "react";

// One observer per scroll container and margin, including on long non-virtual lists.
type Pool = {
  observer: IntersectionObserver;
  targets: Map<Element, (visible: boolean) => void>;
};
const pools = new Map<HTMLElement | null, Map<string, Pool>>();

function observe(node: Element, margin: string, update: (visible: boolean) => void) {
  // Portaled dialogs are outside the main scroller. Observe them against the viewport.
  const root = node.closest<HTMLElement>("#main-scroll");
  const group = pools.get(root) ?? new Map<string, Pool>();
  pools.set(root, group);
  let pool = group.get(margin);
  if (!pool) {
    const targets: Pool["targets"] = new Map();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) targets.get(entry.target)?.(entry.isIntersecting);
    }, { root, rootMargin: margin });
    pool = { targets, observer };
    group.set(margin, pool);
  }
  pool.targets.set(node, update);
  pool.observer.observe(node);
  return () => {
    if (pool.targets.get(node) !== update) return;
    pool.targets.delete(node);
    pool.observer.unobserve(node);
    if (!pool.targets.size) {
      pool.observer.disconnect();
      group.delete(margin);
      if (!group.size) pools.delete(root);
    }
  };
}

export function useInView<T extends Element>(rootMargin = "240px", once = true, target?: RefObject<T | null>) {
  const own = useRef<T>(null);
  const ref = target ?? own;
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const stop = observe(node, rootMargin, visible => {
      setInView(visible);
      if (visible && once) stop();
    });
    return stop;
  }, [rootMargin, once, ref]);

  return { ref, inView };
}
