# Literary Review Responsibility Matrix

- Date: 2026-12-01
- Scope: `local-agent-service` literary translation review pipeline
- Related action: P1.6 in `LOCAL-AGENT-LITERARY-PIPELINE-ACTION-PLAN-2026-12-01.md`

## Decision

The strong review stages are intentionally separated by evidence source and decision authority. They are not three interchangeable passes over the same problem.

| Stage | Input | Owns | Must not do | Authority / hand-off |
|---|---|---|---|---|
| Deterministic review | Source, first-pass Chinese, glossary/name constraints and local rules | Numeric tokens, protected names, deterministic consistency, output coverage and other locally verifiable conditions | Rewrite prose or infer literary intent | Emits grounded findings; does not directly rewrite the candidate |
| Chinese Literary Editing (`chineseEditorial`) | Chinese draft only; Chinese Editorial Profile and target-language voice references | Chinese syntax, particles, pronoun/possessive redundancy, translationese visible in Chinese, collocation, diction, register and sentence/paragraph rhythm | See source text, decide fidelity, add or remove facts, infer source ambiguity or resolve terminology | Produces a conservative Chinese-only edit proposal and style findings; proposal remains provisional |
| Style / Voice (`styleReview`, `styleReviewScope=voice`) | Source + draft + Context Graph / VoiceContext | Character-specific voice contrast, speaker/addressee attribution, relationship register, narrative voice, irony, humour and pacing when these affect character or narrative effect | General Chinese copy-editing, generic translationese cleanup, or factual/terminology adjudication | Produces voice/narrative style proposals; cannot supersede the accuracy final |
| Bilingual Accuracy Final (`accuracyReview`, `reviewFocus=accuracy`) | Source + initial draft + all staged candidates/findings + shared Brief | Meaning, omission/addition, negation, tense, person/number, reference, agency, relation, ambiguity, cultural reference, terminology and canonical names | Pure stylistic rewriting or generic polishing | Final authority on whether staged edits preserve the source; uncovered segments revert to the first-pass draft |
| Medium Combined Review (`reviewFocus=combined`) | Source + draft + shared Brief | One-call coverage of accuracy, terminology, Chinese naturalness, voice and narrative rhythm | Splitting into duplicate sub-stages or rewriting merely to demonstrate activity | One complete bilingual review; retains reviewed/missing coverage and findings |

## Strong-mode execution contract

For Chinese target text, the order is:

1. Deterministic review.
2. Chinese-only Literary Editing.
3. Bilingual Style / Voice review.
4. Bilingual Accuracy / Terminology final.

For non-Chinese target text, the Chinese-only editor is not invoked; the style task uses its full bilingual expression/voice scope, followed by the bilingual accuracy final.

The Chinese-only stage deliberately receives only `id`, `draft` and segment kind. It cannot inspect the original language and therefore cannot claim to have verified fidelity. Its changes remain staged until the final bilingual reviewer checks them against the source.

The voice stage remains bilingual because character voice, attribution and relationship register often require source-language evidence. Its scope is narrower than general expression review: it should only propose a change when character or narrative effect is affected.

The accuracy final is authoritative. It can reject staged style edits, restore the initial draft for missing/unreviewed IDs, and only retain a style candidate when the final result explicitly covers that segment and preserves the proposed edit. Chinese Editorial findings are marked applied only after that verification.

## Known overlap and resolution

- `register` and `rhythm` appear in both Chinese Editorial Profile and voice/narrative analysis. They are not identical responsibilities:
  - Chinese Editorial handles target-language fluency and sentence craft.
  - Style / Voice handles register or rhythm only when it expresses a particular character, relationship, narrator, irony or narrative effect.
- A Chinese-only editor may notice a voice-related issue in the Chinese text, but must not invent a character attribution. It may preserve the issue as a local language observation; the bilingual voice stage decides whether it is genuinely character-specific.
- The accuracy final may reject a stylistically attractive edit if it changes meaning, reference, ambiguity, tone strength or facts.
- Findings from each stage retain task/stage metadata. Do not merge them into an untyped generic style bucket.

## Regression coverage

PR #58 adds prompt-contract tests that verify:

- Chinese-only editing does not receive source text and cannot make bilingual fidelity decisions.
- Style/Voice explicitly excludes general Chinese copy-editing and translationese cleanup.
- Accuracy-only review excludes the Chinese Literary Editing payload and does not take ownership of style edits.
- Existing combined-review tests continue to require simultaneous accuracy and literary coverage.

## Acceptance

The responsibilities are sufficiently distinct to retain the current strong-mode stages. Do not merge or remove a stage merely to reduce model calls. Any future consolidation requires paired-run quality evaluation on the same fixed literary corpus, including fidelity, Chinese naturalness, character voice and review coverage.
