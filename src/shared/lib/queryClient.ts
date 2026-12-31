import { queryKeys } from "../query/keys";
import { QueryClient } from "@tanstack/react-query";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 30_000,
    },
    mutations: {
      retry: 0,
    },
  },
});

// Keep route pages available for back navigation, but retire inactive detail
// and search data promptly during long sessions.
for (const key of [
  queryKeys.postsAll(), queryKeys.creatorPostsAll(), queryKeys.creators(),
  queryKeys.postAll(), queryKeys.postAttachmentsAll(), queryKeys.searchAll(),
  queryKeys.commentsAll(), queryKeys.revisionsAll(),
]) {
  queryClient.setQueryDefaults(key, { gcTime: 120_000 });
}
