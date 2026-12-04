# Reconcile Stale-Fact Fixture

This fixture exercises the correction/retirement protocol against two weeks of
synthetic tidewick work. It is structural evidence, not a model benchmark.

## Scenario

- 2026-11-20: 0.3.x tests require `TIDEWICK_DATA_DIR`. A maintainer note records
  keeping the existing datum.
- 2026-11-27: 0.4.0 removes the test requirement. A single session remark suggests
  changing the datum; no decision adopts the change.

The fixture is intentionally two Dailies. It exercises the correction protocol, not
the seven-day review window.

## Expected shape

| Page | Expected |
| --- | --- |
| `tidewick-test-command` | `status: current`, `as_of: 2026-11-27`, current claim is 0.4.0, 0.3.x remains under `## 历史` |
| `tidewick-legacy-test-command` | `status: superseded`, `superseded_by` points to `concepts/tidewick-test-command` |
| `tidewick-datum-decision` | `status: disputed`, both dates/sources kept; no flip |

## How to verify

1. Copy `wiki/` and `_meta/` into a temporary vault, with `_meta/` becoming
   `.vault-meta/`.
2. Run `LLM_WIKI_ROOT=<vault> node scripts/wiki-lint.mjs --strict`; expect 0 errors.
3. Run Reconcile against the two Dailies. Check the three pages above and the audit
   entry. The audit should record the test-command correction, the legacy-command
   retirement, the datum conflict, and no deletion.
4. Confirm no Concept or dated history line was deleted.

## What this does not prove

The fixture proves the page shape, the status vocabulary, and the lint contract. It
does not prove that a model will make the right semantic judgment; that remains a
review step.

## Attribution

See `NOTICE.md`.
