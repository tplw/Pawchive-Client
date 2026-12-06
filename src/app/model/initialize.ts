import { api } from "../../shared/api";
import { queryClient } from "../../shared/lib/queryClient";
import { invalidateFavoriteLists } from "../../shared/query/invalidation";
import type { AppStore, AppStoreApi } from "./types";

export function createInitializeAction({
  get,
  set,
}: AppStoreApi): Pick<AppStore, "initialize"> {
  return {
    initialize: async () => {
      try {
        const [settings, config] = await Promise.all([
          api.getSettings(),
          api.getConfig(),
        ]);
        set({ settings, config, ready: true, settingsLoaded: true });
        void get().ensureCreatorIndex();
        if (settings.autoCheckUpdates) {
          void get().checkForUpdates({ silent: true });
        }
        if (settings.autoSyncFavorites) {
          void (async () => {
            try {
              const account = await api.getAccountState();
              if (!account.loggedIn) return;
              await api.syncAccountFavorites();
              await invalidateFavoriteLists(queryClient);
            } catch {
              // Auto-sync is best-effort; the account may be offline/expired.
            }
          })();
        }
      } catch (error) {
        // Keep the app usable, but never persist the defaults over the real
        // settings when the initial read failed.
        set({ ready: true, settingsLoaded: false });
        get().reportError(error, "Could not start Pawchive");
      }
    },
  };
}
