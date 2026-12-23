"""FamilySafety daily archive -> Google Drive  (Part B).

Moves every day older than KEEP_DAYS out of the free Firestore / Cloudinary tiers into ONE zip per
phone per day on the parent's Google Drive, so the free database never fills up and uploading never
has to pause. The dashboard opens an archived day straight from Drive, looking like it did before.

Per phone, per day (oldest first):
  1. read that day's screens, events (single + bundled), notifications, locations, activity
     - ⭐ important items, delete-evidence shots, ⭐ hours/days and ⭐ chats are SKIPPED (stay live)
  2. build  <phone>_<YYYY-MM-DD>.zip  =  manifest.json + data/*.json + img/<shotId>.webp + nimg/<id>.webp
  3. upload to Drive folder "FamilySafety Archive" and VERIFY (size + md5) - nothing is deleted before
  4. record it in devices/{id}/flags/archive_index  and mark that day's hours docs archived
  5. delete the archived Firestore docs and their Cloudinary images

Phone calls, app calls and contacts are small and are NOT archived (they stay live forever).
Standard library only. Configuration comes from environment variables (GitHub Actions secrets):
  FS_EMAIL, FS_PASSWORD                    the app's Firebase login (same as Config.kt)
  CLD_API_KEY, CLD_API_SECRET              Cloudinary admin key (to delete archived images)
  GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET, GDRIVE_REFRESH_TOKEN   from drive_setup.py
Optional: KEEP_DAYS (default 7), MAX_DAYS_PER_RUN (default 3), DRY_RUN=1, LOOKBACK_DAYS (default 90)
"""
import base64
import datetime as dt
import hashlib
import io
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

PROJECT = "family-safety-82898"
WEB_API_KEY = "AIzaSyA3LczZSCPi-Kzpewa7lCVZfrp58_9OZNw"      # public web key (also in the dashboard)
CLOUD = "isytujm2"
DB = "projects/%s/databases/(default)/documents" % PROJECT
FS = "https://firestore.googleapis.com/v1/"
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))          # day boundaries = the phone's local day
FOLDER_NAME = "FamilySafety Archive"
COLLS = ["screens", "events", "notifications", "locations", "activity"]

KEEP_DAYS = int(os.environ.get("KEEP_DAYS", "7"))
MAX_DAYS = int(os.environ.get("MAX_DAYS_PER_RUN", "3"))
LOOKBACK = int(os.environ.get("LOOKBACK_DAYS", "90"))
DRY = os.environ.get("DRY_RUN") == "1"
READ_BUDGET = int(os.environ.get("READ_BUDGET", "20000"))    # stay well inside the 50k/day free reads
reads = 0


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def env(k):
    v = os.environ.get(k)
    if not v:
        sys.exit("Missing setting " + k + " (add it as a GitHub Actions secret).")
    return v


def http(url, data=None, method=None, headers=None, raw=False, tries=4):
    for i in range(tries):
        req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                b = r.read()
                return r.status, (b if raw else b.decode("utf-8", "replace")), dict(r.headers)
        except urllib.error.HTTPError as e:
            b = e.read()
            if e.code == 429 and b"quota" in b.lower():
                raise SystemExit("Firestore daily quota is used up - the archive will continue on the next run.")
            if e.code in (500, 502, 503, 504) and i < tries - 1:
                time.sleep(3 * (i + 1)); continue
            return e.code, (b if raw else b.decode("utf-8", "replace")), dict(e.headers)
        except Exception:
            if i == tries - 1:
                raise
            time.sleep(3 * (i + 1))


# ---------------- Firebase ----------------
class Auth:
    def __init__(self):
        self.tok, self.exp = None, 0

    def token(self):
        if not self.tok or time.time() > self.exp - 300:
            st, b, _ = http("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + WEB_API_KEY,
                            json.dumps({"email": env("FS_EMAIL"), "password": env("FS_PASSWORD"), "returnSecureToken": True}).encode(),
                            headers={"Content-Type": "application/json"})
            if st != 200:
                sys.exit("Firebase sign-in failed: " + b[:200])
            j = json.loads(b)
            self.tok, self.exp = j["idToken"], time.time() + int(j.get("expiresIn", 3600))
        return self.tok


AUTH = Auth()


def H():
    return {"Authorization": "Bearer " + AUTH.token(), "Content-Type": "application/json"}


def dec(v):
    if "nullValue" in v: return None
    if "booleanValue" in v: return v["booleanValue"]
    if "integerValue" in v: return int(v["integerValue"])
    if "doubleValue" in v: return v["doubleValue"]
    if "stringValue" in v: return v["stringValue"]
    if "timestampValue" in v: return v["timestampValue"]
    if "referenceValue" in v: return v["referenceValue"]
    if "geoPointValue" in v: return v["geoPointValue"]
    if "bytesValue" in v: return v["bytesValue"]
    if "arrayValue" in v: return [dec(x) for x in v["arrayValue"].get("values", [])]
    if "mapValue" in v: return {k: dec(x) for k, x in v["mapValue"].get("fields", {}).items()}
    return None


def enc(v):
    if v is None: return {"nullValue": None}
    if isinstance(v, bool): return {"booleanValue": v}
    if isinstance(v, int): return {"integerValue": str(v)}
    if isinstance(v, float): return {"doubleValue": v}
    if isinstance(v, str): return {"stringValue": v}
    if isinstance(v, list): return {"arrayValue": {"values": [enc(x) for x in v]}}
    if isinstance(v, dict): return {"mapValue": {"fields": {k: enc(x) for k, x in v.items()}}}
    return {"stringValue": str(v)}


def as_row(doc):
    r = {k: dec(x) for k, x in doc.get("fields", {}).items()}
    r["id"] = doc["name"].rsplit("/", 1)[1]
    r["_name"] = doc["name"]
    return r


def run_query(parent, sq):
    global reads
    if reads >= READ_BUDGET:
        raise SystemExit("Read budget for this run reached - continuing next run.")
    st, b, _ = http(FS + DB + parent + ":runQuery", json.dumps({"structuredQuery": sq}).encode(), headers=H())
    if st != 200:
        raise RuntimeError("query failed %s %s" % (st, b[:300]))
    docs = [x["document"] for x in json.loads(b) if "document" in x]
    reads += max(1, len(docs))
    return docs


def ff(field, op, value):
    return {"fieldFilter": {"field": {"fieldPath": field}, "op": op, "value": enc(value)}}


def range_docs(dev, coll, t0, t1, field="time"):
    """Every doc of coll with t0 <= field < t1, paged by (field, __name__)."""
    out, cursor = [], None
    while True:
        sq = {"from": [{"collectionId": coll}],
              "where": {"compositeFilter": {"op": "AND", "filters": [ff(field, "GREATER_THAN_OR_EQUAL", t0), ff(field, "LESS_THAN", t1)]}},
              "orderBy": [{"field": {"fieldPath": field}}, {"field": {"fieldPath": "__name__"}}], "limit": 300}
        if cursor:
            sq["startAt"] = {"values": cursor, "before": False}
        docs = run_query("/devices/" + dev, sq)
        out += [as_row(d) for d in docs]
        if len(docs) < 300:
            return out
        last = docs[-1]
        cursor = [last["fields"][field], {"referenceValue": last["name"]}]


def count(dev, coll, t0, t1):
    global reads
    sq = {"from": [{"collectionId": coll}],
          "where": {"compositeFilter": {"op": "AND", "filters": [ff("time", "GREATER_THAN_OR_EQUAL", t0), ff("time", "LESS_THAN", t1)]}}}
    st, b, _ = http(FS + DB + "/devices/" + dev + ":runAggregationQuery",
                    json.dumps({"structuredAggregationQuery": {"structuredQuery": sq, "aggregations": [{"alias": "n", "count": {}}]}}).encode(), headers=H())
    reads += 1
    if st != 200:
        return 0
    return int(json.loads(b)[0]["result"]["aggregateFields"]["n"]["integerValue"])


def get_doc(path):
    global reads
    st, b, _ = http(FS + DB + path, headers=H())
    reads += 1
    return json.loads(b) if st == 200 else None


def list_docs(path):
    global reads
    out, tok = [], None
    while True:
        url = FS + DB + path + "?pageSize=300" + ("&pageToken=" + urllib.parse.quote(tok) if tok else "")
        st, b, _ = http(url, headers=H())
        if st != 200:
            return out
        j = json.loads(b)
        out += j.get("documents", [])
        reads += max(1, len(j.get("documents", [])))
        tok = j.get("nextPageToken")
        if not tok:
            return out


def commit(writes):
    for i in range(0, len(writes), 400):
        st, b, _ = http(FS + DB + ":commit", json.dumps({"writes": writes[i:i + 400]}).encode(), headers=H())
        if st != 200:
            raise RuntimeError("commit failed %s %s" % (st, b[:300]))


def patch(path, fields):
    """Merge-update the given top-level fields of a doc (creating it if needed)."""
    mask = "&".join("updateMask.fieldPaths=" + urllib.parse.quote("`%s`" % k if "-" in k else k) for k in fields)
    st, b, _ = http(FS + DB + path + "?" + mask, json.dumps({"fields": {k: enc(v) for k, v in fields.items()}}).encode(), method="PATCH", headers=H())
    if st != 200:
        raise RuntimeError("patch failed %s %s" % (st, b[:300]))


# ---------------- Google Drive ----------------
class Drive:
    def __init__(self):
        self.tok, self.exp = None, 0

    def token(self):
        if not self.tok or time.time() > self.exp - 300:
            st, b, _ = http("https://oauth2.googleapis.com/token", urllib.parse.urlencode({
                "client_id": env("GDRIVE_CLIENT_ID"), "client_secret": env("GDRIVE_CLIENT_SECRET"),
                "refresh_token": env("GDRIVE_REFRESH_TOKEN"), "grant_type": "refresh_token"}).encode())
            if st != 200:
                sys.exit("Google Drive sign-in failed (run drive_setup.py again): " + b[:200])
            j = json.loads(b)
            self.tok, self.exp = j["access_token"], time.time() + int(j.get("expires_in", 3600))
        return self.tok

    def H(self, extra=None):
        h = {"Authorization": "Bearer " + self.token()}
        h.update(extra or {})
        return h

    def folder(self, name, parent=None):
        q = "mimeType='application/vnd.google-apps.folder' and trashed=false and name='%s'" % name.replace("'", "\\'")
        if parent:
            q += " and '%s' in parents" % parent
        st, b, _ = http("https://www.googleapis.com/drive/v3/files?fields=files(id,name)&q=" + urllib.parse.quote(q), headers=self.H())
        files = json.loads(b).get("files", []) if st == 200 else []
        if files:
            return files[0]["id"]
        meta = {"name": name, "mimeType": "application/vnd.google-apps.folder"}
        if parent:
            meta["parents"] = [parent]
        st, b, _ = http("https://www.googleapis.com/drive/v3/files?fields=id", json.dumps(meta).encode(), headers=self.H({"Content-Type": "application/json"}))
        if st != 200:
            raise RuntimeError("Drive folder create failed %s %s" % (st, b[:300]))
        return json.loads(b)["id"]

    def upload(self, name, parent, data):
        st, b, hd = http("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size,md5Checksum",
                         json.dumps({"name": name, "parents": [parent], "mimeType": "application/zip"}).encode(),
                         headers=self.H({"Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "application/zip"}))
        loc = hd.get("Location") or hd.get("location")
        if st != 200 or not loc:
            raise RuntimeError("Drive upload start failed %s %s" % (st, str(b)[:300]))
        st, b, _ = http(loc, data, method="PUT", headers=self.H({"Content-Type": "application/zip"}))
        if st not in (200, 201):
            raise RuntimeError("Drive upload failed %s %s" % (st, str(b)[:300]))
        return json.loads(b)


# ---------------- Cloudinary ----------------
def cld_get(url):
    st, b, _ = http(url, raw=True)
    return b if st == 200 else None



# ---------------- Cloudflare R2 (app v1.51+ screenshots: cldId = "r2:<key>") ----------------
R2_URL = "https://fs-shots.fsshots54b9c695.workers.dev"


def r2_key():
    k = os.environ.get("R2_UPLOAD_KEY", "")
    if not k:
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "maintenance", "r2_upload_key.txt")
        if os.path.exists(p):
            k = open(p, encoding="utf-8").read().strip()
    return k


def r2_delete(keys):
    """Delete R2 objects via the fs-shots Worker. Returns how many were deleted."""
    gone, k = 0, r2_key()
    if not keys or not k:
        return 0
    for i in range(0, len(keys), 500):
        part = keys[i:i + 500]
        req = urllib.request.Request(R2_URL + "/del", data=json.dumps({"keys": part}).encode(), method="POST",
                                     headers={"X-Key": k, "Content-Type": "application/json", "User-Agent": "fs-maintenance"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                gone += int(json.loads(r.read()).get("deleted", 0))
        except Exception as e:
            print("   R2 delete failed: %s" % e)
    return gone


def split_r2(ids):
    """(cloudinary ids, r2 keys)"""
    return [x for x in ids if not x.startswith("r2:")], [x[3:] for x in ids if x.startswith("r2:")]


def cld_delete(ids, rtype="image"):
    ids, r2 = split_r2(ids)
    r2_delete(r2)
    if not ids:
        return
    auth = base64.b64encode((env("CLD_API_KEY") + ":" + env("CLD_API_SECRET")).encode()).decode()
    for i in range(0, len(ids), 100):
        q = "&".join("public_ids[]=" + urllib.parse.quote(x) for x in ids[i:i + 100])
        http("https://api.cloudinary.com/v1_1/%s/resources/%s/upload?%s" % (CLOUD, rtype, q), method="DELETE",
             headers={"Authorization": "Basic " + auth})


# ---------------- archive one day ----------------
def day_bounds(day):
    d = dt.datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=IST)
    t0 = int(d.timestamp() * 1000)
    return t0, t0 + 86400000


def protected(dev):
    """⭐ hours, ⭐ days and ⭐ chats - everything inside them stays live."""
    hours = {r.get("hourStart") for r in (as_row(d) for d in run_query("/devices/" + dev, {
        "from": [{"collectionId": "hours"}], "where": ff("important", "EQUAL", True), "limit": 2000}))}
    days, chats = set(), set()
    for d in list_docs("/devices/" + dev + "/flags"):
        r = as_row(d)
        if r["id"].startswith("day_") and r.get("important"):
            days.add(r["id"][4:])
    for d in run_query("/devices/" + dev, {"from": [{"collectionId": "chatFlags"}], "where": ff("important", "EQUAL", True), "limit": 2000}):
        r = as_row(d)
        if r.get("key"):
            chats.add(r["key"])
    return hours, days, chats


def notif_key(n):
    conv = n.get("conv") or n.get("title") or n.get("app") or ""
    return (n.get("package") or n.get("app") or "") + "|" + str(conv).lower()


def archive_day(dev, devname, day, prot, drive, folder_id):
    t0, t1 = day_bounds(day)
    imp_hours, imp_days, imp_chats = prot
    if day in imp_days:
        log("   %s is a ⭐ day - kept live" % day)
        return None
    data = {c: range_docs(dev, c, t0 - (300000 if c == "events" else 0), t1) for c in COLLS}
    # bundled events whose first item is in the previous day but spill over: keep only those starting today
    data["events"] = [e for e in data["events"] if t0 <= (e.get("time") or 0) < t1]

    def keep(c, r):
        if r.get("important") or r.get("deleteGroup"):
            return True
        if c == "screens" and r.get("hourStart") in imp_hours:
            return True
        if c == "events" and any(it.get("important") for it in (r.get("items") or [])):
            return True
        if c == "notifications" and notif_key(r) in imp_chats:
            return True
        return False

    arch = {c: [r for r in rows if not keep(c, r)] for c, rows in data.items()}
    n_total = sum(len(v) for v in arch.values())
    if not n_total:
        return {"empty": True}

    buf = io.BytesIO()
    imgs, nimgs, missing = [], [], 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        # app v1.50+ bundles: one doc holds up to a minute of shots in `items` - archive each item's image
        shot_rows = []
        for s in arch["screens"]:
            if isinstance(s.get("items"), list):
                for it in s["items"]:
                    it["id"] = "%s_%s" % (s["id"], it.get("k", ""))
                    it.setdefault("time", it.get("t"))
                    shot_rows.append(it)
            else:
                shot_rows.append(s)
        for s in shot_rows:
            blob = None
            if s.get("cldId"):
                blob = cld_get(s.get("cldUrl") or "https://res.cloudinary.com/%s/image/upload/%s" % (CLOUD, s["cldId"]))
            elif s.get("image") or s.get("thumb"):
                blob = base64.b64decode(s.get("image") or s.get("thumb"))
            if blob:
                z.writestr("img/%s.%s" % (s["id"], s.get("fmt") or "webp"), blob, compress_type=zipfile.ZIP_STORED)
                s["_file"] = "img/%s.%s" % (s["id"], s.get("fmt") or "webp")
                if s.get("cldId"):
                    imgs.append(s["cldId"])
            else:
                missing += 1
            s.pop("image", None); s.pop("thumb", None)
        for n in arch["notifications"]:
            for f in ("img", "icon"):
                if n.get(f):
                    d = get_doc("/devices/%s/notifImages/%s" % (dev, n[f]))
                    if d:
                        r = as_row(d)
                        if r.get("image"):
                            z.writestr("nimg/%s.%s" % (n[f], r.get("fmt") or "webp"), base64.b64decode(r["image"]), compress_type=zipfile.ZIP_STORED)
                            n["_" + f + "File"] = "nimg/%s.%s" % (n[f], r.get("fmt") or "webp")
                            nimgs.append(n[f])
        for c, rows in arch.items():
            z.writestr("data/%s.json" % c, json.dumps([{k: v for k, v in r.items() if k != "_name"} for r in rows], ensure_ascii=False, separators=(",", ":")))
        manifest = {"version": 1, "device": dev, "deviceName": devname, "day": day, "from": t0, "to": t1,
                    "counts": {c: len(v) for c, v in arch.items()}, "missingImages": missing, "createdAt": int(time.time() * 1000)}
        z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=1))
    blob = buf.getvalue()
    md5 = hashlib.md5(blob).hexdigest()
    name = "%s_%s.zip" % ("".join(ch if ch.isalnum() or ch in "-_ " else "_" for ch in devname).strip() or dev[:8], day)
    log("   %s: %s items, %d images, zip %.1f MB" % (day, manifest["counts"], len(imgs), len(blob) / 1048576))
    if DRY:
        globals()["LAST_ZIP"] = blob
        return {"dry": True}

    meta = drive.upload(name, folder_id, blob)
    if str(meta.get("md5Checksum")) != md5 or int(meta.get("size", 0)) != len(blob):
        raise RuntimeError("Drive copy of %s did not verify - nothing deleted" % name)

    entry = {"fileId": meta["id"], "name": name, "bytes": len(blob), "counts": manifest["counts"], "at": manifest["createdAt"]}
    patch("/devices/%s/flags/archive_index" % dev, {"d_" + day.replace("-", "_"): entry})
    # hours docs of that day stay (they're the folder list) but say "archived"
    hw = []
    for h in run_query("/devices/" + dev, {"from": [{"collectionId": "hours"}], "where": {"compositeFilter": {"op": "AND", "filters": [
            ff("hourStart", "GREATER_THAN_OR_EQUAL", t0), ff("hourStart", "LESS_THAN", t1)]}}, "limit": 100}):
        hw.append({"update": {"name": h["name"], "fields": {"archived": enc(True), "archiveFile": enc(meta["id"])}},
                   "updateMask": {"fieldPaths": ["archived", "archiveFile"]}})
    if hw:
        commit(hw)
    # now delete the live copies
    dels = [{"delete": r["_name"]} for rows in arch.values() for r in rows]
    dels += [{"delete": DB + "/devices/%s/notifImages/%s" % (dev, i)} for i in nimgs]
    dels += [{"delete": DB + "/devices/%s/screenFull/%s" % (dev, s["id"])} for s in arch["screens"] if not s.get("cldId") and not s.get("items")]
    commit(dels)
    if imgs:
        cld_delete(imgs)
    return entry


def main():
    drive = None if DRY else Drive()
    root = None if DRY else drive.folder(FOLDER_NAME)
    today = dt.datetime.now(IST).date()
    cutoff_day = today - dt.timedelta(days=KEEP_DAYS)
    done = 0
    for d in list_docs("/devices"):
        dev = d["name"].rsplit("/", 1)[1]
        f = as_row(d)
        devname = f.get("displayName") or f.get("name") or dev[:8]
        if f.get("archivePaused"):
            continue
        idx = get_doc("/devices/%s/flags/archive_index" % dev)
        have = set(k[2:].replace("_", "-") for k in (idx or {}).get("fields", {}).keys() if k.startswith("d_"))
        log("[%s] %d day(s) already archived" % (devname, len(have)))
        sub = None if DRY else drive.folder(devname, root)
        prot, mine = None, 0
        for back in range(LOOKBACK, KEEP_DAYS, -1):     # oldest first
            day = (today - dt.timedelta(days=back)).isoformat()
            if day in have or day > cutoff_day.isoformat():
                continue
            t0, t1 = day_bounds(day)
            if not any(count(dev, c, t0, t1) for c in ("screens", "events", "notifications", "locations")):
                continue
            if prot is None:
                prot = protected(dev)
            r = archive_day(dev, devname, day, prot, drive, sub)
            if r and not r.get("empty") and not r.get("dry"):
                done += 1; mine += 1
                log("   archived %s -> Drive (%s)" % (day, r["name"]))
            if mine >= MAX_DAYS:
                break
        if not DRY:
            # The dashboard signs in to Drive with the same (public) OAuth client id.
            patch("/devices/%s/flags/archive_index" % dev, {"clientId": env("GDRIVE_CLIENT_ID"), "lastRun": int(time.time() * 1000)})
            # archiveEnabled: the phone stops its own 7-day deletion (the archive keeps everything).
            patch("/devices/" + dev, {"archiveEnabled": True, "archiveLastRun": int(time.time() * 1000)})
    log("Done: %d day file(s) archived, ~%d Firestore reads." % (done, reads))


if __name__ == "__main__":
    main()
