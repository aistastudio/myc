# myc

A local, fast task-and-memory layer for coding agents: a task queue, an oplog of
facts and decisions, hybrid (lexical + vector) search over the project's
memory, and a built-in code index — with no network calls of its own and no
mandatory LLM key. The network is reached only when you ask: `myc models
fetch`, `myc code fetch`, `myc version --check` (or `MYC_UPDATE_CHECK=1`, a
background version check at most once a day from `init` and `wire`).

Agents forget. `myc` is the part that doesn't: decisions survive context
compaction, work survives process death, and both survive being moved between
machines through plain git.

Design docs live in `docs/design/` (start with `00-brief.md`); the measurements
quoted below are reproducible from `bench/` and `scripts/`.

**Site: <https://aistastudio.github.io/myc/>** — every capability with the
release it arrived in and a command that shows it, the roadmap, and the
measurements as charts, in English and Russian, with the command that
reproduces each number printed next to it. It is the one source of numbers:
`bun run site/build.ts` checks every figure on the site against the measurement
artefacts in this repository, the figures in this README and in the Russian one
against the site's `site/measurements.json`, and every `myc` command and flag
on the site and in both READMEs against this build's `--help`; a mismatch fails
the build.

## Native binaries — and Bun as the fallback

The engine inside myc is still Bun (`bun:sqlite`, no native bindings on the
Node side) — but since 0.6.0 you no longer install Bun to run it:
`npm install -g @aistastudio/myc` brings a native binary for your platform
(Windows x64, macOS arm64/x64, Linux x64/arm64), and the launcher needs only
Node ≥ 18. On Windows the binary is **experimental until confirmed on a live
machine**; WSL stays the fully supported path there.

**What Bun is still for.** The package also carries the whole myc as one JS
bundle: wherever the platform binary did not install, the launcher falls back
to running the bundle under Bun. The protection that matters travels with
both paths: the native binary is built with autoload disabled
(`--no-compile-autoload-dotenv`/`--no-compile-autoload-bunfig`), and the
bundle gets `--no-env-file`/`--config` in argv — myc never loads the
launching project's `.env` or `bunfig.toml` (in the cherry incident `myc run`
forwarded 20 `EXPO_PUBLIC_*` from a worktree's `.env` into tests).

**SQLite ≥ 3.50.4.** The floor has two reasons. Below 3.44.0, FTS5 cannot be
written from triggers under `trusted_schema = OFF`, so every write fails. And on
3.43.2 and 3.46.0, parallel myc processes were measured running one background
job two or three times, with a failing job reporting "database disk image is
malformed"; the cause is not known, so myc refuses every library below what a
supported setup gives it. Nothing supported loses anything: on Linux, Bun links
its own SQLite (3.50.4 in Bun 1.3.0, the minimum in `engines.bun`; 3.53.0 in
Bun 1.3.14), and on macOS, where Bun would use the system SQLite — 3.43.2 on
macOS 14 — the package ships its own: `vendor/sqlite/libmyc-sqlite3.dylib`,
SQLite 3.53.4 built from the official amalgamation for arm64 and x86_64
(`scripts/build-sqlite.ts`), chosen before anything else except an explicit
`MYC_SQLITE=/path/to/libsqlite3.dylib`. If the SQLite in use is still below
3.50.4 — a broken install, an unsupported Bun, or `MYC_SQLITE` pointing at an
old library — every command, `myc init` included, refuses with
`precond.sqlite_unsupported` and says what to do, instead of creating a
workspace it cannot write to. From 3.50.4 up to 3.51.2 myc works but warns
(`WARN degraded.sqlite_old`): that band is not proven safe for the queue, and on
Linux the cure is `bun upgrade`. `myc doctor` names the SQLite in use and where
it came from.

Install Bun: https://bun.sh

## Install

Installation is one command:

```bash
bun install -g @aistastudio/myc   # 5.14 MB compressed, 15.91 MB unpacked, 16 files; no models pulled
myc --version                     # myc 0.6.11 (schema 1)
```

**Windows.** `npm install -g @aistastudio/myc` installs the native x64
binary (the launcher needs Node ≥ 18) — experimental until confirmed on a
live machine. WSL stays the fully supported path: inside WSL everything
works as on Linux.

The embedding model is **not** downloaded during install. Semantic search is
opt-in and explicit: `myc models fetch` (129 MB, ~7 s). Until then search is
lexical and says so on every answer (`WARN degraded.embeddings`). The grammars
for the code index are fetched the same way, once: `myc code fetch`.

To run the newest code instead of the published release, build from source:

```bash
git clone https://github.com/aistastudio/myc && cd myc
bun install
bun run build          # produces a single binary: dist/myc
./dist/myc --version
```

Put the binary somewhere `myc wire` can find it — `MYC_BIN`, `node_modules/.bin`,
`~/.myc/bin/myc`, or `PATH`. If it can't, `wire` says so out loud instead of
writing a config that silently won't start.

## Quick start

Two commands set a project up; the rest is the loop an agent lives in. (From a
source build, `./dist/myc` instead of `myc`.)

```bash
myc init                     # .myc/ + SQLite + migrations in this repo
myc wire                     # hooks + MCP for Claude Code, Codex, opencode, Kimi, mcode and mimo
myc ready --claim            # take the next task
myc show <id>                # all that is known about it
myc close <id>
myc remember "why X, not Y"  # record a fact or decision
myc recall "how retrieval works"
myc prime                    # session context packet (agents call it)
myc code fetch               # grammars for this repo's languages, once
myc code index               # symbols, callers, code search
myc doctor                   # schema, counters, hooks — says "don't know" where it doesn't
```

Full command list: `myc --help`; details of each: `myc <command> --help`.

## Wiring agents

Ask your coding agent to set up myc in the project. It can run `myc --json init --plan`
to inspect detected languages, harnesses, download sizes and setup options. The
agent can ask in chat about the `AGENTS.md` block, lifecycle hooks and the
optional Claude Code queue hook. To set up Rust, Codex and the default embedding
model with the project instructions and hooks, the agent can run:

```bash
myc --json init --grammars rust --agents codex --embed-model default --agents-md --hooks default
myc code index
```

Use `--grammars auto` to fetch grammars for the detected languages or `none`
to skip that choice. `--agents` accepts a comma-separated list or `none`.
`--embed-model default` prepares the model used by semantic recall. `none`
skips the model download.

`--agents-md` inserts or updates the marked myc block. `--hooks none` skips
installing lifecycle hooks. `--queue-hook` remains a separate Claude Code
option. The `wizard.wiring.confirmation_required` field lists the approvals
the selected hosts may request. In Codex, trust the project and review new or
changed hooks with `/hooks`. In Claude Code, accept workspace trust and approve
the project MCP server if prompted. Run `myc doctor --hooks --agent codex` to
check Codex hook installation, trust, and the last recorded execution separately.
Failed checks save a JSON report beside the database as `doctor-hooks-codex.json`.
With `--json` or `--ndjson`, the report is also returned in `data`, even on error.
In a linked worktree, `init` places the agent files in that worktree and uses
the shared myc database in the main checkout.

After setup, reconnect the agent's MCP session if it started before `init`.
Call `myc_prime` with `{"diagnostics":true}` to verify the running server's
version, open workspace and database, FTS5, vector index, and local ONNX inference.
Run `myc reindex` after adding memory to populate the vector index, then use
`myc_recall` with `mode: "bm25"` or `mode: "vec"` to verify retrieval. Inspect
`mode_used` to see which search ran on that request. The first vector request
can start the background embedder and report that it is warming up.

`myc wire` writes only its own files in full and merges JSON configs node by
node with a `.myc.bak` alongside; `CLAUDE.md` is never touched. Running it twice
changes nothing. Everything past the plain `wire` is opt-in:

```bash
myc wire --dry-run              # show every change, write nothing
myc wire --agents claude,codex  # only some of the agents
myc wire --status-line          # + myc's status line under Claude Code's prompt
myc wire --queue-hook           # + heavy commands take turns (below)
myc wire --agents-md            # + the myc block in AGENTS.md
myc wire --scope user           # the same for agents in git worktrees (Claude Code's user layer)
myc wire --scope user --agents claude,opencode  # + opencode's global config
myc unwire                      # remove what wire put in
```

**Agents in git worktrees.** `myc wire` writes into the project:
`.claude/settings.json`, `.mcp.json`. An agent that orca starts in a git
worktree of a nested repository (`~/orca/workspaces/<repo>/<branch>`) lives in
the team's tree, where those files are not, even though `myc` itself finds the
main copy's workspace from there. `myc wire --scope user` puts the same into
Claude Code's user layer, which every session reads:
`~/.claude/helpers/myc-hooks.mjs`, SessionStart/PreCompact/PostToolUse hooks and
`Bash(myc <command>:*)` rules in `~/.claude/settings.json` (merged node by node;
the hooks of orca, herdr and other tools stay byte for byte), the skill in
`~/.claude/skills/myc`, and the MCP server through `claude mcp add --scope user`.
Before anything else the helper checks, without starting myc, whether there is
a workspace here (a git worktree is resolved through its main copy), and stays
silent when there is none or the project wires myc itself: in a project without
myc the hook costs one node start, and prime never arrives twice. Outside a
workspace the MCP server offers zero tools and no instructions. `--hook-mode
replace` is refused here. The journal is `~/.myc/wire-user.json`; `myc unwire
--scope user` restores the settings node by node and removes the MCP server.

opencode in such a worktree is in the same position, and `--agents opencode`
(or `claude,opencode`; without `--agents` the user layer is Claude Code's only)
wires its global config, `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`:
the `myc` server goes into `mcp` of the `opencode.json[c]` opencode itself treats
as its own, as one node — the file is JSONC, and other entries, comments and
trailing commas stay byte for byte — and `plugin/myc.ts` goes next to it. opencode
starts that server in the directory it was opened in, so `myc mcp` finds the
workspace from a worktree by itself. The plugin makes the same two checks as the
helper, once per project and without starting myc: no workspace here, or the
project wires opencode itself (`opencode.json` with `mcp.myc`, or
`.opencode/plugin/myc.ts` — opencode loads the plugins of both layers, and a
project's `mcp.myc` overrides this one) — then it registers no hooks at all.
`myc unwire --scope user` takes out exactly that node and the plugin.

With `--status-line` the user layer also gets myc's status line, `myc
statusline --scope user`: in a myc workspace — a git worktree of one included —
it is the full line, outside one it prints nothing of its own. The line that was
there (orca's, which prints nothing and posts the input to orca) is kept in the
journal, not in our command, and gets the same stdin on every redraw, never
waited on: orca takes a line whose command mentions its
`agent-hooks/claude-statusline.sh` for its own and removes it when it
uninstalls (a foreign line it leaves alone), so ours never carries the word
`claude-statusline`. A project with its own myc line keeps it, and that line
hands the input to the same recorded line. If another tool replaces the user
line after wire, `myc doctor --hooks` says so; `myc wire --scope user
--status-line` puts ours back and makes the new line the previous one, and `myc
unwire --scope user` puts the previous line back byte for byte. `myc doctor
--hooks` checks the whole user layer against the journal: myc's hook entries and
rules still in `~/.claude/settings.json`, the helpers exactly what this build
writes (a stale one is named with the build that wrote it), the status line, the
MCP server — and, when opencode is wired, its plugin and `mcp.myc`.

## Heavy commands take turns

Several agents on one machine — in one tree or in neighbouring projects — each
run the heavy things: the full test suite, builds, benchmarks. Run at once, they
get in each other's way: full runs take twice as long, and latency budgets fail
because of the neighbour, not the code. `myc run` puts such a command into one
queue shared by every repository of the machine user (`~/.myc/queue.db`), waits
for a free slot (first come, first served) and then runs it with the terminal
and the exit code left alone:

```bash
myc run -- bun test              # waits its turn (--max-wait 5m by default), then runs
myc run --max-wait 15m -- make   # a longer wait for a longer tool timeout
myc queue                        # who is running, who is waiting, for how long
```

```
$ myc queue
heavy · slots 1 · 1 running · 1 waiting · ~/.myc/queue.db
  running #1      4s  bun test  ~/src/api  session 6468c59d · orca term_efe4850f · pid 44815 · command pid 44827
  waiting #2      3s  bun run build  ~/src/web  session 6468c59d · orca term_efe4850f · pid 44850 (#1 in line)
```

A waiting command says on stderr whom it waits for; past `--max-wait` it gives
up with exit code 9 and names what is ahead:

```
myc run: waiting for a 'heavy' slot (1/1 busy, 1 waiting ahead), waited 0.0s of max 3s — held by 'bun test' in ~/src/api, session 6468c59d, orca term_efe4850f, pid 44815, running 13s
```

A holder that dies — even by `SIGKILL` — frees its slot; a `myc run` nested
inside another one runs at once, in its parent's slot. One slot per lane by
default, `MYC_HEAVY_SLOTS=2` for two. myc does not load the project's `.env` or
`bunfig.toml`: the command gets the caller's environment as is.

**Agents don't have to remember it.** `myc wire --queue-hook` installs a Claude
Code `PreToolUse` hook that rewrites a heavy Bash command into
`myc run -- <the same command>` before it runs. Heavy means a full test run or a
build: `bun test` with no paths, `bun run build` / `typecheck`, `npm` / `pnpm` /
`yarn` `test` and `build`, `cargo test` / `build`, `go test ./...`, `pytest`
with no paths, `make`. A targeted `bun test <path>`, a command already
under `myc run`, a background one and a nested one pass untouched.
`MYC_QUEUE_HEAVY` replaces the list (`+…` adds to it, `off` turns the hook off).
It is opt-in: `wire` without the flag writes no such hook, and `unwire` removes
it. It is cheap, because it runs on every Bash call: a command that is not heavy
is let through by the host's own shell without starting bun or node — 3.4 ms at
the median and 4.3 ms at p99 in the run of 2026-09-11, against the prime hook's
30 ms p99 budget (`bun test packages/cli/src/hooks/queue-hook.multiprocess.test.ts`).

**`myc run` is not a way around permissions.** It runs whatever it is given, so
a queued command goes through without a question only when your own rules would
let the original command through — `Bash(bun test:*)` keeps `bun test` silent
under the queue as well. Otherwise Claude Code asks, and the question shows the
whole command; a deny or ask rule on the original command still holds. The same
goes for a `myc run -- <cmd>` an agent types itself. For the same reason `wire`
does not write the broad `Bash(myc:*)`: it allows myc's subcommands one by one,
and `run`, `statusline --then`, `wire` and `unwire` ask.

## Code intelligence

Code intelligence is built in, and it is the same engine the alternatives use:
tree-sitter, with grammars fetched on demand rather than shipped. Symbols,
callers and code search work for TypeScript, TSX, JavaScript (js, jsx, mjs,
cjs), Python, C#, Java, Rust and Go. The language catalog ties file extensions,
grammar pins and AST rules together. Every other file
still gets `code grep`, anchors and staleness.

`myc code fetch` downloads exactly the grammars this repository's files need,
checked by sha256 — the only step that goes to the network; indexing never does,
and a language whose grammar is missing is skipped and named. `myc code index`
builds the index, incrementally: a repeat run over an unchanged tree reads
nothing, and after that the index is refreshed in the background. These read it,
from the CLI and over MCP alike:

```
myc code symbol <name>   where it is defined, and what knowledge is anchored there
myc callers <name>       who calls it; --direction out, --depth all
myc code search "…"      ranked lexical search; --lang go,rust narrows it
myc code grep "<lit>"    exhaustive, every occurrence; --in <path> narrows it
myc code map             orientation: directory clusters, their hubs, who depends on them
myc skeleton <file>      the file's API, and how many times cheaper that was than reading it
```

The file list is git's own (`git ls-files`, so `.gitignore` applies; a tree
without git is walked, and the command says so). On top of any list,
secret-named files are never indexed, whatever `.gitignore` says: `.env` and
`.env.*` (templates like `.env.example` are indexed), `*.pem`, `*.key`,
keystores, private SSH keys, `.npmrc`, `.netrc` and other credential files —
`code index` counts them without naming them, and `code grep` refuses to read one.

**Nested repositories and git worktrees.** A workspace can be an ecosystem: a
root that is a git repository with independent repositories inside it (not
submodules). It has one code index, built from the root — one row per file,
paths like `messaging-server/server/src/x.ts`. From inside a nested
repository every code command answers from that repository's part of the
root index, with paths relative to the repository you are in; from the root
the answers do not change. `myc code index` run inside a nested repository
refreshes its part of the root index instead of building a second copy of the
same files. The index also keeps itself fresh: after any myc command, when its
last run is older than 15 minutes (`MYC_CODE_INDEX_PERIOD_MS`), one background
`code index` per workspace is queued and runs detached at low priority, never
delaying the command; the status line and the code commands say when it is
refreshing, queued or stale. A git worktree — even one
outside the workspace tree — is answered from the index of the main checkout:
there is no index per branch. When the worktree is on another commit, or has
uncommitted changes to tracked files, every answer carries
`WARN code_index.worktree_divergent` naming both branches, because lines and
spans may not match your files. `code grep` reads the worktree's files (the
line numbers are yours, the owning symbols come from the index); `skeleton`
shows the main copy's declarations when your copy differs from what the index
saw, and says so. When nothing covers the repository, the hint is the command
for the workspace root (`myc -C <root> code index`), not one that would build a
duplicate. Anchors set from the root and from inside a repository are stored
under different keys; `code symbol` reads both.

Anchors tie knowledge to a span and follow the code as it moves; that half is
language-agnostic and was verified on Python as well as TypeScript.

When the code is no longer where the anchor put it, the knowledge is not
deleted — it ranks lower and says why. `recall` marks the row
`[code moved ×0.64]`, `[code unverified ×0.5]` or `[code gone ×0.2]`: the
multiplier is the one its score was taken down by (drifted × similarity,
stale × 0.5, lost × 0.2). Knowledge whose every anchor is lost stays out of
`prime`, and the footer counts it: `N with code gone hidden`.

## Migration from beads

```bash
cd <beads-project>
myc init
myc import-beads --dry-run   # count what would come over, change nothing
myc import-beads             # collects the snapshot itself: bd export --include-memories
```

Run it again later and it is a sync, not a second copy: fields changed in beads
(status, priority, labels, close reason, parent, blockers) are applied as normal
graph changes, and local myc edits are never silently overwritten — one-sided
local changes are kept and named, two-sided ones are named as conflicts and left
alone. A snapshot file moves the same between machines:
`bd export --include-memories > snapshot.json`, then
`myc import-beads snapshot.json`.

**It is real, not a demo.** A working project imported into an empty workspace
in 889 ms: 796 tasks, 972 dependencies, 265 notes, 41 memories — with unknown
issue types carried over verbatim and named, and out-of-range priorities
clamped and named, instead of one odd row aborting the import. Those numbers are
from the first release (0.1.1, 2026-09-07), and that run silently dropped the
export's comments while reporting every note as imported; it was found the next
day on a real project and fixed in 0.2.0 (`git show aac5d1f`). What the import
carries now:

- comments, into the node's thread with their authors; unknown top-level
  fields are named instead of dropped (0.2.0);
- acceptance criteria and design, into the task body between managed markers,
  and the source's own dates, author and owner (0.3.3);
- statuses myc has no name for, such as `deferred`, as `blocked` with the
  original word kept — never as `open` (0.3.3);
- sub-repositories of a shared workspace, each with its own repository reach;
  an empty source is a refusal with a hint, not a silent zero (0.3.3).

On that same graph both ready queues now return the same 152 tasks. They did
not always: myc used to offer 195 against beads' 144, because beads inherits
blockers down the parent chain and myc looked only at a task's own. Those 51
were inside a still-blocked epic and beads was right to hide them;
`memory-atcm254ry6c7` is closed, `anc_blockers` is materialised by trigger, and
the queue now says `281 blocked (51 through an ancestor)` rather than quietly
offering them.

## What makes it different

**Speed is a constraint, not an optimisation.** Every hot path has a budget,
and a budget test makes three kinds of claims: structural (the query plan, the
prefilter), relative (the healthy path against a deliberately degraded rival,
measured alternately, so the hardware cancels out) and absolute. On every push
CI checks the first two. The absolute budgets and the 15% p95 regression line
are calibrated on darwin-arm64-14 and bind there; CI and the nightly run use
GitHub's 4-core runners, which are not that machine and are declared
uncalibrated (`MYC_BENCH_ABSOLUTE=0`), so there the absolute numbers are printed
and logged, not enforced. Measured on 100 000 nodes on 2026-09-11,
darwin-arm64-14, myc 0.3.6, not re-measured since
(`bun run scripts/bench-latency.ts`):

| operation | p99 | budget |
|---|---|---|
| `prime` (session context) | 0.608 ms | 30 ms |
| read | 0.010 ms | 3 ms |
| search | 8.215 ms | 25 ms |
| write | 0.327 ms | 5 ms |
| cold start | 21.337 ms | 60 ms |

**Ranking is measured, not asserted.** Two labelled corpora with graded
relevance, each containing a *control group that gets worse* when the feature
works — so a gain cannot be manufactured by shaping the corpus (both re-measured
2026-09-10):

- boosts (priority, freshness, layer): MRR@10 **0.520 → 0.867** (`bench/boost-eval.ts`)
- graph expansion to 2 hops: MRR@10 **0.193 → 0.422** (`bench/graph-eval.ts`),
  and a query group unreachable in one hop goes 0.000 → 0.333

**Caching that cannot go stale silently.** Result, embedding and hydration
caches are invalidated by `MAX(oplog.seq)` read *from the database*, so a write
by another process invalidates them too. A cache hit is two orders of magnitude
cheaper than a miss — 252× in the run of 2026-09-07, ≈27 000× for embeddings;
the ratio is wall-clock and moves with the machine. The ranking does not: same
MRR to three decimals, zero rank differences.

**Memory survives context compaction.** `myc wire` installs a pre-compact hook,
so the moment before an agent's context is squeezed the session episode is
written to disk — raw, `L0`, `acl private`, secrets masked — and a rescue
packet is printed back into the context that survives. Distillation is queued,
never done on the write path. The episode is on disk before anything else is
attempted, so exceeding the hook's timeout costs the summary, not the record:

```
$ myc absorb-session --reason manual --transcript … --agent claude
# myc: context is being compacted — here is what must not be lost
episode sess-5jh8je4g050m saved (265 B)
NEXT     myc show sess-5jh8je4g050m · myc ready --claim
```

**Decisions pulled from a compaction are candidates, not facts.** The same hook
lifts "we decided / because" lines out of the transcript and stores them as
candidates (`state pending_review`); recall, search, prime and MCP do not
return them until someone confirms. `prime` names them in its footer —
`N pending review hidden — myc review` — and `myc review` lists them, this
session's first, for a person or an agent to settle. Confirming makes the
candidate knowledge the way a new note is born (embedding and absorb
classification queued); rejecting retracts it with the reason kept in the node.
An agent does the same through MCP: `myc_ready` with `review` lists,
`myc_update` with `confirm` or `reject` settles; the web knowledge base puts
the two buttons on the candidate's row.

```
$ myc review
PENDING REVIEW 2 · 1 in this session's prime · 1 from other sessions · session 3f9c21aa
$ myc review confirm memory-6k2x…
$ myc review reject memory-9x1q… --reason "restates the task, not a decision"
```

A retracted note — a rejected candidate among them — is out of every retrieval
path, not only replaced versions: superseded, retracted and cancelled are one
list shared by recall, prime and the status line.

**A status line with what the agent cannot see.** `myc wire --status-line`
puts one line under Claude Code's prompt — how full the context is, the task
queue, the code index, the project's memory, and how many of this session's
calls to myc actually returned something:

```
myc │ ctx 42% │ 61 ready · 34 blocked │ 612 files · 4268 symbols · 1h ago │ 101 notes │ 600/653 useful calls
```

"Useful" is counted from the host's own transcript, not guessed: an error, a
refusal or an empty answer is a call, not a useful one. It is opt-in — `wire`
without the flag never touches `statusLine` — and it does not evict a line that
was there before: the previous command (a status line some other tool relies
on) keeps receiving the same input and is never waited on or killed. A render
took 34 ms at the median in the run of 2026-09-10.

**Memory is separated by session, and the separation is visible.** Every note
carries a reach: `session` (this conversation) or `project` (everyone). The
automatic context packet — `prime` — only carries the current session's notes;
another agent's session does not leak into yours. An explicit `myc recall`
still finds them, because hiding knowledge is not the same as scoping it, and
marks each row for what it is: `ses` own session, `ses*` someone else's, `prj`
project-wide.

```
$ MYC_SESSION_ID=s1 myc recall "retries"        $ MYC_SESSION_ID=s2 myc recall "retries"
… prj  project note: retries use jitter          … prj  project note: retries use jitter
… ses  session note: retries back off…           … ses* session note: retries back off…
3 of 3 · bm25 only · …                           3 of 3 · bm25 only · … · 2 from other sessions
```

**Memory has three independent axes**, and the surface says what it hid:
tier (project vs personal), session reach, repository reach. `prime` prints
`N from other sessions hidden` and `N notes from other repos hidden` rather
than quietly narrowing results.

**Degradation is loud.** No silent fallbacks: when the vector branch is
unavailable the output says so and marks the answer as lexical-only; when a
budget is exceeded it is named with the number. The invariant is that a
degraded answer must never be indistinguishable from a healthy one. With
`--strict` a degraded answer also exits with code 6 instead of 0, and the
`WARN` line still prints.

**Multi-machine sync through plain git, merged per field.** Only the oplog is
committed. Two machines editing the same node converge: one changes title and
priority, the other title and tags — after exchange both show the later title,
the first machine's priority and the second's tags. Nothing is lost to
last-writer-wins over whole records.

**Guards are proved by mutation.** Every refusal and every invariant is
accompanied by a mutation that removes it; a guard whose removal breaks no test
is treated as absent. The full suite: 4331 pass / 4 fail / 27 skip
(`bun test --timeout 30000`, 2026-12-28). See the test snapshot and failure names in [measurements.json](site/measurements.json).

## What myc does

Tasks with leases, dependencies and blockers inherited down the parent chain;
memory that survives compaction and is scoped by session and repository;
ranked hybrid search; the code index above; hooks and MCP for four agents;
the machine-wide queue for heavy commands; the status line; import from beads;
a local web interface (`myc viz`: graph, queue, board, cards, search, health —
edits go through the same write path as the CLI); git worktrees and nested
repositories; a team server over Postgres with tokens, roles and ACL
(`myc serve`, see below); sync through git or through that server; and a
`doctor` that compares claims with a recount.

The full list — each capability with the release it arrived in and a command
that shows it on your machine, every command checked against this build's
`--help` when the site is built — is on the site:
<https://aistastudio.github.io/myc/#features>.

## Roadmap

Where each milestone stands — closed/total subtasks of every epic in the
project's own tracker, and every task still open inside it, with no dates — is
on the site: <https://aistastudio.github.io/myc/#planned>. The counts are not
typed in: `bun run site/roadmap.ts` reads them from myc before a release, and
the site build refuses a plan that describes a task the tracker no longer has
open.

In short: the core, memory, semantics and the human interface (M0–M2, M7) are
done or nearly done, and so is English output for every CLI and MCP line; code
intelligence (M3, including the built-in replacement for graft) and the
heavy-command queue have shipped, with tasks still open; the team milestone
(M4: `myc serve`, ACL, network sync, Postgres) is built and running — 10 of its
15 tasks are closed, and what is left is its own acceptance (a week of two
people and four agents on one server), hybrid search on Postgres, SSE deltas,
the `leader` and `full` MCP profiles, and a bulk SQLite→Postgres migration;
swarm self-learning (M5: routing by cost and outcome, with a shared pool of
agent statistics) and distillation (M6) have not started.

What that means in practice: **myc is a local tool first, and a team server
second — and the two are not the same thing.** Everything works locally over
files in git. The server exists, is tested against a live Postgres and is
described below, but only part of the CLI speaks to it; the rest refuses out
loud rather than quietly writing somewhere else.

## The team server

One command gives a server you can actually use — no manual steps:

```bash
docker compose -f deploy/compose.yml up -d
docker compose -f deploy/compose.yml logs server | grep 'bootstrap token'
```

Postgres runs the schema itself on an empty volume, and the server registers
the first tenant and mints the first token from `MYC_BOOTSTRAP_*`. That sample
deployment is not production: the password is in the open, there is no TLS,
and the database sits in a volume next to it. TLS is the deployment's job —
put a reverse proxy in front and let it set `X-Forwarded-Proto`.

Without containers it is the same binary:

```bash
myc serve --pg postgres://myc_app:…@host/myc --apply-schema   # empty db only
myc serve --pg … --add-tenant acme
myc serve --pg … --add-token acme:anna --role owner           # secret printed once
myc serve --pg … --port 8080
```

Everything but the liveness probe `/v1/health` needs a token. A token stores
only its sha256, so a copy of the database gives no access and nobody can read
a secret back. Roles are `owner`, `maintainer`, `member`, `agent`, `viewer`;
rights are `read`, `write`, `claim`, `sync`, `admin`, and `--scopes` narrows
what a role means. `sync` is deliberately not part of `read`: a replica is not
filtered by the visibility predicate, so the right to pull one is the right to
see everything in the workspace. The admin page at `/v1/admin` asks a browser
for a token in a form and keeps it in an HttpOnly, SameSite=Strict cookie.

A client points at the server through the environment, never the command line
(arguments are visible in `ps`, in shell history and in hook logs):

```bash
export MYC_SERVER=https://myc.example/acme   # workspace in the path
export MYC_TOKEN=myc_…
myc ready
```

**Only part of the CLI speaks to a server, and this is the important part.**
Working remotely today: `create`/`task`/`bug`/`epic`/`msg`, `update`, `claim`,
`list`, `ready`, `show`, `prime` and `sync`. Everything else — `close`,
`remember`, `recall`, `comment`, `link`, `dep`, `attempt`, `search`, `code` —
refuses with `precond.no_remote` instead of silently using the local database,
because seeing someone else's tasks and taking them for the team's is worse
than an error. So the server is a place where replicas **meet**, not yet a
place where the whole working loop lives.

That is why the normal shape today is: every machine keeps its own local
workspace and exchanges through the server.

```bash
myc sync                 # both ways; --push-only, --pull-only, --dry-run
```

The exchange carries operations, not rows: deduplicated by `op_id`, replayed
through the same CRDT path as a git merge (per-field LWW, add-wins edges,
G-counters), with a cursor per site, so repeating it changes nothing and an
interrupted exchange resumes.

Step by step, for a real host with TLS, tokens per person, backups and what
to do when something refuses: [`docs/deploy.md`](docs/deploy.md).

## Syncing between machines

Only the oplog goes to git (`myc export` → `.myc/graph`, `myc import` on
clone) — never derived projections or caches. `.myc/workspace.toml` and the
oplog are committed deliberately; `.myc/myc.db*` and local state are not.

Register the merge driver once per clone:

```bash
git config merge.myc-oplog.driver "myc merge-driver %O %A %B %L %P"
```

## License

MIT — see [`LICENSE`](LICENSE). Chosen for the lowest possible friction for
anyone embedding or forking this; every runtime dependency (Bun, ONNX Runtime,
sqlite-vec) is permissive too.

---

Russian version of this document: [`docs/README.ru.md`](docs/README.ru.md).
Both languages, with charts: <https://aistastudio.github.io/myc/>.
