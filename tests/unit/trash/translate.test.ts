import { describe, it, expect } from "vitest";
import {
  specFieldsToArray,
  trashCfToArr,
  cfComparable,
  projectManagedFields,
  findManagedArrResource,
  applyQualitySizes,
  qualityDefsComparable,
  buildQualityProfile,
  profileComparable,
  applyNaming,
  namingComparable,
} from "@/lib/trash/translate";
import { diffValues } from "@/lib/trash/diff";
import type {
  TrashCustomFormat,
  TrashQualityProfile,
  TrashQualitySize,
  TrashNaming,
  ArrCustomFormat,
  ArrQualityDefinition,
  ArrQualityProfile,
  ArrQualityProfileSchema,
} from "@/lib/trash/types";

describe("custom format translation", () => {
  const amzn: TrashCustomFormat = {
    trash_id: "b3b3",
    name: "AMZN",
    includeCustomFormatWhenRenaming: true,
    specifications: [
      { name: "Amazon", implementation: "ReleaseTitleSpecification", negate: false, required: true, fields: { value: "\\bamzn\\b" } },
      { name: "WEBDL", implementation: "SourceSpecification", negate: false, required: false, fields: { value: 7 } },
    ],
  };

  it("converts TRaSH field objects to the Arr array shape", () => {
    expect(specFieldsToArray({ value: "x" })).toEqual([{ name: "value", value: "x" }]);
    expect(specFieldsToArray({ min: 1, max: 2 })).toEqual([
      { name: "min", value: 1 },
      { name: "max", value: 2 },
    ]);
    expect(specFieldsToArray(undefined)).toEqual([]);
  });

  it("builds an Arr custom-format payload and preserves id when updating", () => {
    const created = trashCfToArr(amzn);
    expect(created).toEqual({
      name: "AMZN",
      includeCustomFormatWhenRenaming: true,
      specifications: [
        { name: "Amazon", implementation: "ReleaseTitleSpecification", negate: false, required: true, fields: [{ name: "value", value: "\\bamzn\\b" }] },
        { name: "WEBDL", implementation: "SourceSpecification", negate: false, required: false, fields: [{ name: "value", value: 7 }] },
      ],
    });
    // No id on a create; the trash_id never reaches the app.
    expect(created).not.toHaveProperty("id");

    const updated = trashCfToArr(amzn, 42);
    expect(updated).toEqual({ ...created, id: 42 });
  });

  it("produces an id-agnostic comparable that matches between guide and Arr shapes", () => {
    const fromGuide = trashCfToArr(amzn);
    // Simulate the Arr GET shape: fields is an array with extra metadata keys.
    const fromArr: ArrCustomFormat = {
      id: 99,
      name: "AMZN",
      includeCustomFormatWhenRenaming: true,
      specifications: [
        { name: "WEBDL", implementation: "SourceSpecification", negate: false, required: false, fields: [{ order: 0, name: "value", value: 7, label: "Source" }] as never },
        { name: "Amazon", implementation: "ReleaseTitleSpecification", negate: false, required: true, fields: [{ order: 0, name: "value", value: "\\bamzn\\b" }] as never },
      ],
    };
    expect(cfComparable(fromGuide)).toEqual(cfComparable(fromArr));
  });

  it("ignores app-supplied fields the guide doesn't manage (no perpetual diff)", () => {
    // A LanguageSpecification: the guide only sets `value`, but Sonarr/Radarr
    // round-trips it with an extra `exceptLanguage` default.
    const guideCf: TrashCustomFormat = {
      trash_id: "x",
      name: "Anime Dual Audio",
      specifications: [
        { name: "Japanese Language", implementation: "LanguageSpecification", negate: false, required: false, fields: { value: 8 } },
      ],
    };
    const payload = trashCfToArr(guideCf);
    const arr: ArrCustomFormat = {
      id: 5,
      name: "Anime Dual Audio",
      specifications: [
        {
          name: "Japanese Language",
          implementation: "LanguageSpecification",
          negate: false,
          required: false,
          fields: [{ name: "exceptLanguage", value: false }, { name: "value", value: 8 }] as never,
        },
      ],
    };
    const after = cfComparable(payload);
    const before = projectManagedFields(cfComparable(arr), after);
    // exceptLanguage is dropped from the comparison → no changes.
    expect(diffValues(before, after)).toEqual([]);
  });

  it("still detects a real field change after projection", () => {
    const guideCf: TrashCustomFormat = {
      trash_id: "x",
      name: "Lang",
      specifications: [
        { name: "Japanese Language", implementation: "LanguageSpecification", negate: false, required: false, fields: { value: 8 } },
      ],
    };
    const payload = trashCfToArr(guideCf);
    const arr: ArrCustomFormat = {
      id: 5,
      name: "Lang",
      specifications: [
        {
          name: "Japanese Language",
          implementation: "LanguageSpecification",
          negate: false,
          required: false,
          fields: [{ name: "value", value: 99 }, { name: "exceptLanguage", value: false }] as never,
        },
      ],
    };
    const after = cfComparable(payload);
    const before = projectManagedFields(cfComparable(arr), after);
    expect(diffValues(before, after)).toEqual([
      { path: "specifications.Japanese Language.fields.value", before: 99, after: 8, kind: "changed" },
    ]);
  });

  it("finds an Arr custom format by name (case-insensitive fallback)", () => {
    const arr: ArrCustomFormat[] = [{ id: 1, name: "AMZN", specifications: [] }];
    expect(findManagedArrResource(arr, "AMZN", undefined)?.id).toBe(1);
    expect(findManagedArrResource(arr, "amzn", undefined)?.id).toBe(1);
    expect(findManagedArrResource(arr, "Nope", undefined)).toBeUndefined();
  });

  it("findManagedArrResource falls back to the recorded id, preferring a name match", () => {
    const arr: ArrCustomFormat[] = [
      { id: 1, name: "Renamed", specifications: [] },
      { id: 2, name: "amzn", specifications: [] },
    ];
    // The resource at the recorded id still carries the name the row last
    // synced it under: the guide renamed it upstream.
    const recorded = { arrId: 1, name: "Renamed" };
    expect(findManagedArrResource(arr, "New Name", recorded)?.id).toBe(1);
    expect(findManagedArrResource(arr, "AMZN", recorded)?.id).toBe(2);
    expect(findManagedArrResource(arr, "New Name", { ...recorded, arrId: null })).toBeUndefined();
    expect(findManagedArrResource(arr, "New Name", { ...recorded, arrId: 99 })).toBeUndefined();
  });

  it("findManagedArrResource never takes the resource at the recorded id on the id alone", () => {
    // The instance now reaches another app (or a restored one): id 1 is the
    // user's own format there.
    const arr: ArrCustomFormat[] = [{ id: 1, name: "My Release Group", specifications: [] }];
    expect(findManagedArrResource(arr, "BR-DISK", { arrId: 1 })).toBeUndefined();
    expect(findManagedArrResource(arr, "BR-DISK", { arrId: 1, name: "BR-DISK" })).toBeUndefined();
    expect(findManagedArrResource(arr, "BR-DISK", { arrId: 1, name: "BR-DISK" }, () => false)).toBeUndefined();
    // Its content can prove it (renamed in the app, otherwise untouched).
    expect(findManagedArrResource(arr, "BR-DISK", { arrId: 1, name: "BR-DISK" }, () => true)?.id).toBe(1);
  });
});

describe("quality definition translation", () => {
  const existing: ArrQualityDefinition[] = [
    { id: 1, quality: { id: 4, name: "HDTV-720p" }, title: "HDTV-720p", weight: 1, minSize: 2, maxSize: 100, preferredSize: 95 },
    { id: 2, quality: { id: 6, name: "Bluray-720p" }, title: "Bluray-720p", weight: 2, minSize: 4, maxSize: 100, preferredSize: 95 },
  ];
  const trash: TrashQualitySize = {
    trash_id: "qs",
    type: "series",
    qualities: [{ quality: "HDTV-720p", min: 10, preferred: 500, max: 900 }],
  };

  it("patches only sizes for named qualities and preserves the rest", () => {
    const out = applyQualitySizes(trash, existing, "SONARR");
    expect(out[0]).toMatchObject({ minSize: 10, maxSize: 900, preferredSize: 500, id: 1, weight: 1 });
    // Untouched quality keeps its values.
    expect(out[1]).toEqual(existing[1]);
  });

  it("sends the guide's slider-top sizes as unlimited (null), per app", () => {
    const sonarr = applyQualitySizes(
      { ...trash, qualities: [{ quality: "HDTV-720p", min: 10, preferred: 995, max: 1000 }] },
      existing,
      "SONARR",
    );
    expect(sonarr[0]).toMatchObject({ maxSize: null, preferredSize: null });
    const radarr = applyQualitySizes(
      { ...trash, qualities: [{ quality: "HDTV-720p", min: 10, preferred: 1999, max: 2000 }] },
      existing,
      "RADARR",
    );
    expect(radarr[0]).toMatchObject({ maxSize: null, preferredSize: null });
    // 1000 is a real cap on Radarr, whose slider goes to 2000.
    const capped = applyQualitySizes(trash, existing, "RADARR");
    expect(capped[0]).toMatchObject({ maxSize: 900, preferredSize: 500 });
  });

  it("summarizes definitions by quality name", () => {
    expect(qualityDefsComparable(existing)["Bluray-720p"]).toEqual({ min: 4, max: 100, preferred: 95 });
  });
});

describe("quality profile builder", () => {
  const schema: ArrQualityProfileSchema = {
    name: "",
    upgradeAllowed: true,
    cutoff: 0,
    minFormatScore: 0,
    cutoffFormatScore: 0,
    minUpgradeFormatScore: 1,
    language: { id: -1, name: "Any" },
    items: [
      { quality: { id: 1, name: "SDTV" }, items: [], allowed: false },
      { quality: { id: 4, name: "HDTV-720p" }, items: [], allowed: false },
      { quality: { id: 5, name: "WEBDL-720p" }, items: [], allowed: false },
      { quality: { id: 6, name: "Bluray-720p" }, items: [], allowed: false },
      { quality: { id: 3, name: "WEBDL-1080p" }, items: [], allowed: false },
      { quality: { id: 15, name: "WEBRip-1080p" }, items: [], allowed: false },
      { quality: { id: 7, name: "Bluray-1080p" }, items: [], allowed: false },
    ],
    formatItems: [
      { format: 101, name: "Tier 01", score: 0 },
      { format: 102, name: "Tier 02", score: 0 },
    ],
  };

  const trash: TrashQualityProfile = {
    trash_id: "p1",
    name: "HD Test",
    cutoff: "Bluray-1080p",
    upgradeAllowed: true,
    minFormatScore: 0,
    cutoffFormatScore: 10000,
    minUpgradeFormatScore: 1,
    items: [
      { name: "Bluray-1080p", allowed: true },
      { name: "WEB 1080p", allowed: true, items: ["WEBRip-1080p", "WEBDL-1080p"] },
      { name: "Bluray-720p", allowed: true },
      { name: "SDTV", allowed: false },
    ],
    formatItems: { "Tier 01": "cf-a" },
  };

  const cfMap = new Map<string, TrashCustomFormat>([
    ["cf-a", { trash_id: "cf-a", name: "Tier 01", trash_scores: { default: 100 }, specifications: [] }],
  ]);

  it("resolves qualities, groups, cutoff, ordering and format scores", () => {
    const { payload, warnings } = buildQualityProfile(trash, schema, "RADARR", cfMap);
    expect(warnings).toEqual([]);

    // Cutoff resolves to the Bluray-1080p quality id.
    expect(payload.cutoff).toBe(7);

    // Arr order is lowest→highest, so the last item is the highest-priority one.
    const last = payload.items[payload.items.length - 1];
    expect(last.quality?.name).toBe("Bluray-1080p");
    expect(last.allowed).toBe(true);

    // The "WEB 1080p" group is created with a generated id and two children.
    const group = payload.items.find((i) => i.name === "WEB 1080p");
    expect(group?.id).toBe(1000);
    expect(group?.items.map((c) => c.quality?.name).sort()).toEqual(["WEBDL-1080p", "WEBRip-1080p"]);
    expect(group?.allowed).toBe(true);

    // Unmentioned qualities are appended (lowest priority), disallowed.
    const hdtv = payload.items.find((i) => i.quality?.name === "HDTV-720p");
    expect(hdtv?.allowed).toBe(false);

    // Format score is pulled from the custom format's trash_scores.default.
    expect(payload.formatItems.find((f) => f.name === "Tier 01")?.score).toBe(100);
    expect(payload.formatItems.find((f) => f.name === "Tier 02")?.score).toBe(0);

    // Radarr profiles carry a language.
    expect(payload.language).toEqual({ id: -1, name: "Any" });
  });

  it("preserves custom-format scores the guide profile doesn't manage (Recyclarr default)", () => {
    // The instance schema lists every CF, including one the guide profile never
    // references ("My Custom CF").
    const schemaWithExtra = {
      ...schema,
      formatItems: [
        { format: 101, name: "Tier 01", score: 0 },
        { format: 102, name: "Tier 02", score: 0 },
        { format: 200, name: "My Custom CF", score: 0 },
      ],
    };
    const existingProfile = {
      id: 7,
      name: "HD Test",
      upgradeAllowed: true,
      cutoff: 7,
      items: [],
      minFormatScore: 0,
      cutoffFormatScore: 0,
      formatItems: [
        { format: 101, name: "Tier 01", score: 999 },
        { format: 200, name: "My Custom CF", score: 500 },
      ],
    };
    const { payload } = buildQualityProfile(trash, schemaWithExtra, "RADARR", cfMap, existingProfile);
    // A guide-managed CF is set to the guide's score…
    expect(payload.formatItems.find((f) => f.name === "Tier 01")?.score).toBe(100);
    // …but a CF the guide doesn't manage keeps its existing score (not reset to 0).
    expect(payload.formatItems.find((f) => f.name === "My Custom CF")?.score).toBe(500);
    expect(payload.id).toBe(7);
  });

  // Fixtures shared by the reset-unmatched-scores tests.
  const schemaWithExtra = {
    ...schema,
    formatItems: [
      { format: 101, name: "Tier 01", score: 0 },
      { format: 102, name: "Tier 02", score: 0 },
      { format: 200, name: "My Custom CF", score: 0 },
      { format: 201, name: "Anime BD Tier", score: 0 },
    ],
  };
  const existingProfile = {
    id: 7,
    name: "HD Test",
    upgradeAllowed: true,
    cutoff: 7,
    items: [],
    minFormatScore: 0,
    cutoffFormatScore: 0,
    formatItems: [
      { format: 101, name: "Tier 01", score: 999 },
      { format: 102, name: "Tier 02", score: 42 },
      { format: 200, name: "My Custom CF", score: 500 },
      { format: 201, name: "Anime BD Tier", score: 77 },
    ],
  };

  it("resets unmatched scores to 0 when reset_unmatched_scores is on", () => {
    const { payload } = buildQualityProfile(trash, schemaWithExtra, "RADARR", cfMap, existingProfile, undefined, {
      resetUnmatchedScores: true,
    });
    // Guide-managed CF is still set to the guide's score.
    expect(payload.formatItems.find((f) => f.name === "Tier 01")?.score).toBe(100);
    // Every CF the guide profile doesn't manage is reset to 0.
    expect(payload.formatItems.find((f) => f.name === "Tier 02")?.score).toBe(0);
    expect(payload.formatItems.find((f) => f.name === "My Custom CF")?.score).toBe(0);
    expect(payload.formatItems.find((f) => f.name === "Anime BD Tier")?.score).toBe(0);
  });

  it("keeps excepted formats (exact names, case-insensitive) during a reset", () => {
    const { payload } = buildQualityProfile(trash, schemaWithExtra, "RADARR", cfMap, existingProfile, undefined, {
      resetUnmatchedScores: true,
      resetExcept: ["my custom cf", "anime bd tier"],
    });
    // Excepted CFs keep their existing score; the other unmatched one is reset.
    expect(payload.formatItems.find((f) => f.name === "My Custom CF")?.score).toBe(500);
    expect(payload.formatItems.find((f) => f.name === "Anime BD Tier")?.score).toBe(77);
    expect(payload.formatItems.find((f) => f.name === "Tier 02")?.score).toBe(0);
  });

  it("options.scoreSet overrides the guide's declared score set", () => {
    const t: TrashQualityProfile = {
      ...trash,
      trash_score_set: "default",
      formatItems: { "Tier 01": "cf-a" },
    };
    const map = new Map<string, TrashCustomFormat>([
      ["cf-a", { trash_id: "cf-a", name: "Tier 01", trash_scores: { default: 100, "sqp-1-2160p": -50 }, specifications: [] }],
    ]);
    const { payload } = buildQualityProfile(t, schema, "RADARR", map, undefined, undefined, {
      scoreSet: "sqp-1-2160p",
    });
    // The override wins over the profile's own trash_score_set.
    expect(payload.formatItems.find((f) => f.name === "Tier 01")?.score).toBe(-50);
  });

  it("warns when a referenced custom format is not present in the instance", () => {
    const t: TrashQualityProfile = { ...trash, formatItems: { "Ghost CF": "cf-x" } };
    const map = new Map<string, TrashCustomFormat>([
      ["cf-x", { trash_id: "cf-x", name: "Ghost CF", trash_scores: { default: 50 }, specifications: [] }],
    ]);
    const { warnings } = buildQualityProfile(t, schema, "RADARR", map);
    expect(warnings).toEqual([
      'Custom format "Ghost CF" (score 50) is not present in this instance — manage & sync it to apply its score.',
    ]);
  });

  it("warns and falls back when the cutoff is unknown", () => {
    const t: TrashQualityProfile = { ...trash, cutoff: "Nonexistent" };
    const { payload, warnings } = buildQualityProfile(t, schema, "RADARR", cfMap);
    expect(warnings).toEqual([
      'Cutoff "Nonexistent" not found in profile — using highest allowed quality.',
    ]);
    // Falls back to the highest allowed quality (Bluray-1080p).
    expect(payload.cutoff).toBe(7);
  });

  it("comparable reflects allowed set, cutoff name and non-zero scores", () => {
    const { payload } = buildQualityProfile(trash, schema, "RADARR", cfMap);
    const comp = profileComparable(payload, "RADARR");
    expect(comp.cutoff).toBe("Bluray-1080p");
    expect(comp.formatScores).toEqual({ "Tier 01": 100 });
    expect(comp.qualities.find((q) => q.name === "Bluray-720p")?.allowed).toBe(true);
  });

  it("does NOT compare a group member's allowed (avoids a permanent phantom diff)", () => {
    // Radarr/Sonarr return nested group members as `allowed: true` even when the
    // group itself is disabled. buildQualityProfile builds members mirroring the
    // group's allowed, so comparing member.allowed produced a diff that never
    // converged. The comparable must ignore it (the group's own allowed is
    // authoritative) while still capturing membership by name.
    const { payload } = buildQualityProfile(trash, schema, "RADARR", cfMap);
    const group = payload.items.find((i) => i.name === "WEB 1080p");
    expect(group).toBeDefined();

    // Same profile as Radarr echoes it back: group members forced to allowed:true.
    const echoed = {
      ...payload,
      items: payload.items.map((it) =>
        it.items?.length ? { ...it, items: it.items.map((c) => ({ ...c, allowed: true })) } : it,
      ),
    };
    expect(diffValues(profileComparable(echoed, "RADARR"), profileComparable(payload, "RADARR"))).toEqual([]);

    // But a real membership change (a quality added to / removed from the group)
    // must still surface as a diff.
    const changedMembership = {
      ...payload,
      items: payload.items.map((it) =>
        it.name === "WEB 1080p" ? { ...it, items: [it.items[0]] } : it,
      ),
    };
    const dropped = group!.items[1].quality!.name;
    expect(
      diffValues(profileComparable(changedMembership, "RADARR"), profileComparable(payload, "RADARR")),
    ).toEqual([
      // Restoring the dropped member is the one change; the kept one is untouched.
      { path: `qualities[WEB 1080p].members[${dropped}]`, before: undefined, after: { name: dropped }, kind: "added" },
    ]);
  });

  it("honors the profile's declared score set (not just default)", () => {
    // A profile with a named score set must pull each CF's score from that set,
    // falling back to default only when the set key is absent.
    const t: TrashQualityProfile = { ...trash, trash_score_set: "anime-radarr", formatItems: { "Tier 01": "cf-a", "Tier 02": "cf-b" } };
    const map = new Map<string, TrashCustomFormat>([
      // Has the named set → use it (975, not the default 1950).
      ["cf-a", { trash_id: "cf-a", name: "Tier 01", trash_scores: { default: 1950, "anime-radarr": 975 }, specifications: [] }],
      // Score-set-only format (no default) → the set value, not 0.
      ["cf-b", { trash_id: "cf-b", name: "Tier 02", trash_scores: { "anime-radarr": -10000 }, specifications: [] }],
    ]);
    // schema.formatItems must list both CFs so scores can be applied.
    const sch = { ...schema, formatItems: [{ format: 101, name: "Tier 01", score: 0 }, { format: 102, name: "Tier 02", score: 0 }] };
    const { payload } = buildQualityProfile(t, sch, "RADARR", map);
    expect(payload.formatItems.find((f) => f.name === "Tier 01")?.score).toBe(975);
    expect(payload.formatItems.find((f) => f.name === "Tier 02")?.score).toBe(-10000);
  });

  it("resolves a named language against the instance language list", () => {
    const langs = [
      { id: -1, name: "Any" },
      { id: 8, name: "French" },
    ];
    const t: TrashQualityProfile = { ...trash, language: "French" };
    const { payload, warnings } = buildQualityProfile(t, schema, "RADARR", cfMap, undefined, langs);
    expect(payload.language).toEqual({ id: 8, name: "French" });
    expect(warnings).toEqual([]);
  });

  it("warns (does not silently substitute) when a named language can't be resolved", () => {
    const t: TrashQualityProfile = { ...trash, language: "French" };
    const { payload, warnings } = buildQualityProfile(t, schema, "RADARR", cfMap, undefined, []);
    expect(warnings).toEqual([
      'Language "French" could not be resolved on this instance — keeping the profile\'s existing language.',
    ]);
    // A new profile has no existing language to keep: the schema default stands.
    expect(payload.language).toEqual({ id: -1, name: "Any" });
  });

  it("keeps the existing profile's language when a named language can't be resolved", () => {
    const t: TrashQualityProfile = { ...trash, language: "French" };
    const existing = { id: 5, name: trash.name, upgradeAllowed: true, cutoff: 0, items: [], formatItems: [], language: { id: 2, name: "German" } };
    const { payload } = buildQualityProfile(t, schema, "RADARR", cfMap, existing as never, []);
    expect(payload.language).toEqual({ id: 2, name: "German" });
  });

  it("applies scoreOverrides last, case-insensitively, over guide scores and the reset", () => {
    const sch = { ...schema, formatItems: [...(schema.formatItems ?? []), { format: 999, name: "Mine", score: 0 }] };
    const existing = { id: 5, name: trash.name, upgradeAllowed: true, cutoff: 0, items: [], formatItems: [{ format: 999, name: "Mine", score: 40 }] };
    const { payload } = buildQualityProfile(trash, sch, "RADARR", cfMap, existing as never, undefined, {
      resetUnmatchedScores: true,
      scoreOverrides: new Map([["mine", 40]]),
    });
    expect(payload.formatItems.find((f) => f.name === "Mine")?.score).toBe(40);
  });

  it("includes language in the Radarr comparable so a language change is a real diff", () => {
    const base = {
      name: "P",
      upgradeAllowed: true,
      cutoff: 0,
      items: [],
      minFormatScore: 0,
      cutoffFormatScore: 0,
      formatItems: [],
    };
    const before = profileComparable({ ...base, language: { id: -1, name: "Any" } }, "RADARR");
    const after = profileComparable({ ...base, language: { id: 8, name: "French" } }, "RADARR");
    expect((before as { language?: unknown }).language).toBe("Any");
    expect((after as { language?: unknown }).language).toBe("French");
    // Sonarr comparable omits language entirely (never set on the payload).
    const sonarr = profileComparable({ ...base, language: { id: 1, name: "x" } }, "SONARR");
    expect(sonarr).not.toHaveProperty("language");
  });
});

describe("naming translation", () => {
  const radarrNaming: TrashNaming = {
    folder: { default: "{Movie CleanTitle}" },
    file: { standard: "{Movie CleanTitle} {Quality Full}" },
  };
  const sonarrNaming: TrashNaming = {
    series: { default: "{Series Title}" },
    season: { default: "Season {season:00}" },
    episodes: { standard: { default: "{Series} - S{season:00}E{episode:00}" } },
  };

  it("applies the chosen Radarr variants onto the existing config", () => {
    const out = applyNaming(radarrNaming, { file: "standard", folder: "default" }, { id: 1, standardMovieFormat: "old" }, "RADARR");
    expect(out.standardMovieFormat).toBe("{Movie CleanTitle} {Quality Full}");
    expect(out.movieFolderFormat).toBe("{Movie CleanTitle}");
    expect(out.id).toBe(1);
  });

  it("applies the chosen Sonarr variants", () => {
    const out = applyNaming(sonarrNaming, { series: "default", season: "default", standard: "default" }, { id: 2 }, "SONARR");
    expect(out.seriesFolderFormat).toBe("{Series Title}");
    expect(out.seasonFolderFormat).toBe("Season {season:00}");
    expect(out.standardEpisodeFormat).toBe("{Series} - S{season:00}E{episode:00}");
  });

  it("only surfaces the service-relevant fields in the comparable", () => {
    expect(namingComparable({ id: 1, standardMovieFormat: "a", movieFolderFormat: "b" }, "RADARR")).toEqual({
      standardMovieFormat: "a",
      movieFolderFormat: "b",
    });
    const sonarr = namingComparable({ id: 1, standardEpisodeFormat: "e" }, "SONARR");
    expect(sonarr).toHaveProperty("seriesFolderFormat");
    expect(sonarr).not.toHaveProperty("standardMovieFormat");
  });
});

describe("defaults, unknown values and per-app differences", () => {
  const q = (id: number, name: string) => ({ id, name });

  function schema(over: Partial<ArrQualityProfileSchema> = {}): ArrQualityProfileSchema {
    return {
      name: "",
      upgradeAllowed: true,
      cutoff: 0,
      minFormatScore: 0,
      cutoffFormatScore: 0,
      items: [
        { quality: q(1, "SDTV"), items: [], allowed: false },
        {
          name: "HD",
          id: 1000,
          allowed: true,
          items: [
            { quality: q(3, "WEBDL-1080p"), items: [], allowed: true },
            { quality: q(4, "Bluray-1080p"), items: [], allowed: true },
          ],
        },
      ],
      formatItems: [
        { format: 10, name: "x265", score: 0 },
        { format: 11, name: "Repack", score: 0 },
        { format: 12, name: "Custom", score: 0 },
      ],
      language: { id: 1, name: "English" },
      ...over,
    };
  }

  function profile(over: Partial<TrashQualityProfile> = {}): TrashQualityProfile {
    return {
      trash_id: "p1",
      name: "HD Profile",
      cutoff: "WEBDL-1080p",
      items: [{ name: "WEBDL-1080p", allowed: true }],
      ...over,
    };
  }

  describe("custom format helpers", () => {
    it("handles missing, array and object spec fields", () => {
      expect(specFieldsToArray(undefined)).toEqual([]);
      expect(specFieldsToArray([{ name: "value", value: 5 }])).toEqual([{ name: "value", value: 5 }]);
      expect(specFieldsToArray({ value: "x" })).toEqual([{ name: "value", value: "x" }]);
    });

    it("defaults the renaming flag and spec flags, and only sets an id when given", () => {
      const cf = { trash_id: "t", name: "CF", specifications: [{ name: "s", implementation: "Release" }] } as TrashCustomFormat;
      const noId = trashCfToArr(cf);
      expect(noId).toEqual({
        name: "CF",
        includeCustomFormatWhenRenaming: false,
        specifications: [{ name: "s", implementation: "Release", negate: false, required: false, fields: [] }],
      });
      expect(noId).not.toHaveProperty("id");
      expect(trashCfToArr({ ...cf, specifications: undefined as unknown as [] }, 7)).toMatchObject({ id: 7, specifications: [] });
    });

    it("reduces specs to a comparable shape from either field form", () => {
      const cf = {
        name: "CF",
        specifications: [
          { name: "a", implementation: "X", negate: true, required: true, fields: [{ name: "value", value: 1 }, { value: 2 }, null] },
          { implementation: "Y", fields: { value: "v" } },
          { name: "c", fields: "junk" },
        ],
      } as unknown as ArrCustomFormat;
      expect(cfComparable(cf)).toEqual({
        name: "CF",
        includeCustomFormatWhenRenaming: false,
        specifications: {
          a: { implementation: "X", negate: true, required: true, fields: { value: 1 } },
          "": { implementation: "Y", negate: false, required: false, fields: { value: "v" } },
          c: { implementation: "", negate: false, required: false, fields: {} },
        },
      });
      expect(cfComparable({ name: "Empty" } as ArrCustomFormat).specifications).toEqual({});
    });

    it("projects app fields onto the guide's, keeping specs the guide lacks", () => {
      const before = cfComparable({
        name: "CF",
        specifications: [
          { name: "lang", implementation: "L", negate: false, required: false, fields: [{ name: "value", value: 1 }, { name: "exceptLanguage", value: false }] },
          { name: "extra", implementation: "E", negate: false, required: false, fields: [] },
        ],
      });
      const after = cfComparable({
        name: "CF",
        specifications: [{ name: "lang", implementation: "L", negate: false, required: false, fields: [{ name: "value", value: 2 }] }],
      });
      const projected = projectManagedFields(before, after);
      expect(projected.specifications.lang.fields).toEqual({ value: 1 });
      expect(projected.specifications.extra).toEqual(before.specifications.extra);
    });

    it("finds a managed resource by exact name, then loose name, then id", () => {
      const resources = [{ id: 1, name: "x265 (HD)" }, { id: 2, name: " Repack " }, { id: 3, name: "Old" }];
      // The row last synced id 3 as "Old" (names compare trimmed, any case).
      const recorded = { arrId: 3, name: " old " };
      expect(findManagedArrResource(resources, "x265 (HD)", recorded)?.id).toBe(1);
      expect(findManagedArrResource(resources, "repack", null)?.id).toBe(2);
      expect(findManagedArrResource(resources, "Renamed", recorded)?.id).toBe(3);
      expect(findManagedArrResource(resources, "Renamed", null)).toBeUndefined();
      expect(findManagedArrResource(resources, "Renamed", { ...recorded, arrId: 99 })).toBeUndefined();
    });
  });

  describe("quality sizes", () => {
    const def = (name: string, preferredSize?: number | null): ArrQualityDefinition => ({
      id: 1, quality: q(1, name), title: name, weight: 1, minSize: 1, maxSize: 2, preferredSize,
    });

    it("maps slider-top values to unlimited per app and keeps the existing preferred when the guide omits it", () => {
      const sonarr = applyQualitySizes(
        { trash_id: "s", type: "series", qualities: [{ quality: "HDTV-720p", min: 3, max: 1000, preferred: 995 }, { quality: "WEBDL-1080p", min: 4, max: 400 }] },
        [def("HDTV-720p"), def("WEBDL-1080p", 300), def("Unlisted")],
        "SONARR",
      );
      expect(sonarr[0]).toMatchObject({ minSize: 3, maxSize: null, preferredSize: null });
      expect(sonarr[1]).toMatchObject({ minSize: 4, maxSize: 400, preferredSize: 300 });
      expect(sonarr[2]).toEqual(def("Unlisted"));

      const radarr = applyQualitySizes(
        { trash_id: "r", type: "movie", qualities: [{ quality: "Bluray-1080p", min: 5, max: 1999 }] },
        [def("Bluray-1080p")],
        "RADARR",
      );
      expect(radarr[0]).toMatchObject({ maxSize: 1999, preferredSize: null });
    });

    it("builds a comparable map with null preferred sizes", () => {
      expect(qualityDefsComparable([def("A"), def("B", 7)])).toEqual({
        A: { min: 1, max: 2, preferred: null },
        B: { min: 1, max: 2, preferred: 7 },
      });
    });
  });

  describe("buildQualityProfile", () => {
    const catalog = new Map<string, TrashCustomFormat>([
      ["cf-x265", { trash_id: "cf-x265", name: "x265", specifications: [], trash_scores: { default: -100, sqp: -50 } }],
      ["cf-repack", { trash_id: "cf-repack", name: "Repack", specifications: [], trash_scores: { anime: 5 } }],
      ["cf-missing", { trash_id: "cf-missing", name: "Missing", specifications: [], trash_scores: { default: 10 } }],
      ["cf-zero", { trash_id: "cf-zero", name: "Zero", specifications: [] }],
    ]);

    it("warns about unknown qualities, drops empty groups and parks unmentioned qualities", () => {
      const { payload, warnings } = buildQualityProfile(
        profile({
          items: [
            { name: "Ghost Group", allowed: true, items: ["Nope"] },
            { name: "HDish", allowed: true, items: ["WEBDL-1080p", "Imaginary"] },
            { name: "Unknown-Single", allowed: true },
          ],
          cutoff: "HDish",
        }),
        schema(),
        "SONARR",
        catalog,
      );
      expect(warnings).toEqual([
        'Unknown quality "Nope" in group "Ghost Group" — skipped.',
        'Unknown quality "Imaginary" in group "HDish" — skipped.',
        'Unknown quality "Unknown-Single" — skipped.',
      ]);
      // Reversed: parked qualities come first, the guide group last.
      expect(payload.items.map((i) => i.name ?? i.quality?.name)).toEqual(["Bluray-1080p", "SDTV", "HDish"]);
      expect(payload.items.slice(0, 2).every((i) => !i.allowed)).toBe(true);
      expect(payload.cutoff).toBe(1000);
      expect(payload).not.toHaveProperty("language");
      expect(payload).not.toHaveProperty("id");
    });

    it("falls back to the highest allowed quality for an unknown cutoff, or the top quality when none is allowed", () => {
      const allowed = buildQualityProfile(profile({ cutoff: "Remux" }), schema(), "SONARR", catalog);
      expect(allowed.payload.cutoff).toBe(3);
      expect(allowed.warnings).toEqual(['Cutoff "Remux" not found in profile — using highest allowed quality.']);

      const groupAllowed = buildQualityProfile(
        profile({ cutoff: "Remux", items: [{ name: "Group", allowed: true, items: ["Bluray-1080p"] }] }),
        schema(),
        "SONARR",
        catalog,
      );
      expect(groupAllowed.payload.cutoff).toBe(1000);

      const noneAllowed = buildQualityProfile(
        profile({ cutoff: "Remux", items: [{ name: "WEBDL-1080p", allowed: false }] }),
        schema(),
        "SONARR",
        catalog,
      );
      expect(noneAllowed.payload.cutoff).toBe(3);

      const empty = buildQualityProfile(profile({ cutoff: "Remux", items: [] }), schema({ items: [] }), "SONARR", catalog);
      expect(empty.payload.cutoff).toBe(0);
    });

    it("applies score sets, catalog-name matches, missing formats, resets with exceptions and overrides", () => {
      const existing: ArrQualityProfile = {
        ...schema(),
        id: 42,
        name: "HD Profile",
        formatItems: [
          { format: 10, name: "x265", score: 1 },
          { format: 11, name: "Repack", score: 2 },
          { format: 12, name: "Custom", score: 3 },
        ],
      };
      const { payload, missingFormats, warnings } = buildQualityProfile(
        profile({
          trash_score_set: "anime",
          formatItems: { "x265 (HD)": "cf-x265", Repack: "cf-repack", Missing: "cf-missing", Zero: "cf-zero", Ghost: "unknown-id" },
        }),
        schema(),
        "SONARR",
        catalog,
        existing,
        undefined,
        { scoreSet: "sqp", resetUnmatchedScores: true, resetExcept: [], scoreOverrides: new Map([["custom", 77], ["x265", 9]]) },
      );
      const scores = Object.fromEntries(payload.formatItems.map((f) => [f.name, f.score]));
      // x265 matched via catalog name with the sqp set, then overridden; Repack has no
      // sqp/default score (0); Custom was reset then overridden.
      expect(scores).toEqual({ x265: 9, Repack: 0, Custom: 77 });
      expect(missingFormats).toEqual(["Missing"]);
      expect(warnings).toEqual([
        'Custom format "Missing" (score 10) is not present in this instance — manage & sync it to apply its score.',
      ]);
      expect(payload.id).toBe(42);
    });

    it("keeps an excepted format's existing score during a reset", () => {
      const existing: ArrQualityProfile = { ...schema(), formatItems: [{ format: 12, name: "Custom", score: 30 }] };
      const { payload } = buildQualityProfile(profile(), schema(), "SONARR", catalog, existing, undefined, {
        resetUnmatchedScores: true,
        resetExcept: ["CUSTOM"],
      });
      expect(payload.formatItems.find((f) => f.name === "Custom")?.score).toBe(30);
      expect(payload.minUpgradeFormatScore).toBe(1);
      expect(payload.upgradeAllowed).toBe(true);
    });

    it("handles a schema with no format items", () => {
      const { payload } = buildQualityProfile(profile(), schema({ formatItems: undefined as unknown as [] }), "SONARR", catalog);
      expect(payload.formatItems).toEqual([]);
    });

    it("resolves Radarr languages: absent, any, original, named, and unresolvable", () => {
      const langs = [{ id: 2, name: "French" }];
      const lang = (language: string | undefined, existing?: ArrQualityProfile) =>
        buildQualityProfile(profile({ language }), schema(), "RADARR", catalog, existing, langs);

      expect(lang(undefined).payload.language).toEqual({ id: 1, name: "English" });
      expect(lang(undefined, { ...schema(), language: { id: 9, name: "German" } }).payload.language).toEqual({ id: 9, name: "German" });
      expect(lang("Any").payload.language).toEqual({ id: -1, name: "Any" });
      expect(lang("original").payload.language).toEqual({ id: -2, name: "Original" });
      expect(lang("french").payload.language).toEqual({ id: 2, name: "French" });
      const bad = lang("Klingon");
      expect(bad.payload.language).toEqual({ id: 1, name: "English" });
      expect(bad.warnings).toEqual([
        'Language "Klingon" could not be resolved on this instance — keeping the profile\'s existing language.',
      ]);

      const noSchemaLang = buildQualityProfile(profile(), schema({ language: undefined }), "RADARR", catalog);
      expect(noSchemaLang.payload).not.toHaveProperty("language");
    });
  });

  describe("profileComparable", () => {
    it("names groups, members and cutoff, and only compares language on Radarr", () => {
      const p: ArrQualityProfile = {
        name: "P",
        upgradeAllowed: false,
        cutoff: 1000,
        minFormatScore: 0,
        cutoffFormatScore: 0,
        items: [
          { quality: q(1, "SDTV"), items: [], allowed: false },
          { name: "HD", id: 1000, allowed: true, items: [{ quality: q(3, "WEB"), items: [], allowed: true }, { name: "Nested", items: [], allowed: true }, { items: [], allowed: true }] },
          { items: [], allowed: true },
        ],
        formatItems: [{ format: 1, name: "a", score: 0 }, { format: 2, name: "b", score: 5 }],
        language: { id: 7, name: "" },
      };
      const sonarr = profileComparable(p, "SONARR");
      expect(sonarr).toEqual({
        name: "P",
        upgradeAllowed: false,
        cutoff: "HD",
        minFormatScore: 0,
        cutoffFormatScore: 0,
        minUpgradeFormatScore: null,
        qualities: [
          { name: "SDTV", allowed: false },
          { name: "HD", allowed: true, members: [{ name: "WEB" }, { name: "Nested" }, { name: "?" }] },
          { name: "?", allowed: true },
        ],
        formatScores: { b: 5 },
      });
      expect(profileComparable(p, "RADARR").language).toBe("");
      expect(profileComparable({ ...p, language: { id: 7 } as unknown as { id: number; name: string } }, "RADARR").language).toBe(7);
      expect(profileComparable({ ...p, language: undefined, cutoff: 555 }, "RADARR")).toMatchObject({ language: null, cutoff: "555" });
      expect(profileComparable({ ...p, items: undefined as unknown as [], formatItems: undefined as unknown as [] }, "SONARR")).toMatchObject({
        qualities: [],
        formatScores: {},
      });
    });
  });

  describe("naming", () => {
    const trash = {
      file: { standard: "{Movie Title}" },
      folder: { default: "{Movie Folder}" },
      series: { default: "{Series}" },
      season: { default: "Season {season}" },
      episodes: { standard: { default: "{Ep}" }, daily: { default: "{Daily}" }, anime: { default: "{Anime}" } },
    };
    const existing = { id: 1, standardMovieFormat: "old" };

    it("applies only selections the guide has, per app", () => {
      expect(applyNaming(trash, { file: "standard", folder: "default" }, existing, "RADARR")).toMatchObject({
        standardMovieFormat: "{Movie Title}",
        movieFolderFormat: "{Movie Folder}",
      });
      expect(applyNaming(trash, { file: "nope", folder: "nope" }, existing, "RADARR")).toEqual(existing);
      expect(applyNaming({}, { file: "standard", folder: "default" }, existing, "RADARR")).toEqual(existing);
      expect(
        applyNaming(trash, { series: "default", season: "default", standard: "default", daily: "default", anime: "default" }, { id: 1 }, "SONARR"),
      ).toEqual({
        id: 1,
        seriesFolderFormat: "{Series}",
        seasonFolderFormat: "Season {season}",
        standardEpisodeFormat: "{Ep}",
        dailyEpisodeFormat: "{Daily}",
        animeEpisodeFormat: "{Anime}",
      });
      expect(applyNaming({}, { series: "x", season: "x", standard: "x", daily: "x", anime: "x" }, { id: 1 }, "SONARR")).toEqual({ id: 1 });
      expect(applyNaming(trash, {}, { id: 1 }, "SONARR")).toEqual({ id: 1 });
    });

    it("compares only each app's own naming fields", () => {
      expect(namingComparable({ id: 1 }, "RADARR")).toEqual({ standardMovieFormat: null, movieFolderFormat: null });
      expect(namingComparable({ id: 1, dailyEpisodeFormat: "d" }, "SONARR")).toEqual({
        standardEpisodeFormat: null,
        dailyEpisodeFormat: "d",
        animeEpisodeFormat: null,
        seriesFolderFormat: null,
        seasonFolderFormat: null,
      });
    });
  });
});
