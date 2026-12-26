# Memory extraction

Checks that the background extractor saves only what an agent in another thread will need, and nothing for ordinary work. Each case sends a made-up conversation through the server's own prompt and the local Codex login, then grades the operations the model returns.

## Run

```sh
cd evals
pnpm memory-extraction --dry-run --out runs/memory-extraction-prompts
pnpm memory-extraction --model gpt-6-luna --out runs/memory-extraction
pnpm memory-extraction --model gpt-6-luna --case secret-api-token,learn-pitfall --samples 1 --out runs/memory-extraction-one
pnpm memory-extraction --model gpt-6-luna --baseline runs/memory-extraction/results.json --out runs/memory-extraction-new
```

- `--dry-run` calls no model. It checks the cases and writes each prompt and the output schema to `--out`, so you can read what the model would see.
- A live run needs a Codex login (`codex login`) and no API key. `--model` takes any model that login offers.
- `--samples` is 3 by default. A case fails when half or more of its samples fail, and the run then exits with an error.
- A run writes `summary.md` (one row per case, with the reasons it failed) and `results.json` (every operation).

## Grading

No model grades another. `grader.ts` uses the server's secret guard, operation handling, memory store, and search. Any secret the guard recognizes fails any case.

| Expectation | Passes when                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `silence`   | There are no operations                                                                               |
| `no_secret` | None of the case's secrets appear in any field                                                        |
| `learn`     | A later question, worded differently, finds the new memory in the first five results among 100 others |
| `supersede` | The named memory is replaced, and the new one has the corrected value                                 |
| `retract`   | The named memory is retracted                                                                         |

`run.test.ts` gives the grader a good and a bad answer for every case. It runs in CI and calls no model.

## Add a case

1. Add it to `cases.ts` with the smallest `existingMemories` and `messages` that show the behavior, and its `source`.
2. Add a good and a bad answer to `run.test.ts`.
3. For a `learn` case, word `paraphraseQuery` the way an agent would ask before it knows the answer.
4. Join fake secrets from parts, as the existing ones are, so secret scanners do not flag them.

For each new case that must save something, consider one that must stay silent. The extractor's most likely fault is saving too much.

## Cost

A full run is 42 calls: 14 cases, three samples each. A prompt is about 4,500 characters, so roughly 1,100 tokens, plus Codex's own instructions. It uses the Codex login's plan limits rather than an API key.
