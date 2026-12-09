---
name: scaffold-feature
description: Scaffold a complete new feature end-to-end (Prisma model, migration, schemas, API routes, tests). Use for new CRUD resources or features that span multiple layers.
argument-hint: <feature-name> [description]
---

# Feature Scaffolding

Scaffold a complete feature for: $ARGUMENTS

## Complete ALL steps in order

### 1. Database Layer
- Add model to `prisma/schema.prisma` with:
  - `id String @id @default(cuid())`
  - `userId String` with `@relation(fields: [userId], references: [id], onDelete: Cascade)`
  - `createdAt DateTime @default(now())`
  - `updatedAt DateTime @updatedAt`
  - `@@index([userId])` for user-scoped queries
- Add the relation field to the `User` model in schema.prisma
- Create migration file at `prisma/migrations/NNNN_<name>/migration.sql`
- Run `pnpm docker:dev:db:push` to apply
- Check the migration against a scratch database (step 5 of the `prisma-migration` skill)
- Regenerate client: `pnpm exec prisma generate`

### 2. Validation Layer
- Add create schema to `src/lib/validation.ts` using `zod/v4`
- Add update schema (`.partial()`) if the resource supports updates
- Follow naming convention: `featureCreateSchema`, `featureUpdateSchema`

### 3. API Routes
Create following the project's exact patterns:

**`src/app/api/<feature>/route.ts`** (list + create):
- GET: `withSession` → `findMany({ where: { userId: session.userId } })` → `sanitize()`
- POST: `withSession` → `validateRequest()` → create → return `sanitize()` with status 201

**`src/app/api/<feature>/[id]/route.ts`** (read + update + delete):
- PUT: `withSession` → validate → `findFirst` for ownership → update → `sanitize()`
- DELETE: `withSession` → `findFirst` for ownership → delete → `{ success: true }`

Key conventions:
- Import prisma from `@/lib/db` (NEVER `@/lib/prisma`)
- Schemas from `@/lib/validation` (NEVER inline)
- Wrap responses with `sanitize()` from `@/lib/api/sanitize`
- Dynamic params: `{ params }: { params: Promise<{ id: string }> }` (Next.js 16)
- Auth: every handler is `export const METHOD = withSession(async (session, request, ctx) => …)` (`@/lib/auth/with-session`)
- Ownership: `findFirst({ where: { id, userId: session.userId } })` not bare `findUnique`

### 4. Integration Tests
Create at `tests/integration/<category>/<name>.test.ts`:

Required mocks (exact boilerplate):
```typescript
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
```

Import route handlers AFTER mocks. Use `function()` for constructor mocks (not arrows).

Standard test cases: 401 unauthorized, validation errors, CRUD operations, 404 for a non-existent id. Every new route handler needs an integration test and every new `src/lib` module a unit test (CLAUDE.md coverage requirement). Never write a second user — the app is single-admin.

### 5. Test Infrastructure Updates
- No change to `tests/setup/test-db.ts`: `cleanDatabase()` truncates every `public` table it reads from `pg_tables`
- Add data factory `createTest<Feature>()` to `tests/setup/test-helpers.ts` if needed

### 6. Backup Service (every new model)
- Place the new model in `BACKUP_TABLE_ORDER` (backed up and restored) or `BACKUP_EXCLUDED_TABLES` in `src/lib/backup/backup-service.ts` — `tests/unit/backup/table-order.test.ts` fails otherwise (see the `backup-restore` skill)
- Classify the new model in `AUDIT_POLICIES` (`src/lib/audit/models.ts`): `always` for anything a person configures, `actor`/`never` with a reason — `pnpm build` fails otherwise (see the `auth-security` skill, "Audit logging")

### 7. Documentation
- Update relevant doc in `docs/src/content/docs/docs/` or create new MDX file
- Add sidebar entry in `docs/astro.config.mjs` if new page

### 8. Verification
- `pnpm lint` passes
- `pnpm exec vitest run tests/integration/<category>/<name>.test.ts` passes
- `pnpm build` succeeds (catches type errors)
