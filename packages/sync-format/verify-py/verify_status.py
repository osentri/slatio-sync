#!/usr/bin/env python3
"""Independent verifier for vectors/status-v1.json (docs/STATUS-CHANNEL.md sections 3, 4, 5, 7).

Written from the contract text and the byte layouts in STATUS-CHANNEL.md section 3, not from the TypeScript.
Checks: per-document key, AES-GCM with AAD, canonical plaintext, status field rules, marker and notice
signatures, the notices shown at the vector time, and the negative cases.
"""
import base64
import json
import re
import struct
import sys
from datetime import datetime, timezone
from pathlib import Path

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

VECTORS = Path(__file__).resolve().parent.parent / "vectors" / "status-v1.json"
LABEL = "slatio status v1"
STATES = {"ok", "work", "wait", "attn", "stop"}
REASONS = {"brake", "conflicts", "offline", "integrity", "storage", "copied_vault", "needs_repair"}
NOTICE_TYPES = {"update_available", "maintenance", "action_needed", "security"}
ACTION_NEEDED_CODES: set = {"plugin_too_old", "notes_held_back"}  # STATUS-CHANNEL.md section 7
SECURITY_CODES: set = {"device_paired", "server_data_check_failed"}
ISO = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$")
SEMVER = re.compile(r"^\d+\.\d+\.\d+$")
B32 = re.compile(r"^[a-z2-7]{26}$")
failures = []


def check(cond, what):
    if not cond:
        failures.append(what)
        print("FAIL", what)
    else:
        print("ok  ", what)


def b64u_dec(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def b32_dec(s):
    return base64.b32decode(s.upper() + "=" * (-len(s) % 8))


def lp(*parts):
    out = b""
    for p in parts:
        data = str(p).encode() if not isinstance(p, bytes) else p
        out += struct.pack(">H", len(data)) + data
    return out


def canonical(obj):
    # Plaintexts here hold only strings, integers, booleans, null, arrays and objects.
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def is_iso(x):
    if not isinstance(x, str) or not ISO.match(x):
        return False
    try:
        datetime.strptime(x[:19], "%Y-%m-%dT%H:%M:%S")
        return True
    except ValueError:
        return False


def count(x):
    return isinstance(x, int) and not isinstance(x, bool) and x >= 0


def check_status(s, doc_id):
    keys = {"v", "dev", "client", "seq", "plugin", "platform", "at", "state", "reason", "lastPullAt",
            "lastPushAt", "checkpointGen", "pending", "conflicts", "brakeFiles", "skippedLarge", "ack", "log"}
    if set(s) != keys or s.get("v") != 1:
        return False
    if s["dev"] != doc_id[3:] or not B32.match(s["dev"]):
        return False
    if not (isinstance(s["client"], str) and re.match(r"^[a-z-]{1,32}$", s["client"])):
        return False
    if not (isinstance(s["platform"], str) and re.match(r"^[a-z]{1,16}$", s["platform"])):
        return False
    if not SEMVER.match(str(s["plugin"])) or not is_iso(s["at"]):
        return False
    if s["state"] not in STATES or (s["reason"] is not None and s["reason"] not in REASONS):
        return False
    for k in ("lastPullAt", "lastPushAt"):
        if s[k] is not None and not is_iso(s[k]):
            return False
    for k in ("seq", "checkpointGen", "pending", "conflicts", "brakeFiles", "skippedLarge"):
        if not count(s[k]):
            return False
    if not isinstance(s["ack"], list) or len(s["ack"]) > 30 or not all(isinstance(a, str) and B32.match(a) for a in s["ack"]):
        return False
    if not isinstance(s["log"], list) or len(s["log"]) > 20:
        return False
    for e in s["log"]:
        if set(e) != {"at", "state", "reason"} or not is_iso(e["at"]) or e["state"] not in STATES:
            return False
        if e["reason"] is not None and e["reason"] not in REASONS:
            return False
    return True


def shown_notices(pt, now):
    if set(pt) != {"v", "messages"} or pt["v"] != 1 or len(pt["messages"]) > 10:
        return None
    out = []
    for m in pt["messages"]:
        if m.get("type") not in NOTICE_TYPES:
            continue  # unknown type: ignored
        if set(m) != {"id", "type", "params", "createdAt", "expiresAt"} or not B32.match(m["id"]):
            return None
        if not (is_iso(m["createdAt"]) and is_iso(m["expiresAt"])):
            return None
        p = m["params"]
        t = m["type"]
        if t == "update_available":
            if set(p) != {"version"} or not SEMVER.match(p["version"]):
                return None
        elif t == "maintenance":
            if set(p) != {"from", "until"} or not (is_iso(p["from"]) and is_iso(p["until"])):
                return None
        else:
            if set(p) != {"code"} or not isinstance(p["code"], str):
                return None
            codes = SECURITY_CODES if t == "security" else ACTION_NEEDED_CODES
            if p["code"] not in codes:
                continue  # unknown code: ignored
        expires = datetime.strptime(m["expiresAt"], "%Y-%m-%dT%H:%M:%S.%fZ" if "." in m["expiresAt"] else "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        if expires.timestamp() * 1000 <= now:
            continue  # expired
        out.append(m["id"])
    return out


def main():
    V = json.loads(VECTORS.read_text())
    vid = b32_dec(V["inputs"]["vid"])
    vk = b64u_dec(V["inputs"]["vaultKey"])
    kid = V["inputs"]["kid"]
    now = V["inputs"]["now"]
    pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64u_dec(V["inputs"]["authority"]["publicRaw"]))
    dev1 = V["inputs"]["devices"]["dev1"]

    def doc_key(doc_id):
        return HKDF(algorithm=hashes.SHA256(), length=32, salt=vid, info=lp(LABEL, doc_id)).derive(vk)

    def aad(doc_id, t, v, k):
        return lp("slatio-sync/v1", doc_id, t, v, k)

    def verify_sig(doc, data_text):
        sig = b64u_dec(doc["sig"])
        r, s = int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")
        try:
            pub.verify(encode_dss_signature(r, s), lp(LABEL, doc["_id"], 1, data_text), ec.ECDSA(hashes.SHA256()))
            return True
        except InvalidSignature:
            return False

    # Per-document key
    check(V["subkey"]["id"] == f"st:{dev1}", "subkey id is st:<dev1>")
    check(doc_key(V["subkey"]["id"]) == b64u_dec(V["subkey"]["key"]), "HKDF per-document key matches")

    # Status document
    st = V["status"]["doc"]
    check(set(st) == {"_id", "t", "v", "kid", "n", "ct"} and st["t"] == "st" and st["v"] == 1, "status envelope fields")
    check(lp("slatio-sync/v1", st["_id"], "st", "1", kid) == b64u_dec(V["status"]["aad"]), "status AAD bytes match LP rules")
    pt = AESGCM(doc_key(st["_id"])).decrypt(b64u_dec(st["n"]), b64u_dec(st["ct"]), aad(st["_id"], "st", 1, kid))
    check(pt.decode() == V["status"]["plaintextJcs"], "status plaintext decrypts to the canonical vector text")
    check(canonical(json.loads(pt)) == pt.decode() and len(pt) <= 3072, "status plaintext is canonical and at most 3 KB")
    check(len(json.dumps(st, separators=(",", ":")).encode()) <= 4096, "status document at most 4 KB")
    check(check_status(json.loads(pt), st["_id"]), "status fields follow section 5")

    # Marker
    mk = V["marker"]["doc"]
    body = mk["body"]
    check(canonical(body) == V["marker"]["bodyJcs"], "marker body canonical text matches")
    check(set(body) == {"managed", "minWriteSeconds", "latestPlugin", "minPlugin", "issuedAt"} and body["managed"] is True, "marker body fields")
    check(verify_sig({**mk, "_id": "sm:slatio"}, canonical(body)), "marker signature verifies with the authority key")

    # Notices
    sn = V["notices"]["doc"]
    check(verify_sig(sn, sn["ct"]), "notice signature verifies over ct")
    npt = AESGCM(doc_key(sn["_id"])).decrypt(b64u_dec(sn["n"]), b64u_dec(sn["ct"]), aad(sn["_id"], "sn", 1, kid))
    check(npt.decode() == V["notices"]["plaintextJcs"], "notices plaintext decrypts to the canonical vector text")
    shown = shown_notices(json.loads(npt), now)
    check(shown == V["notices"]["shownIds"], "notices shown at the vector time match")

    # Negatives
    ts = V["negatives"]["tamperedStatus"]
    try:
        AESGCM(doc_key(ts["_id"])).decrypt(b64u_dec(ts["n"]), b64u_dec(ts["ct"]), aad(ts["_id"], "st", 1, kid))
        check(False, "tampered status is refused")
    except InvalidTag:
        check(True, "tampered status is refused")
    ms = V["negatives"]["movedStatus"]
    try:
        AESGCM(doc_key(ms["_id"])).decrypt(b64u_dec(ms["n"]), b64u_dec(ms["ct"]), aad(ms["_id"], "st", 1, kid))
        check(False, "status moved to another device id is refused")
    except InvalidTag:
        check(True, "status moved to another device id is refused")
    check(not verify_sig(V["negatives"]["noticeBadSig"], V["negatives"]["noticeBadSig"]["ct"]), "notice with another signature is refused")

    if failures:
        print(f"{len(failures)} check(s) failed")
        return 1
    print("all status checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
