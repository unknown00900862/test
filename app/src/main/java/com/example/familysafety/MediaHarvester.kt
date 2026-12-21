package com.example.familysafety

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.util.Base64
import com.google.android.gms.tasks.Tasks
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.DocumentReference
import com.google.firebase.firestore.FirebaseFirestore
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/**
 * Scans the user-selected folders (SAF trees, recursively) AND the built-in WhatsApp/Telegram
 * shared-media folders for audio/video files, and uploads new/eligible ones to Firestore (free
 * tier: base64 chunks under media/{fileId}/parts). Tracks per-file status, verifies the upload,
 * retries failures with backoff, can resume a half-done upload chunk-by-chunk, de-duplicates by a
 * stable fileId, and — only when the parent has authorized it — permanently deletes the verified
 * original via the SAF deletion API / File API.
 *
 * Firebase Cloud Storage would be the better home for large binaries (true resumable byte-upload,
 * streaming playback); it needs the Blaze billing plan + a provisioned bucket, which this project
 * does not have, so everything here stays on the free Firestore chunk pipeline.
 */
object MediaHarvester {

    private const val PART_RAW = 600_000               // raw bytes per chunk (multiple of 3 -> clean base64)
    private const val MAX_FILES_PER_SCAN = 15          // keep each pass light
    private const val STABLE_MS = 30_000L              // a file must be unchanged this long before upload
    private const val MIN_AGE_MS = 10_000L             // ignore files written in the last 10s (still recording)
    private const val PROGRESS_EVERY = 8               // push progress to Firestore every N chunks
    private const val MAX_RETRIES = 8
    private const val BASE_BACKOFF_MS = 30_000L
    private const val STATE_PREF = "fs_media_state"
    private const val HIDDEN_DIRNAME = ".jemrec_hidden"   // hidden call-recording store (gallery won't index)

    private val AUDIO_EXT = setOf("mp3", "m4a", "aac", "wav", "amr", "ogg", "opus", "flac")
    private val VIDEO_EXT = setOf("mp4", "mkv", "mov", "avi", "webm", "3gp", "m4v")

    @Volatile private var scanning = false

    // ---- public API --------------------------------------------------------------------------

    fun hasAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Environment.isExternalStorageManager() else true

    fun scan(
        context: Context,
        db: FirebaseFirestore,
        includeVideo: Boolean,
        videoMaxBytes: Long,
        deleteAfterUpload: Boolean
    ) {
        if (scanning) return
        if (FirebaseAuth.getInstance().currentUser == null) return
        scanning = true
        Thread {
            try { doScan(context, db, includeVideo, videoMaxBytes, deleteAfterUpload) }
            catch (e: Exception) { /* best effort */ }
            finally { scanning = false }
        }.start()
    }

    private fun hasRealLabel(f: Found) = f.sourceLabel.isNotBlank() && !f.sourceLabel.all { it.isDigit() }

    /** App name for the dashboard: the folder's label, or (for typed/picked folders labelled "0")
     *  the app the path belongs to. */
    private fun niceLabel(f: Found): String {
        if (hasRealLabel(f)) return f.sourceLabel
        val p = (f.relativePath + "/" + f.ref).lowercase()
        return when {
            "com.whatsapp.w4b" in p || "whatsapp business" in p -> "WhatsApp Business"
            "whatsapp" in p -> "WhatsApp"
            "telegram" in p -> "Telegram"
            "instagram" in p -> "Instagram"
            "snapchat" in p -> "Snapchat"
            "facebook" in p || "messenger" in p -> "Facebook"
            "dcim/camera" in p || "/camera/" in p -> "Camera"
            "screenrecord" in p || "screen recordings" in p -> "Screen recording"
            "download" in p -> "Downloads"
            "recordings" in p || "callrecord" in p -> "Recordings"
            else -> "Phone storage"
        }
    }

    // ---- a discovered file (either a java.io.File or a SAF document) --------------------------

    private class Found(
        val folderId: String,
        val sourceLabel: String,
        val relativePath: String,
        val name: String,
        val kind: String,          // audio | video
        val size: Long,
        val mtime: Long,
        val isSaf: Boolean,
        val ref: String            // absolute path (File) or document Uri string (SAF)
    ) {
        val ext = name.substringAfterLast('.', "").lowercase()
        fun fileId(): String {
            val key = "$folderId|$relativePath|$name|$size|$mtime"
            val d = MessageDigest.getInstance("SHA-256").digest(key.toByteArray())
            return d.joinToString("") { "%02x".format(it) }.substring(0, 32)
        }
        fun openStream(context: Context): InputStream? =
            if (isSaf) context.contentResolver.openInputStream(Uri.parse(ref)) else File(ref).inputStream()
        fun currentSizeMtime(context: Context): Pair<Long, Long>? {
            return try {
                if (isSaf) {
                    val c = context.contentResolver.query(Uri.parse(ref),
                        arrayOf(DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED),
                        null, null, null) ?: return null
                    c.use { if (it.moveToFirst()) it.getLong(0) to it.getLong(1) else null }
                } else {
                    val f = File(ref); if (f.exists()) f.length() to f.lastModified() else null
                }
            } catch (e: Exception) { null }
        }
        fun delete(context: Context): Boolean {
            return try {
                if (isSaf) DocumentsContract.deleteDocument(context.contentResolver, Uri.parse(ref))
                else File(ref).delete()
            } catch (e: Exception) { false }
        }
    }

    // ---- scan --------------------------------------------------------------------------------

    private fun doScan(
        context: Context, db: FirebaseFirestore,
        includeVideo: Boolean, videoMaxBytes: Long, deleteAfterUpload: Boolean
    ) {
        val deviceRef = db.collection("devices").document(Config.deviceId(context))
        handleRetryRequests(context, deviceRef)

        val found = ArrayList<Found>()
        if (hasAccess()) {
            ensureHiddenDir()                               // .jemrec_hidden/{CallRecordings,Audio} + .nomedia
            relocateIntoHidden()                            // move finished JemRec clips out of public Recordings/
            collectBuiltInFolders(found)                    // WhatsApp/Telegram + hidden call-recording store
        }
        collectUserFolders(context, found)                  // user-picked SAF trees + typed paths

        // v1.44: the same file can be reached through two scanned folders (built-in WhatsApp folder and
        // a typed path to the same place) - it was uploaded twice. Keep one copy, preferring the one with
        // a real app label.
        run {
            val uniq = LinkedHashMap<String, Found>()
            for (f in found) {
                val k = f.name + "|" + f.size + "|" + f.mtime
                val prev = uniq[k]
                if (prev == null || (!hasRealLabel(prev) && hasRealLabel(f))) uniq[k] = f
            }
            found.clear(); found.addAll(uniq.values)
        }

        // newest first so recent recordings go up before older back-fill
        found.sortByDescending { it.mtime }

        val state = context.getSharedPreferences(STATE_PREF, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        val online = isOnline(context)
        var worked = 0

        for (f in found) {
            if (worked >= MAX_FILES_PER_SCAN) break
            val fileId = f.fileId()
            val st = readState(state, fileId)

            // already finished (uploaded+verified, possibly deleted) -> skip for good
            val status = st.optString("status", "")
            if (status == "verified" || status == "deleted" || status == "skipped_oversize") continue

            // respect retry backoff
            val nextRetry = st.optLong("nextRetry", 0L)
            if (nextRetry > now) continue

            // stability: only upload a file that has looked identical for STABLE_MS and isn't brand new
            if (now - f.mtime < MIN_AGE_MS) continue
            val seenSize = st.optLong("seenSize", -1L); val seenMtime = st.optLong("seenMtime", -1L)
            val seenAt = st.optLong("seenAt", 0L)
            if (seenSize != f.size || seenMtime != f.mtime) {
                st.put("seenSize", f.size); st.put("seenMtime", f.mtime); st.put("seenAt", now)
                writeState(state, fileId, st); continue         // observed anew; wait for it to settle
            }
            if (now - seenAt < STABLE_MS) continue                // not stable long enough yet

            val isVideo = f.kind == "video"
            if (isVideo && !includeVideo) continue

            val mediaRef = deviceRef.collection("media").document(fileId)

            // oversize videos: record a placeholder (so the parent sees one exists) but don't upload
            if (isVideo && f.size > videoMaxBytes) {
                try {
                    Tasks.await(mediaRef.set(baseMetaMap(f).apply {
                        put("uploadStatus", "skipped_oversize"); put("oversize", true)
                        put("verificationStatus", "n/a"); put("cleanupStatus", "retained")
                    }))
                    st.put("status", "skipped_oversize"); st.put("mediaId", fileId); writeState(state, fileId, st)
                } catch (e: Exception) {}
                continue
            }

            if (!online) {
                st.put("status", "waiting_network"); writeState(state, fileId, st)
                try { mediaRef.set(mapOf("uploadStatus" to "waiting_network"), com.google.firebase.firestore.SetOptions.merge()) } catch (e: Exception) {}
                continue
            }

            try {
                uploadOne(context, mediaRef, f, st)
                if (deleteAfterUpload) cleanupOne(context, mediaRef, f, st)
                else { try { Tasks.await(mediaRef.update("cleanupStatus", "pending_authorization")) } catch (e: Exception) {} }
                writeState(state, fileId, st)
                worked++
            } catch (e: Exception) {
                val retries = st.optInt("retryCount", 0) + 1
                st.put("retryCount", retries)
                st.put("status", if (retries >= MAX_RETRIES) "failed" else "retry")
                st.put("nextRetry", now + backoff(retries))
                writeState(state, fileId, st)
                try {
                    Tasks.await(mediaRef.set(baseMetaMap(f).apply {
                        put("uploadStatus", if (retries >= MAX_RETRIES) "failed" else "retry")
                        put("retryCount", retries); put("lastError", (e.message ?: "upload error").take(300))
                        put("lastAttempt", now); put("nextRetry", now + backoff(retries))
                    }, com.google.firebase.firestore.SetOptions.merge()))
                } catch (e2: Exception) {}
                worked++
            }
        }
    }

    // Parent tapped "Retry" in the dashboard: reset those files so the next pass re-attempts them.
    private fun handleRetryRequests(context: Context, deviceRef: DocumentReference) {
        try {
            val snap = Tasks.await(deviceRef.collection("media").whereEqualTo("retryRequested", true).limit(25).get())
            if (snap.isEmpty) return
            val state = context.getSharedPreferences(STATE_PREF, Context.MODE_PRIVATE)
            for (d in snap.documents) {
                val st = readState(state, d.id)
                st.put("status", "pending"); st.put("retryCount", 0); st.put("nextRetry", 0L)
                writeState(state, d.id, st)
                try { Tasks.await(d.reference.update(mapOf("retryRequested" to false, "uploadStatus" to "pending", "nextRetry" to 0L))) } catch (e: Exception) {}
            }
        } catch (e: Exception) { /* index/permission issue -> ignore */ }
    }

    // ---- collectors --------------------------------------------------------------------------

    private fun collectBuiltInFolders(out: ArrayList<Found>) {
        val base = Environment.getExternalStorageDirectory().absolutePath
        val roots = listOf(
            Triple("WhatsApp", "$base/Android/media/com.whatsapp/WhatsApp/Media", true),
            Triple("WhatsApp Business", "$base/Android/media/com.whatsapp.w4b/WhatsApp Business/Media", true),
            Triple("Telegram", "$base/Android/media/org.telegram.messenger/Telegram", true),
            // Call recordings: the hidden store that relocateIntoHidden() fills from Recordings/JemRec.
            // Scanned so each finished call clip uploads with no folder-picker step. Missing = skipped.
            Triple("Call recording", "${hiddenRoot().absolutePath}/CallRecordings", true),
            Triple("Call recording", "${hiddenRoot().absolutePath}/Audio", true),
            // Fallback: scan JemRec's own folder too, so a clip that couldn't be relocated still uploads.
            Triple("Call recording", "$base/Recordings/JemRec", true)
        )
        for ((label, path, _) in roots) {
            val root = File(path)
            if (!root.exists() || !root.isDirectory) continue
            val folderId = "builtin_" + label.replace(" ", "_")
            try {
                root.walkTopDown().forEach { file ->
                    if (file.isFile && file.length() > 0) {
                        val kind = kindOf(file.name) ?: return@forEach
                        val rel = file.absolutePath.removePrefix(path).trimStart('/')
                        out.add(Found(folderId, label, rel, file.name, kind, file.length(), file.lastModified(), false, file.absolutePath))
                    }
                }
            } catch (e: Exception) { /* folder became inaccessible -> skip, keep going */ }
        }
    }

    // ---- hidden call-recording store ---------------------------------------------------------
    // Keeps call clips out of the child's gallery / music / file manager by storing them in a
    // "." (dotfile) folder with a .nomedia marker. NOTE: this is a privacy convenience, NOT
    // security — a file manager with "show hidden files" on, or a PC over USB, can still reach it.

    private fun hiddenRoot(): File =
        File(Environment.getExternalStorageDirectory(), HIDDEN_DIRNAME)

    /** Create .jemrec_hidden/{CallRecordings,Audio} and drop a .nomedia in each so the media
     *  scanner (Gallery, Google Photos, music players) skips the clips. Needs All-Files-Access. */
    private fun ensureHiddenDir() {
        try {
            val root = hiddenRoot()
            if (!root.exists()) root.mkdirs()
            File(root, ".nomedia").let { if (!it.exists()) it.createNewFile() }
            for (sub in listOf("CallRecordings", "Audio")) {
                val d = File(root, sub)
                if (!d.exists()) d.mkdirs()
                File(d, ".nomedia").let { if (!it.exists()) it.createNewFile() }
            }
        } catch (e: Exception) { /* no access / read-only -> skip, uploads just won't be hidden */ }
    }

    /** JemRec saves each finished clip to the public Recordings/JemRec folder. Move completed clips
     *  (unchanged for STABLE_MS, i.e. the call has ended) into the hidden store so they never appear
     *  in the child's gallery or file manager. The normal scan then uploads them from there. Only
     *  finished files are moved — a clip still being written stays put until the next pass. */
    private fun relocateIntoHidden() {
        val base = Environment.getExternalStorageDirectory().absolutePath
        val src = File("$base/Recordings/JemRec")
        if (!src.exists() || !src.isDirectory) return
        val dest = File(hiddenRoot(), "CallRecordings")
        if (!dest.exists() && !dest.mkdirs()) return
        val now = System.currentTimeMillis()
        try {
            src.walkTopDown().forEach { file ->
                if (!file.isFile || file.length() <= 0L) return@forEach
                if (kindOf(file.name) == null) return@forEach               // skip .nomedia / .tmp partials
                if (now - file.lastModified() < STABLE_MS) return@forEach    // still recording / too fresh
                var target = File(dest, file.name)
                if (target.exists()) {                                        // name clash -> keep both
                    target = File(dest, "${file.nameWithoutExtension}_${file.lastModified()}.${file.extension}")
                }
                val moved = try { file.renameTo(target) } catch (e: Exception) { false }
                if (!moved) {                                                 // cross-dir rename failed -> copy+delete
                    try { file.copyTo(target, overwrite = false); file.delete() } catch (e: Exception) {}
                }
            }
        } catch (e: Exception) { /* best effort; anything left is still scanned via the fallback root */ }
    }

    private fun collectUserFolders(context: Context, out: ArrayList<Found>) {
        for (folder in MediaFolders.list(context)) {
            if (!MediaFolders.hasAccess(context, folder)) continue       // permission revoked / path gone
            if (folder.type == "path") { collectPathFolder(folder, out); continue }
            val treeUri = Uri.parse(folder.uri)
            try {
                val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
                val stack = ArrayDeque<Pair<String, String>>()
                stack.addLast(rootDocId to "")
                while (stack.isNotEmpty()) {
                    val (docId, rel) = stack.removeLast()
                    val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, docId)
                    val cursor = try {
                        context.contentResolver.query(
                            childrenUri,
                            arrayOf(
                                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                                DocumentsContract.Document.COLUMN_MIME_TYPE,
                                DocumentsContract.Document.COLUMN_SIZE,
                                DocumentsContract.Document.COLUMN_LAST_MODIFIED
                            ), null, null, null
                        )
                    } catch (e: Exception) { null }    // one unreadable subfolder shouldn't stop the rest
                    cursor?.use { c ->
                        while (c.moveToNext()) {
                            val childId = c.getString(0); val name = c.getString(1) ?: continue
                            val mime = c.getString(2) ?: ""; val size = c.getLong(3); val mtime = c.getLong(4)
                            if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                                stack.addLast(childId to (if (rel.isEmpty()) name else "$rel/$name"))
                            } else {
                                val kind = kindOf(name, mime) ?: continue
                                if (size <= 0) continue
                                val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, childId).toString()
                                out.add(Found(folder.id, folder.name, rel, name, kind, size, mtime, true, docUri))
                            }
                        }
                    }
                }
            } catch (e: Exception) { /* whole tree inaccessible -> skip */ }
        }
    }

    // A folder added by raw path (hidden/.dot folders the SAF picker can't show). Read via File.
    private fun collectPathFolder(folder: MediaFolders.Folder, out: ArrayList<Found>) {
        val root = File(folder.uri)
        if (!root.exists() || !root.isDirectory) return
        try {
            root.walkTopDown().forEach { file ->
                if (file.isFile && file.length() > 0) {
                    val kind = kindOf(file.name) ?: return@forEach
                    val rel = file.absolutePath.removePrefix(folder.uri).trimStart('/')
                    out.add(Found(folder.id, folder.name, rel, file.name, kind, file.length(), file.lastModified(), false, file.absolutePath))
                }
            }
        } catch (e: Exception) { /* inaccessible subtree -> skip */ }
    }

    // ---- upload / verify ---------------------------------------------------------------------

    private fun uploadOne(context: Context, mediaRef: DocumentReference, f: Found, st: JSONObject) {
        val alreadyUploaded = st.optInt("uploadedChunks", 0)
        st.put("status", "uploading")
        Tasks.await(mediaRef.set(baseMetaMap(f).apply {
            put("uploadStatus", "uploading"); put("verificationStatus", "pending")
            put("lastAttempt", System.currentTimeMillis()); remove("lastError")
        }, com.google.firebase.firestore.SetOptions.merge()))

        // Prefer Cloudinary: the dashboard then streams a low-quality derivative for instant playback
        // and the Firestore read quota stays low. Only for files that haven't already begun the chunk
        // pipeline, and within the free-plan live-transform ceiling. Any failure falls through to chunks.
        if (alreadyUploaded == 0 && f.size in 1..MediaCloud.MAX_BYTES) {
            val cldStream = f.openStream(context)
            val cld = if (cldStream != null) MediaCloud.upload(context, cldStream, f.size, f.name) else null
            if (cld != null) {
                st.put("status", "verified"); st.put("storage", "cloudinary"); st.put("totalChunks", 0)
                Tasks.await(mediaRef.set(baseMetaMap(f).apply {
                    put("cldId", cld.first); put("cldUrl", cld.second); put("resourceType", "video")
                    put("storage", "cloudinary"); put("chunks", 0); put("uploadedBytes", f.size)
                    put("uploadProgress", 100); put("uploadStatus", "uploaded")
                    put("verificationStatus", "verified"); put("completedAt", System.currentTimeMillis())
                }, com.google.firebase.firestore.SetOptions.merge()))
                return
            }
            // Cloudinary unreachable / over quota / preset rejected video -> fall back to chunk upload.
        }

        val stream = f.openStream(context) ?: throw IllegalStateException("cannot open file")
        val md = MessageDigest.getInstance("SHA-256")
        val partsRef = mediaRef.collection("parts")
        val buf = ByteArray(PART_RAW)
        var idx = 0
        var uploadedBytes = 0L
        stream.use { inp ->
            while (true) {
                val n = readFully(inp, buf)
                if (n <= 0) break
                md.update(buf, 0, n)
                if (idx >= alreadyUploaded) {
                    val b64 = Base64.encodeToString(buf.copyOfRange(0, n), Base64.NO_WRAP)
                    Tasks.await(partsRef.document(idx.toString()).set(mapOf("i" to idx, "b64" to b64)))
                    st.put("uploadedChunks", idx + 1)
                }
                uploadedBytes += n
                idx++
                if (idx % PROGRESS_EVERY == 0) {
                    val pct = if (f.size > 0) ((uploadedBytes * 100) / f.size).toInt().coerceIn(0, 99) else 0
                    try { mediaRef.update(mapOf("uploadProgress" to pct, "uploadedBytes" to uploadedBytes)) } catch (e: Exception) {}
                }
            }
        }
        val totalChunks = idx
        val checksum = md.digest().joinToString("") { "%02x".format(it) }

        // verify: every chunk acked above (Tasks.await threw otherwise) and the byte count matches
        val sizeOk = uploadedBytes == f.size || f.size <= 0
        val verified = sizeOk && totalChunks > 0
        st.put("checksum", checksum)
        st.put("status", if (verified) "verified" else "failed")
        st.put("totalChunks", totalChunks)
        Tasks.await(mediaRef.set(baseMetaMap(f).apply {
            put("chunks", totalChunks); put("uploadedBytes", uploadedBytes); put("uploadProgress", 100)
            put("checksum", checksum)
            put("uploadStatus", if (verified) "uploaded" else "failed")
            put("verificationStatus", if (verified) "verified" else "failed")
            put("completedAt", System.currentTimeMillis())
            if (!verified) put("lastError", "size mismatch (expected ${f.size}, got $uploadedBytes)")
        }, com.google.firebase.firestore.SetOptions.merge()))
        if (!verified) throw IllegalStateException("verification failed")
    }

    // ---- authorized deletion -----------------------------------------------------------------

    private fun cleanupOne(context: Context, mediaRef: DocumentReference, f: Found, st: JSONObject) {
        // re-check the original still matches what we uploaded; never delete a changed/missing file
        val cur = f.currentSizeMtime(context)
        if (cur == null) { setCleanup(mediaRef, "original_not_found"); return }
        if (cur.first != f.size || cur.second != f.mtime) { setCleanup(mediaRef, "file_changed"); return }

        // SAFETY: Firestore's local cache acks writes before they reach the server, so confirm the
        // upload truly exists ON THE SERVER before ever deleting the only original copy.
        val serverOk = try {
            val snap = Tasks.await(mediaRef.get(com.google.firebase.firestore.Source.SERVER))
            snap.exists() && snap.getString("uploadStatus") == "uploaded" &&
                snap.getString("verificationStatus") == "verified" &&
                (snap.getLong("sizeBytes") ?: -1L) == f.size
        } catch (e: Exception) { false }
        if (!serverOk) { setCleanup(mediaRef, "pending_server_confirm"); return }

        setCleanup(mediaRef, "deleting")
        val ok = f.delete(context)
        if (ok) { st.put("status", "deleted"); setCleanup(mediaRef, "deleted") }
        else setCleanup(mediaRef, if (f.isSaf) "permission_required" else "deletion_failed")
    }

    private fun setCleanup(mediaRef: DocumentReference, status: String) {
        try { Tasks.await(mediaRef.update("cleanupStatus", status)) } catch (e: Exception) {}
    }

    // ---- helpers -----------------------------------------------------------------------------

    private fun baseMetaMap(f: Found): HashMap<String, Any> = hashMapOf(
        "app" to niceLabel(f), "kind" to f.kind, "fileName" to f.name, "ext" to f.ext,
        "mime" to mimeFor(f.ext, f.kind == "video"), "sizeBytes" to f.size, "time" to f.mtime,
        "mtime" to f.mtime, "folderId" to f.folderId, "relativePath" to f.relativePath
    )

    private fun kindOf(name: String, mime: String? = null): String? {
        val ext = name.substringAfterLast('.', "").lowercase()
        if (ext in AUDIO_EXT) return "audio"
        if (ext in VIDEO_EXT) return "video"
        if (mime != null) {
            if (mime.startsWith("audio/")) return "audio"
            if (mime.startsWith("video/")) return "video"
        }
        return null
    }

    private fun mimeFor(ext: String, isVideo: Boolean): String = when (ext) {
        "opus", "ogg" -> "audio/ogg"; "m4a", "aac" -> "audio/mp4"; "mp3" -> "audio/mpeg"
        "amr" -> "audio/amr"; "wav" -> "audio/wav"; "flac" -> "audio/flac"
        "mp4", "m4v" -> "video/mp4"; "webm" -> "video/webm"; "mkv" -> "video/x-matroska"
        "mov" -> "video/quicktime"; "avi" -> "video/x-msvideo"; "3gp" -> "video/3gpp"
        else -> if (isVideo) "video/mp4" else "audio/ogg"
    }

    private fun backoff(retries: Int): Long =
        (BASE_BACKOFF_MS * (1L shl (retries - 1).coerceIn(0, 6))).coerceAtMost(60L * 60 * 1000)

    private fun isOnline(context: Context): Boolean {
        return try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val net = cm.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(net) ?: return false
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        } catch (e: Exception) { true }
    }

    private fun readFully(inp: InputStream, buf: ByteArray): Int {
        var off = 0
        while (off < buf.size) {
            val n = inp.read(buf, off, buf.size - off)
            if (n < 0) break
            off += n
        }
        return off
    }

    // ---- per-file state in SharedPrefs (dedup + resume across restarts) -----------------------

    private fun readState(prefs: android.content.SharedPreferences, fileId: String): JSONObject =
        try { JSONObject(prefs.getString("s_$fileId", "{}") ?: "{}") } catch (e: Exception) { JSONObject() }

    private fun writeState(prefs: android.content.SharedPreferences, fileId: String, st: JSONObject) {
        prefs.edit().putString("s_$fileId", st.toString()).apply()
    }
}
