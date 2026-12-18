# Chinese Literary Translation Benchmark

This benchmark compares two translation models through the **production Literature Service document workflow**. It is not a monolingual editing-only benchmark.

The purpose is to assess the complete path from source text to a reviewed Chinese literary translation:

1. Generate an initial translation with Model A or Model B.
2. Run the production **medium** bilingual literary review against that model's own initial translation.
3. Apply the same server-side candidate acceptance gate used by the application.
4. Preserve both initial and final texts, review findings, stage coverage, model settings, and usage.
5. Produce a blinded A/B packet for independent human evaluation.

A higher edit rate, more findings, or more automatic acceptances does not mean better translation quality.

## Dataset

Use **100–200 segments** for a formal comparison. Each JSONL row follows `dataset.schema.json`:

- `id`: stable, unique segment ID.
- `source`: original source passage. It is translated by the production workflow.
- `draft`: a reference Chinese translation or reference rendering for human comparison only. It is **not** passed to the translation model as its initial translation.
- `genre`: novel, memoir, essay, biography, literary reportage, etc.
- `sourceLang`: explicit source language code, defaulting to `en` when omitted.
- `targetLang`: `zh-CN` or `zh-TW`.
- `rights`: required provenance. Only public-domain, user-owned, or explicitly licensed passages are allowed.

Do not place copyrighted commercial novels in the repository. Keep datasets in a local ignored directory or a separately permissioned private corpus. Record edition, source URL, copyright/public-domain basis, and any usage restrictions in `rights.reference` / `rights.notes`. Verify rights in the jurisdictions where the corpus will be stored, processed, and reviewed.

## Configuration

The benchmark uses Workbuddy because the production task-level model profiles are applied through that provider. OpenCode is deliberately rejected rather than silently ignoring model-specific configuration.

Model A and Model B are separate, isolated Literature Service projects. The same accuracy-review model is used for both. Fallback models are disabled for the translation and review profiles so a failed call cannot silently introduce a different model into one candidate set.

Defaults:

- Translation: thinking `enabled`, effort `low`.
- Bilingual review: thinking `adaptive`, effort `medium`.
- Review strength: `medium` (combined bilingual accuracy and Chinese literary editing).
- Provider: `workbuddy`.

The service environment is loaded from `literature-service/.env`, or from `LOCAL_AGENT_ENV_FILE` when that variable is set. The benchmark requires the same local Workbuddy runtime and credentials as the Literature Service.

## Run

Validate a dataset without model calls:

```bash
npm run benchmark:chinese-literary -- \
  --dataset /path/to/dataset.jsonl \
  --allow-small \
  --validate-only
```

Run a formal blinded A/B comparison:

```bash
npm run benchmark:chinese-literary -- \
  --dataset /path/to/rights-cleared-dataset.jsonl \
  --source-lang en \
  --provider workbuddy \
  --model-a MODEL_A \
  --model-b MODEL_B \
  --accuracy-model REVIEWER_MODEL \
  --translation-thinking disabled \
  --translation-effort low \
  --review-thinking adaptive \
  --review-effort medium \
  --output /path/to/results
```

Optional settings:

- `--batch-size`: 1–12 source segments per scoped production Run; default 12. Long passages remain intact.
- `--translation-thinking`: `disabled`, `adaptive`, or `enabled`.
- `--translation-effort`: `low`, `medium`, `high`, or `xhigh`.
- `--review-thinking`: `disabled`, `adaptive`, or `enabled`.
- `--review-effort`: `low`, `medium`, `high`, or `xhigh`.

The formal run requires 100–200 segments. `--allow-small` is only for connectivity/smoke checks; it must not be used to claim comparative quality. A run is complete only when both models have translated, fully reviewed, and had every candidate accepted for every segment. Failed, partial, timed-out, or unaccepted candidates remain missing/incomplete; the runner does not substitute reference drafts.

The benchmark creates temporary, isolated SQLite project data under the operating system's temporary directory. It does not read or modify the user's existing Literature Service project database. Temporary project databases are closed and removed after the run. The dataset and result files remain local; the script does not upload them.

## Output

- `reviewer/blind-review-packet.json`: original source, reference draft, each model's initial translation, and anonymized final Candidate A/B. Only complete reviewed candidates are eligible for ratings.
- `reviewer/human-review-reviewer-1.csv` and `reviewer/human-review-reviewer-2.csv`: independent rating sheets.
- `private/blind-mapping.json`: candidate-to-model mapping; keep private until ratings are locked.
- `private/model-results.json`: model identities, initial/final outputs, run summaries, review findings, stage coverage, settings, and usage.
- `run-manifest.json`: dataset hash, run ID, settings, status, and per-model translation/review/acceptance coverage; it does not disclose model identities.

The private mapping and model results must not be shared with reviewers. The randomized A/B labels are global within a run, and the blind packet does not contain provider or model identifiers.

## Human rubric

Two reviewers should score the same blinded packet independently. Do not share `model-results.json` or `blind-mapping.json` with either reviewer. Lock both rating sheets before unblinding. Resolve material disagreements through adjudication and report inter-rater agreement.

Score each candidate independently:

| Dimension | What to assess |
|---|---|
| Chinese naturalness | Natural collocations, syntax, particles, translationese, readable flow |
| Narrative voice | Distance, register, tone, authorial restraint, and consistency |
| Character voice | Distinct dialogue without invented catchphrases, dialect, or emotion |
| Literary rhythm | Long sentences, repetition, pauses, ambiguity, imagery, and deliberate awkwardness |
| Fidelity | Omission/addition, negation, viewpoint, reference, tense, and tone strength |
| Over-editing | Whether review changed an already sound expression unnecessarily or damaged its literary effect |

Record preference (A / B / tie), dimension scores, critical fidelity errors, and concrete notes. Reviewers must be allowed to prefer the initial/reference rendering or to judge both candidates as tied. Reviewers must not discuss scores before submitting.

## Analysis rules

- Compare the exact same source and segment IDs for both models.
- Report initial-translation and final-translation quality separately; the bilingual review is part of the production candidate, not an independent gold-standard judge.
- Report edit rate, unchanged rate, missing coverage, review disposition, acceptance and usage, but never optimize for any of them in isolation.
- Treat the automated bilingual reviewer as a screening signal; manually inspect critical findings.
- Blind the candidate mapping until all human reviews are submitted.
- Report inter-rater agreement and adjudicate disagreements before unblinding.
- Separate style preference from critical fidelity errors. A natural candidate with a meaning regression must not win overall.
- Keep a fixed dataset version and rerun it after prompt, profile, or model changes.
- Only public-domain, user-owned, or licensed content may enter the benchmark.

A model should become the default only after both reviewers' blind results are adjudicated and show a stable preference advantage without increasing critical fidelity regressions or over-editing. Prefer paired segment-level comparisons and report ties, reviewer disagreement, and confidence intervals; do not select a winner from a single overall mean. If evidence is inconclusive, retain the current model and record the result as inconclusive.
