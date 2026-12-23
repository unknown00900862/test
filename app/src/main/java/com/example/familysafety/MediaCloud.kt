package com.example.familysafety

import android.content.Context
import java.io.InputStream

/**
 * Uploads one audio/video file to Cloudflare R2 (via the fs-shots Worker). The file is streamed, so
 * a 40 MB clip never has to sit in memory. On ANY failure the caller falls back to the Firestore
 * chunk pipeline, so a file is never lost if R2 is offline or over quota.
 *
 * Why R2: the dashboard streams the stored file directly for playback and offers it for download,
 * instead of stitching hundreds of base64 Firestore chunks (slow, and heavy on the free read quota).
 */
object MediaCloud {

    // The fs-shots Worker caps a single object at 40 MB; keep uploads within that ceiling. Larger
    // files (or unknown size) return null here and fall back to the Firestore chunk pipeline.
    const val MAX_BYTES = 40L * 1024 * 1024

    /** @return (cldId "r2:<key>", url) on success, or null on any failure (over MAX_BYTES, unknown
     *  size, or R2 unreachable). Callers fall back to the Firestore chunk pipeline. */
    fun upload(context: Context, stream: InputStream, sizeBytes: Long, fileName: String): Pair<String, String>? {
        if (sizeBytes !in 1..MAX_BYTES) return null
        val contentType = guessContentType(fileName)
        return R2Store.uploadStream(Config.deviceId(context), System.currentTimeMillis(), stream, sizeBytes, contentType)
    }

    private fun guessContentType(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "").lowercase()
        return when (ext) {
            "mp4" -> "video/mp4"
            "m4a", "aac" -> "audio/mp4"
            "ogg", "opus" -> "audio/ogg"
            "3gp" -> "video/3gpp"
            "mkv" -> "video/x-matroska"
            "webm" -> "video/webm"
            "amr" -> "audio/amr"
            else -> "application/octet-stream"
        }
    }
}
