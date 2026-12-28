const userAgent =
  typeof navigator !== "undefined" ? navigator.userAgent : "";

export const isIos = /iPhone|iPad|iPod/.test(userAgent);
export const isAndroid = /Android/.test(userAgent);
export const isMobile = isIos || isAndroid;
export const isDesktop = !isMobile;
export const isLinux = isDesktop && /Linux/.test(userAgent);
export const supportsNativePlayback = isMobile || /Macintosh|Windows|Linux/.test(userAgent);
export const nativePlayerName = isAndroid ? "MediaPlayer"
  : /Windows/.test(userAgent) ? "Media Foundation"
  : isLinux ? "GStreamer" : "AVPlayer";
