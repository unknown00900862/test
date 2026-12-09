package com.example.familysafety

import android.content.Context
import android.database.ContentObserver
import android.net.Uri
import android.os.Environment
import android.os.FileObserver
import android.os.Handler
import android.os.HandlerThread
import android.provider.MediaStore
import java.io.File

/**
 * Real-time trigger for the media scan. Instead of only the ~2-minute poll, this fires [onChange]
 * within seconds of a new audio/video file appearing, and [onChange] just runs the EXISTING
 * MediaHarvester scan (no new upload path). Two complementary signals:
 *
 *   1. A MediaStore ContentObserver (Audio + Video) — catches anything the media scanner indexes
 *      (Downloads, Camera, most shared-storage media), including inside SAF-picked folders.
 *   2. A bounded, recursive FileObserver over real-path roots (WhatsApp/Telegram/typed folders,
 *      Recordings/JemRec, the hidden store) — catches files in .nomedia folders that MediaStore
 *      will NOT index. New subfolders get their own observer as they appear.
 *
 * Debounced (one scan per burst) and rate-limited (min gap), so copying 500 files = one scan, not
 * 500. Everything is guarded: if any of this fails, the existing periodic poll still runs unchanged.
 */
class MediaWatcher(private val ctx: Context, private val onChange: () -> Unit) {

    private var ht: HandlerThread? = null
    private var handler: Handler? = null
    private var observer: ContentObserver? = null
    private val fileObservers = ArrayList<FileObserver>()
    @Volatile private var lastFire = 0L
    private var pending: Runnable? = null

    private companion object {
        const val MIN_GAP_MS = 10_000L     // never trigger scans more often than this
        const val DEBOUNCE_MS = 3_000L     // wait for a burst to settle before scanning
        const val MAX_OBSERVERS = 400      // inotify is finite; cap the recursive watch
        val MEDIA_EXT = setOf("mp3", "m4a", "aac", "wav", "amr", "ogg", "opus", "flac",
            "mp4", "mkv", "mov", "avi", "webm", "3gp", "m4v")
    }

    fun start() {
        try {
            val t = HandlerThread("media-watch"); t.start(); ht = t
            val h = Handler(t.looper); handler = h
            val co = object : ContentObserver(h) {
                override fun onChange(selfChange: Boolean, uri: Uri?) { schedule() }
            }
            observer = co
            try { ctx.contentResolver.registerContentObserver(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, true, co) } catch (e: Exception) {}
            try { ctx.contentResolver.registerContentObserver(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true, co) } catch (e: Exception) {}
            registerFileObservers()
        } catch (e: Exception) { /* fall back to the periodic poll */ }
    }

    private fun registerFileObservers() {
        val base = try { Environment.getExternalStorageDirectory().absolutePath } catch (e: Exception) { return }
        val roots = arrayListOf(
            "$base/Android/media/com.whatsapp/WhatsApp/Media",
            "$base/Android/media/com.whatsapp.w4b/WhatsApp Business/Media",
            "$base/Android/media/org.telegram.messenger/Telegram",
            "$base/Recordings/JemRec",
            "$base/.jemrec_hidden"
        )
        try { for (f in MediaFolders.list(ctx)) if (f.type == "path") roots.add(f.uri) } catch (e: Exception) {}
        var count = 0
        for (r in roots) {
            val root = File(r)
            if (!root.exists() || !root.isDirectory) continue
            val dirs = ArrayList<File>()
            dirs.add(root)
            try { root.walkTopDown().forEach { if (it.isDirectory && it != root) dirs.add(it) } } catch (e: Exception) {}
            for (d in dirs) {
                if (count >= MAX_OBSERVERS) return
                try { makeObserver(d.absolutePath).also { it.startWatching(); synchronized(fileObservers) { fileObservers.add(it) } }; count++ } catch (e: Exception) {}
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun makeObserver(path: String): FileObserver {
        val mask = FileObserver.CREATE or FileObserver.CLOSE_WRITE or FileObserver.MOVED_TO
        return object : FileObserver(path, mask) {
            override fun onEvent(event: Int, name: String?) {
                if (name == null || name == "." || name == "..") return
                val full = File(path, name)
                try {
                    if (full.isDirectory) {
                        // a new subfolder appeared — watch it too, then trigger
                        if (synchronized(fileObservers) { fileObservers.size } < MAX_OBSERVERS) {
                            try { makeObserver(full.absolutePath).also { it.startWatching(); synchronized(fileObservers) { fileObservers.add(it) } } } catch (e: Exception) {}
                        }
                        schedule()
                    } else if (name.substringAfterLast('.', "").lowercase() in MEDIA_EXT) {
                        schedule()
                    }
                } catch (e: Exception) {}
            }
        }
    }

    private fun schedule() {
        val h = handler ?: return
        pending?.let { h.removeCallbacks(it) }
        val r = Runnable {
            val now = System.currentTimeMillis()
            if (now - lastFire < MIN_GAP_MS) return@Runnable
            lastFire = now
            try { onChange() } catch (e: Exception) {}
        }
        pending = r
        h.postDelayed(r, DEBOUNCE_MS)
    }

    fun stop() {
        try { observer?.let { ctx.contentResolver.unregisterContentObserver(it) } } catch (e: Exception) {}
        synchronized(fileObservers) { for (f in fileObservers) try { f.stopWatching() } catch (e: Exception) {}; fileObservers.clear() }
        try { ht?.quitSafely() } catch (e: Exception) {}
        ht = null; handler = null; observer = null
    }
}
