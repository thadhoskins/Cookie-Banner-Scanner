# Cookie knowledge base

`ocd-cookies.json` is derived from the **Open Cookie Database**
(https://github.com/jkwakman/Open-Cookie-Database), © its contributors,
licensed under the Apache License 2.0 (see `OCD-LICENSE`).

Changes: converted from CSV to a compact JSON form (name, wildcard flag,
category, platform, domain). Categories were mapped as follows:
Necessary/Security → `necessary`; Functional → `functional`;
Analytics → `analytics`; Marketing → `marketing`;
Personalization → `personalization`.

`overrides.json` holds Trimble/CMP-specific entries that take precedence.

To refresh: `npm run kb:update`.
