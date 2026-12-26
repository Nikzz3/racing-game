# End-to-end testing

The Playwright suite is the outside-in bookend for feature development. Use Vitest as
the fast inner loop: a Plausible Lap replays in real time, so the lap journeys take about
a minute each and the whole suite a little over one.

## Suite layout and naming

The top-level `e2e/` npm workspace owns the suite:

```text
e2e/
├── package.json
├── playwright.config.ts
├── scripts/test-e2e.ts
├── fixtures/            # Postgres, players, and window.__game helpers
├── specs/               # Playwright journeys
├── lap-inputs.json      # harness-recorded CarInput[]
└── LAP_INPUTS.md        # regeneration instructions
```

Use `.spec.ts` for Playwright e2e tests and `.test.ts` for Vitest unit tests. This is a
structural boundary, not just a naming preference. The client test command is a bare
`vitest run`, whose default include sweeps `**/*.{test,spec}.*`; putting a `.spec.ts`
inside `client/` would therefore run it as a unit test.

## Running the suite

Install Chromium once with `npx playwright install chromium`, then run:

```bash
npm run test:e2e
npm run test:e2e -- --ui
npm run test:e2e -- --headed --debug
npm run test:e2e -- specs/drive-lap.spec.ts -g "plausible"
```

The wrapper forwards everything after `--` verbatim to Playwright. It starts one
throwaway Postgres container for the invocation, then keeps that container alive for the
whole invocation or UI session.

The suite runs `E2E_WORKERS` Playwright workers (default 2), and every worker owns a
server, a Vite dev server, and a Postgres database: `e2e/workers.ts` maps a worker's
parallel index to its ports and database name, `playwright.config.ts` declares the
processes as `webServer` entries, the wrapper creates the databases, and the fixtures
route each worker to its own trio. The per-test database fixture truncates state
between tests, which is safe only because no two workers share a database. Pass
`E2E_WORKERS`, not `--workers`: a worker beyond the provisioned count has no server and
fails fast with that message. Tests in one spec file spread across workers
(`fullyParallel`), so specs must not depend on each other or on ordering.

These Vite servers do not watch files (`VITE_NO_WATCH`), so editing the client during a run
neither reloads the pages under test nor reaches them. Start a new run to test an edit.

The Playwright project runs with `reducedMotion: "reduce"` and a 640×480 viewport;
canvas cost under software WebGL scales with pixels. A test that asserts layout or
captures a screenshot sets its own viewport.

On Linux the suite renders on the GPU when you may write to a `/dev/dri/renderD*` node.
Elsewhere, and in CI, it uses software WebGL. Before blaming CI for a failure you cannot
reproduce, rerun that spec with `E2E_GL=software`: it is much slower and takes every core.

For software WebGL, Chromium launches with `--enable-unsafe-swiftshader --use-gl=angle
--use-angle=swiftshader-webgl`. There is no GPU in CI, and Chromium's
`docs/gpu/swiftshader.md` deprecates the silent WebGL-to-SwiftShader fallback ("WebGL
context creation will soon fail instead of falling back to SwiftShader"), naming that
switch triple as the opt-in; the flags make the software backend an explicit choice
instead of a fallback. `pacer.spec.ts` asserts the resulting WebGL renderer string is
non-empty and logs it, so a broken context fails there rather than as a stalled frame loop.

The client's e2e build (`VITE_E2E=1`, surfaced as `CHEAP_RENDER`) also skips the lobby's
three WebGL contexts: the car thumbnails, the garage stage, and the circuit stage. Under
software WebGL they cost about eight seconds per page load and over a second per carousel
click, and no journey asserts on their pixels. The race scene still renders, so a journey
that needs WebGL exercised should drive into a Room. Do not add e2e assertions about the
garage or circuit stages' canvases; cover those with Vitest.

Software WebGL in CI is far slower than a local GPU: a single Playwright click has taken
about 20 seconds there. A journey that must catch a window of a few seconds, such as the
3-second Race countdown, passes locally and fails in CI. Assert state that persists
instead, and cover short windows with Vitest.

The configured html reporter prints nothing while the suite runs. Pass `--reporter=line`
to see per-test progress.

A Docker-compatible container socket must be available. With rootless Podman, enable its socket
(`systemctl --user enable --now podman.socket`) and the wrapper finds it at
`$XDG_RUNTIME_DIR/podman/podman.sock`, setting `DOCKER_HOST` and disabling the Ryuk
reaper — which cannot reap under rootless Podman — for you. An explicit `DOCKER_HOST`
overrides that detection. The detection only checks that Linux path, so with Podman machine
on macOS Ryuk stays on and fails to start (`Log stream ended and message /.*Started.*/ was not received`); run the suite as `TESTCONTAINERS_RYUK_DISABLED=true npm run test:e2e`. To use an existing Postgres instead, set
`E2E_DATABASE_URL`; the wrapper uses that URL verbatim and skips testcontainers. This is
also the escape hatch when no container socket is available. Because the suite truncates
`rooms`, `best_laps`, `replays`, and `daily_laps` in the target database, an external URL also
requires `E2E_DATABASE_ALLOW_TRUNCATE=1` as an explicit "this database is disposable"
opt-in; both the wrapper and the database fixture refuse to run without it.

## Outside-in TDD

1. **Red, once.** Add one e2e assertion for the feature's user-visible outcome through
   an existing surface: Room or HUD DOM, the `window.__game` seam, or a `best_laps` row.
   Run it and confirm that an assertion fails for the intended reason—not suite boot,
   fixture, or selector setup. Commit the red spec.
2. **Inner loop, many times.** Drive physics, timing, parsing, and HUD design with
   colocated Vitest `.test.ts` tests. These run in seconds and provide the design
   pressure.
3. **Green, once.** Run only the relevant journey with
   `npm run test:e2e -- specs/<one>.spec.ts`. The feature is done only when that spec
   passes.
4. **Refactor.** Keep both the focused Vitest tests and the e2e bookend green.

Mark a deliberately red Playwright test with `test.fail()`, not `test.skip()`.
`test.fail()` still runs the assertion and fails the suite if the test unexpectedly
passes, so the bookend cannot silently rot. `test.skip()` does not exercise the flow.
The extra Plausible Lap wall time on every feature-branch CI run is an accepted cost.

Every feature issue names its e2e assertion in prose. The agent's first feature commit
turns that prose into the red spec, and the last turns it green. The resulting diff is
the Sandcastle pipeline's proof that the feature is exercised.

## What belongs in e2e

E2e tests assert integration, not logic. “The lap time reached Postgres and rendered at
the correct rank” belongs here. “A lap that missed a Checkpoint is not a Plausible Lap”
belongs in Vitest, even though a browser journey could demonstrate it. If a bug is
reachable with a unit test, cover it with a unit test. A rule that lives in SQL (“a
slower lap never overwrites a personal best”) belongs in a Postgres-backed server test
(`server/src/test-database.ts`), which CI runs against Postgres 17. The rule takes
seconds to test there and a full real-time lap here.

Leaderboard assertions use position and driver name. Never assert a numeric server lap
time: server lap milliseconds follow wall-clock time and are intentionally
nondeterministic.

## Growing the suite

Default to extending an existing spec. A feature should add assertions to a lap already
being driven whenever it uses the same journey. A new spec is earned only by a new flow,
such as spectating or reconnecting after a disconnect—not by another feature within an
existing Room or lap journey.

The e2e CI wall-time budget is **15 minutes**. Every full lap costs about 40 seconds
of real time. The server times laps off its own wall clock and rejects a faster-than-real-time
replay as implausible. Fold assertions that need a server-accepted lap into the existing
full-lap spec before adding another.

CI runs `drive-lap.spec.ts` on its own runner so the real-time lap starts immediately.
Three more runners split the complementary `--grep-invert` selection with Playwright's
`--shard`. Each runs `E2E_WORKERS=2`, limiting the runner to four browsers even when two
multiplayer journeys overlap. Each driver gets a separate browser so one driver's race
cannot block the other's WebGL startup in a shared GPU process.

Each runner starts a disposable Postgres 17 container while restoring `node_modules`
and the Playwright headless shell. The workflow waits for TCP readiness before passing
that server to the wrapper via `E2E_DATABASE_URL`.
