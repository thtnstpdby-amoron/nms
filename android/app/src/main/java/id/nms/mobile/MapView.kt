package id.nms.mobile

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.util.LruCache
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.widget.OverScroller
import okhttp3.Cache
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.IOException
import kotlin.math.PI
import kotlin.math.asinh
import kotlin.math.atan
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.ln
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sinh
import kotlin.math.tan

class Basemap(val id: String, val label: String, val url: String, val attribution: String, val nativeZoom: Int)
class Marker(val key: String, val lat: Double, val lng: Double, val icon: Int, val color: Int, val label: String, val small: Boolean = false, val minZoom: Double = 0.0)
class MapLine(val fromLat: Double, val fromLng: Double, val toLat: Double, val toLng: Double, val color: Int)

/** A cable: its points are kept in map units, so that drawing is quick. */
class MapPath(val key: String, points: List<Pair<Double, Double>>, val width: Float, val color: Int = 0xFF0284C7.toInt()) {
    val xs = DoubleArray(points.size) { Mercator.x(points[it].second) }
    val ys = DoubleArray(points.size) { Mercator.y(points[it].first) }
}

/** Positions on the world map as 0..1, like the map tiles use them (Web Mercator). */
object Mercator {
    fun x(lng: Double) = (lng + 180) / 360
    fun y(lat: Double) = (1 - asinh(tan(Math.toRadians(lat.coerceIn(-85.05, 85.05)))) / PI) / 2
    fun lng(x: Double) = x * 360 - 180
    fun lat(y: Double) = Math.toDegrees(atan(sinh(PI * (1 - 2 * y))))
}

/** A map made of image tiles that can be dragged and zoomed, with markers and lines. */
@SuppressLint("ViewConstructor")
class MapView(private val ui: Ui) : View(ui.c) {
    var basemap: Basemap? = null
        set(value) { if (field?.id != value?.id) { field = value; failed.clear(); missing.clear(); invalidate() } }
    var markers: List<Marker> = emptyList()
        set(value) { field = value; invalidate() }
    var lines: List<MapLine> = emptyList()
        set(value) { field = value; invalidate() }
    var paths: List<MapPath> = emptyList()
        set(value) { field = value; invalidate() }
    /** Poles: small, never grouped, not for tapping. */
    var dots: List<Pair<Double, Double>> = emptyList()
        set(value) { field = value; invalidate() }
    var onPath: (String) -> Unit = {}
    var selected: String? = null
        set(value) { field = value; invalidate() }
    var myPosition: Pair<Double, Double>? = null
        set(value) { field = value; invalidate() }
    var onTap: (Marker?) -> Unit = {}
    /** Instead of `onTap`: any place on the map. */
    var onPlace: ((Double, Double) -> Unit)? = null
    /** Height at the bottom that something else covers. */
    var covered = 0

    private var cx = Mercator.x(117.0)       // Indonesia, until the devices are known
    private var cy = Mercator.y(-2.5)
    var zoom = 4.5; private set
    val centerLat get() = Mercator.lat(cy)
    val centerLng get() = Mercator.lng(cx)

    private val density = resources.displayMetrics.density
    private val tileSize = 256 * maxOf(1f, density * .75f).toDouble()
    private val scale get() = tileSize * 2.0.pow(zoom)

    private val memory = object : LruCache<String, Bitmap>(48 * 1024 * 1024) { override fun sizeOf(key: String, value: Bitmap) = value.byteCount }
    private val loading = HashMap<String, Call>()
    private val failed = HashMap<String, Long>()
    /** Places the server has no picture of: the coarser one is enlarged. */
    private val missing = HashSet<String>()
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply { textAlign = Paint.Align.CENTER; typeface = Ui.MEDIUM }
    private val drawn = ArrayList<Triple<Float, Float, List<Marker>>>()

    fun moveTo(lat: Double, lng: Double, zoom: Double = this.zoom) {
        this.zoom = zoom.coerceIn(MIN_ZOOM, MAX_ZOOM)
        cx = Mercator.x(lng)
        cy = Mercator.y(lat) + covered / 2 / scale
        invalidate()
    }

    /** Shows all these positions at once. */
    fun fit(points: List<Pair<Double, Double>>) {
        if (points.isEmpty()) return
        val xs = points.map { Mercator.x(it.second) }
        val ys = points.map { Mercator.y(it.first) }
        val span = maxOf((xs.max() - xs.min()) / maxOf(width, 1) * 1.3, (ys.max() - ys.min()) / maxOf(height - covered, 1) * 1.5)
        cx = (xs.max() + xs.min()) / 2
        cy = (ys.max() + ys.min()) / 2
        zoom = if (span <= 0) 17.0 else (ln(1 / (span * tileSize)) / ln(2.0)).coerceIn(MIN_ZOOM, 17.0)
        cy += covered / 2 / scale
        invalidate()
    }

    fun zoomBy(levels: Double, atX: Float = width / 2f, atY: Float = height / 2f) {
        val wx = cx + (atX - width / 2) / scale
        val wy = cy + (atY - height / 2) / scale
        zoom = (zoom + levels).coerceIn(MIN_ZOOM, MAX_ZOOM)
        cx = wx - (atX - width / 2) / scale
        cy = (wy - (atY - height / 2) / scale).coerceIn(0.0, 1.0)
        invalidate()
    }

    // ---- gestures

    private val scroller = OverScroller(ui.c)
    private var flingX = 0
    private var flingY = 0
    private val scaling = ScaleGestureDetector(ui.c, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScale(d: ScaleGestureDetector): Boolean { zoomBy(ln(d.scaleFactor.toDouble()) / ln(2.0), d.focusX, d.focusY); return true }
    })
    private val gestures = GestureDetector(ui.c, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent): Boolean { scroller.forceFinished(true); return true }
        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, dx: Float, dy: Float): Boolean { pan(dx, dy); return true }
        override fun onFling(e1: MotionEvent?, e2: MotionEvent, vx: Float, vy: Float): Boolean {
            flingX = 0; flingY = 0
            scroller.fling(0, 0, -vx.toInt(), -vy.toInt(), -100000, 100000, -100000, 100000)
            invalidate()
            return true
        }
        override fun onDoubleTap(e: MotionEvent): Boolean { zoomBy(1.0, e.x, e.y); return true }
        override fun onSingleTapConfirmed(e: MotionEvent): Boolean { tap(e.x, e.y); return true }
    })

    private fun pan(dx: Float, dy: Float) {
        cx = (cx + dx / scale).coerceIn(0.0, 1.0)
        cy = (cy + dy / scale).coerceIn(0.0, 1.0)
        invalidate()
    }

    override fun computeScroll() {
        if (!scroller.computeScrollOffset()) return
        pan((scroller.currX - flingX).toFloat(), (scroller.currY - flingY).toFloat())
        flingX = scroller.currX
        flingY = scroller.currY
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        scaling.onTouchEvent(e)
        if (!scaling.isInProgress) gestures.onTouchEvent(e)
        return true
    }

    private fun tap(x: Float, y: Float) {
        onPlace?.let { return it(Mercator.lat(cy + (y - height / 2) / scale), Mercator.lng(cx + (x - width / 2) / scale)) }
        val hit = drawn.minByOrNull { hypot(it.first - x, it.second - y) }?.takeIf { hypot(it.first - x, it.second - y) < 30 * density }
        when {
            hit == null -> pathAt(x, y).let { if (it == null) onTap(null) else onPath(it.key) }
            hit.third.size == 1 || zoom >= MAX_ZOOM - .5 -> onTap(hit.third[0])
            else -> { fit(hit.third.map { it.lat to it.lng }) }
        }
    }

    /** The cable under the finger. */
    private fun pathAt(x: Float, y: Float): MapPath? {
        var best: MapPath? = null
        var closest = 14.0 * density
        for (p in paths) for (i in 1 until p.xs.size) {
            val ax = sx(p.xs[i - 1]).toDouble(); val ay = sy(p.ys[i - 1]).toDouble()
            val dx = sx(p.xs[i]) - ax; val dy = sy(p.ys[i]) - ay
            val length = dx * dx + dy * dy
            val t = if (length == 0.0) 0.0 else (((x - ax) * dx + (y - ay) * dy) / length).coerceIn(0.0, 1.0)
            val d = hypot(ax + t * dx - x, ay + t * dy - y)
            if (d < closest) { closest = d; best = p }
        }
        return best
    }

    // ---- drawing

    private val shape = android.graphics.Path()
    private fun drawPaths(canvas: Canvas) {
        paint.strokeJoin = Paint.Join.ROUND
        val left = cx - width / scale; val right = cx + width / scale; val top = cy - height / scale; val bottom = cy + height / scale
        for (p in paths) {
            if (p.xs.isEmpty() || p.xs.all { it < left } || p.xs.all { it > right } || p.ys.all { it < top } || p.ys.all { it > bottom }) continue
            shape.reset()
            for (i in p.xs.indices) { val x = sx(p.xs[i]); val y = sy(p.ys[i]); if (i == 0) shape.moveTo(x, y) else shape.lineTo(x, y) }
            val on = selected == "cable/" + p.key
            paint.strokeWidth = (p.width + 2f) * density; paint.color = 0xB3FFFFFF.toInt(); canvas.drawPath(shape, paint)
            paint.strokeWidth = (if (on) p.width + 1.5f else p.width) * density; paint.color = if (on) 0xFFEA580C.toInt() else p.color; canvas.drawPath(shape, paint)
        }
    }

    private fun sx(x: Double) = (width / 2 + (x - cx) * scale).toFloat()
    private fun sy(y: Double) = (height / 2 + (y - cy) * scale).toFloat()

    override fun onDraw(canvas: Canvas) {
        canvas.drawColor(ui.colors.field)
        basemap?.let { drawTiles(canvas, it) }
        paint.style = Paint.Style.STROKE
        drawPaths(canvas)
        for (l in lines) {
            val a = sx(Mercator.x(l.fromLng)); val b = sy(Mercator.y(l.fromLat)); val c = sx(Mercator.x(l.toLng)); val d = sy(Mercator.y(l.toLat))
            paint.strokeWidth = 5 * density; paint.color = 0xB3FFFFFF.toInt(); canvas.drawLine(a, b, c, d, paint)
            paint.strokeWidth = 2.5f * density; paint.color = l.color; canvas.drawLine(a, b, c, d, paint)
        }
        paint.style = Paint.Style.FILL
        if (zoom >= 14) for ((lat, lng) in dots) {
            val x = sx(Mercator.x(lng)); val y = sy(Mercator.y(lat))
            if (x < 0 || y < 0 || x > width || y > height) continue
            paint.color = 0xFFFFFFFF.toInt(); canvas.drawCircle(x, y, 5.5f * density, paint)
            paint.color = 0xFF78350F.toInt(); canvas.drawCircle(x, y, 4 * density, paint)
        }
        myPosition?.let { (lat, lng) ->
            val x = sx(Mercator.x(lng)); val y = sy(Mercator.y(lat))
            paint.color = 0x332563EB; canvas.drawCircle(x, y, 20 * density, paint)
            paint.color = 0xFFFFFFFF.toInt(); canvas.drawCircle(x, y, 8 * density, paint)
            paint.color = 0xFF2563EB.toInt(); canvas.drawCircle(x, y, 6 * density, paint)
        }
        drawMarkers(canvas)
    }

    // Markers that would cover each other become one with a number.
    private fun drawMarkers(canvas: Canvas) {
        drawn.clear()
        val edge = 40 * density
        val visible = markers.mapNotNull { m ->
            if (zoom < m.minZoom && m.key != selected) return@mapNotNull null
            val x = sx(Mercator.x(m.lng)); val y = sy(Mercator.y(m.lat))
            if (x < -edge || y < -edge || x > width + edge || y > height + edge) null else Triple(x, y, m)
        }
        val (picked, others) = visible.partition { it.third.key == selected }
        val cell = 46 * density
        // The grid is fixed to the world, so groups do not jump while the map moves.
        val ox = cx * scale; val oy = cy * scale
        val groups = if (zoom >= 18) others.map { listOf(it) } else others.groupBy { floor((it.first + ox) / cell).toLong() to floor((it.second + oy) / cell).toLong() }.values.toList()
        for (g in groups + picked.map { listOf(it) }) {
            val x = g.map { it.first }.average().toFloat(); val y = g.map { it.second }.average().toFloat()
            drawn += Triple(x, y, g.map { it.third })
            if (g.size == 1) single(canvas, x, y, g[0].third, g[0].third.key == selected) else {
                val worst = listOf(ui.colors.danger, ui.colors.warning).firstOrNull { c -> g.any { it.third.color == c } } ?: g[0].third.color
                dot(canvas, x, y, 19 * density, worst)
                text.color = 0xFFFFFFFF.toInt(); text.textSize = 14 * density
                canvas.drawText("${g.size}", x, y + 5 * density, text)
            }
        }
    }

    private fun dot(canvas: Canvas, x: Float, y: Float, r: Float, color: Int) {
        paint.color = 0x33000000; canvas.drawCircle(x, y + density, r + 3 * density, paint)
        paint.color = 0xFFFFFFFF.toInt(); canvas.drawCircle(x, y, r + 2 * density, paint)
        paint.color = strong(color); canvas.drawCircle(x, y, r, paint)
    }
    // White icons need the darker colours, also in the dark theme.
    private fun strong(color: Int) = LIGHT.run { when (color) { ui.colors.success -> success; ui.colors.danger -> danger; ui.colors.warning -> warning; ui.colors.muted -> muted; else -> color } }

    private fun single(canvas: Canvas, x: Float, y: Float, m: Marker, on: Boolean) {
        val r = (if (on) 20 else if (m.small) 11 else 15) * density
        dot(canvas, x, y, r, m.color)
        val icon = context.getDrawable(m.icon)!!.mutate()
        val h = (r * .58f).roundToInt()
        icon.setTint(0xFFFFFFFF.toInt())
        icon.setBounds(x.roundToInt() - h, y.roundToInt() - h, x.roundToInt() + h, y.roundToInt() + h)
        icon.draw(canvas)
        if (!on && zoom < 16.5) return
        text.textSize = 12 * density
        val w = text.measureText(m.label) / 2 + 6 * density
        val top = y + r + 4 * density
        paint.color = 0xE6FFFFFF.toInt()
        canvas.drawRoundRect(RectF(x - w, top, x + w, top + 18 * density), 6 * density, 6 * density, paint)
        text.color = 0xFF111827.toInt()
        canvas.drawText(m.label, x, top + 13 * density, text)
    }

    // ---- tiles

    private fun drawTiles(canvas: Canvas, map: Basemap) {
        val z = zoom.roundToInt().coerceIn(0, map.nativeZoom)
        val n = 1 shl z
        val size = scale / n
        val fromX = floor((cx - width / 2 / scale) * n).toInt()
        val toX = floor((cx + width / 2 / scale) * n).toInt()
        val fromY = floor((cy - height / 2 / scale) * n).toInt().coerceAtLeast(0)
        val toY = floor((cy + height / 2 / scale) * n).toInt().coerceAtMost(n - 1)
        val wanted = HashSet<String>()
        for (ty in fromY..toY) for (tx in fromX..toX) {
            if (tx < 0 || tx >= n) continue
            val box = RectF(sx(tx.toDouble() / n), sy(ty.toDouble() / n), 0f, 0f).apply { right = left + size.toFloat() + 1; bottom = top + size.toFloat() + 1 }
            fun key(up: Int) = "${map.id}/${z - up}/${tx shr up}/${ty shr up}"
            var want = 0
            while (want < minOf(z, 8) && key(want) in missing) want++
            wanted += key(want)
            if (memory.get(key(want)) == null) load(map, key(want), z - want, tx shr want, ty shr want)
            val exact = memory.get(key(0))
            if (exact != null) canvas.drawBitmap(exact, null, box, paint)
            else for (up in 1..minOf(z, 8)) {
                // Until the tile is there, or when there is none: the same place from a coarser tile.
                val coarse = memory.get(key(up)) ?: continue
                val part = coarse.width shr up
                if (part < 1) break
                val px = (tx and ((1 shl up) - 1)) * part; val py = (ty and ((1 shl up) - 1)) * part
                canvas.drawBitmap(coarse, Rect(px, py, px + part, py + part), box, paint)
                break
            }
        }
        loading.entries.filter { it.key !in wanted }.forEach { it.value.cancel(); loading.remove(it.key) }
    }

    private fun load(map: Basemap, key: String, z: Int, x: Int, y: Int) {
        if (key in loading || (failed[key] ?: 0) > System.currentTimeMillis()) return
        val url = map.url.replace("{z}", "$z").replace("{x}", "$x").replace("{y}", "$y").replace("{s}", "a").replace("{r}", "")
        val request = try { Request.Builder().url(url).header("User-Agent", "NMS-Mobile/${BuildConfig.VERSION_NAME} (Android)").build() } catch (_: IllegalArgumentException) { return }
        val call = client(ui.c).newCall(request)
        loading[key] = call
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = done(null)
            override fun onResponse(call: Call, response: Response) = done(response.use { r ->
                if (r.code == 404) post { missing += key }
                try { if (r.isSuccessful) r.body!!.bytes().let { BitmapFactory.decodeByteArray(it, 0, it.size, BitmapFactory.Options().apply { inPreferredConfig = Bitmap.Config.RGB_565 }) } else null } catch (_: IOException) { null }
            })
            private fun done(tile: Bitmap?) {
                post {
                    if (loading[key] === call) loading.remove(key)
                    if (tile != null) memory.put(key, tile) else if (!call.isCanceled()) failed[key] = System.currentTimeMillis() + 20_000
                    invalidate()
                }
            }
        })
    }

    override fun onDetachedFromWindow() {
        loading.values.forEach { it.cancel() }
        loading.clear()
        super.onDetachedFromWindow()
    }

    companion object {
        const val MIN_ZOOM = 3.0
        const val MAX_ZOOM = 22.0
        private val LIGHT = Colors(false)
        private var tiles: OkHttpClient? = null
        // Tiles come from public map servers: no session cookie, few connections, and a cache on the phone.
        private fun client(c: android.content.Context) = tiles ?: OkHttpClient.Builder().cache(Cache(File(c.cacheDir, "tiles"), 80L * 1024 * 1024))
            .dispatcher(Dispatcher().apply { maxRequestsPerHost = 4 }).build().also { tiles = it }
    }
}
