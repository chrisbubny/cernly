# Known pre-existing test failures

Recorded 2026-11-28 during the `feature/pdf-phase1` release check.

All five fail identically on `main` at `fdfb9b4` and on `feature/pdf-phase1`. The
first failing assertion of every test is the same on both, compared with a
normalized signature script. None touch PDF code. They are not fixed here and
need separate diagnosis.

| Suite | Test | First failing assertion |
|---|---|---|
| `node __tests__/ai-pipeline-regression.mjs` | end_turn valid JSON | `siteType returned: got: null` |
| `node __tests__/guidance-generate-regression.mjs` | complete response | `planSource === "ai"` |
| `node __tests__/implementation-pass1.mjs` | prompt ordering | `Fabrication prohibition is after existing findings instruction and before CMS tailoring` |
| `npm run test:phase1` | #21 | `Vision: signed-in public-report viewer is allowed` |
| `npm run test:phase2` | #6 | `Actual Lighthouse output keeps an informative tree after 30 other issues; recommendations preserve its scored evidence` |

Commands use `--import ./lib/__tests__/alias-loader.mjs` for standalone files, the
same way the `test:*` npm scripts do. Node 22.23.4.

When one of these is fixed, remove its row.
