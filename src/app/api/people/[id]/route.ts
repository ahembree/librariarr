import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { resolveServerFilter } from "@/lib/dedup/server-filter";
import {
  loadPerson,
  loadPersonImagePath,
  loadPersonKeys,
  loadPersonMovieCredits,
  loadPersonSeriesCredits,
  loadSameNamePeople,
} from "@/lib/people/person-credits";
import { CREDIT_KINDS, type CreditKind } from "@/lib/people/person-key";

const NOT_FOUND = { error: "Not found" };

/**
 * `GET /api/people/[id]` — one person: their name, where a photo of them can
 * be read, how many movies and shows they are credited on (per kind of
 * credit), and the other people who share their name.
 *
 * The titles themselves are the Movies and Series listings filtered by
 * `personId`. A person with no credit in the caller's libraries is a 404, as
 * is an id a later sync joined into another person.
 */
export const GET = withSession(async (
  session,
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const { id } = await params;
  const sf = await resolveServerFilter(session.userId, new URL(request.url).searchParams.get("serverId"));
  if (!sf) return NextResponse.json(NOT_FOUND, { status: 404 });

  const person = await loadPerson(id);
  if (!person) return NextResponse.json(NOT_FOUND, { status: 404 });

  const perKind = await Promise.all(
    CREDIT_KINDS.map(async (kind) => {
      const [movies, series] = await Promise.all([
        loadPersonMovieCredits(id, sf.serverIds, kind),
        loadPersonSeriesCredits(id, sf.serverIds, kind),
      ]);
      return { kind, movies: movies.count, series: series.bySeriesKey.size };
    }),
  );
  const [movies, series, imageUrl, sameName, keys] = await Promise.all([
    loadPersonMovieCredits(id, sf.serverIds),
    loadPersonSeriesCredits(id, sf.serverIds),
    loadPersonImagePath(id, sf.serverIds),
    loadSameNamePeople(id, sf.serverIds),
    loadPersonKeys([id]),
  ]);
  // Ownership: a person is the caller's to read only through a credit on one
  // of their servers.
  if (movies.count === 0 && series.bySeriesKey.size === 0) {
    return NextResponse.json(NOT_FOUND, { status: 404 });
  }

  const kinds = {} as Record<CreditKind, { movies: number; series: number }>;
  for (const entry of perKind) kinds[entry.kind] = { movies: entry.movies, series: entry.series };

  return NextResponse.json({
    person: {
      id: person.id,
      name: person.name,
      imageUrl,
      keys: keys.get(id) ?? [],
      counts: { movies: movies.count, series: series.bySeriesKey.size },
      kinds,
      sameName,
    },
  });
});
