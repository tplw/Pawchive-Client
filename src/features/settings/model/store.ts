import { api } from "../../../shared/api";
import {
  applyMediaFilterToCreators,
  effectiveMediaFilter,
  exportCreatorFilters,
  importCreatorFilters,
  setGlobalMediaFilterDefault,
} from "../../../shared/lib/creatorFilters";
import type { AppStore, AppStoreApi } from "../../../app/model/types";

let settingsSaveChain: Promise<void> = Promise.resolve();

export function createSettingsActions({
  get,
  set,
}: AppStoreApi): Pick<AppStore, "saveSettings"> {
  return {
    saveSettings: (patch, options) => {
      if (!get().settingsLoaded) {
        get().reportError(
          new Error("the saved settings have not loaded"),
          "Settings not saved",
        );
        return Promise.resolve(false);
      }
      const previous = get().settings;
      const next = { ...previous, ...patch };
      const previousFilter = effectiveMediaFilter(previous);
      const nextFilter = effectiveMediaFilter(next);
      const rewritesCreatorFilters =
        !options?.preserveCreatorFilters && nextFilter !== previousFilter;
      // A failed save must restore the exact per-creator overrides it
      // overwrote; the global filter alone cannot reconstruct them.
      const previousCreatorFilters = rewritesCreatorFilters
        ? exportCreatorFilters()
        : null;
      if (options?.preserveCreatorFilters) {
        // A settings restore must not rewrite stored filters when the user
        // chose not to restore them.
        setGlobalMediaFilterDefault(nextFilter);
      } else if (nextFilter !== previousFilter) {
        applyMediaFilterToCreators(nextFilter);
      } else {
        setGlobalMediaFilterDefault(nextFilter);
      }
      set({ settings: next });
      const run = settingsSaveChain.then(async (): Promise<boolean> => {
        try {
          const saved = await api.saveSettings(next);
          // Ignore stale responses when another setting changed while this
          // request was in flight.
          if (get().settings === next) {
            set({ settings: saved });
            setGlobalMediaFilterDefault(effectiveMediaFilter(saved));
          }
          return true;
        } catch (error) {
          if (get().settings !== next) return false;
          const persisted = await api.getSettings().catch(() => previous);
          const restored = persisted ?? previous;
          set({ settings: restored });
          setGlobalMediaFilterDefault(effectiveMediaFilter(restored));
          if (previousCreatorFilters) {
            importCreatorFilters(previousCreatorFilters, { replace: true });
          }
          get().reportError(error, "Could not save settings");
          return false;
        }
      });
      settingsSaveChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
