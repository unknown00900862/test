package com.example.familysafety

import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * v1.51: screenshot images go to Cloudflare R2 (free: 10 GB stored, 1M uploads a month, free
 * downloads) through the small fs-shots Worker, instead of Cloudinary, whose free credits ran out
 * and which then refused every upload. The image record still uses the cldId/cldUrl fields so the
 * dashboard needs no new code path: cldId = "r2:<key>", cldUrl = the Worker's public image URL.
 */
object R2Store {
    const val PREFIX = "r2:"

    /** @return (cldId "r2:<key>", url) on success, or null on any failure. */
    fun upload(deviceId: String, t: Long, bytes: ByteArray, contentType: String = "image/webp"): Pair<String, String>? = try {
        val u = Config.R2_URL + "/u?dev=" + URLEncoder.encode(deviceId, "UTF-8") + "&t=" + t
        val conn = (URL(u).openConnection() as HttpURLConnection).apply {
            requestMethod = "PUT"
            doOutput = true
            connectTimeout = 20_000
            readTimeout = 40_000
            setRequestProperty("X-Key", Config.R2_KEY)
            setRequestProperty("Content-Type", contentType)
            setFixedLengthStreamingMode(bytes.size)
        }
        conn.outputStream.use { it.write(bytes) }
        val code = conn.responseCode
        val resp = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        conn.disconnect()
        if (code !in 200..299) null else {
            val j = JSONObject(resp)
            val key = j.optString("key", ""); val url = j.optString("url", "")
            if (key.isEmpty() || url.isEmpty()) null else (PREFIX + key) to url
        }
    } catch (e: Exception) { null }

    /** Stream-based upload for large files (audio/video up to 40 MB). */
    fun uploadStream(deviceId: String, t: Long, stream: InputStream, sizeBytes: Long, contentType: String): Pair<String, String>? = try {
        val u = Config.R2_URL + "/u?dev=" + URLEncoder.encode(deviceId, "UTF-8") + "&t=" + t
        val conn = (URL(u).openConnection() as HttpURLConnection).apply {
            requestMethod = "PUT"
            doOutput = true
            connectTimeout = 30_000
            readTimeout = 120_000
            setRequestProperty("X-Key", Config.R2_KEY)
            setRequestProperty("Content-Type", contentType)
            if (sizeBytes > 0) setFixedLengthStreamingMode(sizeBytes)
            else setChunkedStreamingMode(0)
        }
        BufferedOutputStream(conn.outputStream).use { out ->
            stream.use { inp ->
                val buf = ByteArray(64 * 1024)
                while (true) { val n = inp.read(buf); if (n < 0) break; out.write(buf, 0, n) }
            }
        }
        val code = conn.responseCode
        val resp = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        conn.disconnect()
        if (code !in 200..299) null else {
            val j = JSONObject(resp)
            val key = j.optString("key", ""); val url = j.optString("url", "")
            if (key.isEmpty() || url.isEmpty()) null else (PREFIX + key) to url
        }
    } catch (e: Exception) { null }
}
