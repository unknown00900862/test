"""
Family Safety - maintenance job (runs on this computer, free).

Each run, for every device:
  1. RETENTION    Permanently deletes screenshots older than `retention_days` from Firestore AND
                  Cloudinary. Keeps anything flagged important (the screenshot, its hour folder,
                  or its whole day). Fixes the hour-folder counts afterwards.
  2. MIGRATION    Moves screenshots still stored as base64 inside Firestore into Cloudinary
                  (newest first), leaving only a tiny cldId/cldUrl on the grid doc - the same shape
                  the new app writes. This is what makes old folders load fast.
  3. CDN CLEANUP  Deletes Cloudinary images the dashboard queued in devices/{id}/cldTrash when
                  screenshots were permanently purged from the recycle bin.

Every run is capped (config *_budget_per_run) so it never eats the free daily Firestore quota the
phone and the dashboard also need. It is resumable: progress lives in state.json, so the next run
continues where this one stopped. If the daily quota runs out mid-run it stops cleanly.

Usage:
  python fs_maintenance.py --dry-run     count only, change nothing
  python fs_maintenance.py               do the work
"""
import base64, datetime, hashlib, json, os, re, sys, threading, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

try: sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception: pass

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = json.load(open(os.path.join(HERE, "config.json"), encoding="utf-8"))
STATE_PATH = os.path.join(HERE, "state.json")
LOG_PATH = os.path.join(HERE, "maintenance.log")
LOCK_PATH = os.path.join(HERE, "maintenance.lock")
CONFIG_KT = os.path.join(HERE, "..", "app", "src", "main", "java", "com", "example", "familysafety", "Config.kt")

API_KEY = "AIzaSyA3LczZSCPi-Kzpewa7lCVZfrp58_9OZNw"
PROJECT = "family-safety-82898"
DB = "projects/%s/databases/(default)/documents" % PROJECT
API = "https://firestore.googleapis.com/v1/"
DRY = "--dry-run" in sys.argv
CLD_AUTH = "Basic " + base64.b64encode(("%s:%s" % (CFG["api_key"], CFG["api_secret"])).encode()).decode()
# Only the small fields are pulled when scanning (the base64 image is fetched just when migrating).
SEL = {"fields": [{"fieldPath": p} for p in ("time", "important", "cldId", "cldFolder", "thumbFmt", "fmt", "batch", "items")]}
WORKERS = int(CFG.get("parallel_uploads", 6))   # images moved at the same time
_lock = threading.Lock()
_move_blocked = threading.Event()   # set when Cloudinary's Admin API hourly limit is hit


def log(msg):
    line = "%s  %s" % (datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg)
    print(line, flush=True)
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


class QuotaExhausted(Exception):
    pass


class BudgetReached(Exception):
    pass


def http(url, data=None, method=None, headers=None, tries=5):
    """(status, body). Raises QuotaExhausted when Firestore's free daily quota is used up."""
    for a in range(tries):
        req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            body = e.read()
            if e.code == 429 and b"Quota exceeded" in body:
                raise QuotaExhausted()
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(4 * (a + 1))
                continue
            return e.code, body
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError):
            time.sleep(4 * (a + 1))
    return 0, b""


class Auth:
    """Signs in with the app's own account (from Config.kt) and refreshes the token hourly."""
    def __init__(self):
        src = open(CONFIG_KT, encoding="utf-8", errors="ignore").read()
        self.email = re.search(r'LOGIN_EMAIL\s*=\s*"([^"]+)"', src).group(1)
        self.pw = re.search(r'LOGIN_PASSWORD\s*=\s*"([^"]+)"', src).group(1)
        self._signin()

    def _signin(self):
        st, b = http("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + API_KEY,
                     data=json.dumps({"email": self.email, "password": self.pw, "returnSecureToken": True}).encode(),
                     headers={"Content-Type": "application/json"})
        if st != 200:
            raise SystemExit("Sign-in failed: %s %s" % (st, b[:200]))
        j = json.loads(b)
        self.id, self.refresh, self.t0 = j["idToken"], j["refreshToken"], time.time()

    def token(self):
        if time.time() - self.t0 > 50 * 60:
            st, b = http("https://securetoken.googleapis.com/v1/token?key=" + API_KEY,
                         data=urllib.parse.urlencode({"grant_type": "refresh_token", "refresh_token": self.refresh}).encode(),
                         headers={"Content-Type": "application/x-www-form-urlencoded"})
            if st == 200:
                j = json.loads(b)
                self.id, self.refresh, self.t0 = j["id_token"], j["refresh_token"], time.time()
            else:
                self._signin()
        return self.id


def dec(v):
    if "stringValue" in v: return v["stringValue"]
    if "integerValue" in v: return int(v["integerValue"])
    if "doubleValue" in v: return float(v["doubleValue"])
    if "booleanValue" in v: return v["booleanValue"]
    if "mapValue" in v: return {k: dec(x) for k, x in v["mapValue"].get("fields", {}).items()}
    if "arrayValue" in v: return [dec(x) for x in v["arrayValue"].get("values", [])]
    return None


def fields(doc):
    return {k: dec(v) for k, v in doc.get("fields", {}).items()}


def ival(n): return {"integerValue": str(int(n))}
def ff(field, op, value): return {"fieldFilter": {"field": {"fieldPath": field}, "op": op, "value": value}}
def AND(*f): return {"compositeFilter": {"op": "AND", "filters": list(f)}}
def order(field, desc=False): return {"field": {"fieldPath": field}, "direction": "DESCENDING" if desc else "ASCENDING"}
def after(doc, key):
    return {"values": [doc.get("fields", {}).get(key, {"integerValue": "0"}), {"referenceValue": doc["name"]}], "before": False}
def name_of(dev, coll, did): return DB + "/devices/%s/%s/%s" % (dev, coll, did)
def last_id(doc): return doc["name"].rsplit("/", 1)[1]


class FS:
    def __init__(self, auth):
        self.auth, self.reads, self.writes, self.deletes = auth, 0, 0, 0

    def H(self):
        return {"Authorization": "Bearer " + self.auth.token(), "Content-Type": "application/json"}

    def guard(self):
        if self.reads >= CFG["read_budget_per_run"]:
            raise BudgetReached()

    def query(self, parent, sq):
        self.guard()
        st, b = http(API + DB + parent + ":runQuery", data=json.dumps({"structuredQuery": sq}).encode(), headers=self.H())
        if st != 200:
            raise RuntimeError("query failed %s %s" % (st, b[:300]))
        docs = [x["document"] for x in json.loads(b) if "document" in x]
        with _lock: self.reads += max(1, len(docs))
        return docs

    def get(self, path):
        self.guard()
        st, b = http(API + DB + path, headers=self.H())
        with _lock: self.reads += 1
        if st == 404:
            return None
        if st != 200:
            raise RuntimeError("get failed %s %s" % (st, b[:300]))
        return json.loads(b)

    def list(self, path, page=300):
        out, tok = [], None
        while True:
            self.guard()
            url = API + DB + path + "?pageSize=%d" % page + ("&pageToken=" + urllib.parse.quote(tok) if tok else "")
            st, b = http(url, headers=self.H())
            if st == 404:
                return out
            if st != 200:
                raise RuntimeError("list failed %s %s" % (st, b[:300]))
            j = json.loads(b)
            docs = j.get("documents", [])
            self.reads += max(1, len(docs))
            out += docs
            tok = j.get("nextPageToken")
            if not tok:
                return out

    def commit(self, writes):
        for i in range(0, len(writes), 400):
            part = writes[i:i + 400]
            st, b = http(API + DB + ":commit", data=json.dumps({"writes": part}).encode(), headers=self.H())
            if st != 200:
                raise RuntimeError("commit failed %s %s" % (st, b[:300]))
            with _lock:
                for w in part:
                    if "delete" in w: self.deletes += 1
                    else: self.writes += 1


# ---------------- Cloudinary ----------------
def folder_for(devname, t_ms):
    """Media Library folder mirroring the dashboard: familysafety/<device>/<YYYY-MM-DD>/<HH-00>."""
    dt = datetime.datetime.fromtimestamp((t_ms or 0) / 1000)   # this PC's local time (IST), same as the phones
    safe = re.sub(r"[^A-Za-z0-9 _-]+", "_", devname or "device").strip() or "device"
    return "familysafety/%s/%s/%s" % (safe, dt.strftime("%Y-%m-%d"), dt.strftime("%H-00"))


def cld_upload(data_uri, folder):
    """Upload one image. v1.51: to Cloudflare R2 (returns ("r2:<key>", url)); Cloudinary only if R2 fails.
    Cloudinary: signed upload straight into `folder` (the app's unsigned uploads can't choose a folder)."""
    k = r2_key()
    if k:
        try:
            head, b64 = data_uri.split(",", 1)
            ctype = head[5:].split(";")[0] or "image/webp"
            dev = re.sub(r"[^A-Za-z0-9_-]+", "_", folder.split("/")[1] if "/" in folder else "pc")
            req = urllib.request.Request(R2_URL + "/u?dev=%s&t=%d" % (dev, int(time.time() * 1000)), data=base64.b64decode(b64),
                                         method="PUT", headers={"X-Key": k, "Content-Type": ctype, "User-Agent": "fs-maintenance"})
            with urllib.request.urlopen(req, timeout=60) as r:
                j = json.loads(r.read())
            if j.get("key"):
                return ("r2:" + j["key"], j["url"])
        except Exception as e:
            log("   R2 upload failed (%s) - trying Cloudinary" % e)
    ts = str(int(time.time()))
    sig = hashlib.sha1(("asset_folder=%s&timestamp=%s%s" % (folder, ts, CFG["api_secret"])).encode()).hexdigest()
    body = urllib.parse.urlencode({"file": data_uri, "asset_folder": folder, "timestamp": ts,
                                   "api_key": CFG["api_key"], "signature": sig}).encode()
    st, b = http("https://api.cloudinary.com/v1_1/%s/image/upload" % CFG["cloud"], data=body,
                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    if st != 200:
        return None
    j = json.loads(b)
    return (j["public_id"], j.get("secure_url", "")) if j.get("public_id") else None


def cld_move(public_id, folder):
    """Move an existing image into `folder`. Returns True / False, or None if the hourly limit is hit."""
    if _move_blocked.is_set():
        return None
    st, b = http("https://api.cloudinary.com/v1_1/%s/resources/image/upload/%s" % (CFG["cloud"], urllib.parse.quote(public_id, safe="")),
                 data=urllib.parse.urlencode({"asset_folder": folder}).encode(), method="POST",
                 headers={"Authorization": CLD_AUTH, "Content-Type": "application/x-www-form-urlencoded"}, tries=2)
    if st == 200:
        return True
    if st == 420 or st == 429:
        _move_blocked.set()
        log("   Cloudinary hourly move limit reached - the rest move on the next run")
        return None
    return False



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


def r2_deldev(dev):
    """Delete EVERY screenshot of one device (prefix s/<dev>/) via the Worker. Returns how many."""
    k = r2_key()
    if not k:
        return 0
    req = urllib.request.Request(R2_URL + "/deldev", data=json.dumps({"dev": dev}).encode(), method="POST",
                                 headers={"X-Key": k, "Content-Type": "application/json", "User-Agent": "fs-maintenance"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return int(json.loads(r.read()).get("deleted", 0))
    except Exception as e:
        print("   R2 deldev failed: %s" % e)
        return 0


def split_r2(ids):
    """(cloudinary ids, r2 keys)"""
    return [x for x in ids if not x.startswith("r2:")], [x[3:] for x in ids if x.startswith("r2:")]


def cld_delete(ids, resource_type="image"):
    # Audio/video assets live under Cloudinary's "video" resource type; images under "image".
    ids, r2 = split_r2(ids)
    gone = r2_delete(r2)
    for i in range(0, len(ids), 100):
        part = ids[i:i + 100]
        q = "&".join("public_ids[]=" + urllib.parse.quote(x, safe="") for x in part)
        st, b = http("https://api.cloudinary.com/v1_1/%s/resources/%s/upload?%s" % (CFG["cloud"], resource_type, q),
                     method="DELETE", headers={"Authorization": CLD_AUTH})
        if st == 200:
            gone += len(part)
        else:
            log("   Cloudinary delete failed (%s): %s %s" % (resource_type, st, b[:200]))
    return gone


def cld_usage():
    st, b = http("https://api.cloudinary.com/v1_1/%s/usage" % CFG["cloud"], headers={"Authorization": CLD_AUTH})
    return json.loads(b) if st == 200 else {}


# ---------------- state ----------------
def load_state():
    try:
        with open(STATE_PATH, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_state(s):
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(s, f, indent=2)
    os.replace(tmp, STATE_PATH)


# ---------------- work ----------------
def important_days(fs, dev):
    days = set()
    for d in fs.list("/devices/%s/flags" % dev):
        did = last_id(d)
        if did.startswith("day_") and fields(d).get("important"):
            days.add(did[4:])
    return days


def migrate_one(fs, dev, devname, sid, sf):
    """One screenshot: base64 -> Cloudinary (into its day/hour folder), or, if it's already on
    Cloudinary but not yet foldered, move it into its folder. Returns 'migrated'/'moved'/None."""
    if sf.get("batch") or sf.get("items"):
        return None   # app v1.50+ bundle: every item is already on Cloudinary
    folder = folder_for(devname, sf.get("time"))
    if sf.get("cldId"):
        if sf["cldId"].startswith("r2:") or sf.get("cldFolder") == folder:   # R2 has no folders to move into
            return None
        if not cld_move(sf["cldId"], folder):
            return None
        try:
            fs.commit([{"update": {"name": name_of(dev, "screens", sid), "fields": {"cldFolder": {"stringValue": folder}}},
                        "updateMask": {"fieldPaths": ["cldFolder"]}, "currentDocument": {"exists": True}}])
        except RuntimeError:
            return None
        return "moved"
    fmt, img = sf.get("fmt") or "jpeg", None
    split = bool(sf.get("thumbFmt"))
    if split:   # full image lives in screenFull/{id}
        d = fs.get("/devices/%s/screenFull/%s" % (dev, sid))
        if d:
            f = fields(d); img = f.get("image"); fmt = f.get("fmt") or "webp"
    if not img:  # oldest shots keep the full image inline on the grid doc
        d = fs.get("/devices/%s/screens/%s?mask.fieldPaths=image&mask.fieldPaths=fmt" % (dev, sid))
        if d:
            f = fields(d); img = f.get("image"); fmt = f.get("fmt") or fmt
    if not img:
        return False
    up = cld_upload("data:image/%s;base64,%s" % (fmt, img), folder)
    if not up:
        return None
    pid, url = up
    writes = [{"update": {"name": name_of(dev, "screens", sid),
                          "fields": {"cldId": {"stringValue": pid}, "cldUrl": {"stringValue": url},
                                     "cldFolder": {"stringValue": folder}}},
               "updateMask": {"fieldPaths": ["cldId", "cldUrl", "cldFolder", "image", "thumb", "thumbFmt"]},
               "currentDocument": {"exists": True}}]
    if split:
        writes.append({"delete": name_of(dev, "screenFull", sid)})
    try:
        fs.commit(writes)
    except RuntimeError:     # screenshot was deleted meanwhile - drop the upload we just made
        cld_delete([pid])
        return None
    return "migrated"


def retention(fs, dev, cutoff, budget, imp_days):
    """Delete screenshots older than cutoff (keeping important ones). Returns (deleted, kept_ids)."""
    deleted, keep_migrate, cur = 0, [], None
    while deleted < budget:
        sq = {"from": [{"collectionId": "hours"}], "where": ff("hourStart", "LESS_THAN", ival(cutoff)),
              "orderBy": [order("hourStart"), order("__name__")], "limit": 100}
        if cur: sq["startAt"] = cur
        hours = fs.query("/devices/%s" % dev, sq)
        if not hours:
            break
        cur = after(hours[-1], "hourStart")
        for h in hours:
            if deleted >= budget:
                break
            hf = fields(h)
            hs = hf.get("hourStart")
            if hs is None or hf.get("important") or hf.get("day") in imp_days:
                continue   # protected folder
            he = hf.get("hourEnd") or hs + 3600000
            writes, cld_ids, kept, n, scur = [], [], 0, 0, None
            while True:
                sq2 = {"from": [{"collectionId": "screens"}], "select": SEL,
                       "where": AND(ff("time", "GREATER_THAN_OR_EQUAL", ival(hs)), ff("time", "LESS_THAN", ival(he))),
                       "orderBy": [order("time"), order("__name__")], "limit": 300}
                if scur: sq2["startAt"] = scur
                shots = fs.query("/devices/%s" % dev, sq2)
                if not shots:
                    break
                scur = after(shots[-1], "time")
                for s in shots:
                    sf, sid = fields(s), last_id(s)
                    if sf.get("important"):
                        kept += 1
                        if not sf.get("cldId"): keep_migrate.append((sid, sf))
                        continue
                    writes.append({"delete": s["name"]}); n += 1
                    if sf.get("thumbFmt") and not sf.get("cldId"):
                        writes.append({"delete": name_of(dev, "screenFull", sid)})
                    if sf.get("cldId"):
                        cld_ids.append(sf["cldId"])
                    for it in (sf.get("items") or []):   # app v1.50+ bundle
                        if isinstance(it, dict) and it.get("cldId"):
                            cld_ids.append(it["cldId"])
                if len(shots) < 300:
                    break
            if kept == 0:
                writes.append({"delete": h["name"]})
            elif n:
                writes.append({"update": {"name": h["name"], "fields": {"count": ival(kept)}},
                               "updateMask": {"fieldPaths": ["count"]}})
            if writes:
                fs.commit(writes)
            if cld_ids:
                cld_delete(cld_ids)
            deleted += n
        if len(hours) < 100:
            break
    return deleted, keep_migrate


def migrate(fs, dev, devname, st, cutoff, run_start, budget):
    """Phase A: new arrivals since the last run (oldest->newest). Phase B: the backlog, newest first.
    Each page of up to 200 screenshots is processed WORKERS at a time."""
    tally = {"migrated": 0, "moved": 0}

    def page(docs):
        """Process one page in parallel; returns how many docs (from the front) were handled."""
        room = budget - tally["migrated"]
        batch = docs[:max(0, room)] if room < len(docs) else docs
        if not batch:
            return 0
        with ThreadPoolExecutor(max_workers=WORKERS) as pool:
            res = list(pool.map(lambda d: migrate_one(fs, dev, devname, last_id(d), fields(d)), batch))
        before = tally["migrated"]
        for r in res:
            if r: tally[r] += 1
        if tally["migrated"] // 50 > before // 50 or (tally["moved"] and tally["moved"] % 100 < WORKERS):
            log("   %d moved to Cloudinary, %d put into folders..." % (tally["migrated"], tally["moved"]))
        return len(batch)

    top = st.get("top")
    if top is not None:
        cur = None
        while tally["migrated"] < budget:
            sq = {"from": [{"collectionId": "screens"}], "select": SEL,
                  "where": ff("time", "GREATER_THAN_OR_EQUAL", ival(top)),
                  "orderBy": [order("time"), order("__name__")], "limit": 200}
            if cur: sq["startAt"] = cur
            docs = fs.query("/devices/%s" % dev, sq)
            if not docs:
                st["top"] = run_start
                break
            n = page(docs)
            if n: st["top"] = fields(docs[n - 1]).get("time", st["top"])
            if n < len(docs):
                break   # budget reached mid-page
            cur = after(docs[-1], "time")
            if len(docs) < 200:
                st["top"] = run_start
                break
    else:
        st["top"] = run_start       # first run: arrivals after this moment are handled next run
        st["deep"] = run_start

    if not st.get("deep_done"):
        upper, cur = st.get("deep", run_start), None
        while tally["migrated"] < budget:
            sq = {"from": [{"collectionId": "screens"}], "select": SEL,
                  "where": AND(ff("time", "LESS_THAN_OR_EQUAL", ival(upper)), ff("time", "GREATER_THAN_OR_EQUAL", ival(cutoff))),
                  "orderBy": [order("time", True), order("__name__", True)], "limit": 200}
            if cur: sq["startAt"] = cur
            docs = fs.query("/devices/%s" % dev, sq)
            if not docs:
                st["deep_done"] = True
                break
            n = page(docs)
            if n: st["deep"] = fields(docs[n - 1]).get("time", st.get("deep"))
            if n < len(docs):
                break
            cur = after(docs[-1], "time")
            if len(docs) < 200:
                st["deep_done"] = True
                break
    return tally["migrated"], tally["moved"]


def cdn_trash(fs, dev):
    docs = fs.list("/devices/%s/cldTrash" % dev)
    ids, vids, writes = [], [], []
    for d in docs:
        f = fields(d)
        ids += [x for x in (f.get("ids") or []) if x]          # image assets (screenshots)
        vids += [x for x in (f.get("vids") or []) if x]        # video/audio assets (media)
        writes.append({"delete": d["name"]})
    if ids:
        cld_delete(ids, "image")
    if vids:
        cld_delete(vids, "video")
    if writes:
        fs.commit(writes)
    return len(ids) + len(vids)


def cld_wipe(fs):
    """Process the top-level cldWipe queue written by the dashboard's "Delete this device":
       delete the device's whole R2 screenshot prefix + any queued Cloudinary image/video ids,
       then remove each queue doc. Returns how many CDN files were removed."""
    try:
        docs = fs.list("/cldWipe")
    except Exception as e:
        print("   cldWipe list failed: %s" % e)
        return 0
    gone, writes = 0, []
    for d in docs:
        f = fields(d)
        dev = f.get("dev") or ""
        if f.get("r2Prefix") and dev:
            n = r2_deldev(dev)
            gone += n
            log("   device wipe [%s]: removed %d screenshots from R2" % (dev, n))
        ids = [x for x in (f.get("ids") or []) if x]
        vids = [x for x in (f.get("vids") or []) if x]
        if ids:
            gone += cld_delete(ids, "image")
        if vids:
            gone += cld_delete(vids, "video")
        writes.append({"delete": d["name"]})
    if writes:
        fs.commit(writes)
    return gone


def summary(fs, dev, now, cutoff, imp_days):
    old = recent = last24 = old_hours = 0
    for h in fs.list("/devices/%s/hours" % dev):
        f = fields(h)
        hs, c = f.get("hourStart") or 0, max(0, f.get("count") or 0)
        if hs < cutoff:
            if not (f.get("important") or f.get("day") in imp_days):
                old += c; old_hours += 1
        else:
            recent += c
        if hs >= now - 86400000:
            last24 += c
    return old, old_hours, recent, last24


def main():
    if not DRY:
        if os.path.exists(LOCK_PATH) and time.time() - os.path.getmtime(LOCK_PATH) < 3 * 3600:
            log("Another run is in progress (maintenance.lock) - exiting."); return
        open(LOCK_PATH, "w").write(str(os.getpid()))
    try:
        run()
    finally:
        if not DRY and os.path.exists(LOCK_PATH):
            os.remove(LOCK_PATH)


def run():
    t0 = time.time()
    now = int(t0 * 1000)
    cutoff = now - CFG["retention_days"] * 86400000
    log("=" * 60)
    log("%s run - keeping the last %d days (older than %s)" % (
        "DRY" if DRY else "Maintenance", CFG["retention_days"],
        datetime.datetime.fromtimestamp(cutoff / 1000).strftime("%Y-%m-%d %H:%M")))
    auth = Auth()
    fs = FS(auth)
    state = load_state()
    mig_left, del_left = CFG["migrate_budget_per_run"], CFG["delete_budget_per_run"]
    if "--no-delete" in sys.argv:   # migrate only; skip the 30-day retention deletes this run
        del_left = 0
        log("--no-delete: retention deletes skipped this run")
    try:
        devices = [(last_id(d), fields(d).get("displayName") or fields(d).get("name") or "") for d in fs.list("/devices", 100)]
        log("Devices: %s" % ", ".join("%s (%s)" % (n, i) for i, n in devices))

        if DRY:
            for dev, nm in devices:
                imp = important_days(fs, dev)
                old, oh, recent, last24 = summary(fs, dev, now, cutoff, imp)
                log("[%s]" % (nm or dev))
                log("   older than %d days (to delete): ~%d screenshots in %d hour folders" % (CFG["retention_days"], old, oh))
                log("   within %d days (to move to Cloudinary): ~%d screenshots" % (CFG["retention_days"], recent))
                log("   captured in the last 24h: ~%d  (=> about %.1f GB/month at ~60 KB each)" % (last24, last24 * 30 * 60 / 1e6))
                log("   runs needed: delete ~%d, migrate ~%d (at %d / %d per run)" % (
                    -(-old // max(1, del_left)), -(-recent // max(1, mig_left)), del_left, mig_left))
            u = cld_usage()
            if u:
                log("Cloudinary: %.2f of %.0f credits used this month, %d assets stored" % (
                    u.get("credits", {}).get("usage", 0), u.get("credits", {}).get("limit", 0), u.get("resources", 0)))
            return

        # one-time: remove the leftover docs of the deleted test device
        if not state.get("_test_cleanup_done"):
            w = [{"delete": d["name"]} for c in ("screens", "hours") for d in fs.list("/devices/webtest-cloudinary/%s" % c)]
            if w: fs.commit(w)
            state["_test_cleanup_done"] = True
            save_state(state)

        skip = set(CFG.get("skip_devices", []))
        for dev, nm in devices:
            if dev in skip:
                log("[%s] skipped (listed in skip_devices)" % (nm or dev))
                continue
            st = state.setdefault(dev, {})
            log("[%s]" % (nm or dev))
            imp = important_days(fs, dev)
            if del_left > 0:
                n, keep = retention(fs, dev, cutoff, del_left, imp)
                del_left -= n
                log("   retention: deleted %d screenshots older than %d days" % (n, CFG["retention_days"]))
                for sid, sf in keep:   # important ones that are kept also move to the CDN
                    if mig_left <= 0: break
                    if migrate_one(fs, dev, nm, sid, sf) == "migrated": mig_left -= 1
            if mig_left > 0:
                m, mv = migrate(fs, dev, nm, st, cutoff, now, mig_left)
                mig_left -= m
                save_state(state)
                log("   migration: moved %d screenshots to Cloudinary, put %d into day/hour folders%s" % (
                    m, mv, " (backlog done)" if st.get("deep_done") else ""))
            t = cdn_trash(fs, dev)
            if t: log("   CDN cleanup: removed %d purged images from Cloudinary" % t)
            save_state(state)
        # Device wipes requested from the dashboard (top-level, survives the device being deleted).
        w = cld_wipe(fs)
        if w: log("Device wipes: removed %d cloud files (R2 + Cloudinary)." % w)
    except QuotaExhausted:
        log("Firestore's free daily quota is used up - stopping here. The next run continues where this one left off.")
    except BudgetReached:
        log("Reached this run's read budget (%d) - stopping here to leave quota for the phone and dashboard." % CFG["read_budget_per_run"])
    finally:
        save_state(state)
        log("Done in %.1f min. Firestore: %d reads, %d writes, %d deletes." % ((time.time() - t0) / 60, fs.reads, fs.writes, fs.deletes))


if __name__ == "__main__":
    main()
