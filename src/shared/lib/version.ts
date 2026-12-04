/**
 * The build injects the package version through Vite. The fallback only
 * applies to tooling that evaluates this module without the Vite define.
 */
export const APP_VERSION =
  typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "1.0.8";
