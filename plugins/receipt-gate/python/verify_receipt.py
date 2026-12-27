#!/usr/bin/env python3
"""Offline verifier for signed tree-bound receipts.

Reads the Ed25519 keyring strictly from git objects on the BASE branch tree
(<base-ref>:<keyring-path>), never from the pull request head or working tree,
so a pull request cannot add its own signer. Binds verification to
`git rev-parse <head>^{tree}` so receipts survive squash merges while rejecting
any tree change. Zero network calls.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

_PY_DIR = Path(__file__).resolve().parent
if str(_PY_DIR) not in sys.path:
    sys.path.insert(0, str(_PY_DIR))

import receipt_common as rc  # noqa: E402

_SHA_RE = re.compile(r"^[0-9a-f]{40}$")


class CannotEvaluate(Exception):
    """Exit-2 class: verifier cannot reach a verdict (fail-closed)."""


def _git(repo: Path, *args: str):
    res = subprocess.run(
        ["git", "-C", str(repo)] + list(args),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
        env=rc.scrub_git_env(),
    )
    return res.returncode, (res.stdout or "").strip(), (res.stderr or "").strip()


def _git_bytes(repo: Path, *args: str):
    res = subprocess.run(
        ["git", "-C", str(repo)] + list(args),
        capture_output=True,
        timeout=60,
        env=rc.scrub_git_env(),
    )
    return res.returncode, res.stdout or b"", (res.stderr or b"").decode("utf-8", errors="replace").strip()


def _git_ok(repo: Path, *args: str) -> str:
    code, out, err = _git(repo, *args)
    if code != 0:
        raise CannotEvaluate("git %s failed: %s" % (" ".join(args), err))
    return out


def load_envelope(path_or_dash: str) -> dict:
    try:
        text = sys.stdin.read() if path_or_dash == "-" else Path(path_or_dash).read_text(encoding="utf-8")
        return json.loads(text)
    except (OSError, ValueError) as exc:
        raise CannotEvaluate("cannot read receipt: %s" % exc)


def _check_shape(envelope):
    if (
        not isinstance(envelope, dict)
        or not isinstance(envelope.get("receipt"), dict)
        or not isinstance(envelope.get("sig"), dict)
    ):
        raise CannotEvaluate("envelope must be {receipt:{...}, sig:{...}}")
    r = envelope["receipt"]
    if type(r.get("schema")) is not int or r.get("schema") != 1:
        raise CannotEvaluate("unsupported receipt schema: %r" % (r.get("schema"),))
    for key in ("head_sha", "base_sha", "tree_hash"):
        if not isinstance(r.get(key), str) or not _SHA_RE.match(r[key]):
            raise CannotEvaluate("receipt.%s is not a 40-hex sha" % key)
    if not isinstance(r.get("parts"), list):
        raise CannotEvaluate("receipt.parts must be a list")


def load_base_keyring_blobs(repo: Path, base_commit: str, keyring_path: str) -> list:
    """Read Ed25519 .pub blobs strictly from git objects at <base_commit>:<keyring_path>."""
    try:
        norm = rc.normalize_tree_relpath(keyring_path, "--keyring-path")
    except rc.ReceiptError as exc:
        raise CannotEvaluate(str(exc))
    code, raw_out, err = _git_bytes(repo, "ls-tree", "--full-tree", "-r", "-z", "--name-only", base_commit, "--", norm)
    if code != 0:
        raise CannotEvaluate("cannot list base keyring at %s:%s: %s" % (base_commit[:12], norm, err))
    try:
        decoded = raw_out.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise CannotEvaluate("non-UTF-8 path in base keyring at %s:%s: %s" % (base_commit[:12], norm, exc))
    entries = [entry for entry in decoded.split("\0") if entry]
    pub_entries = [p for p in entries if p.endswith(".pub") or p == norm]
    if not pub_entries:
        raise CannotEvaluate("unreadable or missing base keyring at %s:%s (0 .pub keys)" % (base_commit[:12], norm))
    blobs = []
    for rel in sorted(pub_entries):
        bcode, raw, berr = _git_bytes(repo, "show", "%s:%s" % (base_commit, rel))
        if bcode != 0 or not raw:
            raise CannotEvaluate("cannot read base keyring blob %s:%s: %s" % (base_commit[:12], rel, berr))
        blobs.append(("%s:%s" % (base_commit[:12], rel), raw))
    return blobs


def _resolve_expected_digests(
    repo: Path,
    base_tip: str,
    base_ref: str,
    head_full: str,
    head: str,
    config_path: str,
    require_config: bool,
    required: list,
):
    try:
        norm_cfg = rc.normalize_tree_relpath(config_path, "--config-path")
        cfg_data = rc.read_committed_config(repo, base_tip, norm_cfg)
        cfg_label = "%s:%s" % (base_ref, norm_cfg)
        if cfg_data is None:
            if require_config:
                raise CannotEvaluate("committed config %s not found on %s (--require-config)" % (norm_cfg, base_ref))
            cfg_data = rc.read_committed_config(repo, head_full, norm_cfg)
            cfg_label = "%s:%s" % (head, norm_cfg)
    except rc.ReceiptError as exc:
        raise CannotEvaluate(str(exc))

    if cfg_data is None:
        if norm_cfg != rc.DEFAULT_CONFIG_REL:
            raise CannotEvaluate("committed config %s not found on %s or %s" % (norm_cfg, base_ref, head))
        return None, cfg_label

    default_part = required[0] if len(required) == 1 else rc.DEFAULT_PART_NAME
    try:
        expected_digests = {
            name: rc.command_digest(rc.canonical_command(argv))
            for name, argv in rc.parse_config_parts(cfg_data, cfg_label, part_name=default_part)
        }
    except rc.ReceiptError as exc:
        raise CannotEvaluate(str(exc))
    return expected_digests, cfg_label


def _check_required_parts(receipt_parts: list, required: list, expected_digests, cfg_label: str, allow_uncounted: bool) -> list:
    reasons = []
    by_name = {}
    for p in receipt_parts:
        if isinstance(p, dict) and isinstance(p.get("name"), str):
            by_name[p["name"]] = p
    for name in required:
        p = by_name.get(name)
        if p is None:
            reasons.append("required part missing: %s" % name)
            continue
        ec = p.get("exit_code")
        if type(ec) is not int or ec != 0:
            reasons.append("required part %s exit_code=%r" % (name, ec))
        tc = p.get("test_count")
        if tc is None:
            if not allow_uncounted:
                reasons.append(
                    "required part %s reported no test_count (pass --allow-uncounted for non-standard runners)" % name
                )
        elif type(tc) is not int or tc < 1:
            reasons.append("required part %s test_count=%r (requires >= 1)" % (name, tc))
        if expected_digests is not None:
            if name not in expected_digests:
                reasons.append("required part %s not defined in committed config (%s)" % (name, cfg_label))
            elif p.get("command_sha256") != expected_digests[name]:
                reasons.append(
                    "required part %s command_sha256 mismatch: receipt %s != expected %s"
                    % (name, str(p.get("command_sha256", "?"))[:12], expected_digests[name][:12])
                )
    return reasons


def verify(
    envelope: dict,
    repo: Path,
    head: str,
    base_ref: str,
    max_behind: int,
    required: list,
    keyring_path: str,
    hmac_secret=None,
    require_head_match: bool = False,
    allow_no_required: bool = False,
    config_path: str = rc.DEFAULT_CONFIG_REL,
    require_config: bool = False,
    allow_uncounted: bool = False,
):
    """Return (exit_code, reasons). 0=VALID, 1=INVALID, 2=CANNOT EVALUATE."""
    try:
        if max_behind < 0:
            raise CannotEvaluate("--max-behind must be >= 0 (got %d)" % max_behind)
        if not required and not allow_no_required:
            raise CannotEvaluate("no required parts: empty --required proves nothing")
        _check_shape(envelope)
        receipt, sig = envelope["receipt"], envelope["sig"]
        scheme = sig.get("scheme")
        reasons = []

        schema_version = receipt.get("schema_version")
        if schema_version is not None and schema_version != 1:
            reasons.append("schema_version: unsupported version %r (expected 1)" % (schema_version,))

        base_tip = _git_ok(repo, "rev-parse", "--verify", base_ref + "^{commit}")

        if scheme not in rc.SCHEMES:
            reasons.append("signature: unknown scheme %r" % (scheme,))
        elif scheme == "ed25519":
            if not rc.ed25519_available():
                raise CannotEvaluate("cannot verify ed25519 receipt: cryptography is not installed")
            pubkey_blobs = load_base_keyring_blobs(repo, base_tip, keyring_path)
            try:
                sig_ok = rc.verify_signature_keyring_blobs(rc.canonical_json(receipt), sig, pubkey_blobs)
            except rc.ReceiptError as exc:
                raise CannotEvaluate(str(exc))
            if not sig_ok:
                reasons.append("signature: unknown signer or invalid signature under ed25519")
        else:
            if not rc.has_key_material(scheme, hmac_secret=hmac_secret):
                raise CannotEvaluate("no key material to verify hmac-sha256 (set %s)" % rc.HMAC_ENV)
            if not rc.verify_signature_bytes(rc.canonical_json(receipt), sig, hmac_secret=hmac_secret):
                reasons.append("signature: does not verify under hmac-sha256")

        head_full = _git_ok(repo, "rev-parse", "--verify", head + "^{commit}")
        if require_head_match and receipt["head_sha"] != head_full:
            reasons.append("head_sha: receipt %s != checkout %s" % (receipt["head_sha"][:12], head_full[:12]))

        tree = _git_ok(repo, "rev-parse", "--verify", head_full + "^{tree}")
        if receipt["tree_hash"] != tree:
            reasons.append("tree_hash: receipt %s != recomputed %s" % (receipt["tree_hash"][:12], tree[:12]))

        code, _o, err = _git(repo, "merge-base", "--is-ancestor", receipt["base_sha"], base_tip)
        if code == 1:
            reasons.append("base_sha: %s is not an ancestor of %s" % (receipt["base_sha"][:12], base_ref))
        elif code != 0:
            raise CannotEvaluate("git merge-base --is-ancestor failed: %s" % err)
        else:
            behind = int(_git_ok(repo, "rev-list", "--count", receipt["base_sha"] + ".." + base_tip))
            if behind > max_behind:
                reasons.append(
                    "base_sha: %d commits behind %s (max %d) -- stale receipt" % (behind, base_ref, max_behind)
                )

        expected_digests, cfg_label = _resolve_expected_digests(
            repo, base_tip, base_ref, head_full, head, config_path, require_config, required
        )
        reasons.extend(
            _check_required_parts(receipt["parts"], required, expected_digests, cfg_label, allow_uncounted)
        )

        return (1 if reasons else 0), reasons
    except CannotEvaluate as exc:
        return 2, [str(exc)]


def build_parser():
    p = argparse.ArgumentParser(
        prog="receipt-gate verify",
        description="Verify a signed receipt offline against HEAD^{tree} and the base branch keyring.",
    )
    p.add_argument("--receipt", required=True, help="receipt JSON file path, or - for stdin")
    p.add_argument("--repo", default=".", help="git repository path (default: cwd)")
    p.add_argument("--head", default="HEAD", help="commit ref whose tree is verified (default: HEAD)")
    p.add_argument("--base-ref", default="origin/main", help="base git ref for keyring and freshness (default: origin/main)")
    p.add_argument("--max-behind", type=int, default=50, help="max commits base_sha may lag base-ref (default: 50)")
    p.add_argument("--required", default=rc.DEFAULT_PART_NAME, help="comma-separated required part names (default: test)")
    p.add_argument(
        "--keyring-path",
        default=rc.DEFAULT_KEYRING_REL,
        help="path inside --base-ref tree holding trusted .pub keys (default: %s)" % rc.DEFAULT_KEYRING_REL,
    )
    p.add_argument("--require-head-match", action="store_true", help="also require receipt.head_sha == --head")
    p.add_argument("--allow-no-required-parts", action="store_true", help="permit empty --required list")
    p.add_argument(
        "--config-path",
        default=rc.DEFAULT_CONFIG_REL,
        help="committed config path inside --base-ref (or --head) tree (default: %s)" % rc.DEFAULT_CONFIG_REL,
    )
    p.add_argument(
        "--require-config",
        action="store_true",
        help="fail closed (exit 2) unless committed config exists on --base-ref (disables --head fallback)",
    )
    p.add_argument(
        "--allow-uncounted",
        action="store_true",
        help="permit required parts whose runner emitted no parseable test_count (still rejects test_count=0)",
    )
    return p


def main(argv=None, environ=None) -> int:
    environ = os.environ if environ is None else environ
    args = build_parser().parse_args(argv)
    repo = Path(args.repo).resolve()

    if args.receipt != "-" and not Path(args.receipt).is_file():
        print("MISSING receipt: %s" % args.receipt, file=sys.stderr)
        return 1

    try:
        envelope = load_envelope(args.receipt)
    except CannotEvaluate as exc:
        print("CANNOT EVALUATE: %s" % exc, file=sys.stderr)
        return 2

    required = [n.strip() for n in (args.required or "").split(",") if n.strip()]
    code, reasons = verify(
        envelope=envelope,
        repo=repo,
        head=args.head,
        base_ref=args.base_ref,
        max_behind=args.max_behind,
        required=required,
        keyring_path=args.keyring_path,
        hmac_secret=environ.get(rc.HMAC_ENV),
        require_head_match=args.require_head_match,
        allow_no_required=args.allow_no_required_parts,
        config_path=args.config_path,
        require_config=args.require_config,
        allow_uncounted=args.allow_uncounted,
    )
    label = {0: "VALID", 1: "INVALID", 2: "CANNOT EVALUATE"}[code]
    raw_receipt = envelope.get("receipt") if isinstance(envelope, dict) else None
    raw_sig = envelope.get("sig") if isinstance(envelope, dict) else None
    receipt_obj = raw_receipt if isinstance(raw_receipt, dict) else {}
    sig_obj = raw_sig if isinstance(raw_sig, dict) else {}
    parts_obj = receipt_obj.get("parts")
    parts_len = len(parts_obj) if isinstance(parts_obj, list) else 0
    print(
        "receipt %s (tree=%s scheme=%s parts=%d)"
        % (
            label,
            str(receipt_obj.get("tree_hash", "?"))[:12],
            sig_obj.get("scheme"),
            parts_len,
        )
    )
    for reason in reasons:
        print("  - " + reason)
    return code


if __name__ == "__main__":
    sys.exit(main())
