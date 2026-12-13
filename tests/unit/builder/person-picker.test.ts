// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { createElement } from "react";
import { act } from "@testing-library/react";
import { createRoot, type Root } from "react-dom/client";
import { PersonPicker, isSelectedPerson, personOptionDetail, type PersonOption } from "@/components/builder/person-picker";

const ALEX: PersonOption = { id: "p1", name: "Alex Example", keys: ["plex:a", "jf:s1:p1"], creditCount: 12, knownFor: ["Movie 1", "Show 1"] };
const NAMESAKE: PersonOption = { id: "p2", name: "Alex Example", keys: ["plex:b"], creditCount: 1, knownFor: [] };

describe("isSelectedPerson", () => {
  it("is the option any of whose keys the rule stores", () => {
    expect(isSelectedPerson(ALEX, ["jf:s1:p1"])).toBe(true);
    expect(isSelectedPerson(ALEX, ["plex:b"])).toBe(false);
    expect(isSelectedPerson(NAMESAKE, ["plex:b", "plex:zzz"])).toBe(true);
    expect(isSelectedPerson(ALEX, [])).toBe(false);
  });
});

describe("personOptionDetail", () => {
  it("tells namesakes apart by their credits and a few titles", () => {
    expect(personOptionDetail(ALEX)).toBe("12 credits · Movie 1, Show 1");
    expect(personOptionDetail(NAMESAKE)).toBe("1 credit");
  });
});

describe("PersonPicker", () => {
  let container: HTMLDivElement;
  let root: Root;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const render = (props: { name: string; keys: string[]; onChange?: (p: { name: string; keys: string[] }) => void }) =>
    act(() => {
      root.render(createElement(PersonPicker, { name: props.name, keys: props.keys, onChange: props.onChange ?? (() => {}) }));
    });
  const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label="Person"]')!;

  it("shows the picked person's name, and asks for one when the rule names nobody", async () => {
    await render({ name: "Alex Example", keys: ["plex:a"] });
    expect(trigger().textContent).toContain("Alex Example");

    await render({ name: "", keys: [] });
    expect(trigger().textContent).toContain("Select person...");
  });

  it("does not present a name without keys as a picked person", async () => {
    // A name typed into the JSON, or left from another field, names nobody.
    await render({ name: "Alex Example", keys: [] });
    expect(trigger().textContent).toContain("Select person...");
  });

  it("searches the library as the name is typed and hands back the person's name and keys", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ items: [ALEX, NAMESAKE] }) });
    const onChange = vi.fn();
    await render({ name: "", keys: [], onChange });
    await act(async () => {
      trigger().click();
    });
    const input = document.querySelector<HTMLInputElement>('input[placeholder="Search people by name..."]')!;
    expect(input).not.toBeNull();
    expect(document.body.textContent).toContain("Type a name to search.");
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "alex ex");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/people?search=alex%20ex");

    // Two people with one name are two entries, each with what tells it apart.
    const items = [...document.querySelectorAll('[cmdk-item=""]')];
    expect(items.map((el) => el.textContent)).toEqual([
      "Alex Example12 credits · Movie 1, Show 1",
      "Alex Example1 credit",
    ]);

    await act(async () => {
      (items[1] as HTMLElement).click();
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ name: "Alex Example", keys: ["plex:b"] });
  });

  it("says so when the search fails", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) });
    await render({ name: "", keys: [] });
    await act(async () => {
      trigger().click();
    });
    const input = document.querySelector<HTMLInputElement>('input[placeholder="Search people by name..."]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "x");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(document.body.textContent).toContain("People could not be loaded.");
  });
});
