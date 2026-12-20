#!/usr/bin/env python3
"""Shared primitives for offline receipt-gate signing and verification.

Stdlib-only for HMAC-SHA256; Ed25519 stays optional behind a lazy `cryptography`
import. Never reads implicit keys from the user's home directory: signing and
verification keys must be supplied explicitly via CLI flags, env vars, or a
base-branch git tree keyring.
"""

import argparse
import base64
import hashlib
import hmac
import json
import os
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

KEY_ENV = "RECEIPT_GATE_KEY"
HMAC_ENV = "RECEIPT_GATE_HMAC_SECRET"
SCHEMES = ("ed25519", "hmac-sha256")
DEFAULT_KEYRING_REL = ".bndry/receipt-gate/keyring"
DEFAULT_PART_NAME = "test"
DEFAULT_CONFIG_REL = ".receipt-gate.json"

GIT_ENV_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_SUPER_PREFIX",
)


def scrub_git_env(environ=None) -> dict:
    """Return a copy of environ with git repo-override variables stripped (case-insensitive)."""
    src = os.environ if environ is None else environ
    return {k: v for k, v in src.items() if k.upper() not in GIT_ENV_VARS}


class ReceiptError(Exception):
    """A receipt could not be produced or evaluated (fail-closed, exit 2)."""


def canonical_json(obj) -> bytes:
    """Deterministic JSON encoding: sorted keys, compact separators, ASCII-safe."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def canonical_command(argv) -> str:
    """Deterministic string representation of a command argv list."""
    if isinstance(argv, str):
        return argv.strip()
    if not isinstance(argv, (list, tuple)) or not argv or not all(isinstance(a, str) for a in argv):
        raise ReceiptError("command must be a non-empty list of strings")
    return " ".join(shlex.quote(a) for a in argv)


def command_digest(command: str) -> str:
    """Hex SHA-256 of a canonicalized command string."""
    return hashlib.sha256(command.encode("utf-8")).hexdigest()


def parse_config_parts(data, label: str, part_name: str = DEFAULT_PART_NAME) -> list[tuple[str, list[str]]]:
    """Validate and normalize a receipt-gate config dict into [(part_name, argv)]."""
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


def normalize_tree_relpath(rel_path: str, label: str = "path") -> str:
    """Normalize a git tree-relative path, dropping '.' segments and rejecting '..'."""
    raw = (rel_path or "").replace("\\", "/")
    parts = [seg for seg in raw.split("/") if seg and seg != "."]
    if not parts or ".." in parts:
        raise ReceiptError("invalid %s: %r" % (label, rel_path))
    return "/".join(parts)


def read_committed_config(repo: Path, ref: str, config_rel: str = DEFAULT_CONFIG_REL):
    """Read committed <ref>:<config_rel> strictly from git, or return None if absent."""
    norm = normalize_tree_relpath(config_rel, "config path")
    ls_res = subprocess.run(
        ["git", "-C", str(repo), "ls-tree", "--full-tree", ref, "--", norm],
        env=scrub_git_env(),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    if ls_res.returncode != 0:
        raise ReceiptError("git ls-tree %s -- %s failed: %s" % (ref, norm, (ls_res.stderr or "").strip()))
    listing = (ls_res.stdout or "").strip()
    if not listing:
        return None
    line = listing.splitlines()[0]
    meta, _, _path = line.partition("\t")
    fields = meta.split()
    if len(fields) != 3:
        raise ReceiptError("unexpected git ls-tree output for %s:%s: %r" % (ref, norm, line))
    mode, obj_type, _oid = fields
    if obj_type != "blob" or mode not in ("100644", "100755"):
        raise ReceiptError(
            "%s:%s must be a regular committed file (got mode=%s type=%s)" % (ref, norm, mode, obj_type)
        )
    show_res = subprocess.run(
        ["git", "-C", str(repo), "show", "%s:%s" % (ref, norm)],
        env=scrub_git_env(),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    if show_res.returncode != 0:
        raise ReceiptError("git show %s:%s failed: %s" % (ref, norm, (show_res.stderr or "").strip()))
    try:
        data = json.loads(show_res.stdout or "")
    except ValueError as exc:
        raise ReceiptError("cannot read config %s:%s: %s" % (ref, norm, exc))
    if not isinstance(data, dict):
        raise ReceiptError("config %s:%s must be a JSON object" % (ref, norm))
    return data


def _load_crypto():
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import ed25519
    except (ImportError, OSError) as exc:
        return None, "%s: %s" % (type(exc).__name__, exc)
    return (serialization, ed25519), None


def _crypto():
    mods, _err = _load_crypto()
    return mods


def ed25519_unavailable_reason():
    return _load_crypto()[1]


def ed25519_available() -> bool:
    return _crypto() is not None


def generate_ed25519_keypair(private_path, public_path) -> str:
    """Write a fresh Ed25519 keypair (PKCS8 private PEM + SPKI public .pub). Returns key_id."""
    mods, err = _load_crypto()
    if mods is None:
        raise ReceiptError("cryptography is not installed; cannot generate an Ed25519 keypair (%s)" % err)
    serialization, ed25519 = mods
    key = ed25519.Ed25519PrivateKey.generate()
    priv = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    pub = key.public_key().public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    priv_p = Path(private_path)
    pub_p = Path(public_path)
    priv_p.parent.mkdir(parents=True, exist_ok=True)
    pub_p.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".key-", suffix=".tmp", dir=str(priv_p.parent))
    tmp_p = Path(tmp_name)
    fh_closed = False
    try:
        try:
            os.chmod(tmp_p, 0o600)
        except OSError as exc:
            print("WARNING: could not set 0600 permissions on %s: %s" % (priv_p, exc), file=sys.stderr)
        with os.fdopen(fd, "wb") as fh:
            fh_closed = True
            fh.write(priv)
        os.replace(tmp_p, priv_p)
    except BaseException:
        if not fh_closed:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            tmp_p.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    pub_p.write_bytes(pub)
    return key_id_for_pubkey(pub)


def key_id_for_pubkey(pub_pem: bytes) -> str:
    """Normalize CRLF so Windows and Linux checkouts compute identical key IDs."""
    return hashlib.sha256(pub_pem.replace(b"\r\n", b"\n").strip()).hexdigest()[:16]


def parse_ed25519_pubkey(pem_bytes: bytes, label: str = "pubkey"):
    """Parse an Ed25519 public key PEM blob; raise ReceiptError on any corruption."""
    mods, err = _load_crypto()
    if mods is None:
        raise ReceiptError("cryptography is not installed; cannot verify Ed25519 receipts (%s)" % err)
    serialization, ed25519 = mods
    try:
        pub = serialization.load_pem_public_key(pem_bytes)
    except Exception as exc:
        raise ReceiptError("unreadable Ed25519 public key (%s): %s" % (label, exc))
    if not isinstance(pub, ed25519.Ed25519PublicKey):
        raise ReceiptError("key (%s) is not an Ed25519 public key" % label)
    return key_id_for_pubkey(pem_bytes), pub


def sign(canonical: bytes, scheme: str, private_key_path=None, hmac_secret=None) -> dict:
    """Sign canonical bytes. Returns {'scheme', 'value' (base64), 'key_id'}."""
    if scheme == "ed25519":
        mods, err = _load_crypto()
        if mods is None:
            raise ReceiptError("scheme ed25519 requested but cryptography is not importable (%s)" % err)
        if not private_key_path or not Path(private_key_path).is_file():
            raise ReceiptError("Ed25519 private key not found (pass --key or set %s)" % KEY_ENV)
        serialization, ed25519 = mods
        try:
            key = serialization.load_pem_private_key(Path(private_key_path).read_bytes(), password=None)
        except Exception as exc:
            raise ReceiptError("unreadable Ed25519 private key: %s" % exc)
        if not isinstance(key, ed25519.Ed25519PrivateKey):
            raise ReceiptError("private key is not an Ed25519 key")
        pub = key.public_key().public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        value = key.sign(canonical)
        return {
            "scheme": scheme,
            "value": base64.b64encode(value).decode("ascii"),
            "key_id": key_id_for_pubkey(pub),
        }
    if scheme == "hmac-sha256":
        if not hmac_secret:
            raise ReceiptError("scheme hmac-sha256 requested but %s is empty" % HMAC_ENV)
        secret = hmac_secret.encode("utf-8")
        value = hmac.new(secret, canonical, hashlib.sha256).digest()
        return {
            "scheme": scheme,
            "value": base64.b64encode(value).decode("ascii"),
            "key_id": hashlib.sha256(secret).hexdigest()[:16],
        }
    raise ReceiptError("unknown signing scheme: %r (expected one of %s)" % (scheme, ", ".join(SCHEMES)))


def verify_signature_bytes(canonical: bytes, sig: dict, pubkey_pem_bytes=None, hmac_secret=None) -> bool:
    """Return True only if sig verifies canonical bytes under the named scheme. Fails closed."""
    if not isinstance(sig, dict):
        return False
    scheme = sig.get("scheme")
    try:
        raw = base64.b64decode(sig.get("value", ""), validate=True)
    except Exception:
        return False
    if scheme == "hmac-sha256":
        if not hmac_secret:
            return False
        expect = hmac.new(hmac_secret.encode("utf-8"), canonical, hashlib.sha256).digest()
        return hmac.compare_digest(expect, raw)
    if scheme == "ed25519":
        if not pubkey_pem_bytes:
            return False
        try:
            _kid, pub = parse_ed25519_pubkey(pubkey_pem_bytes)
            pub.verify(raw, canonical)
            return True
        except Exception:
            return False
    return False


def verify_signature_keyring_blobs(canonical: bytes, sig: dict, pubkey_blobs) -> bool:
    """Verify Ed25519 signature against (label, pem_bytes) pairs loaded from the base tree.

    Validates every key in the keyring first so a corrupt/unreadable keyring raises
    ReceiptError (exit 2) rather than silently skipping broken keys.
    """
    if not isinstance(sig, dict) or sig.get("scheme") != "ed25519":
        return False
    parsed = [parse_ed25519_pubkey(pem, label=label) for label, pem in pubkey_blobs]
    try:
        raw = base64.b64decode(sig.get("value", ""), validate=True)
    except Exception:
        return False
    sig_kid = sig.get("key_id")
    for kid, pub in parsed:
        if kid == sig_kid:
            try:
                pub.verify(raw, canonical)
                return True
            except Exception:
                return False
    return False


def has_key_material(scheme: str, pubkey_blobs=None, hmac_secret=None) -> bool:
    """Return True if the verifier has key material to evaluate this scheme."""
    if scheme == "hmac-sha256":
        return bool(hmac_secret)
    if scheme == "ed25519":
        return ed25519_available() and bool(pubkey_blobs)
    return False


def _cli(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="receipt-gate keygen")
    sub = parser.add_subparsers(dest="subcmd")
    kg = sub.add_parser("keygen", help="generate a fresh Ed25519 keypair")
    kg.add_argument("--private", required=True, help="output path for PKCS8 private key PEM")
    kg.add_argument("--public", required=True, help="output path for SPKI public key .pub")
    args = parser.parse_args(argv)
    if args.subcmd != "keygen":
        parser.print_help(sys.stderr)
        return 2
    try:
        kid = generate_ed25519_keypair(args.private, args.public)
        print("keygen OK key_id=%s public=%s" % (kid, args.public))
        return 0
    except ReceiptError as exc:
        print("ERROR: %s" % exc, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(_cli())
