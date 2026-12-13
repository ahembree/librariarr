import { describe, it, expect } from "vitest";
import { creditPersonId, formatTitleCredit, formatTitleCredits, personUrl, type ItemCredit } from "@/lib/people/types";

describe("personUrl", () => {
  it("opens the person's page, on one kind of credit when it is not acting", () => {
    expect(personUrl("p1")).toBe("/library/person/p1");
    expect(personUrl("p1", "ACTOR")).toBe("/library/person/p1");
    expect(personUrl("p1", "DIRECTOR")).toBe("/library/person/p1?role=DIRECTOR");
    expect(personUrl("p1", "WRITER")).toBe("/library/person/p1?role=WRITER");
  });

  it("encodes the id as one path segment", () => {
    expect(personUrl("a/b?c")).toBe("/library/person/a%2Fb%3Fc");
  });
});

describe("creditPersonId", () => {
  const credits: ItemCredit[] = [
    { kind: "ACTOR", position: 0, personId: "p-alex", name: "Alex Example", character: "Lead", hasThumb: false },
    { kind: "ACTOR", position: 2, personId: "p-sam", name: "Sam Sample", character: null, hasThumb: false },
    { kind: "DIRECTOR", position: 0, personId: "p-dana", name: "Dana Director", character: null, hasThumb: false },
  ];

  it("finds the person at a kind and place", () => {
    expect(creditPersonId(credits, "ACTOR", 0, "Alex Example")).toBe("p-alex");
    expect(creditPersonId(credits, "ACTOR", 2, " sam sample ")).toBe("p-sam");
    // The stored name has its whitespace collapsed; the display copy has not.
    expect(creditPersonId(credits, "ACTOR", 0, "Alex  Example")).toBe("p-alex");
    expect(creditPersonId(credits, "DIRECTOR", 0, "Dana Director")).toBe("p-dana");
  });

  it("links nobody when the place is empty, the kind differs, or the name no longer matches", () => {
    expect(creditPersonId(credits, "ACTOR", 1, "Alex Example")).toBeNull();
    expect(creditPersonId(credits, "WRITER", 0, "Dana Director")).toBeNull();
    expect(creditPersonId(credits, "ACTOR", 0, "Sam Sample")).toBeNull();
    expect(creditPersonId(undefined, "ACTOR", 0, "Alex Example")).toBeNull();
    expect(creditPersonId(null, "ACTOR", 0, "Alex Example")).toBeNull();
  });
});

describe("formatTitleCredit", () => {
  it("names a credit on the title itself", () => {
    expect(formatTitleCredit({ kind: "ACTOR", character: "Lead", episodeCount: null })).toBe("as Lead");
    expect(formatTitleCredit({ kind: "ACTOR", character: null, episodeCount: null })).toBe("Cast");
    expect(formatTitleCredit({ kind: "DIRECTOR", character: null, episodeCount: null })).toBe("Director");
    expect(formatTitleCredit({ kind: "WRITER", character: null, episodeCount: null })).toBe("Writer");
  });

  it("counts the episodes of a credit on some of a show's episodes", () => {
    expect(formatTitleCredit({ kind: "ACTOR", character: null, episodeCount: 3 })).toBe("Guest · 3 ep");
    expect(formatTitleCredit({ kind: "ACTOR", character: "Visitor", episodeCount: 1 })).toBe("as Visitor · 1 ep");
    expect(formatTitleCredit({ kind: "DIRECTOR", character: null, episodeCount: 2 })).toBe("Directed 2 ep");
    expect(formatTitleCredit({ kind: "WRITER", character: null, episodeCount: 1 })).toBe("Wrote 1 ep");
  });

  it("joins a title's credits into one line", () => {
    expect(formatTitleCredits([
      { kind: "ACTOR", character: "Lead", episodeCount: null },
      { kind: "DIRECTOR", character: null, episodeCount: null },
    ])).toBe("as Lead · Director");
    expect(formatTitleCredits([])).toBe("");
    expect(formatTitleCredits(undefined)).toBe("");
  });
});
