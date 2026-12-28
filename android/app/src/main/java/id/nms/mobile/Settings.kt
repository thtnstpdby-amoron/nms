package id.nms.mobile

import android.content.Context
import android.content.res.Configuration
import java.util.Locale

/** Theme, language and notification choices, kept on the phone. */
object Settings {
    const val SYSTEM = "system"

    private fun prefs(c: Context) = c.getSharedPreferences("nms", Context.MODE_PRIVATE)

    fun theme(c: Context): String = prefs(c).getString("theme", SYSTEM)!!          // system | light | dark
    fun language(c: Context): String = prefs(c).getString("language", SYSTEM)!!    // system | en | id
    fun notifications(c: Context): Boolean = prefs(c).getBoolean("notifications", true)

    fun set(c: Context, key: String, value: String) = prefs(c).edit().putString(key, value).apply()
    fun setNotifications(c: Context, on: Boolean) = prefs(c).edit().putBoolean("notifications", on).apply()

    /** The context every page is built with: chosen theme and language. */
    fun wrap(base: Context): Context {
        val config = Configuration(base.resources.configuration)
        val night = when (theme(base)) {
            "light" -> Configuration.UI_MODE_NIGHT_NO
            "dark" -> Configuration.UI_MODE_NIGHT_YES
            else -> config.uiMode and Configuration.UI_MODE_NIGHT_MASK
        }
        config.uiMode = (config.uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or night
        Lang.load(base)
        config.setLocale(Lang.locale)
        return base.createConfigurationContext(config)
    }
}

/**
 * The texts of the app are English in the code; res/raw/id.txt has the
 * Indonesian ones ("English = Indonesian", one per line). Messages of the server
 * are shown as they come.
 */
object Lang {
    private var indonesian: Map<String, String>? = null
    private var active = false
    var locale: Locale = Locale.ENGLISH; private set

    fun load(c: Context) {
        active = when (Settings.language(c)) {
            "id" -> true
            "en" -> false
            // Android reports Indonesian as "in" or "id", depending on its version.
            else -> android.content.res.Resources.getSystem().configuration.locales[0].language in listOf("id", "in")
        }
        locale = if (active) Locale("id", "ID") else Locale.ENGLISH
        if (active && indonesian == null) indonesian = c.resources.openRawResource(R.raw.id).bufferedReader().useLines(::parse)
    }

    fun parse(lines: Sequence<String>): Map<String, String> = lines.filter { " = " in it }
        .associate { it.substringBefore(" = ") to it.substringAfter(" = ") }

    fun find(english: String): String = if (active) indonesian?.get(english) ?: english else english
}

fun tr(english: String, vararg values: Any?): String {
    val text = Lang.find(english)
    return if (values.isEmpty()) text else text.format(Lang.locale, *values)
}
