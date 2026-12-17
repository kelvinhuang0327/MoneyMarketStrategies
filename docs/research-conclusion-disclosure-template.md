# Research Conclusion Disclosure Template

Copy this template when writing up a research run or experiment result.
Delete sections that do not apply, but never delete the guardrail header.
The goal is that a reader can tell, without asking the author, what was run,
on what data, and what the result does **not** claim.

---

## Guardrail (keep verbatim)

> Diagnostic-only, research-only. Historical replay positions are research
> evidence, not current trading signals. This is not investment advice and
> does not authorize trading execution.

## Run identification

- Date (UTC):
- Command(s) run:
- Git commit (full SHA) / dirty tree?:
- Output directory:
- Inspector result (`SAME` / `DIFFERENT` vs. which run, if compared):
- Artifact SHA-256 digests (from `inspect:research-run`):

## Question

- Hypothesis or question under test, stated before looking at results:
- What would count as evidence against it:

## Data

- Symbols and date range:
- Input files and versions (repo-relative paths; digests if known):
- Known data-quality findings or exclusions:
- Survivorship / look-ahead / corporate-action handling, if relevant:

## Method

- Strategy / model and version:
- Parameters actually in effect (including defaults):
- Cost assumptions (fees, slippage, taxes) and benchmark:
- Train / validation / test split and purge rules, if applicable:

## Results

- Headline metrics, each with its sample count:
- Baseline / benchmark result under identical costs:
- Uncertainty (interval, sensitivity, or "not estimated" — say so plainly):

## Limitations

- What this run cannot establish:
- Sensitivity to parameter, period, or symbol choice:
- Any deviation from the pre-stated plan, and why:

## Conclusion

- One-paragraph conclusion bounded by the evidence above:
- Promotion status, if applicable (e.g. blocked / research candidate),
  with the blocking reason named:
- Next step, or explicitly "no next step planned":

---

## Usage audit (2026-12-16, M3)

Sampled at `c5af127` over the 16 tracked Markdown files. Before this
audit the template was referenced only by the README and the manifest
design doc, and no research write-up carried the guardrail verbatim:

| Surface | Guardrail verbatim | Disposition |
|---|---|---|
| `packages/paper-trading/experiments/*/usage.md` (2 research write-ups) | 0/2 → 2/2 | guardrail prepended; guarded by `scripts/researchDisclosureGuard.test.mjs` |
| Generated `research:tw` Markdown reports | variant diagnostic notes, not verbatim | unchanged; artifact bytes and hashes are evidence, revisit only with a schema-version bump |
| `docs/simulator-performance-baseline.md`, fixture/input docs, agent context (13 files) | n/a | not research conclusions; out of template scope |

So every tracked research-conclusion write-up (2/2) now carries the
guardrail, and a new experiment write-up without it fails
`npm run test:scripts`.
