import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { wireNavigation } from "../../../app/bootstrap/wireNavigation";
import { RoutePage } from "../../../app/routes/RoutePage";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import type { PostSummary } from "../../../shared/types";
import { clearPostFeeds, rememberPostFeed } from "../model/postNavigation";

vi.mock("../../../shared/api", () => ({
  api: {
    getRecentPosts: vi.fn(), getPopularPosts: vi.fn(), getPost: vi.fn(),
    getPostComments: vi.fn(async () => []), resolvePostAttachments: vi.fn(async () => []),
  },
}));

function post(service: string, user: string, id: string): PostSummary {
  return {
    service, user, id, title: user, mediaKinds: [], attachmentCount: 0, creatorName: user,
    excerpt: "", published: null, added: null, thumbnailUrl: null, previewState: null,
    hasFull: true, imported: true, exceedsLimit: false, unavailable: false,
  };
}

function CurrentPage() {
  const route = useAppStore(state => state.route);
  return <RoutePage route={route} />;
}

function start() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><CurrentPage /></QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  clearPostFeeds();
  wireNavigation();
  const tabs = structuredClone(useAppStore.getState().tabs);
  tabs.discover = { stack: [{ name: "discover" }], index: 0 };
  useAppStore.setState({ tabs, route: { name: "discover" }, previousRoute: null,
    activeTab: "discover", toasts: [], settings: DEFAULT_SETTINGS });
  vi.mocked(api.getPost).mockImplementation(async ({ service, creatorId, postId }) => ({
    post: { service, user: creatorId, id: postId, title: "Post " + postId, content: "",
      attachments: [], file: null, embed: {}, shared_file: false, published: null, added: null, edited: null },
    attachments: [], creator: null, prev: "creator-prev", next: "creator-next",
  }));
  vi.mocked(api.getRecentPosts).mockResolvedValue({ items: [], hasMore: false, offset: 0 });
  vi.mocked(api.getPopularPosts).mockResolvedValue({ items: [], hasMore: false, offset: 0 });
});

it("uses Popular order across creators and services, including matching post IDs", async () => {
  const first = post("fanbox", "7", "99");
  const second = { ...post("patreon", "8", "99"), filteredOut: true, filterReason: "No audio" };
  rememberPostFeed({ service: "fanbox", creatorId: "7", visible: [first, post("fanbox", "7", "100")],
    all: [first], hasMore: true });
  vi.mocked(api.getPopularPosts).mockResolvedValue({ items: [first, second], offset: 0, hasMore: false });
  start();
  fireEvent.click(await screen.findByRole("button", { name: "Popular" }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "" } });
  fireEvent.click(await screen.findByRole("link", { name: "Open 7" }));
  fireEvent.click(await screen.findByRole("button", { name: "Next post" }));
  expect(useAppStore.getState().route).toMatchObject({
    service: "patreon", creatorId: "8", postId: "99", filterReason: "No audio",
  });
  const previous = await screen.findByRole("button", { name: "Previous post" });
  expect(screen.queryByRole("button", { name: "Next post" })).toBeNull();
  fireEvent.click(previous);
  await screen.findByRole("button", { name: "Next post" });
  expect(screen.queryByRole("button", { name: "Previous post" })).toBeNull();
  expect(window.location.hash).toBe("#/post/fanbox/7/99");
  fireEvent.click(screen.getByRole("button", { name: "Back to discover" }));
  expect(useAppStore.getState().route.name).toBe("discover");
});

it("continues Recent across a page boundary using the selected service", async () => {
  vi.mocked(api.getRecentPosts).mockImplementation(async ({ offset = 0 }) => {
    if (offset === 0) return { items: [post("fanbox", "7", "99"), post("patreon", "10", "20")], offset, hasMore: true };
    if (offset === 50) return { items: [post("patreon", "11", "22")], offset, hasMore: true };
    return { items: [post("fanbox", "12", "23")], offset, hasMore: false };
  });
  start();
  fireEvent.click(await screen.findByRole("button", { name: "Recent" }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "fanbox" } });
  fireEvent.click(await screen.findByRole("link", { name: "Open 7" }));
  fireEvent.click(await screen.findByRole("button", { name: "Next post" }));
  await waitFor(() => expect(window.location.hash).toBe("#/post/fanbox/12/23"));
  expect(useAppStore.getState().previousRoute?.name).toBe("discover");
  fireEvent.click(await screen.findByRole("button", { name: "Previous post" }));
  expect(window.location.hash).toBe("#/post/fanbox/7/99");
});

it("limits automatic requests and resumes from the last filtered page", async () => {
  vi.mocked(api.getRecentPosts).mockImplementation(async ({ offset = 0 }) => ({
    items: [offset === 0 ? post("fanbox", "7", "99") : offset < 200
      ? post("patreon", "10", String(offset)) : post("fanbox", "12", "23")],
    offset, hasMore: offset < 200,
  }));
  start();
  fireEvent.click(await screen.findByRole("button", { name: "Recent" }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "fanbox" } });
  fireEvent.click(await screen.findByRole("link", { name: "Open 7" }));
  fireEvent.click(await screen.findByRole("button", { name: "Next post" }));
  await waitFor(() => expect(useAppStore.getState().toasts.some(toast => toast.title === "No matches on these pages")).toBe(true));
  expect(api.getRecentPosts).toHaveBeenCalledTimes(4);
  expect(window.location.hash).toBe("#/post/fanbox/7/99");
  fireEvent.click(await screen.findByRole("button", { name: "Next post" }));
  await waitFor(() => expect(window.location.hash).toBe("#/post/fanbox/12/23"));
});
