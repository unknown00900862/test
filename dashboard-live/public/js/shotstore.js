// Screenshots live in devices/{dev}/screens in two shapes:
//   • one doc per screenshot                                        (app ≤ v1.49, and on every app
//     version for "Capture now", ⭐ deletion-evidence shots and the no-Cloudinary fallback)
//   • one "bundle" doc per minute per hour folder:                  (app v1.50+)
//       {batch:true, time (first), timeEnd, hourStart, day, n, important?, items:[{k,t,cldId,cldUrl,pkg,category,type,name,important?}]}
// A bundle costs ONE write for up to a minute of screenshots, so the number of screenshots no longer
// decides how fast the free 20,000-writes-a-day limit is used up.
//
// Every reader goes through here and gets the same flat rows either way. A bundled row's id is
// "b~<docId>~<itemKey>" (same scheme as evstore.js) so actions.js can edit/delete it inside its bundle.
// Bundles never cross an hour boundary and span ≤ ~1 min, so hour-folder queries are exact; other
// ranges look SPAN wider and filter the items.
import { sub, getDocs, query, where, orderBy, limit, startAfter, getAggregateFromServer, getCountFromServer, count, sum, average } from "./fb.js";

const SPAN = 3 * 60000;
function hourStartOf(t) { const d = new Date(t); d.setMinutes(0, 0, 0); return d.getTime(); }
const timeLabel = (t) => new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });

/** One stored doc (with id) -> flat screenshot rows. */
export function expandShot(d) {
  if (!Array.isArray(d.items)) return [d];
  return d.items.map((it) => {
    const t = it.t || d.time || 0;
    return { fmt: "webp", type: "screenshot", name: timeLabel(t), ...it, id: "b~" + d.id + "~" + it.k, time: t, hourStart: hourStartOf(t), _batch: d.id };
  });
}
export const expandShots = (docs) => docs.flatMap(expandShot);
/** QuerySnapshot -> flat rows. */
export const shotRows = (snap) => expandShots(snap.docs.map((d) => ({ id: d.id, ...d.data() })));

/** Real number of screenshots matched by a query (bundles count their items). 1 aggregation read.
 *  total = docs − bundles + Σn, where bundles = Σn / avg(n) (sum/average skip docs without `n`). */
export async function countShots(q, strict = false) {
  let a;
  try { a = (await getAggregateFromServer(q, { c: count(), s: sum("n"), a: average("n") })).data(); }
  catch (e) { if (strict) throw e; return (await getCountFromServer(q)).data().count; }   // sum/avg refused -> plain doc count (approximate)
  const s = a.s || 0, avg = a.a || 0;
  const bundles = avg ? Math.round(s / avg) : 0;
  return Math.max(0, (a.c || 0) - bundles + s);
}
/** Screenshots with from <= time < to. */
/** strict: throw instead of falling back to an approximate doc count (used where the result is WRITTEN back). */
export const countShotsRange = (dev, from, to, strict = false) =>
  countShots(query(sub(dev, "screens"), where("time", ">=", from), where("time", "<", to)), strict);

/** All screenshots with from <= time < to (oldest first unless desc). maxDocs caps stored docs read. */
export async function shotsRange(dev, from, to, maxDocs = 3000, desc = false) {
  const out = []; let cur = null, n = 0;
  for (;;) {
    let q = query(sub(dev, "screens"), where("time", ">=", from - SPAN), where("time", "<", to), orderBy("time", desc ? "desc" : "asc"), limit(500));
    if (cur) q = query(q, startAfter(cur));
    const snap = await getDocs(q);
    out.push(...shotRows(snap));
    n += snap.size;
    if (snap.size < 500 || n >= maxDocs) break;
    cur = snap.docs[snap.docs.length - 1];
  }
  return out.filter((x) => x.time >= from && x.time < to).sort((a, b) => (desc ? b.time - a.time : a.time - b.time));
}

/** Newest screenshots (any date). n = stored docs. */
export async function latestShots(dev, n = 60) {
  const snap = await getDocs(query(sub(dev, "screens"), orderBy("time", "desc"), limit(n)));
  return shotRows(snap).sort((a, b) => b.time - a.time);
}

/** ⭐ screenshots (a bundle is flagged important when any of its items is). */
export async function importantShots(dev, n = 400) {
  const snap = await getDocs(query(sub(dev, "screens"), where("important", "==", true), limit(n)));
  return shotRows(snap).filter((x) => x.important);
}
