"""Publish Cloudinary usage to the dashboard's "Storage & cleanup" page.

Cloudinary's usage API needs the private API secret, which must never be in the browser, so this
small PC job reads it (from config.json, like fs_maintenance.py) and writes a summary into each
device document as `cldUsage`. Costs 1 Firestore read per device + 1 write per device.

Run:  python push_usage.py
"""
import json
import time

import fs_maintenance as m


def main():
    u = m.cld_usage()
    cred = u.get("credits") or {}
    summary = {
        "credits": float(cred.get("usage", 0) or 0),
        "limit": float(cred.get("limit", 25) or 25),
        "storage": int((u.get("storage") or {}).get("usage", 0) or 0),
        "bandwidth": int((u.get("bandwidth") or {}).get("usage", 0) or 0),
        "transformations": int((u.get("transformations") or {}).get("usage", 0) or 0),
        "resources": int(u.get("resources", 0) or 0),
        "at": int(time.time() * 1000),
    }
    print("Cloudinary:", json.dumps(summary))

    def enc(v):
        if isinstance(v, float):
            return {"doubleValue": v}
        return {"integerValue": str(v)}

    fs = m.FS(m.Auth())
    devs = fs.list("/devices")
    writes = []
    for d in devs:
        writes.append({
            "update": {"name": d["name"], "fields": {"cldUsage": {"mapValue": {"fields": {k: enc(v) for k, v in summary.items()}}}}},
            "updateMask": {"fieldPaths": ["cldUsage"]},
        })
    fs.commit(writes)
    print("Written to", len(writes), "device docs.")


if __name__ == "__main__":
    try:
        main()
    except m.QuotaExhausted:
        print("Firestore daily write limit is used up - run again after it resets (1:30 PM IST).")
