package id.nms.mobile

import android.app.DatePickerDialog
import android.text.InputType
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import java.time.LocalDate

enum class Kind { TEXT, LINES, NUMBER, DECIMAL, PASSWORD, SELECT, MANY, SWITCH, DATE, PLACE, PHONE }

class Option(val value: String, val label: String = value, val sub: String = "")

/** One value of a form. MANY keeps its values separated by newlines, SWITCH uses "true"/"false", PLACE "latitude,longitude". */
class Field(
    val key: String, val label: String, val kind: Kind = Kind.TEXT, var value: String = "", var options: List<Option> = emptyList(),
    val hint: String = "", val required: Boolean = false, val help: String = "", val max: Int = 0, val visible: (Map<String, String>) -> Boolean = { true }
)

class Form(private val ui: Ui, val fields: List<Field>, private val onChange: (String) -> Unit = {}) {
    private val boxes = HashMap<String, LinearLayout>()
    private val inputs = HashMap<String, View>()
    private val errors = HashMap<String, TextView>()
    private var writing = false

    val view: LinearLayout = ui.column(*fields.map(::build).toTypedArray(), gap = 14).also { showHide() }

    fun values(): Map<String, String> = fields.associate { it.key to if (it.kind == Kind.PASSWORD) it.value else it.value.trim() }

    fun set(key: String, value: String) {
        val f = fields.first { it.key == key }
        f.value = value
        writing = true
        when (val v = inputs[key]) {
            is EditText -> if (v.text.toString() != value) v.setText(value)
            is Switch -> v.isChecked = value == "true"
            is TextView -> v.text = shown(f)
        }
        writing = false
        showHide()
    }

    fun options(key: String, options: List<Option>) {
        val f = fields.first { it.key == key }
        f.options = options
        (inputs[key] as TextView).text = shown(f)
    }

    fun error(key: String?, message: String): Boolean {
        val v = errors[key] ?: return false
        v.text = message
        v.visibility = if (message.isEmpty()) View.GONE else View.VISIBLE
        if (message.isNotEmpty()) v.post { v.requestRectangleOnScreen(android.graphics.Rect(0, -ui.dp(80), v.width, v.height)) }
        return true
    }

    /** False when a required value is missing; the field says so. */
    fun check(): Boolean {
        val now = values()
        errors.keys.forEach { error(it, "") }
        val missing = fields.filter { it.required && it.visible(now) && now[it.key].isNullOrEmpty() }
        missing.reversed().forEach { error(it.key, tr("Fill this in.")) }
        return missing.isEmpty()
    }

    private fun changed(f: Field, value: String) {
        if (writing || f.value == value) return
        f.value = value
        error(f.key, "")
        showHide()
        onChange(f.key)
    }

    private fun showHide() {
        val now = values()
        fields.forEach { boxes[it.key]?.visibility = if (it.visible(now)) View.VISIBLE else View.GONE }
    }

    private fun shown(f: Field): String = when (f.kind) {
        Kind.MANY -> f.value.split("\n").filter { it.isNotEmpty() }.joinToString { v -> f.options.find { it.value == v }?.label ?: v }.ifEmpty { f.hint.ifEmpty { tr("Choose…") } }
        Kind.PLACE -> f.value.replace(",", ", ").ifEmpty { tr("Choose on the map…") }
        Kind.DATE -> f.value.ifEmpty { tr("Choose…") }
        else -> f.options.find { it.value == f.value }?.label ?: f.value.ifEmpty { f.hint.ifEmpty { tr("Choose…") } }
    }

    private fun build(f: Field): View {
        val input: View = when (f.kind) {
            Kind.SELECT -> ui.select(shown(f)) { v -> ui.menu(v, f.options.map { o -> Item(o.label, sub = o.sub, selected = o.value == f.value) { changed(f, o.value); (v as TextView).text = shown(f) } }) }
            Kind.MANY -> ui.select(shown(f)) { v -> many(f, v as TextView) }
            Kind.DATE -> ui.select(shown(f)) { v ->
                val at = try { LocalDate.parse(f.value) } catch (_: Exception) { LocalDate.now() }
                DatePickerDialog(ui.c, { _, y, m, d -> changed(f, "%04d-%02d-%02d".format(java.util.Locale.ROOT, y, m + 1, d)); (v as TextView).text = shown(f) }, at.year, at.monthValue - 1, at.dayOfMonth).show()
            }
            Kind.PLACE -> ui.select(shown(f)) { v -> (ui.c as MainActivity).let { app -> app.push(PickPlaceScreen(app, placeOf(f.value)) { lat, lng ->
                changed(f, placeText(lat to lng))
                (v as TextView).text = shown(f)
                app.back()
            }) } }.apply { val d = ui.c.getDrawable(R.drawable.ic_map_pin)!!.mutate(); d.setBounds(0, 0, ui.dp(18), ui.dp(18)); d.setTint(ui.colors.primary); setCompoundDrawablesRelative(d, null, compoundDrawablesRelative[2], null); compoundDrawablePadding = ui.dp(10) }
            Kind.SWITCH -> Switch(ui.c).apply {
                text = f.label
                textSize = 15f
                setTextColor(ui.colors.text)
                minHeight = ui.dp(44)
                isChecked = f.value == "true"
                setOnCheckedChangeListener { _, on -> changed(f, on.toString()) }
            }
            else -> ui.input(f.hint, when (f.kind) {
                Kind.NUMBER -> InputType.TYPE_CLASS_NUMBER
                Kind.PHONE -> InputType.TYPE_CLASS_PHONE
                Kind.DECIMAL -> InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL or InputType.TYPE_NUMBER_FLAG_SIGNED
                Kind.PASSWORD -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                Kind.LINES -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
                else -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            }).apply {
                setText(f.value)
                if (f.max > 0) filters = arrayOf(android.text.InputFilter.LengthFilter(f.max))
                onText { changed(f, it) }
            }
        }
        inputs[f.key] = input
        val error = ui.text("", 13f, ui.colors.danger).apply { visibility = View.GONE }
        errors[f.key] = error
        val label = ui.text(f.label + if (f.required) " *" else "", 13f, ui.colors.muted).takeIf { f.kind != Kind.SWITCH }
        val help = ui.text(f.help, 12f, ui.colors.muted).takeIf { f.help.isNotEmpty() }
        return ui.column(*listOfNotNull(label, input, help, error).toTypedArray(), gap = 6).also { boxes[f.key] = it }
    }

    // The menu opens again after each choice, so several can be picked in a row.
    private fun many(f: Field, anchor: TextView) {
        val on = f.value.split("\n").filter { it.isNotEmpty() }
        ui.menu(anchor, f.options.map { o ->
            Item(o.label, selected = o.value in on) {
                changed(f, (if (o.value in on) on - o.value else on + o.value).joinToString("\n"))
                anchor.text = shown(f)
                many(f, anchor)
            }
        })
    }
}

fun placeText(at: Pair<Double, Double>?) = at?.let { "${it.first},${it.second}" } ?: ""
/** "-6.2, 106.8", also as copied from another map. */
fun placeOf(text: String): Pair<Double, Double>? {
    val n = Regex("-?\\d+(?:\\.\\d+)?").findAll(text).map { it.value.toDouble() }.toList()
    return if (n.size == 2 && n[0] in -90.0..90.0 && n[1] in -180.0..180.0) n[0] to n[1] else null
}

/**
 * A page with a form. `save` runs off the main thread and throws ApiException when
 * the server refuses; `done` runs afterwards on the main thread.
 */
open class FormScreen(
    app: MainActivity, title: String, private val fields: List<Field>, private val submit: String = tr("Save"), private val intro: String = "",
    private val onChange: FormScreen.(String) -> Unit = {}, private val load: (FormScreen.() -> Unit)? = null,
    private val done: MainActivity.(Any?) -> Unit = { toast(tr("Saved")); back() }, private val save: (Map<String, String>) -> Any?
) : Screen(app, title) {
    lateinit var form: Form; private set
    private lateinit var note: TextView
    private lateinit var button: TextView

    override fun create(): View {
        form = Form(ui, fields) { onChange(it) }
        note = ui.text("", 14f, colors.danger).apply { visibility = View.GONE }
        button = ui.button(submit, Style.PRIMARY) { send() }
        val card = ui.card(*listOfNotNull(ui.text(intro, 14f, colors.muted).takeIf { intro.isNotEmpty() }, form.view).toTypedArray(), gap = 14)
        val box = ui.column(card, note, button, gap = 14).apply { setPadding(ui.dp(16), ui.dp(12), ui.dp(16), ui.dp(28)) }
        load?.let { app.window.decorView.post { it() } }
        return ScrollView(app).apply { isVerticalScrollBarEnabled = false; clipToPadding = false; addView(box, MATCH_PARENT, WRAP_CONTENT) }
    }

    override fun update() { view }

    fun fail(message: String) {
        note.text = message
        note.visibility = if (message.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun send() {
        fail("")
        if (!form.check()) return
        val values = form.values()
        ui.enable(button, false)
        button.text = tr("Please wait…")
        app.background({ save(values) }, onError = { e ->
            val field = e.body.optJSONObject("fields")?.let { o -> o.keys().asSequence().toList().map { it to o.optString(it) } }.orEmpty() +
                listOfNotNull((e.body.optJSONObject("validation")?.str("field") ?: e.body.optJSONObject("details")?.str("field") ?: e.body.str("field"))?.let { it to (e.message ?: "") })
            if (field.none { form.error(it.first, it.second) }) fail(e.message ?: tr("Failed"))
            e.status != 401 || e.body.str("error") != "Not authenticated."
        }, onDone = { ui.enable(button, true); button.text = submit }) { app.done(it) }
    }
}
