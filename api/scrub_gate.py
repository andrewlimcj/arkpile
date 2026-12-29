#!/usr/bin/env python3
"""Pre-push scrub gate for the public ArkPile bundle.

Usage: python3 scrub_gate.py [bundle-dir]
Defaults to ~/workspace/github-pages/arkpile.

Blocks the push (exit 1) if any text file in the bundle contains:
  - a literal from the local denylist (personal names, real birthdates,
    account/database IDs). The denylist itself stays local:
    $ARKPILE_SCRUB_DENYLIST or ../.scrub-denylist next to this script's
    parent, or ~/workspace/arkpile-api/.scrub-denylist. It is never
    committed, so the personal literals never enter the repo.
  - generic secret shapes: AWS access keys, private keys, bearer tokens,
    a D1 database UUID in a /d1/database/<uuid>/ path, or a hardcoded
    32-hex Cloudflare account id assignment.

Prints file:line + pattern label only, never the matched value.
Run this before every snapshot push of the bundle.
"""
import os
import re
import sys

GENERIC = [
    ("aws-access-key", re.compile(r"\b(AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("private-key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("bearer-token", re.compile(r"Bearer\s+[A-Za-z0-9._\-]{20,}")),
    ("d1-uuid-path", re.compile(r"/d1/database/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/")),
    ("hardcoded-account-id", re.compile(r'ACCOUNT\s*=\s*"[0-9a-f]{32}"')),
    ("secret-assignment", re.compile(r'(?i)(api[_-]?key|secret|password|token)\s*[:=]\s*"[^"<]{12,}"')),
]
SKIP_DIRS = {".git", "screenshots", "backups", "__pycache__"}
SKIP_SUFFIXES = {".bin", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2"}


def denylist():
    candidates = [
        os.environ.get("ARKPILE_SCRUB_DENYLIST"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), ".scrub-denylist"),
        os.path.expanduser("~/workspace/arkpile-api/.scrub-denylist"),
    ]
    for path in candidates:
        if path and os.path.exists(path):
            with open(path) as f:
                return [line.strip() for line in f if line.strip()]
    print("WARN: no .scrub-denylist found; generic patterns only", file=sys.stderr)
    return []


def main():
    bundle = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(
        "~/workspace/github-pages/arkpile")
    deny = denylist()
    hits = []
    for root, dirs, files in os.walk(bundle):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if os.path.splitext(name)[1].lower() in SKIP_SUFFIXES:
                continue
            path = os.path.join(root, name)
            try:
                text = open(path, encoding="utf-8").read()
            except (OSError, UnicodeDecodeError):
                continue
            rel = os.path.relpath(path, bundle)
            for i, line in enumerate(text.splitlines(), 1):
                for literal in deny:
                    if literal in line:
                        hits.append(f"{rel}:{i} denylist-literal")
                for label, pat in GENERIC:
                    if pat.search(line):
                        hits.append(f"{rel}:{i} {label}")
    if hits:
        print("SCRUB GATE FAILED — do not push:")
        for hit in hits:
            print(" ", hit)
        return 1
    print(f"scrub gate clean: {bundle} (denylist {len(deny)} literals + generic patterns)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
