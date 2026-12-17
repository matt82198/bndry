#!/usr/bin/env python3
"""Thin fail-closed runner for vendored secret_scan.py (@bndry.dev/secret-scanner).

Imports ../vendor/secret_scan.py byte-for-byte without modifying it, clears any
upstream repo-specific redaction exemptions, loads optional consumer config
(.bndry-secret-scanner.json), and enforces strict scanned-file counts and
pre-push zero-file fail-closed checks.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

ALLOWED_CONFIG_KEYS = frozenset({"maxScanBytes", "redactionSourceFiles", "ignorePaths"})
CONFIG_FILENAME = ".bndry-secret-scanner.json"


def _load_vendored_scanner():
    vendor_path = Path(__file__).resolve().parent.parent / "vendor" / "secret_scan.py"
    if not vendor_path.is_file():
        print(f"FATAL: vendored scanner missing at {vendor_path}", file=sys.stderr)
        sys.exit(2)
    spec = importlib.util.spec_from_file_location("_bndry_vendored_secret_scan", str(vendor_path))
    if spec is None or spec.loader is None:
        print(f"FATAL: could not load vendored scanner from {vendor_path}", file=sys.stderr)
        sys.exit(2)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _normalize_rel_path(raw: str, field: str, *, forbid_env: bool = False) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(f"{field} entries must be non-empty strings")
    cleaned = raw.strip().replace("\\", "/")
    if cleaned.startswith("/") or (len(cleaned) >= 2 and cleaned[1] == ":"):
        raise ValueError(f"{field} entry must be repo-relative, not absolute: {raw!r}")
    parts = [p for p in cleaned.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        raise ValueError(f"{field} entry must not traverse parent directories: {raw!r}")
    norm = "/".join(parts)
    if forbid_env:
        base = parts[-1].lower()
        if base == ".env" or base.startswith(".env.") or base.endswith(".env"):
            raise ValueError(f"{field} may not ignore env files: {raw!r}")
    return norm


def _load_consumer_config(repo_path: str, explicit_config: str | None) -> dict:
    cfg_path = Path(explicit_config) if explicit_config else (Path(repo_path) / CONFIG_FILENAME)
    if explicit_config and not cfg_path.is_file():
        raise ValueError(f"Config file not found: {cfg_path}")
    if not cfg_path.is_file():
        return {"maxScanBytes": None, "redactionSourceFiles": set(), "ignorePaths": set()}

    try:
        raw_text = cfg_path.read_text(encoding="utf-8")
        data = json.loads(raw_text)
    except Exception as exc:
        raise ValueError(f"Invalid JSON in {cfg_path}: {exc}") from exc

    if not isinstance(data, dict):
        raise ValueError(f"Config in {cfg_path} must be a JSON object")

    unknown = sorted(set(data.keys()) - ALLOWED_CONFIG_KEYS)
    if unknown:
        raise ValueError(f"Unknown config key(s) in {cfg_path}: {', '.join(unknown)}")

    max_bytes = None
    if "maxScanBytes" in data:
        val = data["maxScanBytes"]
        if isinstance(val, bool) or not isinstance(val, int) or val < 1:
            raise ValueError("maxScanBytes must be a positive integer")
        max_bytes = val

    redaction_files: set[str] = set()
    if "redactionSourceFiles" in data:
        arr = data["redactionSourceFiles"]
        if not isinstance(arr, list):
            raise ValueError("redactionSourceFiles must be an array of repo-relative paths")
        for item in arr:
            redaction_files.add(_normalize_rel_path(item, "redactionSourceFiles"))

    ignore_paths: set[str] = set()
    if "ignorePaths" in data:
        arr = data["ignorePaths"]
        if not isinstance(arr, list):
            raise ValueError("ignorePaths must be an array of repo-relative paths")
        for item in arr:
            ignore_paths.add(_normalize_rel_path(item, "ignorePaths", forbid_env=True))

    return {
        "maxScanBytes": max_bytes,
        "redactionSourceFiles": redaction_files,
        "ignorePaths": ignore_paths,
    }


def _norm_path_for_ignore(relpath: str, repo_root: Path) -> str:
    p = Path(relpath)
    if p.is_absolute():
        try:
            rel = p.resolve().relative_to(repo_root.resolve())
            return rel.as_posix()
        except Exception:
            return p.as_posix()
    s = str(relpath).replace("\\", "/")
    while s.startswith("./"):
        s = s[2:]
    return s


def _count_range_commits(mod, repo_path: str, commit_range: str) -> int:
    if "..." in commit_range:
        left, right = commit_range.split("...", 1)
        base = mod._run_git_text(repo_path, ["merge-base", left or "HEAD", right or "HEAD"], 30).strip()
        rev_args = [right or "HEAD", "--not", base]
    elif ".." in commit_range:
        left, right = commit_range.split("..", 1)
        rev_args = [commit_range]
        if left:
            left_type = mod._run_git_text(repo_path, ["cat-file", "-t", left], 30).strip()
            if left_type == "tree":
                rev_args = [right or "HEAD"]
    else:
        rev_args = [commit_range]

    out = mod._run_git_text(repo_path, ["rev-list", "--count", *rev_args], 60).strip()
    return int(out)


def _record_findings(
    all_findings: list,
    fatal_findings: list,
    label: str,
    findings: list,
    counts: dict,
) -> None:
    for line_num, rule, match_str, is_fatal in findings:
        all_findings.append((label, line_num, rule, match_str, is_fatal))
        if is_fatal:
            fatal_findings.append((label, line_num, rule, match_str))
        elif rule == "connection_string":
            counts["allowed_redaction"] += 1
        else:
            counts["allowed_doc"] += 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fail-closed secret scanner runner")
    parser.add_argument("--staged", action="store_true", help="Scan staged git index blobs")
    parser.add_argument("--range", metavar="COMMIT_RANGE", help="Scan committed blobs in range")
    parser.add_argument("--history", action="store_true", help="Scan git history")
    parser.add_argument("--from-stdin", action="store_true", help="Scan file paths from stdin")
    parser.add_argument("--repo", default=os.getcwd(), help="Git repository path")
    parser.add_argument("--config", default=None, help="Optional consumer config JSON path")
    parser.add_argument(
        "--require-files-when-commits",
        action="store_true",
        help="--range only: fail closed when commits exist in range but 0 files were scanned",
    )
    parser.add_argument(
        "--allow-empty",
        action="store_true",
        help="--staged only: allow empty index (never used by git/PreToolUse hooks)",
    )
    parser.add_argument("paths", nargs="*", help="Direct file or directory paths to scan")
    args = parser.parse_args(argv)

    mode_count = sum([args.staged, bool(args.range), args.history, args.from_stdin, bool(args.paths)])
    if mode_count != 1:
        print(
            "ERROR: Use exactly one of --staged, --range, --history, --from-stdin, or path arguments",
            file=sys.stderr,
        )
        return 2

    mod = _load_vendored_scanner()

    # Strip upstream repository-specific exemption list unconditionally.
    mod.REDACTION_SOURCE_FILES = set()

    try:
        cfg = _load_consumer_config(args.repo, args.config)
    except ValueError as exc:
        print(f"FATAL: invalid scanner config: {exc}", file=sys.stderr)
        return 2

    if cfg["maxScanBytes"] is not None:
        mod.MAX_SCAN_BYTES = cfg["maxScanBytes"]
    if cfg["redactionSourceFiles"]:
        mod.REDACTION_SOURCE_FILES = set(cfg["redactionSourceFiles"])
    ignore_paths: set[str] = cfg["ignorePaths"]
    repo_root = Path(args.repo)

    all_findings: list = []
    fatal_findings: list = []
    counts = {"allowed_doc": 0, "allowed_redaction": 0}
    file_count = 0

    if args.staged:
        try:
            relpaths = mod.get_staged_files(args.repo)
        except mod.GitScanError as exc:
            print(f"FATAL: could not determine staged files: {exc}", file=sys.stderr)
            return 1

        relpaths = [r for r in relpaths if _norm_path_for_ignore(r, repo_root) not in ignore_paths]
        file_count = len(relpaths)
        if file_count == 0 and not args.allow_empty:
            print("EMPTY-INDEX: --staged found 0 staged files; nothing was inspected.", file=sys.stderr)
            print("Failing CLOSED: stage files before committing or scan commits with --range.", file=sys.stderr)
            return 1

        for relpath in relpaths:
            try:
                content = mod.get_git_blob(args.repo, f":{relpath}")
            except mod.GitScanError as exc:
                print(f"FATAL: could not read staged blob for {relpath}: {exc}", file=sys.stderr)
                return 1
            label = str(repo_root / relpath)
            try:
                findings = mod.scan_blob(label, content)
            except mod.ScanError as exc:
                print(f"FATAL: cannot scan staged blob {relpath}: {exc}", file=sys.stderr)
                return 1
            _record_findings(all_findings, fatal_findings, label, findings, counts)

    elif args.range:
        try:
            commit_count = _count_range_commits(mod, args.repo, args.range)
            blobs = mod.get_range_blobs(args.repo, args.range)
        except (mod.GitScanError, ValueError) as exc:
            print(f"FATAL: could not resolve commit range {args.range!r}: {exc}", file=sys.stderr)
            return 1

        blobs = [
            (blob_id, relpath)
            for blob_id, relpath in blobs
            if _norm_path_for_ignore(relpath, repo_root) not in ignore_paths
        ]
        file_count = len(blobs)
        if args.require_files_when_commits and commit_count > 0 and file_count == 0:
            print(
                f"FAIL-CLOSED: pre-push range {args.range} has {commit_count} commit(s) "
                "but 0 files scanned; refusing to report CLEAN.",
                file=sys.stderr,
            )
            return 1

        for blob_id, relpath in blobs:
            try:
                content = mod.get_blob_by_id(args.repo, blob_id)
            except mod.GitScanError as exc:
                print(f"FATAL: could not read blob {blob_id} ({relpath}): {exc}", file=sys.stderr)
                return 1
            label = str(repo_root / relpath)
            try:
                findings = mod.scan_blob(label, content)
            except mod.ScanError as exc:
                print(f"FATAL: cannot scan blob {blob_id} ({relpath}): {exc}", file=sys.stderr)
                return 1
            _record_findings(all_findings, fatal_findings, label, findings, counts)

    elif args.history:
        try:
            history_files = mod.get_history_files(args.repo)
        except mod.GitScanError as exc:
            print(f"FATAL: could not scan git history: {exc}", file=sys.stderr)
            return 2
        history_files = [
            (fp, content)
            for fp, content in history_files
            if _norm_path_for_ignore(fp, repo_root) not in ignore_paths
        ]
        file_count = len({f for f, _ in history_files})
        for filepath, content in history_files:
            findings = mod.scan_content(content, scan_path=filepath)
            _record_findings(all_findings, fatal_findings, filepath, findings, counts)

    elif args.from_stdin:
        raw_paths = [line.rstrip("\r\n") for line in sys.stdin if line.rstrip("\r\n")]
        files = mod.scan_paths(raw_paths)
        files = [fp for fp in files if _norm_path_for_ignore(str(fp), repo_root) not in ignore_paths]
        file_count = len(files)
        mod._fail_if_nothing_scanned(mod._count_scannable(files), len(raw_paths))
        for filepath in files:
            try:
                findings = mod.scan_file(filepath)
            except mod.ScanError as exc:
                print(f"FATAL: cannot scan file {filepath}: {exc}", file=sys.stderr)
                return 2
            _record_findings(all_findings, fatal_findings, str(filepath), findings, counts)

    else:
        for p_str in args.paths:
            if not Path(p_str).exists():
                print(f"FATAL: scan target does not exist: {p_str}", file=sys.stderr)
                return 2
        files = mod.scan_paths(args.paths)
        walked_count = len(files)
        files = [fp for fp in files if _norm_path_for_ignore(str(fp), repo_root) not in ignore_paths]
        file_count = len(files)
        mod._fail_if_nothing_scanned(mod._count_scannable(files), walked_count)
        for filepath in files:
            try:
                findings = mod.scan_file(filepath)
            except mod.ScanError as exc:
                print(f"FATAL: cannot scan file {filepath}: {exc}", file=sys.stderr)
                return 2
            _record_findings(all_findings, fatal_findings, str(filepath), findings, counts)

    for filepath, line_num, rule, match_str, is_fatal in all_findings:
        masked = mod.mask_secret(match_str)
        if is_fatal:
            print(f"HIGH {filepath}:{line_num} {rule} ({masked})")
        elif rule == "connection_string":
            print(f"ALLOWED-REDACTION-SOURCE {filepath}:{line_num} {rule} ({masked})")
        else:
            print(f"ALLOWED-DOC {filepath}:{line_num} {rule} ({masked})")

    if len(fatal_findings) == 0:
        parts = []
        if counts["allowed_doc"]:
            pragma_files = len({f for f, _, _, _, is_f in all_findings if not is_f})
            parts.append(f"{counts['allowed_doc']} allowed-doc findings in {pragma_files} pragma files")
        if counts["allowed_redaction"]:
            parts.append(f"{counts['allowed_redaction']} allowed-redaction-source findings")
        suffix = f" ({'; '.join(parts)})" if parts else ""
        if args.history:
            print(f"CLEAN: {file_count} files scanned in git history{suffix}")
        else:
            print(f"CLEAN: {file_count} files scanned{suffix}")
        return 0

    print(f"FOUND: {len(fatal_findings)} secret(s) across {file_count} files scanned")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
