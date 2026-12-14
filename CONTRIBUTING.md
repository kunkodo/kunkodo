# Contributing

## Developer Certificate of Origin

Contributions are accepted under the
[Developer Certificate of Origin](https://developercertificate.org/)
(DCO). By signing off a commit, you certify that you wrote it, or
otherwise have the right to submit it under the license of the files it
changes.

Sign off every commit with `-s`:

```sh
git commit -s -m "Describe the change"
```

This adds a trailer with the name and email from your git config:

```
Signed-off-by: Your Name <you@example.com>
```

To sign off commits you have already made on a branch, run
`git rebase --signoff main`.

## Licenses

- `apps/workstream-coordinator` is under the Functional Source License,
  FSL-1.1-ALv2 (see its `LICENSE`). Each version becomes Apache-2.0 two
  years after its release.
- Everything else is under Apache-2.0 (see `LICENSE`).

Your contribution is licensed under the license of the files it changes.

## Development

See the "Development" section of the [README](README.md), and
[`AGENTS.md`](AGENTS.md) for the layout and the rules.
