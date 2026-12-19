# Imported code kept for reference

`onetrust-tool/` is what is left of the OneTrust tool (`thadhoskins/OTCookieScanScheduler`)
after its logic moved to [`onetrust/`](../onetrust) and its tests to
[`tests/onetrust/`](../tests/onetrust) (step 1 of [`docs/MERGE-PLAN.md`](../docs/MERGE-PLAN.md)).

Its three screens (`src/components/`) stay here only as the reference for rebuilding them in
this dashboard (step 3). They are not built, run or type-checked (`tsconfig.json` excludes
`imports/`), and this folder is deleted when step 3 is done. The tool's full history is in this
repository's log (`git log -- imports/onetrust-tool`).
