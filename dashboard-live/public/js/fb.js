// Firebase (modular SDK - lighter than the compat build the old dashboard uses).
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, memoryLocalCache,
  collection, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter, onSnapshot,
  getCountFromServer, getAggregateFromServer, count, sum, average, setDoc, updateDoc, deleteDoc, writeBatch, increment, deleteField,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const app = initializeApp({
  apiKey: "AIzaSyA3LczZSCPi-Kzpewa7lCVZfrp58_9OZNw",
  authDomain: "family-safety-82898.firebaseapp.com",
  projectId: "family-safety-82898",
  storageBucket: "family-safety-82898.firebasestorage.app",
  messagingSenderId: "510409440034",
  appId: "1:510409440034:android:561ed80c73a8343b10037b",
});

export const auth = getAuth(app);

// Cloud Storage (Parent Link opt-in vault sync). Loaded lazily by the Parent Link module.
let _storageMod = null;
export async function storageRef(path) {
  if (!_storageMod) _storageMod = await import("https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js");
  return _storageMod.ref(_storageMod.getStorage(app), path);
}
export async function storageUrl(path) { return (await import("https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js")).getDownloadURL(await storageRef(path)); }
export async function storageDelete(path) { const m = await import("https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js"); return m.deleteObject(await storageRef(path)); }

// Local IndexedDB cache: repeat visits and re-attached listeners are served largely from the
// browser, which keeps us far below the free daily read quota.
let _db;
try {
  _db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
} catch (e) {
  _db = initializeFirestore(app, { localCache: memoryLocalCache() });
}
export const db = _db;

export {
  onAuthStateChanged, signInWithEmailAndPassword, signOut,
  collection, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter, onSnapshot,
  getCountFromServer, getAggregateFromServer, count, sum, average, setDoc, updateDoc, deleteDoc, writeBatch, increment, deleteField,
};

/** devices/{dev}/{name} collection reference */
export const sub = (dev, name) => collection(db, "devices", dev, name);
