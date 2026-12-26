#!/usr/bin/env python3
"""Independent check of vectors/header-floor-v1.json: signatures (cryptography) and the remembered-floor rules.

The rules are written here from the design, not copied from the TypeScript code: a header floor may lack its digest
(the first header of the same generation fills it in); any other same-generation digest mismatch is a fork; a lower
generation is a rollback. Exit code 1 on any failure.
Usage: python3 verify_header_floor.py [header-floor-v1.json]  (the authority key comes from ../vectors/v1.json)
"""
import base64, hashlib, json, os, sys
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.exceptions import InvalidSignature

HERE = os.path.dirname(os.path.abspath(__file__))
VEC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "vectors", "header-floor-v1.json")
BASE = os.path.join(HERE, "..", "vectors", "v1.json")
F = json.load(open(VEC))
V1 = json.load(open(BASE))
fails = 0

def check(name, ok, detail=""):
    global fails
    if not ok: fails += 1
    print(("PASS " if ok else "FAIL ") + name + (" - " + detail if detail else ""))

def b64d(s): return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
def b64e(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

def jcs_str(s):
    o = '"'
    for ch in s:
        c = ord(ch)
        if ch == '"': o += '\\"'
        elif ch == "\\": o += "\\\\"
        elif c == 8: o += "\\b"
        elif c == 9: o += "\\t"
        elif c == 10: o += "\\n"
        elif c == 12: o += "\\f"
        elif c == 13: o += "\\r"
        elif c < 0x20: o += "\\u%04x" % c
        else: o += ch
    return o + '"'

def jcs(v):
    if v is None: return "null"
    if v is True: return "true"
    if v is False: return "false"
    if isinstance(v, int): return str(v)
    if isinstance(v, str): return jcs_str(v)
    if isinstance(v, list): return "[" + ",".join(jcs(x) for x in v) + "]"
    ks = sorted(v, key=lambda k: k.encode("utf-16-be"))
    return "{" + ",".join(jcs_str(k) + ":" + jcs(v[k]) for k in ks) + "}"

def body_of(doc): return {k: v for k, v in doc.items() if k not in ("_id", "_rev", "sig")}

def digest_of(doc): return b64e(hashlib.sha256(jcs(body_of(doc)).encode()).digest())

def sig_ok(doc, pub):
    s = b64d(doc["sig"])
    if len(s) != 64: return False
    try:
        pub.verify(encode_dss_signature(int.from_bytes(s[:32], "big"), int.from_bytes(s[32:], "big")), jcs(body_of(doc)).encode(), ec.ECDSA(hashes.SHA256()))
        return True
    except InvalidSignature:
        return False

def floor_result(doc, kind, remembered):
    """('ok', digest) | ('rollback', None) | ('fork', None) for a document checked against a remembered floor."""
    dg = digest_of(doc)
    if remembered is None or doc["gen"] > remembered["gen"]: return "ok", dg
    if doc["gen"] < remembered["gen"]: return "rollback", None
    if "digest" not in remembered and kind == "header": return "ok", dg
    return ("ok", dg) if remembered.get("digest") == dg else ("fork", None)

auth_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64d(V1["inputs"]["authority"]["publicRaw"]))
H = F["header"]["doc"]
C = F["checkpoint"]["doc"]
check("header signature", sig_ok(H, auth_pub))
check("checkpoint signature", sig_ok(C, auth_pub))
check("header digest recorded", digest_of(H) == F["header"]["digest"])
check("checkpoint digest recorded", digest_of(C) == F["checkpoint"]["digest"])
check("header vid is the vault id", H["vid"] == V1["inputs"]["vid"])
check("cases present", len(F["cases"]) >= 5)
for c in F["cases"]:
    kind = c["document"]
    doc = H if kind == "header" else C
    got, dg = floor_result(doc, kind, c["remembered"])
    ok = got == c["expect"] and (got != "ok" or dg == c.get("digest"))
    check(c["name"], ok, f"expected {c['expect']}, got {got}")

print(f"\n{'FAILED' if fails else 'ALL PASSED'}: {fails} failing check(s)")
sys.exit(1 if fails else 0)
