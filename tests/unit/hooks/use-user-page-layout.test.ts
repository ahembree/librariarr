// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError } }));

import { useUserPageLayout, USER_PAGE_LAYOUT_URL } from "@/hooks/use-user-page-layout";
import { getDefaultUserPageCards } from "@/lib/user-page/card-registry";

const fetchMock = vi.fn();
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const status = (code: number, body: unknown = {}) => ({ ok: false, status: code, json: async () => body });

const SAVED = { cards: [{ id: "devices", size: 6 }] };

/** The bodies of the PUTs sent so far. */
const puts = () =>
  fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT")
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));

beforeEach(() => {
  fetchMock.mockReset();
  toastError.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useUserPageLayout", () => {
  it("draws the saved layout and saves an edit against its revision", async () => {
    fetchMock.mockResolvedValueOnce(ok({ layout: SAVED, revision: 4 }));
    const { result } = renderHook(() => useUserPageLayout());
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.cards).toEqual(SAVED.cards);

    fetchMock.mockResolvedValueOnce(ok({ revision: 5 }));
    act(() => result.current.update([{ id: "activity", size: 12 }]));
    expect(result.current.cards).toEqual([{ id: "activity", size: 12 }]);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]).toEqual({ layout: { cards: [{ id: "activity", size: 12 }] }, revision: 4 });

    // The next save carries the revision the last one answered.
    fetchMock.mockResolvedValueOnce(ok({ revision: 6 }));
    act(() => result.current.update([]));
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts()[1].revision).toBe(5);
  });

  it("never overwrites a layout it could not read: the save carries revision 0", async () => {
    fetchMock.mockResolvedValueOnce(status(500));
    const { result } = renderHook(() => useUserPageLayout());
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.cards).toEqual(getDefaultUserPageCards());

    // The stored layout is newer: refused, then read again.
    fetchMock.mockResolvedValueOnce(status(409, { code: "stale_revision", revision: 5 }));
    fetchMock.mockResolvedValueOnce(ok({ layout: SAVED, revision: 5 }));
    act(() => result.current.update([]));
    await waitFor(() => expect(result.current.cards).toEqual(SAVED.cards));
    expect(puts()[0].revision).toBe(0);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("has been loaded"));
  });

  it("drops the edits queued behind a refused save", async () => {
    fetchMock.mockResolvedValueOnce(ok({ layout: null, revision: 1 }));
    const { result } = renderHook(() => useUserPageLayout());
    await waitFor(() => expect(result.current.settled).toBe(true));

    let refuse!: (value: unknown) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (refuse = resolve)));
    fetchMock.mockResolvedValueOnce(ok({ layout: SAVED, revision: 2 }));
    act(() => result.current.update([{ id: "activity", size: 12 }]));
    act(() => result.current.update([]));
    await waitFor(() => expect(puts()).toHaveLength(1));
    await act(async () => refuse(status(409)));
    await waitFor(() => expect(result.current.cards).toEqual(SAVED.cards));
    expect(puts()).toHaveLength(1);
  });

  it("says so when the layout could not be reloaded after a refused save", async () => {
    fetchMock.mockResolvedValueOnce(ok({ layout: SAVED, revision: 3 }));
    const { result } = renderHook(() => useUserPageLayout());
    await waitFor(() => expect(result.current.settled).toBe(true));

    fetchMock.mockResolvedValueOnce(status(409));
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    act(() => result.current.update([]));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining("could not be loaded")));
    expect(fetchMock.mock.calls.every(([url]) => url === USER_PAGE_LAYOUT_URL)).toBe(true);
  });
});
