// Text captures ("Links & text" events) live in devices/{dev}/events in two shapes:
//   • one doc per capture                        (app ≤ v1.40)
//   • one "bundle" doc per minute: {batch:true, time, timeEnd, convs[], items[]}
//                                                (app v1.41+, to stay far below the free daily write limit)
// Every reader goes through here and gets the same flat rows either way. A bundled row's id is
// "b~<docId>~<itemKey>" so actions.js can edit/delete it inside its bundle.
import { sub, getDocs, query, where, orderBy, limit, startAfter } from "./fb.js";

const SPAN = 5 * 60000;      // a bundle's items are within ~1-2 min of its `time`; look a bit wider
export const isBatchId = (id) => String(id).startsWith("b~");
export const batchOf = (id) => { const p = String(id).split("~"); return { batch: p[1], k: p[2] }; };

function hourStartOf(t) { const d = new Date(t); d.setMinutes(0, 0, 0); return d.getTime(); }
/** One stored doc -> flat capture rows (a bundle expands into its items). */
export function expand(d) {
  if (!Array.isArray(d.items)) return [d];
  return d.items.map((it) => ({ ...it, id: "b~" + d.id + "~" + it.k, time: it.t || d.time || 0, hourStart: hourStartOf(it.t || d.time || 0), _batch: d.id }));
}
const rows = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));
const byTimeDesc = (a, b) => (b.time || 0) - (a.time || 0);

/** All captures with from <= time < to, newest first. maxDocs caps the stored docs read. */
export async function eventsRange(dev, from, to, maxDocs = 3000) {
  const out = []; let cur = null, n = 0;
  for (;;) {
    let q = query(sub(dev, "events"), where("time", ">=", from - SPAN), where("time", "<", to), orderBy("time", "desc"), limit(500));
    if (cur) q = query(q, startAfter(cur));
    const snap = await getDocs(q);
    rows(snap).forEach((d) => out.push(...expand(d)));
    n += snap.size;
    if (snap.size < 500 || n >= maxDocs) break;
    cur = snap.docs[snap.docs.length - 1];
  }
  return out.filter((x) => x.time >= from && x.time < to).sort(byTimeDesc);
}

/** Captures that belong to one chat / profile name. */
export async function eventsByConv(dev, conv, max = 400) {
  const [single, bundles] = await Promise.all([
    getDocs(query(sub(dev, "events"), where("conv", "==", conv), limit(max))).then(rows).catch(() => []),
    getDocs(query(sub(dev, "events"), where("convs", "array-contains", conv), limit(Math.ceil(max / 4)))).then(rows).catch(() => []),
  ]);
  return single.concat(bundles.flatMap(expand).filter((x) => x.conv === conv)).sort(byTimeDesc);
}

/** Paged newest-first reader for "All dates" lists. st = {} keeps the cursor between calls;
 *  st.all becomes true at the end. n = stored docs per page. */
export async function eventsPage(dev, st, n = 200) {
  if (st.all) return [];
  let q = query(sub(dev, "events"), orderBy("time", "desc"), limit(n));
  if (st.cur) q = query(q, startAfter(st.cur));
  const snap = await getDocs(q);
  if (snap.size) st.cur = snap.docs[snap.docs.length - 1];
  st.all = snap.size < n;
  return rows(snap).flatMap(expand).sort(byTimeDesc);
}
