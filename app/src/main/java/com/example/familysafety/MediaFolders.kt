package com.example.familysafety

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/**
 * Stores the user-selected media folders (SAF tree URIs) chosen via ACTION_OPEN_DOCUMENT_TREE,
 * holding onto their persistable read/write permission so they survive reboots. The harvester
 * scans these recursively. Multiple folders are supported; each can be removed again.
 */
object MediaFolders {
    private const val PREF = "fs_media_folders"
    private const val KEY = "folders"

    // type "saf" = a SAF tree Uri (picked via the folder browser); "path" = a raw filesystem
    // path (typed in by the parent, e.g. a hidden .folder the picker won't show), read via the
    // All-Files-Access permission.
    data class Folder(val id: String, val name: String, val uri: String, val type: String = "saf")

    fun list(context: Context): List<Folder> {
        val raw = context.getSharedPreferences(PREF, Context.MODE_PRIVATE).getString(KEY, "[]") ?: "[]"
        val out = ArrayList<Folder>()
        try {
            val a = JSONArray(raw)
            for (i in 0 until a.length()) {
                val o = a.getJSONObject(i)
                out.add(Folder(o.getString("id"), o.optString("name", "Folder"), o.getString("uri"), o.optString("type", "saf")))
            }
        } catch (e: Exception) { /* corrupt pref -> empty */ }
        return out
    }

    private fun save(context: Context, folders: List<Folder>) {
        val a = JSONArray()
        folders.forEach { a.put(JSONObject().put("id", it.id).put("name", it.name).put("uri", it.uri).put("type", it.type)) }
        context.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().putString(KEY, a.toString()).apply()
    }

    /** Persist read+write access to the tree and remember it. Idempotent. */
    fun add(context: Context, treeUri: Uri, name: String): Folder {
        try {
            context.contentResolver.takePersistableUriPermission(
                treeUri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            )
        } catch (e: Exception) { /* some providers don't offer write; read still works */ }
        val id = idFor(treeUri.toString())
        val cur = list(context).toMutableList()
        if (cur.none { it.id == id }) cur.add(Folder(id, name, treeUri.toString(), "saf"))
        save(context, cur)
        return cur.first { it.id == id }
    }

    /**
     * Add a folder by raw path (for hidden/.dot folders the SAF picker won't show). Needs
     * All-Files-Access. Returns null if the path doesn't exist or isn't a directory.
     */
    fun addPath(context: Context, path: String): Folder? {
        val clean = path.trim().trimEnd('/')
        if (clean.isEmpty()) return null
        val dir = File(clean)
        if (!dir.exists() || !dir.isDirectory) return null
        val id = idFor("path:$clean")
        val name = dir.name.ifBlank { clean }
        val cur = list(context).toMutableList()
        if (cur.none { it.id == id }) cur.add(Folder(id, name, clean, "path"))
        save(context, cur)
        return cur.first { it.id == id }
    }

    fun remove(context: Context, id: String) {
        val cur = list(context).toMutableList()
        val f = cur.firstOrNull { it.id == id }
        cur.removeAll { it.id == id }
        save(context, cur)
        if (f != null) {
            try {
                context.contentResolver.releasePersistableUriPermission(
                    Uri.parse(f.uri),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                )
            } catch (e: Exception) { /* already gone */ }
        }
    }

    /** True while the folder is still reachable (SAF permission held, or path readable). */
    fun hasAccess(context: Context, folder: Folder): Boolean {
        return if (folder.type == "path") {
            val granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager()
            granted && File(folder.uri).let { it.exists() && it.isDirectory }
        } else try {
            context.contentResolver.persistedUriPermissions.any { it.uri.toString() == folder.uri && it.isReadPermission }
        } catch (e: Exception) { false }
    }

    fun idFor(uri: String): String {
        val d = MessageDigest.getInstance("SHA-256").digest(uri.toByteArray())
        return d.joinToString("") { "%02x".format(it) }.substring(0, 16)
    }
}
