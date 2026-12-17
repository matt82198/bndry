#!/usr/bin/env python3
"""Run the configured test command(s) and emit a signed receipt bound to HEAD^{tree}.

Only writes a receipt when every configured test command exits 0. Runs inside a
detached throwaway worktree at HEAD so uncommitted changes never contaminate the
proof and the caller tree is verified untouched. Offline only; zero network calls.
"""

import argparse
import datetime
import json
import os
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

_PY_DIR = Path(__file__).resolve().parent
if str(_PY_DIR) not in sys.path:
    sys.path.insert(0, str(_PY_DIR))

import receipt_common as rc  # noqa: E402

ReceiptError = rc.ReceiptError

_TEST_COUNT_RES = (
    re.compile(r"^Ran (\d+) tests?\b", re.MULTILINE),
    re.compile(r"\b(\d+) passed\b"),
    re.compile(r"^# pass (\d+)\b", re.MULTILINE),
)

SCRUBBED_ENV_VARS = rc.GIT_ENV_VARS + (rc.KEY_ENV, rc.HMAC_ENV)


def _git(repo: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(repo)] + list(args),
        env=rc.scrub_git_env(),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    if res.returncode != 0:
        raise ReceiptError("git %s failed: %s" % (" ".join(args), (res.stderr or "").strip()))
    return res.stdout.strip()


def parse_test_count(text: str):
    for rx in _TEST_COUNT_RES:
        m = rx.search(text or "")
        if m:
            return int(m.group(1))
    return None


def scrub_child_env(environ):
    """Return (child_env, removed_names) with git hook vars and signing secrets stripped."""
    scrub_upper = {v.upper() for v in SCRUBBED_ENV_VARS}
    env = {}
    removed = []
    for k, v in environ.items():
        if k.upper() in scrub_upper:
            removed.append(k)
        else:
            env[k] = v
    return env, sorted(removed)


def _capture_caller_state(repo: Path):
    return {
        "head": _git(repo, "rev-parse", "HEAD"),
        "tree": _git(repo, "write-tree"),
        "porcelain": subprocess.run(
            ["git", "-C", str(repo), "status", "--porcelain"],
            env=rc.scrub_git_env(),
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        ).stdout,
    }


def _verify_caller_untouched(repo: Path, before: dict):
    after = _capture_caller_state(repo)
    if before["head"] != after["head"]:
        raise ReceiptError("test command mutated caller repo (HEAD changed)")
    if before["tree"] != after["tree"]:
        raise ReceiptError("test command mutated caller repo (index changed)")
    if before["porcelain"] != after["porcelain"]:
        raise ReceiptError("test command mutated caller repo (working tree changed)")


def _remove_throwaway_worktree(repo: Path, wt: Path):
    try:
        subprocess.run(
            ["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)],
            env=rc.scrub_git_env(),
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
        subprocess.run(
            ["git", "-C", str(repo), "worktree", "prune"],
            env=rc.scrub_git_env(),
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
    except Exception:
        pass


def _unquote_windows_token(tok: str) -> str:
    if len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in ('"', "'"):
        inner = tok[1:-1]
        return inner.replace('\\"', '"') if tok[0] == '"' else inner
    if "=" in tok:
        prefix, val = tok.split("=", 1)
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            inner = val[1:-1]
            return prefix + "=" + (inner.replace('\\"', '"') if val[0] == '"' else inner)
    return tok


def _split_cmd(cmd_str: str) -> list[str]:
    try:
        if os.name != "nt":
            return shlex.split(cmd_str, posix=True)
        tokens = shlex.split(cmd_str, posix=False)
    except ValueError as exc:
        raise ReceiptError("invalid --cmd syntax: %s" % exc)
    return [_unquote_windows_token(tok) for tok in tokens]


def _parse_config_data(data, label: str, part_name: str):
    if not isinstance(data, dict):
        raise ReceiptError("config %s must be a JSON object" % label)
    if "parts" in data:
        parts_obj = data["parts"]
        if not isinstance(parts_obj, dict) or not parts_obj:
            raise ReceiptError("config.parts must be a non-empty object")
        out = []
        for name, argv in parts_obj.items():
            if not isinstance(name, str) or not name.strip():
                raise ReceiptError("config.parts keys must be non-empty strings")
            if not isinstance(argv, list) or not argv or not all(isinstance(x, str) and x for x in argv):
                raise ReceiptError("config.parts[%r] must be a non-empty list of strings" % (name,))
            out.append((name.strip(), list(argv)))
        return out
    if "testCommand" in data:
        argv = data["testCommand"]
        if not isinstance(argv, list) or not argv or not all(isinstance(x, str) and x for x in argv):
            raise ReceiptError("config.testCommand must be a non-empty list of strings")
        return [(part_name, list(argv))]
    raise ReceiptError("config %s must define 'testCommand' or 'parts'" % label)


def _read_head_config(repo: Path):
    """Read committed HEAD:.receipt-gate.json strictly from git, or return None if absent."""
    listing = _git(repo, "ls-tree", "HEAD", "--", ".receipt-gate.json")
    if not listing:
        return None
    line = listing.splitlines()[0]
    meta, _, _path = line.partition("\t")
    fields = meta.split()
    if len(fields) != 3:
        raise ReceiptError("unexpected git ls-tree output for HEAD:.receipt-gate.json: %r" % (line,))
    mode, obj_type, _oid = fields
    if obj_type != "blob" or mode not in ("100644", "100755"):
        raise ReceiptError(
            "HEAD:.receipt-gate.json must be a regular committed file (got mode=%s type=%s)" % (mode, obj_type)
        )
    raw = _git(repo, "show", "HEAD:.receipt-gate.json")
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise ReceiptError("cannot read config HEAD:.receipt-gate.json: %s" % exc)


def load_parts(repo: Path, part_name: str, cmd_str, trailing_argv, config_path):
    """Resolve configured test command(s) as list[(name, argv)]. Fails closed if none."""
    if trailing_argv:
        argv = list(trailing_argv)
        if argv and argv[0] == "--":
            argv = argv[1:]
        if not argv:
            raise ReceiptError("empty command after --")
        return [(part_name, argv)]

    if cmd_str is not None:
        argv = _split_cmd(cmd_str)
        if not argv:
            raise ReceiptError("--cmd must not be empty")
        return [(part_name, argv)]

    if config_path is not None:
        cfg_file = Path(config_path)
        if cfg_file.is_file():
            try:
                data = json.loads(cfg_file.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise ReceiptError("cannot read config %s: %s" % (cfg_file, exc))
            return _parse_config_data(data, str(cfg_file), part_name)
    else:
        data = _read_head_config(repo)
        if data is not None:
            return _parse_config_data(data, "HEAD:.receipt-gate.json", part_name)

    raise ReceiptError(
        "no test command configured: pass -- <argv...>, --cmd <command>, or commit .receipt-gate.json on HEAD"
    )


def choose_scheme(requested: str, key_path, environ) -> str:
    if requested != "auto":
        return requested
    if rc.ed25519_available() and key_path:
        return "ed25519"
    if environ.get(rc.HMAC_ENV):
        return "hmac-sha256"
    raise ReceiptError(
        "no signing key material: pass --key / set %s (Ed25519) or set %s (HMAC-SHA256)"
        % (rc.KEY_ENV, rc.HMAC_ENV)
    )


def _resolve_exec_argv(argv, path_env, cwd=None):
    """Resolve argv[0] via PATHEXT on Windows so .cmd/.bat shims run with shell=False."""
    if os.name == "nt" and argv:
        cmd = argv[0]
        if (os.path.sep in cmd or "/" in cmd) and not os.path.isabs(cmd) and cwd is not None:
            candidate = str(Path(cwd) / cmd)
            resolved = shutil.which(candidate, path=path_env)
        else:
            resolved = shutil.which(cmd, path=path_env)
        if resolved:
            return [resolved] + list(argv[1:])
    return list(argv)


def run_parts(repo: Path, specs, environ):
    """Run every (name, argv) in a detached throwaway worktree at HEAD.

    Returns (part_results, failures_text). Verifies caller tree is untouched.
    """
    before = _capture_caller_state(repo)
    head_sha = before["head"]
    tmp_root = Path(tempfile.mkdtemp(prefix="receipt-gate-wt-"))
    wt = tmp_root / "wt"
    res = subprocess.run(
        ["git", "-C", str(repo), "worktree", "add", "--detach", "-q", str(wt), head_sha],
        env=rc.scrub_git_env(),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    if res.returncode != 0:
        shutil.rmtree(tmp_root, ignore_errors=True)
        raise ReceiptError("failed to create throwaway worktree: %s" % (res.stderr or "").strip())

    results = []
    failures = []
    try:
        child_env, _removed = scrub_child_env(environ)
        for name, argv in specs:
            t0 = time.monotonic()
            with tempfile.TemporaryDirectory(prefix="receipt-part-") as part_tmp:
                run_env = dict(child_env)
                run_env["TMPDIR"] = part_tmp
                exec_argv = _resolve_exec_argv(argv, run_env.get("PATH") or run_env.get("Path"), cwd=wt)
                try:
                    proc = subprocess.run(
                        exec_argv,
                        cwd=str(wt),
                        env=run_env,
                        capture_output=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=600,
                    )
                except OSError as exc:
                    raise ReceiptError("failed to execute part %s (%r): %s" % (name, argv[0], exc))
            dur = round(time.monotonic() - t0, 3)
            combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
            results.append(
                {
                    "name": name,
                    "command_sha256": rc.command_digest(rc.canonical_command(argv)),
                    "exit_code": int(proc.returncode),
                    "test_count": parse_test_count(combined),
                    "duration_s": dur,
                }
            )
            if proc.returncode != 0:
                tail = "\n".join(combined.splitlines()[-20:])
                failures.append((name, int(proc.returncode), tail))
    finally:
        _remove_throwaway_worktree(repo, wt)
        shutil.rmtree(tmp_root, ignore_errors=True)

    _verify_caller_untouched(repo, before)
    return results, failures


def write_atomic_json(out_path: Path, envelope: dict):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".receipt-", suffix=".tmp", dir=str(out_path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(envelope, sort_keys=True, indent=2) + "\n")
        os.replace(tmp_path, out_path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def build_parser():
    p = argparse.ArgumentParser(
        prog="receipt-gate emit",
        description="Run configured test command(s) and write a signed tree-bound receipt only on exit 0.",
    )
    p.add_argument("--repo", default=".", help="git repository path (default: cwd)")
    p.add_argument("--out", required=True, help="output path for the signed receipt JSON")
    p.add_argument("--part", default=rc.DEFAULT_PART_NAME, help="part name for single-command runs (default: test)")
    p.add_argument("--cmd", default=None, help="test command string (split without a shell)")
    p.add_argument("--config", default=None, help="JSON config file (default: committed .receipt-gate.json from HEAD)")
    p.add_argument("--scheme", default="auto", choices=("auto",) + rc.SCHEMES)
    p.add_argument("--key", default=None, help="Ed25519 private key PEM path (default: $%s)" % rc.KEY_ENV)
    p.add_argument("--base-ref", default="origin/main", help="base git ref for merge-base freshness (default: origin/main)")
    p.add_argument("trailing", nargs=argparse.REMAINDER, help="optional command after -- (e.g. -- python -m unittest)")
    return p


def main(argv=None, environ=None) -> int:
    environ = os.environ if environ is None else environ
    args = build_parser().parse_args(argv)
    repo = Path(args.repo).resolve()
    out_path = Path(args.out).resolve()
    try:
        key_path = args.key or environ.get(rc.KEY_ENV)
        secret = environ.get(rc.HMAC_ENV)
        scheme = choose_scheme(args.scheme, key_path, environ)
        if scheme == "ed25519" and not key_path:
            raise ReceiptError("scheme ed25519 requires --key or $%s" % rc.KEY_ENV)
        if scheme == "hmac-sha256" and not secret:
            raise ReceiptError("scheme hmac-sha256 requires $%s" % rc.HMAC_ENV)

        specs = load_parts(repo, args.part, args.cmd, args.trailing, args.config)
        # Validate git refs before running tests so bad config fails fast.
        head_sha = _git(repo, "rev-parse", "--verify", "HEAD^{commit}")
        tree_hash = _git(repo, "rev-parse", "--verify", head_sha + "^{tree}")
        base_sha = _git(repo, "merge-base", head_sha, args.base_ref)

        parts, failures = run_parts(repo, specs, environ)
        if failures:
            for name, code, tail in failures:
                print("FAILED part=%s exit=%d" % (name, code), file=sys.stderr)
                if tail.strip():
                    print(tail, file=sys.stderr)
            print("receipt NOT emitted (tests failed)", file=sys.stderr)
            return 1

        receipt = {
            "schema": 1,
            "schema_version": 1,
            "head_sha": head_sha,
            "base_sha": base_sha,
            "tree_hash": tree_hash,
            "parts": parts,
            "host": {
                "os": platform.system().lower(),
                "python": platform.python_version(),
            },
            "timestamp": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        sig = rc.sign(rc.canonical_json(receipt), scheme, private_key_path=key_path, hmac_secret=secret)
        envelope = {"receipt": receipt, "sig": sig}
        write_atomic_json(out_path, envelope)
        print(
            "receipt EMITTED tree=%s head=%s scheme=%s parts=%d out=%s"
            % (tree_hash[:12], head_sha[:12], scheme, len(parts), out_path)
        )
        return 0
    except ReceiptError as exc:
        print("ERROR: %s" % exc, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
