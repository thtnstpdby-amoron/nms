package id.nms.mobile

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.File

/** Lets the camera app write its picture into the private cache of this app, one file per job. */
class PhotoProvider : ContentProvider() {
    override fun onCreate() = true
    override fun getType(uri: Uri) = "image/jpeg"

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val job = uri.lastPathSegment?.toLongOrNull() ?: throw java.io.FileNotFoundException()
        return ParcelFileDescriptor.open(file(context!!, job), ParcelFileDescriptor.parseMode(mode))
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0

    companion object {
        /** Stays until the server has the photo, also when the phone had no signal or closed the app. */
        fun file(c: Context, job: Long) = File(c.cacheDir, "photo-$job.jpg")
        fun uri(c: Context, job: Long): Uri = Uri.parse("content://${c.packageName}.photos/$job")
    }
}
