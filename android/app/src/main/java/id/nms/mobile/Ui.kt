package id.nms.mobile

import android.app.Dialog
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.Editable
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.ViewOutlineProvider
import android.view.Window
import android.widget.BaseAdapter
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class Colors(val dark: Boolean) {
    private fun pick(light: String, night: String) = Color.parseColor(if (dark) night else light)
    val bg = pick("#F3F5FA", "#0B1120")
    val surface = pick("#FFFFFF", "#151D2E")
    val raised = pick("#FFFFFF", "#1C2639")          // menus and dialogs
    val field = pick("#F1F4F9", "#1C2639")
    val border = pick("#E3E8F0", "#28344A")
    val text = pick("#111827", "#F1F5F9")
    val muted = pick("#5B6779", "#9AA8BD")
    val primary = pick("#2563EB", "#3B82F6")
    val success = pick("#15803D", "#4ADE80")
    val danger = pick("#DC2626", "#F87171")
    val warning = pick("#B45309", "#FBBF24")
    val upload = Color.parseColor("#EA580C")         // second line of a traffic chart

    fun tint(color: Int) = Color.argb(if (dark) 46 else 26, Color.red(color), Color.green(color), Color.blue(color))

    fun status(status: String) = when (status) {
        "connected", "online" -> success
        "degraded", "connecting", "authenticating", "dying_gasp", "logging", "syncing" -> warning
        "unknown" -> muted
        else -> danger
    }
}

fun isDark(c: Context) = c.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

/** One entry of a dropdown menu. */
class Item(val label: String, val icon: Int = 0, val selected: Boolean = false, val danger: Boolean = false, val sub: String = "", val onClick: () -> Unit)

enum class Style { PRIMARY, TONAL, DANGER }

/** The building blocks of every page; everything is made in code, without XML layouts. */
class Ui(val c: Context) {
    val colors = Colors(isDark(c))

    fun dp(v: Int) = (v * c.resources.displayMetrics.density + 0.5f).toInt()

    fun round(fill: Int, radius: Int = 18, stroke: Int? = null) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(radius).toFloat()
        if (stroke != null) setStroke(dp(1), stroke)
    }

    fun ripple(content: Drawable?, radius: Int = 18) =
        RippleDrawable(ColorStateList.valueOf(colors.tint(colors.muted)), content, round(Color.WHITE, radius))

    // ---- text and icons

    fun text(value: CharSequence, size: Float = 15f, color: Int = colors.text, bold: Boolean = false) = TextView(c).apply {
        text = value
        textSize = size
        setTextColor(color)
        if (bold) typeface = MEDIUM
    }

    fun mono(value: String) = text(value, 12f).apply {
        typeface = Typeface.MONOSPACE
        setTextIsSelectable(true)
        background = round(colors.field, 12)
        setPadding(dp(12), dp(10), dp(12), dp(10))
    }

    fun icon(res: Int, color: Int = colors.muted, size: Int = 20) = ImageView(c).apply {
        setImageResource(res)
        imageTintList = ColorStateList.valueOf(color)
        layoutParams = LinearLayout.LayoutParams(dp(size), dp(size))
    }

    /** The icon on a soft coloured square. */
    fun badge(res: Int, color: Int, size: Int = 40) = icon(res, color, size).apply {
        background = round(colors.tint(color), size / 3)
        val p = dp(size / 4)
        setPadding(p, p, p, p)
    }

    fun iconButton(res: Int, label: String, color: Int = colors.text, onClick: (View) -> Unit) = icon(res, color, 44).apply {
        contentDescription = label
        val p = dp(11)
        setPadding(p, p, p, p)
        background = ripple(null, 22)
        setOnClickListener(onClick)
    }

    fun pill(label: String, color: Int) = text(label, 12f, color, bold = true).apply {
        background = round(colors.tint(color), 20)
        setPadding(dp(10), dp(4), dp(10), dp(4))
    }

    fun dot(color: Int, size: Int = 10) = View(c).apply {
        background = round(color, size)
        layoutParams = LinearLayout.LayoutParams(dp(size), dp(size))
    }

    // ---- layout

    fun column(vararg children: View, gap: Int = 0) = LinearLayout(c).apply {
        orientation = LinearLayout.VERTICAL
        children.forEachIndexed { i, v -> addView(v, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { if (i > 0) topMargin = dp(gap) }) }
    }

    /** Children side by side; those in `grow` share the free width. */
    fun row(vararg children: View, grow: Set<Int> = emptySet(), gap: Int = 0) = LinearLayout(c).apply {
        gravity = Gravity.CENTER_VERTICAL
        children.forEachIndexed { i, v ->
            val p = (v.layoutParams as? LinearLayout.LayoutParams)?.takeIf { i !in grow }
                ?: LinearLayout.LayoutParams(if (i in grow) 0 else WRAP_CONTENT, WRAP_CONTENT, if (i in grow) 1f else 0f)
            if (i > 0) p.marginStart = dp(gap)
            addView(v, p)
        }
    }

    fun surface(v: View, pad: Int = 16) = v.apply {
        background = round(colors.surface, 18, if (colors.dark) colors.border else null)
        outlineProvider = ViewOutlineProvider.BACKGROUND
        clipToOutline = true
        elevation = dp(if (colors.dark) 0 else 2).toFloat()
        if (android.os.Build.VERSION.SDK_INT >= 28) {
            outlineSpotShadowColor = Color.argb(70, 30, 41, 90)
            outlineAmbientShadowColor = Color.argb(70, 30, 41, 90)
        }
        setPadding(dp(pad), dp(pad), dp(pad), dp(pad))
    }

    fun card(vararg children: View, gap: Int = 10) = surface(column(*children, gap = gap))

    fun heading(value: String, end: View? = null) = row(text(value, 16f, bold = true), *listOfNotNull(end).toTypedArray(), grow = setOf(0), gap = 8).apply {
        setPadding(dp(4), dp(8), dp(4), 0)
    }

    /** Equal tiles, `perRow` in one line. */
    fun grid(tiles: List<View>, perRow: Int, gap: Int = 12): View = column(*tiles.chunked(perRow).map { line ->
        LinearLayout(c).apply {
            for (i in 0 until perRow) {
                addView(line.getOrNull(i) ?: View(c), LinearLayout.LayoutParams(0, MATCH_PARENT, 1f).apply { if (i > 0) marginStart = dp(gap) })
            }
        }
    }.toTypedArray(), gap = gap)

    /** A share of a whole: 0..1. */
    fun meter(share: Double, color: Int) = FrameLayout(c).apply {
        background = round(colors.tint(color), 4)
        val bar = LinearLayout(c)
        bar.addView(View(c).apply { background = round(color, 4) }, LinearLayout.LayoutParams(0, MATCH_PARENT, share.coerceIn(0.0, 1.0).toFloat()))
        bar.addView(View(c), LinearLayout.LayoutParams(0, MATCH_PARENT, (1 - share.coerceIn(0.0, 1.0)).toFloat()))
        addView(bar, FrameLayout.LayoutParams(MATCH_PARENT, dp(6)))
    }

    fun note(message: String, color: Int, icon: Int = R.drawable.ic_info): View = row(icon(icon, color), text(message, 14f), grow = setOf(1), gap = 10).apply {
        background = round(colors.tint(color), 14)
        setPadding(dp(14), dp(12), dp(14), dp(12))
    }

    fun empty(title: String, sub: String = "", icon: Int = R.drawable.ic_inbox, tone: Int = colors.muted): View = column(
        FrameLayout(c).apply { addView(badge(icon, tone, 56), FrameLayout.LayoutParams(dp(56), dp(56), Gravity.CENTER)) },
        text(title, 16f, bold = true).apply { gravity = Gravity.CENTER },
        text(sub, 14f, colors.muted).apply { gravity = Gravity.CENTER; visibility = if (sub.isEmpty()) View.GONE else View.VISIBLE }, gap = 10
    ).apply { setPadding(dp(24), dp(40), dp(24), dp(40)) }

    // ---- controls

    fun button(label: String, style: Style = Style.TONAL, icon: Int = 0, onClick: (View) -> Unit): TextView {
        val color = if (style == Style.DANGER) colors.danger else colors.primary
        return text(label, 15f, if (style == Style.PRIMARY) Color.WHITE else color, bold = true).apply {
            gravity = Gravity.CENTER
            minHeight = dp(48)
            setPadding(dp(18), dp(8), dp(18), dp(8))
            background = ripple(round(if (style == Style.PRIMARY) color else colors.tint(color), 14), 14)
            if (icon != 0) {
                val d = c.getDrawable(icon)!!.mutate()
                d.setBounds(0, 0, dp(18), dp(18))
                d.setTint(currentTextColor)
                setCompoundDrawablesRelative(d, null, null, null)
                compoundDrawablePadding = dp(8)
                gravity = Gravity.CENTER
            }
            isClickable = true
            isFocusable = true
            setOnClickListener(onClick)
        }
    }

    fun enable(v: View, on: Boolean) { v.isEnabled = on; v.alpha = if (on) 1f else .5f }

    fun chip(label: String, on: Boolean, chevron: Boolean = false, onClick: (View) -> Unit) = text(label, 14f, if (on) colors.primary else colors.text, bold = on).apply {
        background = ripple(round(if (on) colors.tint(colors.primary) else colors.surface, 20, if (on) null else colors.border), 20)
        setPadding(dp(14), dp(8), dp(14), dp(8))
        isSelected = on
        if (chevron) endIcon(this, R.drawable.ic_chevron_down)
        setOnClickListener(onClick)
    }

    fun chips(chips: List<View>) = HorizontalScrollView(c).apply {
        isHorizontalScrollBarEnabled = false
        clipToPadding = false
        addView(row(*chips.toTypedArray(), gap = 8))
    }

    fun endIcon(v: TextView, res: Int) {
        val d = c.getDrawable(res)!!.mutate()
        d.setBounds(0, 0, dp(16), dp(16))
        d.setTint(colors.muted)
        v.setCompoundDrawablesRelative(null, null, d, null)
        v.compoundDrawablePadding = dp(6)
    }

    fun input(hintText: String, type: Int) = EditText(c).apply {
        hint = hintText
        inputType = type
        typeface = android.graphics.Typeface.DEFAULT      // Android shows password fields in another font
        isSingleLine = type and InputType.TYPE_TEXT_FLAG_MULTI_LINE == 0
        textSize = 15f
        setTextColor(colors.text)
        setHintTextColor(colors.muted)
        background = round(colors.field, 14, colors.border)
        minHeight = dp(48)
        setPadding(dp(14), dp(10), dp(14), dp(10))
        setOnFocusChangeListener { _, on -> background = round(colors.field, 14, if (on) colors.primary else colors.border) }
    }

    fun search(hintText: String, value: String = "", onText: (String) -> Unit) = input(hintText, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS).apply {
        val d = c.getDrawable(R.drawable.ic_search)!!.mutate()
        d.setBounds(0, 0, dp(18), dp(18))
        d.setTint(colors.muted)
        setCompoundDrawablesRelative(d, null, null, null)
        compoundDrawablePadding = dp(10)
        setText(value)
        onText { onText(it.trim().lowercase()) }
    }

    /** Looks like an input and opens a dropdown below it. */
    fun select(label: String, onClick: (View) -> Unit) = text(label).apply {
        background = ripple(round(colors.field, 14, colors.border), 14)
        minHeight = dp(48)
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(14), dp(10), dp(14), dp(10))
        endIcon(this, R.drawable.ic_chevron_down)
        setOnClickListener(onClick)
    }

    // ---- dropdown and dialog

    /** A menu right at the button that opened it. Long lists get a search field. */
    fun menu(anchor: View, items: List<Item>): PopupWindow {
        val popup = PopupWindow(c)
        val adapter = RowAdapter(this, inMenu = true)
        fun rows(query: String) = items.filter { query.isEmpty() || query in it.label.lowercase() || query in it.sub.lowercase() }.map { i ->
            Row(i.label, i.sub, icon = i.icon, tone = when { i.danger -> colors.danger; i.selected -> colors.primary; else -> null }, checked = i.selected) { popup.dismiss(); i.onClick() }
        }
        adapter.rows = rows("")
        val list = ListView(c).apply {
            divider = null
            this.adapter = adapter
            setOnItemClickListener { _, _, p, _ -> adapter.rows.getOrNull(p)?.onClick?.invoke() }
        }
        val long = items.size > 9
        val box = column().apply {
            background = round(colors.raised, 16, colors.border)
            outlineProvider = ViewOutlineProvider.BACKGROUND
            clipToOutline = true
            setPadding(dp(6), dp(6), dp(6), dp(6))
            if (long) addView(search(tr("Search…")) { adapter.rows = rows(it) }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = dp(6) })
            addView(list, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        val screen = c.resources.displayMetrics
        val paint = text("", 15f).paint
        val widest = items.take(40).maxOfOrNull { maxOf(paint.measureText(it.label), paint.measureText(it.sub) * .87f) } ?: 0f
        popup.contentView = box
        popup.width = maxOf(anchor.width, minOf(widest.toInt() + dp(110), screen.widthPixels - dp(32)), dp(200))
        popup.height = if (long) minOf(dp(420), screen.heightPixels / 2) else WRAP_CONTENT
        popup.isFocusable = true
        popup.isOutsideTouchable = true
        popup.elevation = dp(12).toFloat()
        popup.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
        popup.showAsDropDown(anchor, 0, dp(6), if (anchor.left > screen.widthPixels / 2) Gravity.END else Gravity.START)
        lastMenu = items
        return popup
    }

    /** A question or a message in the middle of the page. */
    fun dialog(title: String, body: View, vararg buttons: View): Dialog {
        val dialog = Dialog(c)
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        val content = column(text(title, 19f, bold = true), body, row(*buttons, grow = buttons.indices.toSet(), gap = 10), gap = 16).apply {
            background = round(colors.raised, 24)
            setPadding(dp(22), dp(22), dp(22), dp(18))
        }
        dialog.setContentView(ScrollView(c).apply { addView(content) })
        dialog.window?.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
        dialog.window?.setLayout(minOf(c.resources.displayMetrics.widthPixels - dp(40), dp(440)), WRAP_CONTENT)
        return dialog
    }

    companion object {
        val MEDIUM: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        /** The menu opened last; for the tests. */
        internal var lastMenu: List<Item> = emptyList()
    }
}

fun EditText.onText(block: (String) -> Unit) = addTextChangedListener(object : TextWatcher {
    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
    override fun afterTextChanged(s: Editable?) = block(s.toString())
})

/** One line of a list: icon, title, text below, and a pill or value at the end. */
class Row(
    val title: String, val sub: String = "", val end: String = "", val tone: Int? = null, val icon: Int = 0,
    val pill: Boolean = false, val strong: Boolean = false, val heading: Boolean = false, val checked: Boolean = false,
    /** The row is for choosing: a circle instead of an arrow. */
    val choose: Boolean = false, val onClick: (() -> Unit)? = null
) {
    val content get() = listOf(title, sub, end, tone, icon, pill, strong, heading, checked, choose, onClick != null)
}

class RowView(private val ui: Ui, private val inMenu: Boolean = false) : LinearLayout(ui.c) {
    private val badge = ui.badge(R.drawable.ic_info, ui.colors.primary, if (inMenu) 32 else 40)
    private val title = ui.text("")
    private val sub = ui.text("", 13f, ui.colors.muted)
    private val end = ui.text("", 13f, bold = true).apply { gravity = Gravity.END; maxLines = 3; ellipsize = TextUtils.TruncateAt.END; maxWidth = ui.dp(180) }
    private val chevron = ui.icon(R.drawable.ic_chevron_right, ui.colors.muted, 18)

    init {
        gravity = Gravity.CENTER_VERTICAL
        addView(badge, LayoutParams(badge.layoutParams).apply { marginEnd = ui.dp(12) })
        addView(ui.column(title, sub, gap = 2), LayoutParams(0, WRAP_CONTENT, 1f))
        addView(end, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = ui.dp(10) })
        addView(chevron, LayoutParams(chevron.layoutParams).apply { marginStart = ui.dp(6) })
        val v = ui.dp(if (inMenu) 8 else 12)
        setPadding(ui.dp(if (inMenu) 10 else 14), v, ui.dp(if (inMenu) 10 else 14), v)
    }

    fun bind(r: Row): RowView {
        val colors = ui.colors
        title.text = r.title
        title.textSize = if (r.heading) 14f else 15f
        title.setTextColor(when { r.heading -> colors.muted; inMenu && r.tone != null -> r.tone; else -> colors.text })
        title.typeface = if (r.heading || r.strong || r.checked) Ui.MEDIUM else Typeface.DEFAULT
        sub.text = r.sub
        sub.visibility = if (r.sub.isEmpty()) GONE else VISIBLE
        badge.visibility = if (r.icon == 0) GONE else VISIBLE
        if (r.icon != 0) {
            val color = r.tone ?: if (inMenu) colors.muted else colors.primary
            badge.setImageResource(r.icon)
            badge.imageTintList = ColorStateList.valueOf(color)
            badge.background = if (inMenu) null else ui.round(colors.tint(color), 13)
        }
        end.text = r.end
        end.visibility = if (r.end.isEmpty()) GONE else VISIBLE
        end.setTextColor(r.tone ?: colors.text)
        end.background = if (r.pill && r.end.isNotEmpty()) ui.round(colors.tint(r.tone ?: colors.muted), 14) else null
        val h = if (r.pill) ui.dp(10) else 0
        end.setPadding(h, h * 2 / 5, h, h * 2 / 5)
        chevron.visibility = if (r.checked || (r.onClick != null && !inMenu)) VISIBLE else GONE
        chevron.setImageResource(when { r.choose -> if (r.checked) R.drawable.ic_check_circle else R.drawable.ic_circle; r.checked -> R.drawable.ic_check; else -> R.drawable.ic_chevron_right })
        chevron.imageTintList = ColorStateList.valueOf(if (r.checked) colors.primary else colors.muted)
        return this
    }
}

class RowAdapter(private val ui: Ui, private val inMenu: Boolean = false) : BaseAdapter() {
    private var shown: List<List<Any?>> = emptyList()
    var rows: List<Row> = emptyList()
        set(value) {
            field = value
            val now = value.map { it.content }
            if (now != shown) { shown = now; notifyDataSetChanged() }      // a list that did not change keeps its state
        }

    override fun getCount() = rows.size
    override fun getItem(position: Int) = rows[position]
    override fun getItemId(position: Int) = position.toLong()
    override fun isEnabled(position: Int) = rows[position].onClick != null
    override fun areAllItemsEnabled() = false

    override fun getView(position: Int, convertView: View?, parent: ViewGroup?): View {
        val r = rows[position]
        if (inMenu) return ((convertView as? RowView) ?: RowView(ui, true)).bind(r)
        val frame = convertView as? FrameLayout ?: FrameLayout(ui.c).apply {
            addView(RowView(ui), FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { setMargins(ui.dp(2), ui.dp(4), ui.dp(2), ui.dp(4)) })
        }
        val row = (frame.getChildAt(0) as RowView).bind(r)
        row.background = if (r.heading) null else ui.round(ui.colors.surface, 16, if (ui.colors.dark) ui.colors.border else null)
        row.elevation = if (r.heading || ui.colors.dark) 0f else ui.dp(1).toFloat()
        return frame
    }
}

object Format {
    private fun date(pattern: String, iso: String?) = try {
        DateTimeFormatter.ofPattern(pattern, Lang.locale).format(Instant.parse(iso).atZone(ZoneId.systemDefault()))
    } catch (_: Exception) { iso ?: "" }

    /** "2026-12-31" as the user writes it. */
    fun day(v: String?): String = try { java.time.LocalDate.parse(v).format(DateTimeFormatter.ofPattern("d MMM yyyy", Lang.locale)) } catch (_: Exception) { v ?: "–" }
    fun time(iso: String?): String = date("d MMM yyyy, HH:mm", iso)
    fun clock(ms: Long, long: Boolean): String = date(if (long) "d MMM HH:mm" else "HH:mm:ss", Instant.ofEpochMilli(ms).toString())

    fun ago(iso: String?): String {
        val s = try { (System.currentTimeMillis() - Instant.parse(iso).toEpochMilli()) / 1000 } catch (_: Exception) { return iso ?: "" }
        return when {
            s < 60 -> tr("just now")
            s < 3600 -> tr("%d min ago", s / 60)
            s < 86400 -> tr("%d h ago", s / 3600)
            else -> time(iso)
        }
    }

    fun bits(v: Double): String {
        val units = listOf("bps", "Kbps", "Mbps", "Gbps", "Tbps")
        var x = v
        var i = 0
        while (x >= 1000 && i < units.lastIndex) { x /= 1000; i++ }
        return (if (i == 0) "%.0f" else "%.1f").format(Lang.locale, x) + " " + units[i]
    }

    fun size(bytes: Double): String = when {
        bytes >= 1e9 -> "%.1f GB".format(Lang.locale, bytes / 1e9)
        bytes >= 1e6 -> "%.1f MB".format(Lang.locale, bytes / 1e6)
        else -> "%.0f KB".format(Lang.locale, bytes / 1e3)
    }

    fun number(v: Double, unit: String) = "%.2f".format(Lang.locale, v).trimEnd('0').trimEnd('.', ',') + " " + unit
}
