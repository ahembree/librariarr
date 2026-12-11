import { NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";

export const GET = withSession(async () => {
  // The distinct sources, walked down the `source` index one value at a time
  // (a "loose index scan": each step asks for the first source after the
  // last). Prisma's `distinct` is applied in Node — it reads every log row's
  // id and source and keeps the first of each — and a GROUP BY still visits
  // every index entry; this costs one index probe per source.
  const sources = await prisma.$queryRaw<{ source: string }[]>`
    WITH RECURSIVE s AS (
      (SELECT source FROM "LogEntry" ORDER BY source LIMIT 1)
      UNION ALL
      SELECT (SELECT l.source FROM "LogEntry" l WHERE l.source > s.source ORDER BY l.source LIMIT 1)
      FROM s
      WHERE s.source IS NOT NULL
    )
    SELECT source FROM s WHERE source IS NOT NULL`;

  return NextResponse.json({
    sources: sources.map((s) => s.source),
    categories: ["BACKEND", "API", "DB"],
  });
});
