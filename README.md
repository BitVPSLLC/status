# BitVPS status page

The public status page for BitVPS. A GitHub Actions job checks every
location and service every 5 minutes. The results are saved in `data/`, and
the page is published to GitHub Pages whenever something changes.

## Posting an incident

Add a file to `incidents/`, for example `incidents/2026-12-03-germany-network.md`:

```markdown
---
title: Network problem: some servers in Germany
affected: germany, us-east
impact: partial
started: 2026-12-03T17:41Z
---
## 2026-12-03 17:58 · Identified
We know the cause and are moving traffic for affected servers.

## 2026-12-03 17:44 · Investigating
Some servers in Germany are not responding. We're looking into it.
```

- `affected` takes the ids in `components.json`.
- `impact` is `partial`, `major` or `maintenance`.
- Add updates as new `##` sections, newest first or in any order.
- To close the incident, add a `resolved:` line (for example `resolved: 2026-12-03T18:30Z`).
- For planned maintenance, set `impact: maintenance`, a future `started` time, and `scheduled_end`. It shows as upcoming until it starts.

Pushing the file publishes the page within a minute or two.

**Wording:** never name suppliers or customers, and never include IP addresses.

## Checks

`src/check.mjs` reads its targets from the `STATUS_SOURCES` repository
secret, so they are not in this repo. A component turns amber or red only from
our own checks or from an open incident. Outside notices are shown as notes.
