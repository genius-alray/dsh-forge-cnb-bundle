# AGENTS.md

`dsh-forge-cnb-bundle` adapts the CNB (cnb.cool) REST OpenAPI to DeepSeek Harness's `ForgeProvider`
contract. Read `README.md` first: it carries the capability table, the accepted approximations, and the
known limitations that any change must respect.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues, driven by the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root); both are created lazily, not upfront. See `docs/agents/domain.md`.

## Working in this repo

- `npm test` — the offline suite. Every assertion goes through `ForgeProvider` or the `CnbApi` seam; fixtures
  under `test/fixtures/` are recorded from the live API and are never hand-edited.
- `npm run typecheck` — host and client TypeScript, both no-emit.
- `npm run build` — emits `lib/` (gitignored) for the host and the browser half.
- `npm run verify:*` — real-machine acceptance scripts. They need network and a token in `~/.cnb/token`; the
  two that write default to dry-run and only touch cnb with `--live`. A change is not delivered until the
  relevant `verify` script has run against the real host.
