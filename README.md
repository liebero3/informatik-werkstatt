# Informatik-Werkstatt

**A self-hosted, 100% MIT clean-room computer science learning platform for Grades 6–13 (Sek I & Sek II).**

Informatik-Werkstatt unifies seven interactive computer science workbenches, a shared deterministic 2D graphics stage, an Exam 2.0 proctoring & cryptographic archiving engine, and Course-as-Code (`oide.yaml`) authoring in a single TypeScript monorepo — built from scratch with zero GPL/LGPL/AGPL code.

---

## Architecture

### Packages (`packages/*`)

| Package | Role |
| :--- | :--- |
| `@oide/contracts` | Canonical TypeBox (`^1.4.9`) schemas, API v2 & SSE contracts, Course-as-Code (`oide.yaml` / `oide-course.yaml`) validators, and Swift contract codegen source. |
| `@oide/client-core` | Framework-free client runtime: Same-Session-OCC autosave queue, zero-storage `sharedDevice` guard, Safari cross-origin iframe Bearer auth, and SSE reconnect manager. |
| `@oide/stage` | Deterministic 2D instructional stage across all languages: Layer A (Turtle), Layer B (GridWorld), Layer C (2D SpriteWorld with SAT collision), and Layer D (PixelCanvas & Plot) with colorblind-safe Okabe-Ito defaults. |
| `@oide/java-engine` | Clean-room Java 21 lexer/CST parser, semantic analyzer, 32-bit register bytecode compiler & VM with time-travel debugging, live heap camera, speculative LSP, NRW Abitur stdlib (`Queue`, `Stack`, `List`, `BinaryTree`, `Graph`, `DatabaseConnector`, `Client`/`Server`), and Silent-Pass-Immune JUnit 5 runner. |
| `@oide/sql-engine` | `node:sqlite` sandboxed SQL execution & Authorizer lockdown, query stepper, ER-diagram generator, equivalence grader, and live NRW Q2 `DatabaseConnector` ↔ SQLite bridge. |
| `@oide/edu-modules` | All 7 interactive instructional workbenches plus Touch Pixel/Sprite Editor (`oide.sprite.v1`) and GridWorld Level Editor (`oide.gridworld.v1`). |
| `@oide/ui` | Preact 11 + `@preact/signals` + CodeMirror 6 workbench shell, accessible UI primitives, SpeedGrader, Beamer showcase, Quiet Live-Help Queue, and didactic widgets. |
| `@oide/cli` | `oide` CLI: `oide verify` (offline Course-as-Code validator), `oide sync` (fills a course from a directory of task files), `oide mcp` (Model Context Protocol stdio server), and `oide import-legacy-db` (read-only legacy database importer). |

### Applications (`apps/*`)

| Application | Role |
| :--- | :--- |
| `@oide/backend` | Fastify 5 + `node:sqlite` (WAL, 38 `STRICT` tables) backend with 4-zone security firewall, Content-Addressable Storage (`/data/blobs/sha256/`), 4-ref Git snapshot store, LTI 1.3/1.1 & OIDC docks, Exam 2.0 lifecycle + Ed25519 ZIP archives, and dev-preview seeder. |
| `@oide/web` | Vite 8 (Rolldown) multi-entry SPA covering Zone 1 (`/app` IDE), Zone 2 (`/cockpit` & `/beamer`), Zone 3 (`/e/*` cookieless embeds + `/loader.js`), and Zone 4 (`/sandbox.html` isolated preview). |
| `apps/ipad` | Thin native MIT SwiftUI / WKWebView iPadOS shell with App Attest & AAC support, kept in lockstep with `@oide/contracts` via the CI Swift Contract Drift Gate. |

### Seven Interactive Modules

1. **Blocks (`blocks`)** — Multi-fiber visual block AST VM with live Python/Java X-ray preview (Grade 6).
2. **Python (`python`)** — Pyodide / Werkstatt runtime connected to Turtle, GridWorld, and Plot (Grades 9–10).
3. **Web (`web`)** — HTML/CSS/JS live preview inside the isolated Zone 4 sandbox (Grades 9–10).
4. **Java 21 (`java`)** — Register bytecode VM, time-travel debugger, heap graph, NRW Abitur stdlib & JUnit 5 (Grades 11–13).
5. **SQL (`sql`)** — Sandboxed SQLite Authorizer, ER schema visualizer, query stepper & equivalence grading (Grades 11–13).
6. **Structograms (`struktogramm`)** — Nassi–Shneiderman editor with deterministic code export.
7. **Automata & Regular Grammars (`automata`)** — DFA/NFA editor, word trace, powerset construction, Hopcroft minimization, and Type-3 grammar conversion (Grades 11–13).

---

## Security & Didactic Invariants

- **Zero `'unsafe-eval'`, zero `COOP`/`COEP`/`SharedArrayBuffer`, zero Service Workers** across all 4 zones.
- **Zero local browser storage on shared devices** (`auth.sharedDevice === true` disables `localStorage`/`IndexedDB`/`CacheStorage` completely).
- **Safari cross-origin iframe safe:** No reliance on third-party cookies; one-time token exchange → `Authorization: Bearer`. Outside iframes, a school login is kept in an `HttpOnly` session cookie, but never on a shared device or in the iPad app; there, links between the IDE and the cockpit carry a one-time code.
- **SQLite & Storage Lockdown:** 38 `STRICT` WAL tables with 0 BLOBs in SQLite (binary payloads stored in CAS `/data/blobs/sha256/`), 4-ref Git object store (`baseline`, `autosave`, `submission`, `exam-frozen`), `node:sqlite` Authorizer lockdown, and parent-`SIGKILL` watchdog.
- **Exam 2.0 Cryptographic Integrity:** Immutable `refs/oide/exam-frozen` commits with `Oide-Receipt-Sha256`, deterministic ZIP archives signed with Ed25519 (`MANIFEST.json`, `MANIFEST.sig`, `PUBLIC_KEY.pem`, `AKTE.txt`), and offline verification via `verifyExamArchive()`.
- **Canonical Slugs Only:** External LMS/course references (`continueFromSlug`, templates, assignments) resolve strictly via canonical multi-segment slugs — never numeric LMS IDs.
- **Swift Contract Drift Gate:** `pnpm check:swift-contracts` guarantees `apps/ipad` Swift models never drift from `@oide/contracts`.
- **Classroom Didactics:** Blind SpeedGrader (`?blind=1`, 0 PII), line-1 Beamer opt-out (`// nicht zeigen`), and Quiet Live-Help Queue with automatic `Sammel-Hinweis-Alarm` cluster detection.

---

## Quickstart

### Prerequisites & Setup

```bash
mise install          # Installs Node 26.12.0 & pnpm 10
pnpm install
```

### Full Verification Gate

Runs license allowlist check, full workspace build, Swift contract drift check, TypeScript 7 strict typecheck, and the entire Vitest suite (including full-stack E2E & curriculum verification):

```bash
pnpm verify
```

### Local Dev-Preview Server

Starts the backend with idempotent demo data (3 courses, 6 accounts, sample workspaces, and demo exam with start code `DEMO26`):

```bash
OIDE_DEV_AUTH=1 pnpm --filter @oide/backend preview
```

### Course-as-Code & CLI Tools

A clean-room MIT sample curriculum lives in [`curriculum/`](./curriculum/oide-course.yaml) (Blocks, Python, Java 21 + JUnit 5, SQL, and Automata).

```bash
# Verify the sample curriculum course & all task manifests offline
node packages/cli/dist/bin.js verify ./curriculum

# Start the Model Context Protocol (MCP) stdio server
node packages/cli/dist/bin.js mcp

# Show all CLI subcommands and options (including import-legacy-db)
node packages/cli/dist/bin.js --help
```

#### Filling a course from files (`oide sync`)

```bash
export OIDE_API_URL=https://werkstatt.example
export OIDE_AGENT_TOKEN=...            # agent key with the scope templates:sync

# Show what would change; nothing is written
node packages/cli/dist/bin.js sync --dir ./curriculum --dry-run

# Create or update the course; running it again without changes has no effect
node packages/cli/dist/bin.js sync --dir ./curriculum

# Fill an existing course instead, e.g. one created by an LTI launch
node packages/cli/dist/bin.js sync --dir ./curriculum --course <course-slug>

# Leave out one task, e.g. because it belongs to an exam; repeat --skip for more
node packages/cli/dist/bin.js sync --dir ./curriculum --skip q1-java/b2-queue-drucker
```

Create the key with `POST /api/v2/cockpit/agent-keys`:

```json
{ "name": "Course sync", "profile": "gitops-ci", "scopes": ["templates:sync"], "expiresInDays": 30 }
```

Teachers who only hold the course role (LTI launch) also name their courses. Such a key cannot create new courses:

```json
{
  "name": "Course sync",
  "profile": "gitops-ci",
  "scopes": ["templates:sync"],
  "expiresInDays": 30,
  "allowedCourses": ["<course-slug>"]
}
```

- **Checked first:** `oide sync` accepts exactly the directories that pass `oide verify`: declared files exist, no symlinks, sample solutions run and pass their tests. Hints about what was not checked are printed at the end. The content of hidden `.json` tests is only checked by the server.
- **All or nothing:** if one task cannot be taken over, for example because a hidden test cannot be evaluated, nothing is written and every problem is listed.
- **Learners at work:** protected files and hidden tests are updated everywhere, files learners edit are never touched. Submissions and exams stay as they are.
- **Changes made in the cockpit** since the last sync are never replaced silently. The sync stops and names them; `--overwrite` replaces them.
- **Hints** come from `hints` in `oide.yaml`. Removing them there removes them in the course; hints written in the cockpit stay if the file never had any. Failed checks already counted for a learner are kept.
- **Assignments missing in the directory** stay in the course and are reported. `--archive-missing` archives those that came from an earlier sync.
- **Stays on your computer:** sample solutions, misconception checks, B variants and files `oide.yaml` does not mention. Not transferred yet: `runtime`, `exam` and `docks` settings, `databases`, block titles and goals, test weights and timeouts.
- **Exam tasks** are created as drafts that learners cannot see. To release one, choose "Archivieren" and then "Wieder sichtbar machen" in the cockpit.
- **Tasks that belong to an exam** in the exam panel cannot be synced until that exam is archived, and the sync stops as a whole. `--skip <task-slug>` leaves them out: they stay exactly as they are, and everything else is synced.
- **Limits:** 8 MiB per sync, 1 MiB and UTF-8 text per file, 30 files per task.

### Connecting Moodle (LTI)

LTI platforms are managed on the server with `node apps/backend/dist/lti-admin.js` (also available in the production image). Step-by-step guide in German: [`docs/moodle-lti.md`](./docs/moodle-lti.md).

---

## License

[MIT](./LICENSE)
