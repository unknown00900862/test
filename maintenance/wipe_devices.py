"""
One-off: permanently wipe ALL data for the 'mom' and 'dad' devices (approved by the user 2026-11-27)
and switch their screenshot capture off. The device entries themselves are kept so the capture-off
setting reaches the phones (they are still running the app).

Safety: refuses to run unless each device id's displayName matches the expected name.
Usage:  python wipe_devices.py --dry-run   (counts only)
        python wipe_devices.py             (deletes)
"""
import json, sys, time, urllib.parse
import fs_maintenance as m

TARGETS = {"32acaaa9-5ad9-4899-99b0-3c2bb976c666": "mom", "710ff504-a244-4277-80cb-1041c1e0bd76": "dad"}
SUBS = ["screens", "screenFull", "hours", "notifications", "notifImages", "media", "callAudio", "appCalls",
        "callLogs", "activity", "locations", "geofences", "geofenceEvents", "flags", "commands",
        "recycleBin", "cldTrash", "chatFlags"]
WITH_PARTS = {"media", "callAudio"}   # these keep chunks in a `parts` sub-collection
DRY = "--dry-run" in sys.argv


def names(fs, path):
    """List docs at path, pulling only the tiny cldId field (never the base64 payloads)."""
    out, tok = [], None
    while True:
        url = m.API + m.DB + path + "?pageSize=300&mask.fieldPaths=cldId" + ("&pageToken=" + urllib.parse.quote(tok) if tok else "")
        st, b = m.http(url, headers=fs.H())
        if st == 404:
            return out
        if st != 200:
            raise RuntimeError("list %s failed %s %s" % (path, st, b[:200]))
        j = json.loads(b)
        docs = j.get("documents", [])
        fs.reads += max(1, len(docs))
        out += docs
        tok = j.get("nextPageToken")
        if not tok:
            return out


def paced_commit(fs, writes):
    """Delete in 400-op batches with a pause, retrying when Firestore's burst limit kicks in."""
    for i in range(0, len(writes), 400):
        for attempt in range(6):
            try:
                fs.commit(writes[i:i + 400]); break
            except m.QuotaExhausted:
                m.log("   burst limit hit - pausing 60s"); time.sleep(60)
        else:
            raise m.QuotaExhausted()
        time.sleep(1)


def main():
    fs = m.FS(m.Auth())
    # safety check: ids must still belong to the expected devices
    for dev, want in TARGETS.items():
        d = fs.get("/devices/%s" % dev)
        got = (m.fields(d).get("displayName") or m.fields(d).get("name") or "") if d else None
        if (got or "").strip().lower() != want:
            raise SystemExit("ABORT: device %s is named %r, expected %r - nothing deleted." % (dev, got, want))

    m.log("=" * 60)
    m.log("%s wipe of devices: %s" % ("DRY" if DRY else "PERMANENT", ", ".join(TARGETS.values())))
    for dev, nm in TARGETS.items():
        if not DRY:   # switch screenshots off first so new ones stop arriving
            paced_commit(fs, [{"update": {"name": m.DB + "/devices/" + dev, "fields": {
                "captureIntervalMs": m.ival(0), "captureOnClick": {"booleanValue": False},
                "binCount": m.ival(0), "locResetAt": m.ival(int(time.time() * 1000))}},
                "updateMask": {"fieldPaths": ["captureIntervalMs", "captureOnClick", "binCount", "locResetAt"]}}])
        cld_ids, total, per, cld_total = [], 0, [], 0
        for coll in SUBS:
            docs = names(fs, "/devices/%s/%s" % (dev, coll))
            if not docs:
                continue
            writes = []
            for d in docs:
                cid = m.fields(d).get("cldId")
                if cid: cld_ids.append(cid)
                if coll in WITH_PARTS:
                    parts = names(fs, "/devices/%s/%s/%s/parts" % (dev, coll, m.last_id(d)))
                    writes += [{"delete": p["name"]} for p in parts]
                writes.append({"delete": d["name"]})
            per.append("%s=%d" % (coll, len(docs)))
            total += len(writes)
            if not DRY:
                paced_commit(fs, writes)
                if cld_ids:   # delete the CDN copies right away, so an interrupted run can't orphan them
                    m.cld_delete(cld_ids); cld_total += len(cld_ids); cld_ids = []
        m.log("[%s] %s %d records (%s); Cloudinary images: %d" % (
            nm, "would delete" if DRY else "deleted", total, ", ".join(per) or "nothing", len(cld_ids) if DRY else cld_total))
    m.log("Wipe done. Firestore: %d reads, %d deletes." % (fs.reads, fs.deletes))


if __name__ == "__main__":
    try:
        main()
    except m.QuotaExhausted:
        m.log("Firestore daily quota used up - run wipe_devices.py again after 1:30 PM IST to finish.")
