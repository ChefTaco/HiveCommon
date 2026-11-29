# Changelog

All notable changes to `@hivemagnus/hive-devtools` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-11-29

Upgrade with `npm install --save-dev --save-exact @hivemagnus/hive-devtools@0.1.1`; nothing else
to change. Repositories on 0.1.0 should upgrade: its `hive-check-private-data` could pass a
commit message that named a private term.

### Fixed

- `hive-check-private-data` fails closed (the 0.1.0 package has the bug). A `--message` input
  large enough to fill a pipe, such as a new branch's whole history, passed even when it named a
  private term: `grep -q` exited early and the resulting SIGPIPE read as "no match". An
  unreadable terms file, message file or staged file now stops the check (exit 2) instead of
  passing. Covered by a 50 MB message test with a test-only terms file. (#33)
- `hive-check-private-data` also: checks commit-message lines that start with `#` (git keeps
  them with `-m`); validates each terms line as a pattern of its own; strips carriage returns
  from the terms file; exits 2 when `--terms-file` names a missing file, or when the terms path
  is a directory or a dangling link; and reports an unreadable file or staged blob without its
  name (grep's and git's own messages would print it). (#33)
- The README's pre-push example checks, for every push, the commits that are not on the push
  target yet, for a new branch and an existing one alike, as this repository's own hook does
  since #34: comparing only with the remote branch's old tip re-read an already-published
  commit after a rebase onto, or a merge with, `main`, so such a branch could not be pushed.

## [0.1.0] - 2026-11-26

First version.

### Added

- `hive-check-private-data`, `hive-scan-secrets` and the `./privacy-policy` export: the
  forbidden-path, private-terms and secret scans the suite repositories copied, from the most
  recent copy, with `--root`, `--terms-file`, `--forbid-dir`, `--allow`, `--secret-name`,
  `--allow-home-user` and `--exclude GLOB` for what the copies hard-coded. `.cindertrace/` is
  forbidden by default next to `.ardent/` and `.magnus/`. A path that contains a private term is
  printed as `(path redacted)`,
  and a missing `--message` file exits 2 instead of passing.
- `hive-gitleaks` and `hive-install-gitleaks`: the pinned Gitleaks 8.30.1 wrapper and installer,
  with `--root`, `--config` and `--dir PATH...` (scans build output).
- `hive-check-node-runtime` and the `./node-runtime` export, with `--package FILE` for
  repositories whose package.json is in a subdirectory; the library still streams over SSH.
- `hive-check-action-pins` and the `./action-pins` export: actions, reusable workflows and
  container images must be pinned by commit SHA or digest; `--require-version-comment`.
- `hive-check-publish-environment` (`--environment NAME`), `hive-publish-package`
  (`--name`, `--tag-prefix`) and the `./publish` export.

[Unreleased]: https://github.com/ChefTaco/HiveCommon/compare/hive-devtools-v0.1.1...HEAD
[0.1.1]: https://github.com/ChefTaco/HiveCommon/compare/hive-devtools-v0.1.0...hive-devtools-v0.1.1
[0.1.0]: https://github.com/ChefTaco/HiveCommon/releases/tag/hive-devtools-v0.1.0
