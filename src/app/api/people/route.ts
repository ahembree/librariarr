import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { resolveServerFilter } from "@/lib/dedup/server-filter";
import { PERSON_SEARCH_MAX_LIMIT, searchPeople } from "@/lib/people/person-credits";

/** Longest name searched for; a longer one is cut. */
const MAX_QUERY_LENGTH = 100;
const DEFAULT_LIMIT = 20;

/**
 * `GET /api/people?search=` — people credited in the caller's libraries whose
 * name contains the text, most credited first: the rule builder's person
 * picker. Each result carries the identity keys a rule stores for the person
 * and a few titles, so two people who share a name can be told apart.
 */
export const GET = withSession(async (session, request: NextRequest) => {
  const { searchParams } = new URL(request.url);
  const search = (searchParams.get("search") ?? "").slice(0, MAX_QUERY_LENGTH);
  const requested = Number.parseInt(searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, PERSON_SEARCH_MAX_LIMIT) : DEFAULT_LIMIT;

  const sf = await resolveServerFilter(session.userId, searchParams.get("serverId"));
  if (!sf || !search.trim()) return NextResponse.json({ items: [] });

  return NextResponse.json({ items: await searchPeople(search, sf.serverIds, limit) });
});
