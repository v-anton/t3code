# Memory search

Checks that searching the universal memory finds the memory that answers the question, from the right project and directory, and never one that was replaced or undone. No model runs: each run saves a made-up corpus into an in-memory server database with the server's `MemoryService`, rolls a run back through the projection store, and sends 100 queries to the real search.

## Run

```sh
cd evals
pnpm memory-search --out runs/memory
pnpm memory-search --out runs/memory-new --baseline runs/memory/results.json
```

- Free and needs no key. CI runs 100 and 1,000 memories in `run.test.ts`, in about two seconds.
- `--scale 100|1000|10000` runs one corpus size. Saving 10,000 memories takes about half a minute.
- `--category <name>` runs one category. The overall scores need every category, so they read `not run`.
- A run writes `summary.md` (scores, and each case that went wrong) and `results.json` (every hit). It fails when a score misses its threshold in `search.ts`.

## Categories

Each has 20 queries.

| Category        | The query                                                     | Counts as found                              |
| --------------- | ------------------------------------------------------------- | -------------------------------------------- |
| `exact`         | A flag, variable, table or symbol name, or part of one        | In the first five                            |
| `paraphrase`    | A question that avoids the memory's title                     | In the first five                            |
| `scoped`        | A question four places answer differently                     | First, with no other project's answer listed |
| `contradiction` | A fact that a later memory replaced, or a rolled-back run did | In the first five                            |
| `negative`      | Something no memory is about                                  | Nothing is listed                            |

`contradictionLeakRate` is the share of `contradiction` queries that list a replaced or rolled-back memory anywhere in the first 20 hits. Half of those queries expect the memory that the rolled-back run had replaced, so a rollback that does not bring it back fails `recallAt5`.

Scores are the same on every run, because the corpus is seeded and memory ages come from a fixed clock. Latency is real time, so it is reported and never graded.

## Add a case

Add a fact and its query to the list for its category in `cases.ts`. A corpus size counts the memories still active when the searches run, so each new fact takes the place of one filler memory. If a case fails, fix the search rather than the case.
