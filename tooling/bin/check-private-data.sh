#!/usr/bin/env bash
# Blocks private data from entering git history.
#
#   hive-check-private-data [options]                 check every tracked file (CI and manual use)
#   hive-check-private-data [options] --staged        check files staged for commit (pre-commit hook)
#   hive-check-private-data [options] --message FILE  check a commit message (commit-msg hook)
#
# Options (repeatable where marked):
#   --root DIR          repository to check (default: the git top level of the current directory)
#   --terms-file FILE   private-terms denylist (must exist; default: <root>/.private-terms, skipped when missing)
#   --forbid-dir NAME   also forbid any path inside a directory with this name (repeatable)
#   --allow REGEX       exempt paths matching this extended regex from the forbidden-path rule (repeatable)
#
# Two layers:
#   1. Forbidden paths: env files, keys, certificates, databases, backups, runtime state and
#      private agent notes (*.local.md) may never be committed.
#   2. Private terms: an optional, gitignored `.private-terms` file lists one extended regex per
#      line (case-insensitive) for names that must never appear in the repo or in commit
#      messages, such as personal hostnames, private network domains, usernames or private
#      project names. Lines starting with # and blank lines are ignored. The file is local so
#      the denylist itself never becomes public. Findings never print the matching text.
#
# Commit messages are checked in full, lines starting with # included (git keeps them with -m).
# A commit-msg run on `git commit -v` therefore also checks the diff below the scissors line.
#
# Known limits: pushed history is reviewed by its commit messages (and, where the pre-push hook
# reads patches, by added lines); merge resolutions without a patch and annotated tag messages
# are not reviewed. The tracked check reads the working tree, not the pushed commit. A term
# split across lines is not found, and case folding of non-ASCII letters follows the locale
# (none under LC_ALL=C).
set -euo pipefail
shopt -s nocasematch

usage() {
  echo 'usage: hive-check-private-data [--root DIR] [--terms-file FILE] [--forbid-dir NAME]... [--allow REGEX]... [--staged | --message FILE]' >&2
  exit 2
}

MODE="tracked"
MESSAGE_FILE=""
ROOT_DIR=""
TERMS_FILE=""
TERMS_EXPLICIT=0
# Keep this list identical to DEFAULT_FORBIDDEN_DIRS in lib/privacy-policy.mjs (a test checks it).
FORBIDDEN_DIRS=(certs backups state artifacts .ardent .magnus .cindertrace .hive-dev .ssh audit-logs terminal-audit)
ALLOWED=('\.env\.example$')
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --staged) MODE="staged"; shift ;;
    --message) [[ "$#" -ge 2 ]] || usage; MODE="message"; MESSAGE_FILE="$2"; shift 2 ;;
    --root) [[ "$#" -ge 2 ]] || usage; ROOT_DIR="$2"; shift 2 ;;
    --terms-file) [[ "$#" -ge 2 ]] || usage; TERMS_FILE="$2"; TERMS_EXPLICIT=1; shift 2 ;;
    --forbid-dir)
      [[ "$#" -ge 2 && "$2" =~ ^[A-Za-z0-9._-]{1,64}$ && "$2" != . && "$2" != .. ]] || {
        echo 'private-data check: --forbid-dir needs a plain directory name' >&2; exit 2; }
      FORBIDDEN_DIRS+=("$2"); shift 2 ;;
    --allow) [[ "$#" -ge 2 && -n "$2" ]] || usage; ALLOWED+=("$2"); shift 2 ;;
    *) usage ;;
  esac
done

if [[ -z "$ROOT_DIR" ]]; then
  ROOT_DIR="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo 'private-data check: not inside a git repository; pass --root' >&2; exit 2; }
fi
ROOT_DIR="$(cd "$ROOT_DIR" && pwd)"
if [[ -n "$MESSAGE_FILE" ]]; then
  [[ "$MESSAGE_FILE" = /* ]] || MESSAGE_FILE="$PWD/$MESSAGE_FILE"
fi
[[ -n "$TERMS_FILE" ]] || TERMS_FILE="$ROOT_DIR/.private-terms"
[[ "$TERMS_FILE" = /* ]] || TERMS_FILE="$PWD/$TERMS_FILE"
cd "$ROOT_DIR"

# Scratch space for the denylist, file lists, staged blobs and search results; removed on exit.
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

TERMS_PATTERN=""
if [[ -e "$TERMS_FILE" || -L "$TERMS_FILE" ]]; then
  # A denylist that exists but cannot be read (a directory, a dangling link, no permission)
  # stops the check instead of being skipped.
  if [[ ! -f "$TERMS_FILE" || ! -r "$TERMS_FILE" ]]; then
    echo 'private-data check: cannot read the private-terms file' >&2
    exit 2
  fi
  # Carriage returns (Windows line endings) would make every pattern require one.
  tr -d '\r' < "$TERMS_FILE" > "$scratch/terms" || { echo 'private-data check: cannot read the private-terms file' >&2; exit 2; }
  terms_status=0
  grep -vE '^[[:space:]]*(#|$)' -- "$scratch/terms" > "$scratch/patterns" || terms_status=$?
  if [[ "$terms_status" -gt 1 ]]; then
    echo 'private-data check: cannot read the private-terms file' >&2
    exit 2
  fi
  # Every line must be a valid pattern on its own (two broken lines can join into a valid one),
  # and so must the joined pattern: grep reports a broken pattern as "no match" everywhere.
  while IFS= read -r pattern; do
    if grep -qiE -- "$pattern" </dev/null 2>/dev/null; then :
    elif [[ "$?" -gt 1 ]]; then
      echo 'private-data check: invalid regular expression in the private-terms file' >&2
      exit 2
    fi
  done < "$scratch/patterns"
  TERMS_PATTERN="$(paste -sd '|' "$scratch/patterns")"
  if [[ -n "$TERMS_PATTERN" ]]; then
    if grep -qiE -- "$TERMS_PATTERN" </dev/null 2>/dev/null; then :
    elif [[ "$?" -gt 1 ]]; then
      echo 'private-data check: invalid regular expression in the private-terms file' >&2
      exit 2
    fi
  fi
elif [[ "$TERMS_EXPLICIT" -eq 1 ]]; then
  echo 'private-data check: the private-terms file does not exist' >&2
  exit 2
fi
for pattern in "${ALLOWED[@]}"; do
  if grep -qE -- "$pattern" </dev/null; then :
  elif [[ "$?" -gt 1 ]]; then
    echo 'private-data check: invalid --allow regular expression' >&2
    exit 2
  fi
done

dirs=""
for name in "${FORBIDDEN_DIRS[@]}"; do dirs+="${dirs:+|}${name//./\\.}"; done
FORBIDDEN_PATHS='(^|/)\.env($|\.)|(^|/)\.npmrc$|\.(pem|key|crt|p12|pfx|db|sqlite|sqlite3|bundle)(-(wal|shm|journal))?$|(^|/)('"$dirs"')/|(^|/)[^/]+\.local\.md$|(^|/)\.private-terms$|(^|/)\.vscode/mcp\.json$'

failures=0
fail() {
  printf 'private-data check: %s\n' "$1" >&2
  failures=$((failures + 1))
}
# A path that itself contains a private term is never printed.
shown() {
  local status=0
  if [[ -z "$TERMS_PATTERN" ]]; then printf '%s' "$1"; return; fi
  grep -qiE -- "$TERMS_PATTERN" <<< "$1" 2>/dev/null || status=$?
  if [[ "$status" -eq 1 ]]; then printf '%s' "$1"; else printf '(path redacted)'; fi
}
allowed() {
  local pattern
  for pattern in "${ALLOWED[@]}"; do [[ "$1" =~ $pattern ]] && return 0; done
  return 1
}

# Prints the numbers of the lines in file $1 that contain a private term. grep reads the whole
# file into a file of its own (no -q early exit and no pipe, where under pipefail an early exit
# can surface as SIGPIPE, exit 141, and pass as "no match"), and any grep error stops the check
# with a generic message: grep's own message would name the file, which may hold a term.
term_lines() {
  local status=0
  grep -naiE -- "$TERMS_PATTERN" "$1" > "$scratch/hits" 2>/dev/null || status=$?
  case "$status" in
    0) cut -d: -f1 -- "$scratch/hits" ;;
    1) ;;
    *) echo 'private-data check: unreadable tracked file (its name is not shown)' >&2; exit 2 ;;
  esac
}

if [[ "$MODE" == "message" ]]; then
  [[ -f "$MESSAGE_FILE" ]] || { echo 'private-data check: the commit message file does not exist' >&2; exit 2; }
  if [[ -n "$TERMS_PATTERN" ]]; then
    if [[ ! -f "$MESSAGE_FILE" || ! -r "$MESSAGE_FILE" ]]; then
      echo 'private-data check: could not read the commit message file' >&2
      exit 2
    fi
    message_lines="$(term_lines "$MESSAGE_FILE")"
    if [[ -n "$message_lines" ]]; then
      fail "commit message contains a private term"
    fi
  fi
  [[ "$failures" -eq 0 ]] || exit 1
  exit 0
fi

if [[ "$MODE" == "staged" ]]; then
  git diff --cached --name-only --diff-filter=ACMR -z > "$scratch/files" || { echo 'private-data check: could not list staged files' >&2; exit 2; }
else
  git ls-files -z > "$scratch/files" || { echo 'private-data check: could not list tracked files' >&2; exit 2; }
fi
mapfile -d '' -t files < "$scratch/files"

for file in "${files[@]}"; do
  [[ -n "$file" ]] || continue
  if [[ "$file" =~ $FORBIDDEN_PATHS ]] && ! allowed "$file"; then
    fail "forbidden file: $(shown "$file")"
  fi
done

if [[ -n "$TERMS_PATTERN" && "${#files[@]}" -gt 0 ]]; then
  index_file="$scratch/index"
  for file in "${files[@]}"; do
    [[ -n "$file" ]] || continue
    if [[ "$MODE" == "staged" ]]; then
      git show ":$file" > "$index_file" 2>/dev/null || { echo 'private-data check: unreadable staged file (its name is not shown)' >&2; exit 2; }
      content_file="$index_file"
    else
      [[ -f "$file" ]] || continue
      content_file="$file"
    fi
    display="$(shown "$file")"
    # A plain assignment, so a search error (exit 2 from term_lines) stops the check.
    content_lines="$(term_lines "$content_file")"
    while IFS= read -r line; do
      [[ -n "$line" ]] || continue
      fail "private term in $display:$line [redacted]"
    done <<< "$content_lines"
    if [[ "$display" != "$file" ]]; then
      fail "private term in a file name: $display"
    fi
  done
fi

if [[ "$failures" -gt 0 ]]; then
  echo "private-data check failed with $failures finding(s). Remove the data, or genericize it (example.com hosts, env vars)." >&2
  exit 1
fi
echo "Private data check passed."
