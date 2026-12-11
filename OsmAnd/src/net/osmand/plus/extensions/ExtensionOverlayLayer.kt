package net.osmand.plus.extensions

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.Path
import net.osmand.core.jni.PointI
import net.osmand.PlatformUtil
import net.osmand.core.android.MapRendererView
import net.osmand.data.RotatedTileBox
import net.osmand.plus.views.layers.base.OsmandMapLayer
import net.osmand.util.MapUtils
import org.json.JSONObject
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.math.tan

/**
 * Vector shapes set by an extension (`osmand.setOverlay`): polygons and lines
 * in lat/lon, drawn on the canvas over the rendered map — the same realtime
 * pattern as the radius ruler, so the shapes follow panning and zooming
 * without any collection rebuilds (the core provider path made the grid blink
 * out while moving: it re-collects a freshly attached provider
 * asynchronously, and the next pan frame dropped it before that finished).
 * Printing uses the extension's own SVG output; this layer is only preview.
 */
class ExtensionOverlayLayer(context: Context) : OsmandMapLayer(context) {

	/** Geography-anchored UTM grid drawn natively every frame. */
	private data class GridSpec(
		val zone: Int,
		val north: Boolean,
		val stepMeters: Double,
		val minZoom: Int,
		/** The frame's UTM bbox (meters): the grid is clipped to it. */
		val left: Double,
		val right: Double,
		val bottom: Double,
		val top: Double
	)

	private class Shape(
		val lats: DoubleArray,
		val lons: DoubleArray,
		val closed: Boolean,
		val stroke: Int,
		val fill: Int,
		val width: Float,
		val dashed: Boolean,
		/** Non-NaN when the vertices are offsets from this origin lat/lon. */
		val originLat: Double,
		val originLon: Double
	)

	@Volatile
	private var shapes: List<Shape> = emptyList()
	private var gridSpec: GridSpec? = null
	// Reusable per-frame projected vertex buffers (x/y interleaved lists).
	private val projectedXs = ArrayList<Float>()
	private val projectedYs = ArrayList<Float>()

	private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		strokeJoin = Paint.Join.ROUND
	}
	private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
	private val path = Path()

	/**
	 * `{"shapes":[{"type":"polygon"|"line","points":[[lat,lon],...],
	 * "stroke":"#cc0000","fill":"#330000ff","width":3,"dashed":true}]}`
	 *
	 * Stroke options: `width` — stroke width in dp (default 3); `dashed` —
	 * draw the stroke as an 8/6 dp dash pattern (default solid).
	 */
	fun setShapes(json: JSONObject) {
		val origin = json.optJSONObject("origin")
		val originLat = origin?.optDouble("lat", Double.NaN) ?: Double.NaN
		val originLon = origin?.optDouble("lon", Double.NaN) ?: Double.NaN
		val grid = json.optJSONObject("grid")
		gridSpec = if (grid != null && grid.optDouble("stepMeters", 0.0) > 0
			&& grid.optInt("zone", 0) in 1..60
		) {
			GridSpec(
				zone = grid.optInt("zone"),
				north = grid.optBoolean("north", true),
				stepMeters = grid.optDouble("stepMeters"),
				minZoom = grid.optInt("minZoom", 0).coerceIn(0, 22),
				left = grid.optDouble("left", 0.0),
				right = grid.optDouble("right", 0.0),
				bottom = grid.optDouble("bottom", 0.0),
				top = grid.optDouble("top", 0.0)
			)
		} else {
			null
		}
		val list = mutableListOf<Shape>()
		val arr = json.optJSONArray("shapes")
		if (arr != null) {
			for (i in 0 until arr.length()) {
				val o = arr.optJSONObject(i) ?: continue
				val pts = o.optJSONArray("points")
				if (pts == null || pts.length() < 2) {
					continue
				}
				val lats = DoubleArray(pts.length())
				val lons = DoubleArray(pts.length())
				for (j in 0 until pts.length()) {
					val p = pts.optJSONArray(j) ?: continue
					lats[j] = p.optDouble(0)
					lons[j] = p.optDouble(1)
				}
				list.add(Shape(
					lats, lons,
					closed = o.optString("type", "polygon") == "polygon",
					stroke = parseColor(o.optString("stroke", "#d32f2f"), Color.RED),
					fill = parseColor(o.optString("fill", "#00000000"), Color.TRANSPARENT),
					width = o.optDouble("width", 3.0).toFloat(),
					dashed = o.optBoolean("dashed", false),
					originLat = originLat,
					originLon = originLon
				))
			}
		}
		shapes = list
	}

	private fun parseColor(color: String, def: Int): Int = try {
		Color.parseColor(color)
	} catch (e: IllegalArgumentException) {
		def
	}

	override fun onDraw(canvas: Canvas, tileBox: RotatedTileBox, settings: DrawSettings) {
		val density = tileBox.density
		val renderer = mapRenderer
		val location31 = PointI()
		val screenPoint = PointI()
		val minStep = MIN_STEP_DP * density
		// The radius ruler's sampling recipe: uniformly resample every edge at
		// the minimum screen step, project each vertex through the core so it
		// lands on the elevated terrain surface, then draw with a break
		// wherever the projected step exceeds the typical step by the slack —
		// a projection discontinuity must not be bridged by a long straight.
		fun elevate(lat: Double, lon: Double): Pair<Float, Float> {
			var x = tileBox.getPixXFromLatLon(lat, lon)
			var y = tileBox.getPixYFromLatLon(lat, lon)
			if (renderer != null) {
				location31.x = MapUtils.get31TileNumberX(lon)
				location31.y = MapUtils.get31TileNumberY(lat)
				if (renderer.getElevatedPointFromLocation(location31, screenPoint, true)) {
					x = screenPoint.x.toFloat()
					y = screenPoint.y.toFloat()
				}
			}
			return Pair(x, y)
		}
		for (s in shapes) {
			if (s.lats.isEmpty()) continue
			// Shapes sent with an origin are plain offsets from the map centre
			// they were generated for: the offset set is centre-independent
			// (the frame always surrounds the centre), so the vertices are
			// simply re-based onto the live tile box every frame — panning
			// and zooming move the preview instantly, no JS round-trip.
			val shiftLat = if (s.originLat.isNaN()) 0.0 else tileBox.latitude
			val shiftLon = if (s.originLon.isNaN()) 0.0 else tileBox.longitude
			if (LOG.isInfoEnabled) {
				LOG.info("onDraw shape: pts=" + s.lats.size + " shift=" + shiftLat + "," + shiftLon
						+ " renderer=" + (renderer != null))
			}
			projectedXs.clear()
			projectedYs.clear()
			var prevLat = s.lats[0] + shiftLat
			var prevLon = s.lons[0] + shiftLon
			var prev = elevate(prevLat, prevLon)
			projectedXs.add(prev.first)
			projectedYs.add(prev.second)
			for (i in 1 until s.lats.size) {
				val lat = s.lats[i] + shiftLat
				val lon = s.lons[i] + shiftLon
				val cur = elevate(lat, lon)
				val dist = Math.hypot((cur.first - prev.first).toDouble(),
					(cur.second - prev.second).toDouble())
				val steps = Math.ceil(dist / (MIN_STEP_DP * density)).toInt().coerceIn(1, MAX_SUBSTEPS)
				for (k in 1 until steps) {
					val t = k.toDouble() / steps
					val mid = elevate(prevLat + (lat - prevLat) * t, prevLon + (lon - prevLon) * t)
					projectedXs.add(mid.first)
					projectedYs.add(mid.second)
				}
				projectedXs.add(cur.first)
				projectedYs.add(cur.second)
				prev = cur
				prevLat = lat
				prevLon = lon
			}
			val count = projectedXs.size
			if (count < 2) continue
			// Typical projected step = the median between neighbour vertices;
			// a jump beyond 4x of it (or of the minimum step) is a break.
			val steps = FloatArray(count - 1)
			for (i in 1 until count) {
				steps[i - 1] = Math.hypot((projectedXs[i] - projectedXs[i - 1]).toDouble(),
					(projectedYs[i] - projectedYs[i - 1]).toDouble()).toFloat()
			}
			steps.sort()
			val maxStep = max(minStep, steps[steps.size / 2] * PROJECTED_STEP_SLACK)
			path.reset()
			path.moveTo(projectedXs[0], projectedYs[0])
			for (i in 1 until count) {
				val step = Math.hypot((projectedXs[i] - projectedXs[i - 1]).toDouble(),
					(projectedYs[i] - projectedYs[i - 1]).toDouble()).toFloat()
				if (step > maxStep) path.moveTo(projectedXs[i], projectedYs[i])
				else path.lineTo(projectedXs[i], projectedYs[i])
			}
			if (s.closed) {
				path.close()
			}
			if (Color.alpha(s.fill) > 0) {
				fillPaint.color = s.fill
				canvas.drawPath(path, fillPaint)
			}
			strokePaint.color = s.stroke
			strokePaint.strokeWidth = s.width * density
			strokePaint.pathEffect =
				if (s.dashed) DashPathEffect(floatArrayOf(8 * density, 6 * density), 0f) else null
			canvas.drawPath(path, strokePaint)
		}
		// Geography-anchored UTM grid: recomputed from the live tile box every
		// frame, so it scrolls with the map content while the frame follows
		// the centre.
		gridSpec?.let { drawUtmGrid(canvas, tileBox, it, renderer, location31, screenPoint) }
	}

	/**
	 * Draws the UTM kilometre lines visible in the current viewport. The grid
	 * is anchored to geography: easting/northing values stay put on the
	 * ground whatever the centre does, so panning scrolls the grid together
	 * with the map content. Vertices are projected through the core so the
	 * lines follow the elevated terrain on screen.
	 */
	private fun drawUtmGrid(
		canvas: Canvas,
		tileBox: RotatedTileBox,
		spec: GridSpec,
		renderer: MapRendererView?,
		location31: PointI,
		screenPoint: PointI
	) {
		val zoom = tileBox.zoom + tileBox.zoomFloatPart
		if (zoom < spec.minZoom) return
		val halfWidthM = (spec.right - spec.left) / 2
		val halfHeightM = (spec.top - spec.bottom) / 2
		val (centerE, centerN) = utmForward(tileBox.latitude, tileBox.longitude, spec.zone, spec.north)

		val gridPaint = Paint(strokePaint).apply {
			color = Color.BLACK
			strokeWidth = 1f * density
			pathEffect = null
		}
		fun elevate(lat: Double, lon: Double): Pair<Float, Float> {
			var x = tileBox.getPixXFromLatLon(lat, lon)
			var y = tileBox.getPixYFromLatLon(lat, lon)
			if (renderer != null) {
				location31.x = MapUtils.get31TileNumberX(lon)
				location31.y = MapUtils.get31TileNumberY(lat)
				if (renderer.getElevatedPointFromLocation(location31, screenPoint, true)) {
					x = screenPoint.x.toFloat()
					y = screenPoint.y.toFloat()
				}
			}
			return Pair(x, y)
		}
		fun project(easting: Double, northing: Double): Pair<Float, Float> {
			val (lat, lon) = utmInverse(spec.zone, spec.north, easting, northing)
			return elevate(lat, lon)
		}

		// Easting lines (run north-south): sample along the viewport height.
		val eFrom = ceil((centerE - halfWidthM) / spec.stepMeters).toInt()
		val eTo = floor((centerE + halfWidthM) / spec.stepMeters).toInt()
		val vSamples = ceil(tileBox.pixHeight / (MIN_STEP_DP * density)).toInt().coerceIn(2, 96)
		for (k in eFrom..eTo) {
			val easting = k * spec.stepMeters
			path.reset()
			for (v in 0..vSamples) {
				val northing = centerN - halfHeightM + 2 * halfHeightM * v / vSamples
				val pt = project(easting, northing)
				if (v == 0) path.moveTo(pt.first, pt.second) else path.lineTo(pt.first, pt.second)
			}
			canvas.drawPath(path, gridPaint)
		}

		// Northing lines (run east-west): sample along the viewport width.
		val nFrom = ceil((centerN - halfHeightM) / spec.stepMeters).toInt()
		val nTo = floor((centerN + halfHeightM) / spec.stepMeters).toInt()
		if (nTo - nFrom > 200) return // zoomed too far out for a sane density
		val hSamples = ceil(tileBox.pixWidth / (MIN_STEP_DP * density)).toInt().coerceIn(2, 160)
		for (k in nFrom..nTo) {
			val northing = k * spec.stepMeters
			path.reset()
			for (v in 0..hSamples) {
				val easting = centerE - halfWidthM + 2 * halfWidthM * v / hSamples
				val pt = project(easting, northing)
				if (v == 0) path.moveTo(pt.first, pt.second) else path.lineTo(pt.first, pt.second)
			}
			canvas.drawPath(path, gridPaint)
		}
	}

	override fun drawInScreenPixels(): Boolean = false

	companion object {
		private val LOG = PlatformUtil.getLog(ExtensionOverlayLayer::class.java)
		/** Minimum screen step between resampled vertices, same as the ruler. */
		private const val MIN_STEP_DP = 24f
		/** A projected jump beyond this multiple of the typical step is a break. */
		private const val PROJECTED_STEP_SLACK = 4f
		private const val MAX_SUBSTEPS = 128

		// WGS84 UTM (standard Transverse Mercator series, k0 = 0.9996).
		private const val UTM_A = 6378137.0
		private const val UTM_E2 = 0.0066943799901413165
		private const val UTM_EP2 = UTM_E2 / (1 - UTM_E2)
		private const val UTM_K0 = 0.9996

		/** lat/lon (degrees) -> easting/northing (meters) in the given zone. */
		private fun utmForward(latDeg: Double, lonDeg: Double, zone: Int, north: Boolean): Pair<Double, Double> {
			val phi = Math.toRadians(latDeg)
			val lambda = Math.toRadians(lonDeg)
			val lambda0 = Math.toRadians(zone * 6.0 - 183.0)
			val sinPhi = sin(phi)
			val cosPhi = cos(phi)
			val tanPhi = tan(phi)
			val n = UTM_A / sqrt(1 - UTM_E2 * sinPhi * sinPhi)
			val t = tanPhi * tanPhi
			val c = UTM_EP2 * cosPhi * cosPhi
			val aa = cosPhi * (lambda - lambda0)
			val m = UTM_A * (
					(1 - UTM_E2 / 4 - 3 * UTM_E2 * UTM_E2 / 64 - 5 * UTM_E2 * UTM_E2 * UTM_E2 / 256) * phi
							- (3 * UTM_E2 / 8 + 3 * UTM_E2 * UTM_E2 / 32 + 45 * UTM_E2 * UTM_E2 * UTM_E2 / 1024) * sin(2 * phi)
							+ (15 * UTM_E2 * UTM_E2 / 256 + 45 * UTM_E2 * UTM_E2 * UTM_E2 / 1024) * sin(4 * phi)
							- (35 * UTM_E2 * UTM_E2 * UTM_E2 / 3072) * sin(6 * phi)
					)
			val easting = UTM_K0 * n * (aa + (1 - t + c) * aa * aa * aa / 6 +
					(5 - 18 * t + t * t + 72 * c - 58 * UTM_EP2) * aa.pow(5) / 120) + 500000.0
			val falseNorthing = if (north) 0.0 else 10000000.0
			val northing = UTM_K0 * (m + n * tanPhi * (aa * aa / 2 +
					(5 - t + 9 * c + 4 * c * c) * aa.pow(4) / 24 +
					(61 - 58 * t + t * t + 600 * c - 330 * UTM_EP2) * aa.pow(6) / 720)) + falseNorthing
			return Pair(easting, northing)
		}

		/** easting/northing (meters) -> lat/lon (degrees) in the given zone. */
		private fun utmInverse(zone: Int, north: Boolean, easting: Double, northing: Double): Pair<Double, Double> {
			val x = easting - 500000.0
			val falseNorthing = if (north) 0.0 else 10000000.0
			val m = (northing - falseNorthing) / UTM_K0
			val mu = m / (UTM_A * (1 - UTM_E2 / 4 - 3 * UTM_E2 * UTM_E2 / 64 - 5 * UTM_E2 * UTM_E2 * UTM_E2 / 256))
			val e1 = (1 - sqrt(1 - UTM_E2)) / (1 + sqrt(1 - UTM_E2))
			val phi1 = mu + (3 * e1 / 2 - 27 * e1 * e1 * e1 / 32) * sin(2 * mu) +
					(21 * e1 * e1 / 16 - 55 * e1 * e1 * e1 * e1 / 32) * sin(4 * mu) +
					(151 * e1 * e1 * e1 / 96) * sin(6 * mu) +
					(1097 * e1 * e1 * e1 * e1 / 512) * sin(8 * mu)
			val sin1 = sin(phi1)
			val cos1 = cos(phi1)
			val tan1 = tan(phi1)
			val c1 = UTM_EP2 * cos1 * cos1
			val t1 = tan1 * tan1
			val n1 = UTM_A / sqrt(1 - UTM_E2 * sin1 * sin1)
			val r1 = UTM_A * (1 - UTM_E2) / (1 - UTM_E2 * sin1 * sin1).pow(1.5)
			val d = x / (n1 * UTM_K0)
			val lat = phi1 - (n1 * tan1 / r1) * (d * d / 2 -
					(5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * UTM_EP2) * d.pow(4) / 24 +
					(61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * UTM_EP2 - 3 * c1 * c1) * d.pow(6) / 720)
			val lon = (d - (1 + 2 * t1 + c1) * d.pow(3) / 6 +
					(5 - 2 * c1 + 28 * t1 - 3 * c1 * c1 + 8 * UTM_EP2 + 24 * t1 * t1) * d.pow(5) / 120) / cos1
			return Pair(Math.toDegrees(lat), Math.toDegrees(lon) + zone * 6.0 - 183.0)
		}
	}
}
