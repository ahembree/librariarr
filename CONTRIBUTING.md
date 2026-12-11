# Contributing to Librariarr

Thanks for your interest in contributing! This guide will help you get started.

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) and Docker Compose
- [Node.js](https://nodejs.org/) 24+
- [pnpm](https://pnpm.io/) 12 (`npm install -g pnpm`)

## Development Setup

1. Clone the repository:

   ```bash
   git clone https://github.com/ahembree/librariarr.git
   cd librariarr
   ```

2. Copy the example environment file:

   ```bash
   cp .env.example .env
   ```

3. Start the development environment:

   ```bash
   pnpm docker:dev
   ```

   This starts the Next.js dev server with hot reload and a PostgreSQL database.

4. Open [http://localhost:3000](http://localhost:3000) in your browser.

See the [README](README.md) for the full list of development commands.

## Testing

The project uses [Vitest](https://vitest.dev/) with a real PostgreSQL test database.

```bash
pnpm test:unit               # Unit tests (no DB needed)
pnpm test:integration        # Integration tests (requires Docker DB running)
pnpm test                    # Full test suite
```

- **Unit tests** (`tests/unit/`) test pure logic with no database dependency.
- **Integration tests** (`tests/integration/`) test API route handlers against a real PostgreSQL database. The test DB is created automatically by the global setup.

## Code Style

- **Linting:** ESLint is configured and runs automatically via a Husky pre-commit hook.
- **No real data:** never commit anything taken from a real install: names, account names, email addresses, server names, hostnames, IP addresses, tokens, ids or library titles. Use invented values (`alice`, `example.com`, `192.0.2.1`) in code, comments, tests, commit messages and pull requests. The pre-commit and commit-msg hooks refuse any term listed in a git-ignored `.sensitive-terms` file at the repository root (one per line); CI checks every push and pull request against the maintainers' private list.
- **Commit messages:** Follow [Conventional Commits](https://www.conventionalcommits.org/) — enforced by commitlint.
  - Format: `type(scope): description` (e.g., `feat: add stream manager`, `fix(auth): handle expired tokens`)
- **Styling:** Tailwind CSS v4 with OKLCH color model. Dark mode only.

## Pull Requests

1. Create a branch from `main`.
2. Make your changes and add tests where appropriate.
3. Ensure everything passes locally:

   ```bash
   pnpm lint
   pnpm exec tsc --noEmit
   pnpm test
   ```

4. Push your branch and open a pull request against `main`.
5. Fill out the PR template — describe what changed and how you tested it.

## Reporting Issues

Use [GitHub Issues](https://github.com/ahembree/librariarr/issues) to report bugs or request features. Please use the provided issue templates.

## Code of Conduct

This project follows the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code.
