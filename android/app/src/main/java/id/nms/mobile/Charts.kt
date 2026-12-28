package id.nms.mobile

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.view.MotionEvent
import android.view.View
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.pow

/** A share of a whole as parts of a ring, with a small gap between the parts. */
class Ring(private val ui: Ui, private val parts: List<Pair<Int, Int>>, private val value: String, private val label: String) : View(ui.c) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = ui.dp(12).toFloat() }
    private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply { textAlign = Paint.Align.CENTER }
    private var shown = 1f

    init { contentDescription = "$value $label" }

    fun animateIn() {
        shown = 0f
        ValueAnimator.ofFloat(0f, 1f).apply { duration = 500; addUpdateListener { shown = it.animatedValue as Float; invalidate() } }.start()
    }

    override fun onDraw(canvas: Canvas) {
        val pad = paint.strokeWidth / 2 + 1
        val box = RectF(pad, pad, width - pad, height - pad)
        val total = parts.sumOf { it.first }
        paint.color = ui.colors.border
        if (total == 0) canvas.drawOval(box, paint)
        val gap = if (parts.count { it.first > 0 } > 1) 3f else 0f
        var at = -90f
        for ((count, color) in parts) {
            if (count == 0) continue
            val sweep = 360f * count / total * shown
            paint.color = color
            canvas.drawArc(box, at + gap / 2, maxOf(sweep - gap, 1.5f), false, paint)
            at += sweep
        }
        text.color = ui.colors.text
        text.typeface = Ui.MEDIUM
        text.textSize = ui.dp(24).toFloat()
        canvas.drawText(value, width / 2f, height / 2f + ui.dp(4), text)
        text.color = ui.colors.muted
        text.textSize = ui.dp(12).toFloat()
        canvas.drawText(label, width / 2f, height / 2f + ui.dp(22), text)
    }
}

/** `values` has one number per line; null draws a gap. */
class Point(val t: Long, vararg val values: Double?)
class Line(val name: String, val color: Int)

/** Lines over time on one axis. Touch and drag to read the values. */
@SuppressLint("ViewConstructor")
class LineChart(private val ui: Ui, private val lines: List<Line>, private val points: List<Point>, private val zero: Boolean, private val format: (Double) -> String) : View(ui.c) {
    private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = ui.dp(2).toFloat(); strokeJoin = Paint.Join.ROUND; strokeCap = Paint.Cap.ROUND }
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
    private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = ui.dp(11).toFloat(); color = ui.colors.muted }
    private val low: Double
    private val high: Double
    private val step: Double
    private var touched: Point? = null

    init {
        minimumHeight = ui.dp(190)
        val all = points.flatMap { p -> p.values.filterNotNull() }
        val min = if (zero) 0.0 else all.minOrNull() ?: 0.0
        val max = maxOf(all.maxOrNull() ?: 1.0, min + if (zero) 1.0 else .5)
        val raw = (max - min) / 3
        val unit = 10.0.pow(floor(log10(raw)))
        step = listOf(1.0, 2.0, 2.5, 5.0, 10.0).first { it * unit >= raw } * unit
        low = floor(min / step) * step
        high = generateSequence(low) { it + step }.first { it >= max }
        contentDescription = lines.joinToString { it.name } + ": " + (points.lastOrNull()?.values?.joinToString { it?.let(format) ?: "–" } ?: tr("No data"))
    }

    override fun onMeasure(w: Int, h: Int) = setMeasuredDimension(MeasureSpec.getSize(w), ui.dp(190))

    private val left get() = text.measureText(format(high)).coerceAtLeast(text.measureText(format(low))) + ui.dp(8)
    private fun x(t: Long): Float {
        val a = points.first().t
        val b = maxOf(points.last().t, a + 1)
        return left + (width - left - ui.dp(8)) * (t - a) / (b - a)
    }
    private fun y(v: Double) = (ui.dp(26) + (height - ui.dp(48)) * (1 - (v - low) / (high - low))).toFloat()

    override fun onDraw(canvas: Canvas) {
        if (points.isEmpty()) {
            text.textAlign = Paint.Align.CENTER
            canvas.drawText(tr("No data"), width / 2f, height / 2f, text)
            return
        }
        stroke.strokeWidth = ui.dp(1).toFloat()
        stroke.color = ui.colors.border
        text.textAlign = Paint.Align.LEFT
        text.color = ui.colors.muted
        var v = low
        while (v <= high + step / 2) {
            canvas.drawLine(left, y(v), width.toFloat(), y(v), stroke)
            canvas.drawText(format(v), 0f, y(v) + ui.dp(4), text)
            v += step
        }
        val long = points.last().t - points.first().t > 20 * 3600_000L
        val bottom = height - ui.dp(4).toFloat()
        canvas.drawText(Format.clock(points.first().t, long), left, bottom, text)
        text.textAlign = Paint.Align.RIGHT
        canvas.drawText(Format.clock(points.last().t, long), width.toFloat(), bottom, text)

        lines.forEachIndexed { i, line ->
            val path = Path()
            var start: Float? = null
            var last = 0f
            fun closeArea() {
                val from = start ?: return
                if (lines.size == 1) {
                    val area = Path(path).apply { lineTo(last, y(low)); lineTo(from, y(low)); close() }
                    fill.shader = LinearGradient(0f, y(high), 0f, y(low), ui.colors.tint(line.color), 0, Shader.TileMode.CLAMP)
                    canvas.drawPath(area, fill)
                }
                stroke.color = line.color
                stroke.strokeWidth = ui.dp(2).toFloat()
                if (last == from) canvas.drawPoint(from, y(points.first { x(it.t) == from }.values[i]!!), stroke) else canvas.drawPath(path, stroke)
                path.reset()
                start = null
            }
            for (p in points) {
                val value = p.values.getOrNull(i)
                if (value == null) { closeArea(); continue }
                last = x(p.t)
                if (start == null) { start = last; path.moveTo(last, y(value)) } else path.lineTo(last, y(value))
            }
            closeArea()
        }

        val p = touched
        if (p != null) {
            stroke.strokeWidth = ui.dp(1).toFloat()
            stroke.color = ui.colors.muted
            canvas.drawLine(x(p.t), ui.dp(24).toFloat(), x(p.t), y(low), stroke)
            lines.forEachIndexed { i, line ->
                p.values.getOrNull(i)?.let {
                    fill.shader = null
                    fill.color = ui.colors.surface
                    canvas.drawCircle(x(p.t), y(it), ui.dp(6).toFloat(), fill)
                    fill.color = line.color
                    canvas.drawCircle(x(p.t), y(it), ui.dp(4).toFloat(), fill)
                }
            }
        }
        val at = p ?: points.last()
        text.textAlign = Paint.Align.RIGHT
        text.color = ui.colors.text
        val values = lines.mapIndexed { i, l -> (if (lines.size > 1) l.name + " " else "") + (at.values.getOrNull(i)?.let(format) ?: "–") }.joinToString("   ")
        canvas.drawText((if (p != null) Format.clock(p.t, long) + "   " else "") + values, width.toFloat(), ui.dp(12).toFloat(), text)
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        if (points.isEmpty()) return false
        touched = when (e.action) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> { parent.requestDisallowInterceptTouchEvent(true); points.minByOrNull { abs(x(it.t) - e.x) } }
            else -> null
        }
        invalidate()
        return true
    }
}

/** The chart with a legend when it has more than one line. */
fun Ui.chart(lines: List<Line>, points: List<Point>, zero: Boolean, format: (Double) -> String): View {
    val chart = LineChart(this, lines, points, zero, format)
    if (lines.size < 2) return column(chart)
    return column(row(*lines.map { row(dot(it.color), text(it.name, 13f, colors.muted), gap = 6) }.toTypedArray(), gap = 16), chart, gap = 6)
}
