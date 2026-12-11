import { describe, it, expect } from "vitest";
import {
  RELEASE_NOTES_PAGE_SIZE,
  cleanReleaseItem,
  countReleaseItemsByKind,
  notesSinceVersion,
  parseReleaseBody,
  parseReleaseInline,
  releaseRefUrl,
  stripCommitRefs,
  parseReleaseSections,
  releaseSectionKind,
  selectWhatsNew,
  splitReleaseItemRefs,
  splitReleaseItemScope,
} from "@/lib/version/release-notes";

const notes = ["1.4.0", "1.3.0", "1.2.1", "1.2.0", "1.1.0"].map((version) => ({ version }));

describe("notesSinceVersion", () => {
  it("returns every release after the last seen one, up to the running one", () => {
    expect(notesSinceVersion(notes, "1.2.0", "1.3.0").map((n) => n.version)).toEqual(["1.3.0", "1.2.1"]);
  });

  it("never includes a release newer than the running one", () => {
    expect(notesSinceVersion(notes, "1.3.0", "1.3.0")).toEqual([]);
  });

  it("shows only the running version when nothing was seen before", () => {
    expect(notesSinceVersion(notes, null, "1.2.1").map((n) => n.version)).toEqual(["1.2.1"]);
  });

  it("orders newest first whatever order it is given", () => {
    const shuffled = [{ version: "1.2.1" }, { version: "1.4.0" }, { version: "1.3.0" }];
    expect(notesSinceVersion(shuffled, "1.2.0", "1.4.0").map((n) => n.version)).toEqual([
      "1.4.0",
      "1.3.0",
      "1.2.1",
    ]);
  });
});

describe("parseReleaseBody", () => {
  it("groups release-please items under their headings", () => {
    const body = [
      "## [1.3.0](https://github.com/ahembree/librariarr/compare/v1.2.0...v1.3.0) (2026-10-01)",
      "",
      "### Features",
      "",
      "* **dashboard:** add tiles ([1a2b3c4](https://github.com/ahembree/librariarr/commit/1a2b3c4))",
      "",
      "### Bug Fixes",
      "",
      "* keep counts (1a2b3c4)",
      "### Empty",
    ].join("\n");
    expect(parseReleaseBody(body)).toEqual([
      { heading: "Features", items: ["dashboard: add tiles"] },
      { heading: "Bug Fixes", items: ["keep counts"] },
    ]);
  });

  it("decodes GitHub's HTML entities", () => {
    expect(cleanReleaseItem("a &gt; b &amp;&amp; c &lt; d")).toBe("a > b && c < d");
  });
});

describe("splitReleaseItemScope", () => {
  it("splits a conventional-commit scope off the message", () => {
    expect(splitReleaseItemScope("sync: keep play counts")).toEqual({ scope: "sync", text: "keep play counts" });
  });

  it("leaves an item without a scope whole", () => {
    expect(splitReleaseItemScope("keep play counts")).toEqual({ scope: null, text: "keep play counts" });
    expect(splitReleaseItemScope("ratio 1:2 fixed")).toEqual({ scope: null, text: "ratio 1:2 fixed" });
  });
});

const REPO = "https://github.com/ahembree/librariarr";

describe("stripCommitRefs", () => {
  it("drops lone and grouped commit hashes", () => {
    expect(stripCommitRefs(`a ([8589c1e](${REPO}/commit/8589c1e), [b80c44e](${REPO}/commit/b80c44e))`)).toBe("a");
    expect(stripCommitRefs("a (8589c1e, b80c44e)")).toBe("a");
  });

  it("keeps the pull request refs of a mixed group", () => {
    expect(stripCommitRefs(`a ([#304](${REPO}/pull/304), [59aafde](${REPO}/commit/59aafde))`)).toBe(
      `a ([#304](${REPO}/pull/304))`,
    );
  });

  it("strips groups in the middle of the text", () => {
    expect(stripCommitRefs(`drill-down ([143a7a1](${REPO}/commit/143a7a1), [0a57c04](${REPO}/commit/0a57c04)), dry-run`)).toBe(
      "drill-down, dry-run",
    );
  });

  it("leaves ordinary parentheses alone", () => {
    expect(stripCommitRefs("movies (only)")).toBe("movies (only)");
  });
});

describe("releaseRefUrl", () => {
  it("keeps release-please's issue or pull link for this repository", () => {
    expect(releaseRefUrl(10, `${REPO}/issues/10`)).toBe(`${REPO}/issues/10`);
    expect(releaseRefUrl(10, `${REPO}/pull/10`)).toBe(`${REPO}/pull/10`);
  });

  it("falls back to the pull request page for any other href", () => {
    expect(releaseRefUrl(10, "https://evil.example/issues/10")).toBe(`${REPO}/pull/10`);
    expect(releaseRefUrl(10, `${REPO}/issues/11`)).toBe(`${REPO}/pull/10`);
    expect(releaseRefUrl(10)).toBe(`${REPO}/pull/10`);
  });
});

describe("splitReleaseItemRefs", () => {
  it("takes release-please's ref group off the item, keeping its link", () => {
    const item = cleanReleaseItem(
      `**rules:** add User Last Played criterion ([#556](${REPO}/issues/556)) ([9e3a84f](${REPO}/commit/9e3a84f5d59b36a7fa42017b9105c4fd73922884))`,
    );
    expect(splitReleaseItemRefs(item)).toEqual({
      text: "rules: add User Last Played criterion",
      refs: [{ number: 556, url: `${REPO}/issues/556` }],
    });
  });

  it("reads a PR and commit written in one group", () => {
    const item = cleanReleaseItem(`**query:** add Country ([#304](${REPO}/pull/304), [59aafde](${REPO}/commit/59aafde))`);
    expect(splitReleaseItemRefs(item)).toEqual({
      text: "query: add Country",
      refs: [{ number: 304, url: `${REPO}/pull/304` }],
    });
  });

  it("reads bare refs and never links outside the repository", () => {
    expect(splitReleaseItemRefs("fix it (#12) ([#13](https://evil.example/x))")).toEqual({
      text: "fix it",
      refs: [
        { number: 12, url: `${REPO}/pull/12` },
        { number: 13, url: `${REPO}/pull/13` },
      ],
    });
  });

  it("leaves refs in the sentence to the inline parser", () => {
    const item = cleanReleaseItem(`fix foo ([#12](${REPO}/issues/12)) ([abc1234](${REPO}/commit/abc1234)), closes [#10](${REPO}/issues/10)`);
    expect(splitReleaseItemRefs(item)).toEqual({
      text: `fix foo, closes [#10](${REPO}/issues/10)`,
      refs: [{ number: 12, url: `${REPO}/issues/12` }],
    });
  });

  it("leaves an item without refs alone", () => {
    expect(splitReleaseItemRefs("keep play counts")).toEqual({ text: "keep play counts", refs: [] });
  });
});

describe("parseReleaseInline", () => {
  it("draws links, code spans and refs", () => {
    expect(parseReleaseInline("import from [trash-guides.info](https://trash-guides.info) with `PROFILE_CF`, closes #10")).toEqual([
      { type: "text", text: "import from " },
      { type: "link", text: "trash-guides.info", href: "https://trash-guides.info" },
      { type: "text", text: " with " },
      { type: "code", text: "PROFILE_CF" },
      { type: "text", text: ", closes " },
      { type: "ref", number: 10, url: `${REPO}/pull/10` },
    ]);
  });

  it("keeps release-please's link on a linked ref", () => {
    expect(parseReleaseInline(`closes [#10](${REPO}/issues/10)`)).toEqual([
      { type: "text", text: "closes " },
      { type: "ref", number: 10, url: `${REPO}/issues/10` },
    ]);
  });

  it("never links a non-https href", () => {
    expect(parseReleaseInline("see [this](javascript:void0) or [that](http://x.example) now")).toEqual([
      { type: "text", text: "see this or that now" },
    ]);
  });

  it("leaves # in words and entities as text", () => {
    expect(parseReleaseInline("C#7 and &#39;")).toEqual([{ type: "text", text: "C#7 and &#39;" }]);
  });
});

describe("releaseSectionKind", () => {
  it("names the release-please headings", () => {
    expect(releaseSectionKind("Features")).toBe("features");
    expect(releaseSectionKind("Bug Fixes")).toBe("fixes");
    expect(releaseSectionKind("Performance Improvements")).toBe("performance");
    expect(releaseSectionKind("Miscellaneous Chores")).toBe("other");
    expect(releaseSectionKind("⚠ BREAKING CHANGES")).toBe("breaking");
  });
});

describe("parseReleaseSections", () => {
  it("tags each section and puts breaking changes first", () => {
    const body = [
      "### Features",
      "* add tiles",
      "### ⚠ BREAKING CHANGES",
      "* **api:** drop the v0 routes",
      "### Bug Fixes",
      "* keep counts",
    ].join("\n");
    expect(parseReleaseSections(body)).toEqual([
      { heading: "⚠ BREAKING CHANGES", kind: "breaking", items: ["api: drop the v0 routes"] },
      { heading: "Features", kind: "features", items: ["add tiles"] },
      { heading: "Bug Fixes", kind: "fixes", items: ["keep counts"] },
    ]);
  });
});

describe("countReleaseItemsByKind", () => {
  it("totals items per kind in display order", () => {
    const sections = parseReleaseSections(
      ["### Bug Fixes", "* a", "* b", "### Features", "* c", "### ⚠ BREAKING CHANGES", "* d"].join("\n"),
    );
    expect(countReleaseItemsByKind([...sections, ...sections])).toEqual([
      { kind: "breaking", count: 2 },
      { kind: "features", count: 2 },
      { kind: "fixes", count: 4 },
    ]);
  });
});

describe("selectWhatsNew", () => {
  const page = (versions: string[]) => versions.map((version) => ({ version }));

  it("needs the running version's own release", () => {
    const result = selectWhatsNew(page(["1.2.0", "1.1.0"]), "1.0.0", "1.3.0");
    expect(result.hasCurrent).toBe(false);
    expect(selectWhatsNew(page(["1.3.0", "1.2.0"]), "1.0.0", "1.3.0").hasCurrent).toBe(true);
  });

  it("flags releases past a full page as truncated", () => {
    const full = page(
      Array.from({ length: RELEASE_NOTES_PAGE_SIZE }, (_, i) => `2.${RELEASE_NOTES_PAGE_SIZE - i}.0`),
    );
    expect(selectWhatsNew(full, "1.0.0", `2.${RELEASE_NOTES_PAGE_SIZE}.0`).truncated).toBe(true);
    // The last version seen is on the page, so nothing since it is missing.
    expect(selectWhatsNew(full, "2.1.0", `2.${RELEASE_NOTES_PAGE_SIZE}.0`).truncated).toBe(false);
    // A short page is GitHub's whole list.
    expect(selectWhatsNew(page(["2.1.0"]), "1.0.0", "2.1.0").truncated).toBe(false);
    expect(selectWhatsNew(full, null, `2.${RELEASE_NOTES_PAGE_SIZE}.0`).truncated).toBe(false);
  });
});
