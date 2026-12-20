#!/usr/bin/env python3
"""Run the configured test command(s) and emit a signed receipt bound to HEAD^{tree}.

Only writes a receipt when every configured test command exits 0. Runs inside a
detached throwaway worktree at HEAD so uncommitted changes never contaminate the
proof and the caller tree is verified untouched. Offline only; zero network calls.
"""

import argparse
import datetime
import hashlib
import json
import math
import os
import platform
import re
import shlex
import shutil
import signal
import stat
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

DEFAULT_PART_TIMEOUT_S = 600

_TEST_COUNT_RES = (
    re.compile(r"^Ran (\d+) tests?\b", re.MULTILINE),
    re.compile(r"\b(\d+) passed\b"),
    re.compile(r"^(?:#|\u2139)\s*pass (\d+)\b", re.MULTILINE),
    re.compile(r"\b(\d+) pass,\s*\d+ fail\b"),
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


def _snapshot_worktree_path(root: Path, rel_path: str):
    full = root / rel_path
    try:
        st = os.lstat(full)
    except FileNotFoundError:
        return ("missing",)
    except OSError as exc:
        raise ReceiptError("cannot stat caller path %s: %s" % (rel_path, exc))
    if stat.S_ISLNK(st.st_mode):
        try:
            return ("symlink", os.readlink(full))
        except OSError as exc:
            raise ReceiptError("cannot readlink caller path %s: %s" % (rel_path, exc))
    if stat.S_ISREG(st.st_mode):
        h = hashlib.sha256()
        try:
            with open(full, "rb") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    h.update(chunk)
        except OSError as exc:
            raise ReceiptError("cannot hash caller path %s: %s" % (rel_path, exc))
        return ("file", bool(st.st_mode & 0o111), int(st.st_size), h.hexdigest())
    if stat.S_ISDIR(st.st_mode):
        return ("dir",)
    return ("other", int(st.st_mode))


def _capture_caller_state(repo: Path):
    toplevel = Path(_git(repo, "rev-parse", "--show-toplevel")).resolve()
    head = _git(toplevel, "rev-parse", "--verify", "HEAD^{commit}")
    idx_res = subprocess.run(
        ["git", "--no-optional-locks", "-C", str(toplevel), "ls-files", "--stage", "-z"],
        env=rc.scrub_git_env(),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    if idx_res.returncode != 0:
        raise ReceiptError("git ls-files --stage failed: %s" % (idx_res.stderr or "").strip())
    st_res = subprocess.run(
        [
            "git",
            "--no-optional-locks",
            "-C",
            str(toplevel),
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--no-renames",
        ],
        env=rc.scrub_git_env(),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    if st_res.returncode != 0:
        raise ReceiptError("git status --porcelain failed: %s" % (st_res.stderr or "").strip())
    raw_status = st_res.stdout or ""
    worktree_digests = {}
    for entry in raw_status.split("\0"):
        if not entry:
            continue
        if len(entry) < 4 or entry[2] != " ":
            raise ReceiptError("unexpected git status entry: %r" % (entry,))
        rel_path = entry[3:]
        worktree_digests[rel_path] = _snapshot_worktree_path(toplevel, rel_path)
    return {
        "toplevel": str(toplevel),
        "head": head,
        "index": idx_res.stdout or "",
        "porcelain": raw_status,
        "worktree_digests": worktree_digests,
    }


def _verify_caller_untouched(repo: Path, before: dict):
    after = _capture_caller_state(repo)
    if before["head"] != after["head"]:
        raise ReceiptError("test command mutated caller repo (HEAD changed)")
    if before["index"] != after["index"]:
        raise ReceiptError("test command mutated caller repo (index changed)")
    if before["porcelain"] != after["porcelain"] or before["worktree_digests"] != after["worktree_digests"]:
        raise ReceiptError("test command mutated caller repo (working tree changed)")


def _remove_throwaway_worktree(repo: Path, wt: Path):
    try:
        res = subprocess.run(
            ["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)],
            env=rc.scrub_git_env(),
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
        if res.returncode != 0:
            print(
                "WARNING: git worktree remove failed for %s: %s" % (wt, (res.stderr or "").strip()),
                file=sys.stderr,
            )
        subprocess.run(
            ["git", "-C", str(repo), "worktree", "prune"],
            env=rc.scrub_git_env(),
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        print("WARNING: throwaway worktree cleanup failed (%s): %s" % (wt, exc), file=sys.stderr)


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


def load_parts(repo: Path, part_name: str, cmd_str, trailing_argv, config_path, ref: str = "HEAD"):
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
            return rc.parse_config_parts(data, str(cfg_file), part_name)
    else:
        data = rc.read_committed_config(repo, ref)
        if data is not None:
            return rc.parse_config_parts(data, "%s:%s" % (ref, rc.DEFAULT_CONFIG_REL), part_name)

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


def _kill_process_tree(proc: subprocess.Popen):
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
            )
        except (OSError, subprocess.SubprocessError):
            pass
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.SubprocessError:
        pass


def _run_part_command(exec_argv, cwd: Path, run_env: dict, log_dir: Path, idx: int, timeout_s: float, name: str, raw_cmd: str):
    out_path = log_dir / ("part-%d.stdout" % idx)
    err_path = log_dir / ("part-%d.stderr" % idx)
    popen_kwargs = {
        "cwd": str(cwd),
        "env": run_env,
        "stdin": subprocess.DEVNULL,
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    else:
        popen_kwargs["start_new_session"] = True

    with open(out_path, "wb") as out_fh, open(err_path, "wb") as err_fh:
        popen_kwargs["stdout"] = out_fh
        popen_kwargs["stderr"] = err_fh
        try:
            proc = subprocess.Popen(exec_argv, **popen_kwargs)
        except OSError as exc:
            raise ReceiptError("failed to execute part %s (%r): %s" % (name, raw_cmd, exc))
        try:
            returncode = proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            _kill_process_tree(proc)
            raise ReceiptError("part %s timed out after %ss" % (name, timeout_s))

    stdout = out_path.read_bytes().decode("utf-8", errors="replace") if out_path.is_file() else ""
    stderr = err_path.read_bytes().decode("utf-8", errors="replace") if err_path.is_file() else ""
    return int(returncode), stdout, stderr


def run_parts(repo: Path, specs, environ, head_sha=None, timeout_s: float = DEFAULT_PART_TIMEOUT_S, before_state=None):
    """Run every (name, argv) in a detached throwaway worktree pinned to head_sha.

    Returns (part_results, failures_text). Verifies caller tree is untouched.
    """
    if (
        timeout_s is None
        or isinstance(timeout_s, bool)
        or not isinstance(timeout_s, (int, float))
        or not math.isfinite(timeout_s)
        or timeout_s <= 0
    ):
        raise ReceiptError("--timeout must be a finite number > 0")

    before = _capture_caller_state(repo) if before_state is None else before_state
    if head_sha is not None:
        if before["head"] != head_sha:
            raise ReceiptError("caller repo HEAD moved before test run (%s != %s)" % (head_sha[:12], before["head"][:12]))
        target_head = head_sha
    else:
        target_head = before["head"]

    repo_root = Path(before["toplevel"])
    tmp_root = Path(tempfile.mkdtemp(prefix="receipt-gate-wt-"))
    wt = tmp_root / "wt"
    res = subprocess.run(
        ["git", "-C", str(repo_root), "worktree", "add", "--detach", "-q", str(wt), target_head],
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
        for idx, (name, argv) in enumerate(specs):
            t0 = time.monotonic()
            part_tmp = tmp_root / ("part-tmp-%d" % idx)
            part_tmp.mkdir(parents=True, exist_ok=True)
            run_env = dict(child_env)
            run_env["TMPDIR"] = str(part_tmp)
            exec_argv = _resolve_exec_argv(argv, run_env.get("PATH") or run_env.get("Path"), cwd=wt)
            try:
                returncode, stdout, stderr = _run_part_command(
                    exec_argv,
                    wt,
                    run_env,
                    tmp_root,
                    idx,
                    timeout_s,
                    name,
                    argv[0],
                )
            finally:
                shutil.rmtree(part_tmp, ignore_errors=True)
            dur = round(time.monotonic() - t0, 3)
            combined = stdout + "\n" + stderr
            results.append(
                {
                    "name": name,
                    "command_sha256": rc.command_digest(rc.canonical_command(argv)),
                    "exit_code": returncode,
                    "test_count": parse_test_count(combined),
                    "duration_s": dur,
                }
            )
            if returncode != 0:
                tail = "\n".join(combined.splitlines()[-20:])
                failures.append((name, returncode, tail))
    finally:
        _remove_throwaway_worktree(repo_root, wt)
        shutil.rmtree(tmp_root, ignore_errors=True)

    _verify_caller_untouched(repo_root, before)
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
        except OSError as exc:
            print("WARNING: could not remove temp receipt file %s: %s" % (tmp_path, exc), file=sys.stderr)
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
    p.add_argument("--timeout", type=float, default=DEFAULT_PART_TIMEOUT_S, help="per-part timeout in seconds (default: %d)" % DEFAULT_PART_TIMEOUT_S)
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

        # Capture caller state once up front so head_sha, tree_hash, committed config,
        # throwaway worktree checkout, and caller-untouched verification all pin the exact same commit.
        before = _capture_caller_state(repo)
        repo_root = Path(before["toplevel"])
        head_sha = before["head"]
        specs = load_parts(repo_root, args.part, args.cmd, args.trailing, args.config, ref=head_sha)
        tree_hash = _git(repo_root, "rev-parse", "--verify", head_sha + "^{tree}")
        base_sha = _git(repo_root, "merge-base", head_sha, args.base_ref)

        parts, failures = run_parts(
            repo_root,
            specs,
            environ,
            head_sha=head_sha,
            timeout_s=args.timeout,
            before_state=before,
        )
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
