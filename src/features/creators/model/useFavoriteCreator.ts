import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../shared/api";
import { useAppStore } from "../../../app/store";
import { queryKeys } from "../../../shared/query/keys";

export interface FavoriteCreatorTarget {
  service: string;
  id: string;
  name: string;
  public_id?: string | null;
}

/** Favorite toggle shared by creator cards, profiles and the picker. */
export function useFavoriteCreator(target: FavoriteCreatorTarget) {
  const queryClient = useQueryClient();
  const toast = useAppStore((state) => state.toast);
  const reportError = useAppStore((state) => state.reportError);

  return useMutation({
    mutationFn: (favorited: boolean) =>
      api.setFavoriteCreator({
        service: target.service,
        creatorId: target.id,
        name: target.name,
        publicId: target.public_id ?? null,
        favorited,
      }),
    onSuccess: (favorited) => {
      toast(
        "success",
        favorited ? "Creator added to favorites" : "Creator removed from favorites",
        target.name,
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.favoritesCreators(),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.creators() });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.creator(target.service, target.id),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.searchAll() });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.creatorSimilarAll(),
      });
    },
    onError: (error) => reportError(error, "Could not update favorite"),
  });
}
