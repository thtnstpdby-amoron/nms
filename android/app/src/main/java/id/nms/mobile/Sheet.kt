package id.nms.mobile

import android.annotation.SuppressLint
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import kotlin.math.abs

/**
 * The drawer at the bottom of the map: only its head, half open or open. It
 * follows the finger; the content scrolls once the drawer is fully open.
 */
@SuppressLint("ViewConstructor")
class Sheet(private val ui: Ui) : FrameLayout(ui.c) {
    enum class At { LOW, HALF, HIGH }

    var at = At.LOW; private set
    /** Part of the map that is covered, when the drawer comes to rest. */
    var onRest: () -> Unit = {}

    private val head = FrameLayout(ui.c)
    private val body = FrameLayout(ui.c)
    private val scroll = ScrollView(ui.c).apply { isVerticalScrollBarEnabled = false; clipToPadding = false; setPadding(ui.dp(16), 0, ui.dp(16), ui.dp(28)); addView(body, MATCH_PARENT, WRAP_CONTENT) }
    private val grip = FrameLayout(ui.c).apply {
        addView(View(ui.c).apply { background = ui.round(ui.colors.border, 3) }, LayoutParams(ui.dp(44), ui.dp(5), android.view.Gravity.CENTER))
        setOnClickListener { go(if (at == At.LOW) At.HALF else if (at == At.HALF) At.HIGH else At.LOW) }
    }

    init {
        background = ui.round(ui.colors.surface, 22, if (ui.colors.dark) ui.colors.border else null)
        elevation = ui.dp(12).toFloat()
        isClickable = true                        // touches do not reach the map below
        addView(ui.column(grip.apply { layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, ui.dp(24)) }).apply {
            grip.layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, ui.dp(24))
            addView(head.apply { setPadding(ui.dp(16), 0, ui.dp(16), ui.dp(12)) }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }, MATCH_PARENT, MATCH_PARENT)
        label()
    }

    /** New content. Without `to` the drawer stays where it is. */
    fun show(title: View, content: View, to: At? = null) {
        val y = scroll.scrollY
        head.removeAllViews()
        head.addView(title, MATCH_PARENT, WRAP_CONTENT)
        body.removeAllViews()
        body.addView(content, MATCH_PARENT, WRAP_CONTENT)
        if (to != null) { scroll.scrollTo(0, 0); go(to) } else { scroll.post { scroll.scrollTo(0, y) }; if (height > 0) post { if (!dragging) translationY = top(at) } }
    }

    fun go(to: At) {
        at = to
        label()
        if (height == 0) return                  // placed by onLayout
        animate().translationY(top(to)).setDuration(200).start()
        onRest()
    }

    private fun label() { grip.contentDescription = if (at == At.HIGH) tr("Make the panel small") else tr("Open the panel") }

    private fun low() = maxOf(0, height - (grip.height.takeIf { it > 0 } ?: ui.dp(24)) - head.height).toFloat()
    private fun top(a: At) = when (a) { At.LOW -> low(); At.HALF -> minOf(low(), height * .52f); At.HIGH -> 0f }
    /** Height of the part that covers the map. */
    val covers get() = (height - top(if (at == At.HIGH) At.HALF else at)).toInt()

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        super.onLayout(changed, l, t, r, b)
        if (changed) translationY = top(at)
    }

    // ---- the finger

    private val slop = ViewConfiguration.get(ui.c).scaledTouchSlop
    private var speed: VelocityTracker? = null
    private var downX = 0f
    private var downY = 0f
    private var from = 0f
    private var dragging = false

    override fun onInterceptTouchEvent(e: MotionEvent): Boolean {
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> { downX = e.rawX; downY = e.rawY; from = translationY; dragging = false }
            MotionEvent.ACTION_MOVE -> {
                val dy = e.rawY - downY
                val sideways = abs(e.rawX - downX) > abs(dy)          // the chips scroll to the side
                if (!sideways && abs(dy) > slop && (at != At.HIGH || (dy > 0 && (scroll.scrollY == 0 || downY < scrollTop())))) { start(e); return true }
            }
        }
        return false
    }
    private fun scrollTop() = IntArray(2).also { scroll.getLocationOnScreen(it) }[1]

    private fun start(e: MotionEvent) {
        dragging = true
        animate().cancel()
        downY = e.rawY
        from = translationY
        speed = VelocityTracker.obtain()
        parent?.requestDisallowInterceptTouchEvent(true)
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> { downY = e.rawY; from = translationY }
            MotionEvent.ACTION_MOVE -> {
                if (!dragging && abs(e.rawY - downY) > slop) start(e)
                if (dragging) {
                    // The view moves with the finger, so the speed is measured on the screen.
                    val copy = MotionEvent.obtain(e).apply { setLocation(e.rawX, e.rawY) }
                    speed?.addMovement(copy)
                    copy.recycle()
                    translationY = (from + e.rawY - downY).coerceIn(0f, low())
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> if (dragging) {
                dragging = false
                speed?.computeCurrentVelocity(1000)
                val v = speed?.yVelocity ?: 0f
                speed?.recycle()
                speed = null
                go(rest(translationY, v))
            }
        }
        return true
    }

    /** A quick swipe goes one step further, a slow one to the nearest place. */
    private fun rest(y: Float, v: Float): At {
        val fast = 600 * resources.displayMetrics.density
        return when {
            v < -fast -> if (y > top(At.HALF)) At.HALF else At.HIGH
            v > fast -> if (y < top(At.HALF)) At.HALF else At.LOW
            else -> At.entries.minByOrNull { abs(top(it) - y) }!!
        }
    }
}
