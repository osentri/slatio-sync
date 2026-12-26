#!/usr/bin/env python3
"""Independent verifier for vectors/v1.json (+ optional v1.1.json), written from docs/FORMAT.md only."""
import os, base64, hashlib, hmac as hm, json, sys, zlib, copy, struct
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.exceptions import InvalidTag, InvalidSignature

VEC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vectors", "v1.json")
VEC11 = sys.argv[2] if len(sys.argv) > 2 else None  # optional: vectors/v1.1.json
D = json.load(open(VEC))
fails = 0

def check(name, ok, detail=""):
    global fails
    if not ok: fails += 1
    print(("PASS " if ok else "FAIL ") + name + (" - " + detail if detail else ""))

# ---- section 2 helpers
def b64d(s): return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
def b64e(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
B32 = "abcdefghijklmnopqrstuvwxyz234567"
def b32e(b):
    bits = "".join(f"{x:08b}" for x in b)
    bits += "0" * (-len(bits) % 5)
    return "".join(B32[int(bits[i:i+5], 2)] for i in range(0, len(bits), 5))
def b32d(s):
    bits = "".join(f"{B32.index(c.lower()):05b}" for c in s)
    return bytes(int(bits[i:i+8], 2) for i in range(0, len(bits) - len(bits) % 8, 8))
def lp(*xs):
    out = b""
    for x in xs:
        if isinstance(x, int): x = str(x)
        if isinstance(x, str): x = x.encode()
        out += struct.pack(">H", len(x)) + x
    return out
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
def hkdf(ikm, salt, info): return HKDF(hashes.SHA256(), 32, salt, info).derive(ikm)
def hmac(k, m): return hm.new(k, m, hashlib.sha256).digest()
def sha(b): return hashlib.sha256(b).digest()

I = D["inputs"]
vid = b32d(I["vid"]); vk = {k: b64d(v) for k, v in I["vaultKeys"].items()}
check("vid is 16 bytes", len(vid) == 16 and b32e(vid) == I["vid"])

# ---- 1 subkeys
SK = {}
for s in D["subkeys"]:
    k = hkdf(vk[s["kid"]], vid, lp("slatio-sync", "1", s["purpose"], s["kid"]))
    SK[(s["kid"], s["purpose"])] = k
    check(f"subkey {s['kid']}/{s['purpose']}", b64e(k) == s["key"])
e = D["hkdfInfoExample"]
check("hkdfInfoExample", b64e(lp("slatio-sync", "1", e["purpose"], e["kid"])) == e["info"])

# ---- 2 gear
gear = [struct.unpack(">I", sha(f"slatio-sync/fastcdc/gear/{i}".encode())[:4])[0] for i in range(256)]
check("gear sha256", b64e(sha(b"".join(struct.pack(">I", g) for g in gear))) == D["gear"]["sha256OfBigEndianTable"])
E = D["gear"]["entries"]
check("gear entries", all(gear[int(i)] == v for i, v in E.items()), f"vector {E}")

# ---- 3 cdc
MIN, AVG, MAX, MS, ML = 16384, 65536, 262144, 0xFFFFC000, 0xFFFC0000
def cut(b):
    n = len(b)
    if n <= MIN: return n
    end = min(n, MAX); normal = min(AVG, end); h = 0
    for i in range(MIN, normal):
        h = ((h << 1) + gear[b[i]]) & 0xFFFFFFFF
        if h & MS == 0: return i + 1
    for i in range(normal, end):
        h = ((h << 1) + gear[b[i]]) & 0xFFFFFFFF
        if h & ML == 0: return i + 1
    return end
def chunks(b):
    out = []; p = 0
    while p < len(b):
        l = cut(b[p:]); out.append(l); p += l
    return out
def make(inp):
    if "zero" in inp: return bytes(inp["zero"])
    if "text" in inp: return inp["text"].encode()
    x = inp["seed"]; out = bytearray()
    for _ in range(inp["xorshift"]):
        x ^= (x << 13) & 0xFFFFFFFF; x ^= x >> 17; x ^= (x << 5) & 0xFFFFFFFF
        out.append(x & 0xFF)
    return bytes(out)
for c in D["cdc"]:
    got = chunks(make(c["input"]))
    check(f"cdc {c['name']}", got == c["lengths"], f"{len(got)} chunks" if got == c["lengths"] else f"got {got[:6]} want {c['lengths'][:6]}")

# ---- AAD / envelope
def aad(doc, *extra): return lp("slatio-sync/v1", doc["_id"], doc["t"], doc["v"], doc["kid"], *extra)
def dec(key, doc, a): return AESGCM(key).decrypt(b64d(doc["n"]), b64d(doc["ct"]), a)
def enc(key, nonce, pt, a): return b64e(AESGCM(key).encrypt(b64d(nonce), pt, a))

# ---- 4 chunks
rawchunks = {}
for c in D["chunks"]:
    nm = "chunk " + c["name"]; raw = make(c["input"]); kid = c["kid"]; doc = c["doc"]
    cid = b32e(hmac(SK[(kid, "chunk-id")], raw)[:16]); rawchunks[cid] = raw
    check(nm + " cid", cid == c["cid"] and doc["_id"] == "c:" + cid)
    a = aad(doc); check(nm + " aad", b64e(a) == c["aad"])
    try:
        pt = dec(SK[(kid, "chunk")], doc, a)
        flag, pay = pt[0], pt[1:]
        body = pay if flag == 0 else zlib.decompress(pay, -15) if flag == 1 else None
        check(nm + " decrypt+payload", body == raw and flag == (1 if c["compress"] else 0), f"flag={flag}")
        if flag == 1: check(nm + " compressed smaller", len(pay) < len(raw), f"{len(pay)}<{len(raw)}")
        check(nm + " re-encrypt", enc(SK[(kid, "chunk")], doc["n"], pt, a) == doc["ct"])
    except Exception as ex: check(nm + " decrypt", False, repr(ex))
    check(nm + " nonce field", doc["n"] == c["nonce"])

# ---- 5 records
RD = {}
for r in D["records"]:
    nm = "record " + r["name"]; kid = r["kid"]; doc = r["doc"]; RD[doc["_id"]] = doc
    a = aad(doc); check(nm + " aad", b64e(a) == r["aad"] and doc["_id"] == "f:" + r["fid"])
    try:
        pt = dec(SK[(kid, "record")], doc, a)
        check(nm + " plaintext == vector", pt == b64d(r["plaintext"]))
        body = jcs(r["record"]).encode()
        want = body + b" " * (-len(body) % 256)
        check(nm + " plaintext == JCS+pad256", pt == want, f"len={len(pt)}")
        check(nm + " re-encrypt", enc(SK[(kid, "record")], doc["n"], pt, a) == doc["ct"])
        rec = json.loads(pt)
        check(nm + " decoded == record", rec == r["record"])
    except Exception as ex: check(nm + " decrypt", False, repr(ex))
    rc = r["record"]; hk = SK[(kid, "content-hash")]
    if rc["d"] or rc["s"] == 0:
        check(nm + " h (empty file)", b64e(hmac(hk, b"")) == rc["h"])
    elif rc["ch"] and all(c in rawchunks for c in rc["ch"]):
        f = b"".join(rawchunks[c] for c in rc["ch"])
        check(nm + " h from chunks", b64e(hmac(hk, f)) == rc["h"] and len(f) == rc["s"], f"len {len(f)} vs s={rc['s']}")
    else: check(nm + " h not derivable", True, "no file content in vectors")
    if rc["ch"]:
        f = b"".join(rawchunks.get(c, b"") for c in rc["ch"])
        if len(f) != rc["s"]:
            check(nm + " s matches chunk bytes", False, f"s={rc['s']} but referenced chunk(s) total {len(f)} bytes; h/s not derivable (spec-vector inconsistency)")

# ---- 6 key wraps
auth_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64d(I["authority"]["publicRaw"]))
def pk(s): return serialization.load_der_private_key(b64d(s), None)
def pub(s): return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64d(s))
dw = D["keyWraps"]["device"]; doc = dw["doc"]
eph, dev = pk(I["ephemeral"]["pkcs8"]), pk(I["device"]["pkcs8"])
check("device wrap: ids", doc["_id"] == f"kw:{doc['kid']}:{doc['r']}" and doc["r"] == "d-" + I["device"]["id"] and doc["alg"] == "ecdh-p256-hkdf-a256gcm")
check("device wrap: epk == ephemeral public", doc["epk"] == I["ephemeral"]["publicRaw"])
s1 = eph.exchange(ec.ECDH(), pub(I["device"]["publicRaw"])); s2 = dev.exchange(ec.ECDH(), pub(doc["epk"]))
check("device wrap: ECDH both sides agree", s1 == s2)
wk = hkdf(s1, vid, lp("slatio-sync", "1", "kw", doc["kid"], doc["r"], doc["epk"]))
a = aad(doc, doc["r"], doc["alg"], doc["epk"])
try:
    pt = dec(wk, doc, a)
    check("device wrap: plaintext == v1 key", pt == vk[doc["kid"]])
    check("device wrap: re-encrypt", enc(wk, doc["n"], pt, a) == doc["ct"])
except Exception as ex: check("device wrap decrypt", False, repr(ex))
rw = D["keyWraps"]["recovery"]["doc"]
rk = b64d(I["recoveryKey"])
check("recovery wrap: ids", rw["_id"] == f"kw:{rw['kid']}:recovery" and rw["r"] == "recovery" and rw["alg"] == "hkdf-a256gcm" and rw["epk"] == "")
wk = hkdf(rk, vid, lp("slatio-sync", "1", "kw", rw["kid"], rw["r"]))
a = aad(rw, rw["r"], rw["alg"], rw["epk"])
try:
    pt = dec(wk, rw, a); j = json.loads(pt)
    check("recovery wrap: exactly auth,k", sorted(j) == ["auth", "k"])
    check("recovery wrap: k == v1 key", b64d(j["k"]) == vk[rw["kid"]])
    check("recovery wrap: auth == authority pkcs8", j["auth"] == I["authority"]["pkcs8"])
    check("recovery wrap: payload is JCS", pt.decode() == jcs(j))
    check("recovery wrap: re-encrypt", enc(wk, rw["n"], pt, a) == rw["ct"])
except Exception as ex: check("recovery wrap decrypt", False, repr(ex))
txt = I["recoveryKeyText"]; g = txt.split("-")
check("recoveryKeyText", all(len(x) == 4 for x in g) and len(g) == 13 and b32d("".join(g)) == rk and b32e(rk) == "".join(g).lower(), "52 chars, groups of 4, b32(recovery key)")
fp = b32e(sha(b64d(I["authority"]["publicRaw"]))[:16])
check("authority fingerprint", fp == I["authority"]["fingerprint"])
ap = pk(I["authority"]["pkcs8"]).public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
check("authority pkcs8 matches publicRaw", ap == b64d(I["authority"]["publicRaw"]))

# ---- 7 signed docs
def sigok(d, pubkey=auth_pub):
    body = {k: v for k, v in d.items() if k not in ("_id", "_rev", "sig")}
    s = b64d(d["sig"])
    if len(s) != 64: return False
    try:
        pubkey.verify(encode_dss_signature(int.from_bytes(s[:32], "big"), int.from_bytes(s[32:], "big")), jcs(body).encode(), ec.ECDSA(hashes.SHA256()))
        return True
    except InvalidSignature: return False
S = D["signed"]; H = S["header"]
check("header signature", sigok(H))
check("header signed body string", jcs({k: v for k, v in H.items() if k not in ("_id", "_rev", "sig")}) == S["headerSignedBody"])
check("header fields", H["vid"] == I["vid"] and H["chunking"] == "fastcdc-sls1" and [sorted(k) for k in H["keys"]] == [["kid", "state"]] * len(H["keys"]) and sum(k["state"] == "active" for k in H["keys"]) == 1)
# ---- 8 negatives
def raises(fn):
    try: fn(); return False
    except InvalidTag: return True
r0 = D["records"][0]; d0 = r0["doc"]; k0 = SK[("v1", "record")]
ct = bytearray(b64d(d0["ct"])); ct[5] ^= 1
check("neg: flipped ct bit -> tag fails", raises(lambda: AESGCM(k0).decrypt(b64d(d0["n"]), bytes(ct), aad(d0))))
tg = bytearray(b64d(d0["ct"])); tg[-1] ^= 1
check("neg: flipped tag bit -> tag fails", raises(lambda: AESGCM(k0).decrypt(b64d(d0["n"]), bytes(tg), aad(d0))))
d1 = D["records"][1]["doc"]
sw = dict(d0, _id=d1["_id"])
check("neg: swapped _id -> AAD fails", raises(lambda: AESGCM(k0).decrypt(b64d(d0["n"]), b64d(d0["ct"]), aad(sw))))
check("neg: swapped ct between ids -> fails", raises(lambda: AESGCM(k0).decrypt(b64d(d0["n"]), b64d(d1["ct"]), aad(d0))))
check("neg: wrong t -> AAD fails", raises(lambda: AESGCM(k0).decrypt(b64d(d0["n"]), b64d(d0["ct"]), aad(dict(d0, t="c")))))
check("neg: wrong kid key -> fails", raises(lambda: AESGCM(SK[("v2", "record")]).decrypt(b64d(d0["n"]), b64d(d0["ct"]), aad(d0))))
h2 = copy.deepcopy(H); h2["gen"] += 1
check("neg: header gen changed -> sig fails", not sigok(h2))
h3 = copy.deepcopy(H); h3["keys"][0]["state"] = "active"
check("neg: header key state changed -> sig fails", not sigok(h3))
sg = bytearray(b64d(H["sig"])); sg[0] ^= 1; h4 = dict(H, sig=b64e(bytes(sg)))
check("neg: signature bit flipped -> fails", not sigok(h4))
check("neg: wrong key fails signature", not sigok(H, pub(I["device"]["publicRaw"])))


# ======================= format 1.1 (sections 3.2, 4.5, 4.6, 8.1) =======================
if VEC11:
    D11 = json.load(open(VEC11))
    class Reject(Exception): pass
    def rej(c, tag=""):
        if not c: raise Reject(tag)
    B32RE = set(B32)
    MAXCT, MAXN, MAXSIG, MAXG, MAXCNT = 3495616, 16, 86, 2**53 - 1, 65536
    KEYS = {k["kid"]: k["state"] for k in H["keys"]}  # signed header of v1.json: v1 retiring, v2 active

    # 3.2 cpKey
    CPK = {}
    for s in D11["checkpointSubkeys"]:
        CPK[s["kid"]] = hkdf(vk[s["kid"]], vid, lp("slatio-sync", "1", "checkpoint", s["kid"]))
        check(f"1.1 subkey {s['kid']}/checkpoint", b64e(CPK[s["kid"]]) == s["key"])

    def is_id(x): return isinstance(x, str) and len(x) == 26 and set(x) <= B32RE
    def open_part(doc, bucket, keys=KEYS):
        """4.6 / 8: returns list of (fid_bytes, g, digest_bytes). Raises Reject(tag)."""
        rej(isinstance(doc, dict) and set(doc) - {"_rev"} == {"_id", "t", "v", "kid", "n", "ct"}, "shape")
        rej(doc["t"] == "cpp" and doc["v"] == 1 and type(doc["v"]) is int, "shape")
        rej(all(isinstance(doc[k], str) for k in ("_id", "kid", "n", "ct")), "shape")
        rej(len(doc["ct"]) <= MAXCT, "ct-size")
        rej(len(doc["n"]) <= MAXN, "n-size")
        ctb = b64d(doc["ct"])
        rej(doc["_id"] == "cpp:" + b32e(sha(ctb)[:16]), "id-vs-hash")
        # section 8: retiring is fine for parts, retired and unknown are not
        rej(doc["kid"] in keys, "key-unknown")
        rej(keys[doc["kid"]] != "retired", "key-retired")
        rej(doc["kid"] in CPK, "key-unknown")
        try: pt = AESGCM(CPK[doc["kid"]]).decrypt(b64d(doc["n"]), ctb, lp("slatio-sync/v1", "cpp:", "cpp", 1, doc["kid"], str(bucket)))
        except InvalidTag: raise Reject("tag")
        rej(len(pt) >= 6, "length")
        rej(pt[0] == 1, "list-version")
        rej(pt[1] == bucket, "bucket-byte")
        cnt = struct.unpack(">I", pt[2:6])[0]
        rej(0 < cnt <= MAXCNT, "count-range")
        body = 6 + 40 * cnt
        rej(len(pt) == -(-body // 256) * 256, "length")
        rej(not any(pt[body:]), "padding")
        out = []; prev = None
        for i in range(cnt):
            e = pt[6 + 40 * i: 46 + 40 * i]
            fid, g, dg = e[:16], struct.unpack(">Q", e[16:24])[0], e[24:]
            rej(g >= 1, "g-zero")
            rej(g <= MAXG, "g-large")
            rej(fid[0] == bucket, "entry-bucket")
            rej(prev is None or fid > prev, "order")
            prev = fid; out.append((fid, g, dg))
        return out, pt

    def shape_cp(cp, v):
        base = {"_id", "t", "v", "vid", "gen", "headerGen", "at", "count", "sig"} | ({"parts"} if v == 2 else {"root"})
        rej(isinstance(cp, dict) and set(cp) - {"_rev"} == base, "shape")
        rej(cp["_id"] == "vault:checkpoint" and cp["t"] == "cp" and cp["v"] == v, "shape")
        rej(cp["vid"] == I["vid"], "shape")
        for k in ("gen", "headerGen", "at", "count"): rej(type(cp[k]) is int and cp[k] >= 0, "shape")
        if v == 2:
            rej(isinstance(cp["parts"], list) and len(cp["parts"]) == 256 and all(x == "" or is_id(x) for x in cp["parts"]), "shape")

    def verify_cp(cp, seen=None, require_v2=False):
        """8.1 steps 1-2 (+4.5). Returns 'legacy' or 'current'. seen = {gen, digest, v?}."""
        rej(isinstance(cp, dict) and type(cp.get("v")) is int, "shape")
        rej(cp["v"] in (1, 2), "cp-version")
        rej(not (cp["v"] == 1 and require_v2), "require-v2")
        rej(isinstance(cp.get("sig"), str) and len(cp["sig"]) <= MAXSIG, "sig-size")
        shape_cp(cp, cp["v"])
        rej(sigok(cp), "signature")
        body = {k: v for k, v in cp.items() if k not in ("_id", "_rev", "sig")}
        dg = b64e(sha(jcs(body).encode()))
        if seen:
            rej(not (cp["v"] == 1 and seen.get("v") == 2), "v1-after-v2")  # whatever the gen
            rej(cp["gen"] >= seen["gen"], "rollback")
            rej(not (cp["gen"] == seen["gen"] and dg != seen["digest"]), "fork")
        return "legacy" if cp["v"] == 1 else "current"

    def coverage(cp, byid, local, keys=KEYS):
        """8.1 steps 3-6 on a (signature-checked) v2 checkpoint; byid maps doc _id -> part doc."""
        total = 0; entries = []
        for i, pid in enumerate(cp["parts"]):
            if pid == "": continue
            rej("cpp:" + pid in byid, "part-missing")
            es, _ = open_part(byid["cpp:" + pid], i, keys); total += len(es); entries += es
        rej(total == cp["count"], "count-sum")
        lc = {b32d(r["fid"]): (r["g"], bytes.fromhex(r["digest"])) for r in local}
        for fid, g, dg in entries:
            rej(fid in lc, "cov-missing")
            g2, d2 = lc[fid]
            rej(g2 >= g, "cov-lower-g"); rej(not (g2 == g and d2 != dg), "cov-digest")

    def full_check(cp, partdocs, local, seen=None, keys=KEYS):
        kind = verify_cp(cp, seen)
        if kind == "legacy": return kind  # no coverage for legacy
        coverage(cp, {d["_id"]: d for d in partdocs}, local, keys)
        return kind

    def part_map_cp(partsmap, count):
        p = [""] * 256
        for k, v in partsmap.items(): p[int(k)] = v
        return {"_id": "vault:checkpoint", "t": "cp", "v": 2, "vid": I["vid"], "gen": 1043, "headerGen": 7, "at": 1763600010000, "count": count, "parts": p}

    # --- entries and parts
    ENT = D11["entries"]
    for e in ENT:
        fb = b32d(e["fid"])
        check(f"1.1 entry {e['fid'][:6]} fid/bucket/digest", fb.hex() == e["fidHex"] and fb[0] == e["bucket"] and sha(f"slatio-sync/test/digest/{e['fid']}".encode())[:16].hex() == e["digest"])
    byfid = {b32d(e["fid"]): e for e in ENT}
    for p in D11["parts"]:
        nm = f"1.1 part b{p['bucket']}"; doc = p["doc"]
        ctb = b64d(doc["ct"])
        check(nm + " id = b32(sha256(ct)[:16])", b32e(sha(ctb)[:16]) == p["id"] and doc["_id"] == "cpp:" + p["id"] and len(ctb) == 272 and len(doc["ct"]) == 363)
        a = lp("slatio-sync/v1", "cpp:", "cpp", 1, doc["kid"], str(p["bucket"]))
        check(nm + " aad", a.hex() == p["aad"])
        try:
            es, pt = open_part(doc, p["bucket"])
            vpt = bytes.fromhex(p["plaintext"])
            check(nm + " plaintext == vector (padded to 256)", pt == vpt + bytes(256 - len(vpt)) and len(pt) == 256)
            check(nm + " strict parse entries == vector", [(f, g, d.hex()) for f, g, d in es] == [(b32d(f), byfid[b32d(f)]["g"], byfid[b32d(f)]["digest"]) for f in p["entries"]])
            check(nm + " re-encrypt", enc(CPK[doc["kid"]], doc["n"], pt, a) == doc["ct"])
        except Exception as ex: check(nm + " open", False, repr(ex))
    PD = [p["doc"] for p in D11["parts"]]
    CP = D11["checkpoint"]; cp = CP["doc"]
    # sanity: nonces and part-id layout
    check("1.1 checkpoint parts ids at 3/127/200, '' elsewhere", [i for i, x in enumerate(cp["parts"]) if x] == [3, 127, 200] and all(cp["parts"][p["bucket"]] == p["id"] for p in D11["parts"]) and len(cp["parts"]) == 256 and cp["count"] == len(ENT))
    check("1.1 checkpoint signedBody == JCS(without _id,_rev,sig)", jcs({k: v for k, v in cp.items() if k not in ("_id", "_rev", "sig")}) == CP["signedBody"])
    check("1.1 checkpoint signature (authority pub)", sigok(cp))
    check("1.1 checkpoint fork digest", b64e(sha(CP["signedBody"].encode())) == CP["digest"])
    check("1.1 checkpoint signature fails under device key", not sigok(cp, pub(I["device"]["publicRaw"])))
    LOC = [{"fid": e["fid"], "g": e["g"], "digest": e["digest"]} for e in ENT]
    try: kind = full_check(cp, PD, LOC); check("1.1 full check (shape, sig, parts, count, coverage)", kind == "current")
    except Reject as ex: check("1.1 full check", False, str(ex))
    # newer local records are fine (spec 8.1 step 6)
    newer = [dict(r, g=r["g"] + 1, digest="ff" * 16) for r in LOC] + [{"fid": b32e(bytes(16)), "g": 1, "digest": "00" * 16}]
    try: full_check(cp, PD, newer); check("1.1 coverage: newer/extra local records accepted", True)
    except Reject as ex: check("1.1 coverage newer/extra", False, str(ex))
    # legacy
    L = D11["legacyCheckpoint"]["doc"]
    try: check("1.1 legacy v1 checkpoint: signature ok, treated as legacy (no coverage)", verify_cp(L) == "legacy" and full_check(L, [], []) == "legacy")
    except Reject as ex: check("1.1 legacy", False, str(ex))
    def rejected(fn, tag=None):
        try: fn()
        except Reject as ex:
            print("  (rejected: %s)" % ex)
            return tag is None or str(ex) == tag
        return False
    check("1.1 legacy: gen below highest accepted -> rejected", rejected(lambda: verify_cp(L, {"gen": 1043, "digest": CP["digest"]}), "rollback"))
    # extra strictness
    for nm, mut in [("extra field", lambda c: c.update(x=1)), ("parts length 255", lambda c: c.update(parts=c["parts"][:255])),
                    ("part id wrong length", lambda c: c["parts"].__setitem__(0, "abc"))]:
        c2 = copy.deepcopy(cp); mut(c2)
        check("1.1 strict shape rejects: " + nm, rejected(lambda: verify_cp(c2)))
    # negatives: my own rule tag per vector (derived from the spec text, not from the vector reasons)
    TAG = {
        "missing entry": "cov-missing", "lower g": "cov-lower-g", "same g, different digest": "cov-digest",
        "entry in the wrong bucket": "entry-bucket", "unsorted fids": "order", "duplicate fid": "order",
        "part ct tampered": "id-vs-hash", "parts swapped": "id-vs-hash", "part missing": "part-missing",
        "count differs from the sum of the parts": "count-sum", "ct over the size limit": "ct-size",
        "checkpoint gen rollback": "rollback", "checkpoint fork": "fork", "bad signature": "signature",
        "replayed part": "id-vs-hash", "plaintext wrong version byte": "list-version",
        "plaintext bucket byte differs": "bucket-byte", "plaintext count 0": "count-range",
        "plaintext count 65537": "count-range", "plaintext wrong length": "length", "plaintext non-zero padding": "padding",
        "plaintext g above 2^53": "g-large", "plaintext g is 0": "g-zero", "part under a retired key id": "key-retired",
        "part under an unknown key id": "key-unknown", "part n over the limit": "n-size", "checkpoint version 3": "cp-version",
        "legacy checkpoint after v 2, equal gen": "v1-after-v2", "legacy checkpoint after v 2, higher gen": "v1-after-v2",
        "legacy checkpoint with requireV2": "require-v2", "checkpoint sig over the limit": "sig-size",
    }
    check("1.1 negatives: every vector has a tag, none extra", set(TAG) == {n["name"] for n in D11["negatives"]} and len(D11["negatives"]) == 31, f"{len(D11['negatives'])} negatives")
    for n in D11["negatives"]:
        nm = "1.1 neg: " + n["name"]; tag = TAG.get(n["name"]); via = n["via"]
        if via == "coverage":
            c2 = part_map_cp(n["parts"], n["count"])
            keys = {k["kid"]: k["state"] for k in n["keys"]} if "keys" in n else KEYS
            # the checkpoint is unsigned here: the checks under test are steps 3-6
            byid = {d["_id"]: d for d in n["partDocs"]}
            check(nm + " rejected", rejected(lambda: coverage(c2, byid, n["local"], keys), tag))
        elif via == "openPart":
            d = dict(n["doc"]); d["ct"] = n["ctFill"] * n["ctLength"]
            check(nm + " rejected", rejected(lambda: open_part(d, n["bucket"]), tag))
        else:  # verifyCheckpoint
            c2 = copy.deepcopy(L if n.get("legacy") else cp); c2.update(n.get("patch", {}))
            check(nm + " rejected", rejected(lambda: verify_cp(c2, n.get("seen"), bool(n.get("requireV2"))), tag))
    # the legacy vectors must be valid on their own, so the rejection above is due to the rule and not to a broken doc
    check("1.1 legacy checkpoint digest == vector", b64e(sha(jcs({k: v for k, v in L.items() if k not in ("_id", "_rev", "sig")}).encode())) == D11["legacyCheckpoint"]["digest"])
    check("1.1 legacy accepted when seen is v 1 of lower gen", verify_cp(L, {"gen": 1041, "digest": "x", "v": 1}) == "legacy")
    check("1.1 legacy accepted without requireV2", verify_cp(L, None, False) == "legacy")

print(f"\n{'FAILED' if fails else 'ALL PASSED'}: {fails} failing check(s)")
sys.exit(1 if fails else 0)
