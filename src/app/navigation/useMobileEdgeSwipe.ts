import { useEffect } from "react";
import { goBack } from "../../shared/lib/router";
import { isMobile } from "../../shared/lib/platform";
import { useAppStore } from "../store";
import { usePlayerStore } from "../../features/player/model/store";

/** Edge swipe back on touch layouts, or close the queue while expanded. */
export function useMobileEdgeSwipe() {
  useEffect(() => {
    if (!isMobile) return;
    let tracking = false;
    let started = 0;
    let distance = 0;
    const indicator = document.createElement("div");
    indicator.className = "edge-back";
    indicator.setAttribute("aria-hidden", "true");
    indicator.textContent = "‹";
    const cancel = () => {
      tracking = false;
      indicator.remove();
    };
    let startX = 0;
    let startY = 0;
    let playerExpanded = false;
    const onTouchStart = (event: TouchEvent) => {
      cancel();
      if (event.touches.length !== 1) return;
      if (document.querySelector('[data-modal-open="true"]')) return;
      const expanded = usePlayerStore.getState().expanded;
      if (!expanded && useAppStore.getState().route.name === "home") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, select, textarea")) return;
      const touch = event.touches[0];
      if (touch.clientX > 28) return;
      tracking = true;
      started = event.timeStamp;
      distance = 0;
      indicator.style.top = touch.clientY + "px";
      playerExpanded = expanded;
      startX = touch.clientX;
      startY = touch.clientY;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!tracking) return;
      const touch = event.touches[0];
      const dx = touch.clientX - startX;
      const dy = Math.abs(touch.clientY - startY);
      if (event.touches.length !== 1 || dx < -8 || dy > Math.max(12, dx * 0.7)) return cancel();
      distance = Math.max(0, dx);
      if (dx < 10) {
        indicator.remove();
        return;
      }
      if (!indicator.isConnected) document.body.append(indicator);
      const progress = Math.min(1, dx / 72);
      indicator.style.opacity = String(progress);
      indicator.style.transform = window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "none" : `translateX(${(progress - 1) * 44}px)`;
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (!tracking) return;
      cancel();
      if (distance < 72 && !(distance >= 36 && event.timeStamp - started < 220)) return;
      if (document.querySelector('[data-modal-open="true"]') ||
          usePlayerStore.getState().expanded !== playerExpanded) return;
      if (playerExpanded) window.dispatchEvent(new Event("pawchive:close-queue"));
      else goBack();
    };
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", cancel, { passive: true });
    return () => {
      cancel();
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", cancel);
    };
  }, []);
}
