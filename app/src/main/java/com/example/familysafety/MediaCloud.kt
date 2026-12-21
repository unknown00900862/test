package com.example.familysafety

import android.content.Context
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Uploads one audio/video file to Cloudinary's video endpoint (Cloudinary treats audio as a "video"
 * resource) with the same UNSIGNED preset the screenshots use. The file is streamed as
 * multipart/form-data, so a 40 MB clip never has to sit in memory as base64.
 *
 * Why: the dashboard can then stream a low-quality derivative (q_auto:low) for instant playback and
 * offer the untouched original for download, instead of stitching hundreds of base64 Firestore
 * chunks (slow, and heavy on the free read quota). On ANY failure the caller falls back to the chunk
 * pipeline, so a file is never lost if Cloudinary is offline, over quota, or rejects the upload.
 */
object MediaCloud {

    private const val CLD_CLOUD = "isytujm2"
    private const val CLD_PRESET = "familysafety"
    private const val UPLOAD_URL = "https://api.cloudinary.com/v1_1/$CLD_CLOUD/video/upload"

    // Cloudinary's free plan only transforms videos up to ~40 MB on the fly, so keep uploads within
    // that ceiling to guarantee the low-quality playback derivative can always be generated live.
    const val MAX_BYTES = 40L * 1024 * 1024

    /** @return (public_id, secure_url) on success, or null on any failure.
     *  v1.52: tries R2 first (no auto-deletion); if R2 fails, the stream is consumed
     *  and we return null — callers already fall back to the Firestore chunk pipeline. */
    fun upload(context: Context, stream: InputStream, sizeBytes: Long, fileName: String): Pair<String, String>? {
        val contentType = guessContentType(fileName)
        if (sizeBytes in 1..MAX_BYTES) {
            val r2 = R2Store.uploadStream(Config.deviceId(context), System.currentTimeMillis(), stream, sizeBytes, contentType)
            if (r2 != null) return r2
            // R2 consumed the stream — can't retry with Cloudinary on the same stream.
            return null
        }
        // Over MAX_BYTES or unknown size: Cloudinary (supports larger files via its own CDN).
        return uploadCloudinary(stream, sizeBytes, fileName)
    }

    private fun uploadCloudinary(stream: InputStream, sizeBytes: Long, fileName: String): Pair<String, String>? {
        val boundary = "----fs" + System.currentTimeMillis()
        return try {
            val conn = (URL(UPLOAD_URL).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = 30_000
                readTimeout = 120_000
                setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
                if (sizeBytes > 0) setFixedLengthStreamingMode(partOverhead(boundary, fileName) + sizeBytes)
                else setChunkedStreamingMode(0)
            }
            BufferedOutputStream(conn.outputStream).use { out ->
                out.write(headBytes(boundary, fileName))
                stream.use { inp ->
                    val buf = ByteArray(64 * 1024)
                    while (true) { val n = inp.read(buf); if (n < 0) break; out.write(buf, 0, n) }
                }
                out.write(tailBytes(boundary))
            }
            val code = conn.responseCode
            val resp = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            conn.disconnect()
            if (code !in 200..299) return null
            val json = JSONObject(resp)
            val id = json.optString("public_id", ""); val url = json.optString("secure_url", "")
            if (id.isEmpty() || url.isEmpty()) null else id to url
        } catch (e: Exception) { null }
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

    private const val CRLF = "\r\n"
    private fun headBytes(boundary: String, fileName: String): ByteArray = buildString {
        append("--").append(boundary).append(CRLF)
        append("Content-Disposition: form-data; name=\"upload_preset\"").append(CRLF).append(CRLF)
        append(CLD_PRESET).append(CRLF)
        append("--").append(boundary).append(CRLF)
        append("Content-Disposition: form-data; name=\"file\"; filename=\"").append(sanitize(fileName)).append("\"").append(CRLF)
        append("Content-Type: application/octet-stream").append(CRLF).append(CRLF)
    }.toByteArray(Charsets.UTF_8)

    private fun tailBytes(boundary: String): ByteArray = (CRLF + "--" + boundary + "--" + CRLF).toByteArray(Charsets.UTF_8)

    private fun partOverhead(boundary: String, fileName: String): Long =
        (headBytes(boundary, fileName).size + tailBytes(boundary).size).toLong()

    private fun sanitize(name: String): String =
        name.replace("\"", "").replace("\r", "").replace("\n", "").ifEmpty { "media" }
}
