package net.osmand.plus.extensions

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapRegionDecoder
import android.graphics.Rect
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.RectF
import android.graphics.pdf.PdfDocument
import android.hardware.GeomagneticField
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintManager
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import androidx.appcompat.app.AlertDialog
import com.caverock.androidsvg.SVG
import com.caverock.androidsvg.SVGExternalFileResolver
import net.osmand.PlatformUtil
import net.osmand.ResultMatcher
import net.osmand.binary.BinaryMapDataObject
import net.osmand.binary.BinaryMapIndexReader
import net.osmand.data.LatLon
import net.osmand.plus.R
import net.osmand.plus.resources.ResourceManager
import net.osmand.plus.settings.enums.ThemeUsageContext
import net.osmand.plus.utils.AndroidUtils
import net.osmand.plus.utils.ColorUtilities
import net.osmand.plus.utils.UiUtilities
import net.osmand.plus.views.corenative.NativeCoreContext
import net.osmand.util.MapUtils
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.zip.CRC32
import java.util.zip.Deflater
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.function.BooleanSupplier
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * The whole contract between OsmAnd and a web extension: one entry point `OsmAndHost.call(method, args, id)`;
 * results come back as `osmand._resolve(id, {result|error})`, events as `osmand._emit(name, data)`.
 * Every method is checked against the permissions in the extension manifest.
 *
 * The JS side ([API_JS], served as `/__osmand/api.js`) wraps it into promises: `await osmand.getMap()`.
 */
class WebExtensionCalls(
	private val host: WebExtensionFragment,
	private val extension: WebExtension
) {

	private val app = host.app
	private val handler = Handler(Looper.getMainLooper())
	/** Rasterising off the main thread; single-threaded so renders queue. */
	private val renderExecutor = Executors.newSingleThreadExecutor { r ->
		Thread(r, "ext-rasterize")
	}
	private val closed = AtomicBoolean(false)

	private fun outputTimestamp(): String =
		SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date())

	private val prefs: SharedPreferences
		get() = app.getSharedPreferences("webext_${extension.id}", Context.MODE_PRIVATE)

	private val exportDir: File
		get() = app.getAppPath("exports/${extension.id}").also { it.mkdirs() }

	@JavascriptInterface
	fun apiVersion(): String = WebExtension.API_VERSION.toString()

	/** Stops accepting work and releases the worker with the fragment view. */
	fun close() {
		if (closed.compareAndSet(false, true)) {
			handler.removeCallbacksAndMessages(null)
			renderExecutor.shutdownNow().forEach { (it as? RenderTask)?.discard() }
			cleanupOpenFiles()
		}
	}

	private fun executeRender(onDiscard: (() -> Unit)? = null, task: () -> Unit): Boolean {
		if (closed.get()) {
			onDiscard?.invoke()
			return false
		}
		return try {
			renderExecutor.execute(RenderTask(task, onDiscard))
			true
		} catch (_: RejectedExecutionException) {
			// close() won the race with this submission.
			onDiscard?.invoke()
			false
		}
	}

	private class RenderTask(
		private val task: () -> Unit,
		private val onDiscard: (() -> Unit)?
	) : Runnable {
		private val started = AtomicBoolean(false)

		override fun run() {
			if (started.compareAndSet(false, true)) task()
		}

		fun discard() {
			if (started.compareAndSet(false, true)) onDiscard?.invoke()
		}
	}

	@JavascriptInterface
	fun call(method: String, argsJson: String?, callId: String) {
		if (closed.get()) return
		// JS bridge thread -> UI thread; every answer is asynchronous.
		handler.post {
			if (closed.get()) return@post
			try {
					val args = if (argsJson.isNullOrEmpty()) JSONObject() else JSONObject(argsJson)
					dispatch(method, args, callId)
				} catch (e: Exception) {
					LOG.error("Extension call $method failed", e)
					host.resolve(callId, null, e.message.toString())
				}
			}
		}

	private fun dispatch(method: String, a: JSONObject, id: String) {
		when (method) {
			"getMap" -> if (check(WebExtension.PERM_MAP_READ, id)) host.resolve(id, host.getMapState(), null)
			"setMap" -> if (check(WebExtension.PERM_MAP_CONTROL, id)) {
				host.mapView?.let { mapView ->
					if (a.has("zoom")) mapView.setIntZoom(a.getDouble("zoom").roundToInt())
					if (a.has("rotate")) mapView.setRotate(a.getDouble("rotate").toFloat(), true)
					if (a.has("lat") && a.has("lon")) mapView.setLatLon(a.getDouble("lat"), a.getDouble("lon"))
					mapView.refreshMap()
				}
				host.resolve(id, true, null)
			}
			"setOverlay" -> if (check(WebExtension.PERM_MAP_OVERLAY, id)) {
				host.overlayLayer?.let { layer ->
					layer.setShapes(a)
					host.mapView?.refreshMap()
				}
				host.resolve(id, true, null)
			}
			"renderMap" -> if (check(WebExtension.PERM_MAP_RENDER, id)) renderMap(a, id)
			"sampleHeights" -> if (check(WebExtension.PERM_MAP_READ, id)) sampleHeights(a, id)
			"getMapPolygons" -> if (check(WebExtension.PERM_MAP_READ, id)) getMapPolygons(a, id)
			"beginFile" -> if (check(WebExtension.PERM_FILES, id)) beginFile(a, id)
			"appendFile" -> if (check(WebExtension.PERM_FILES, id)) appendFile(a, id)
			"finishFile" -> if (check(WebExtension.PERM_FILES, id)) finishFile(a, id)
			"abortFile" -> if (check(WebExtension.PERM_FILES, id)) abortFile(a, id)
			"saveFile" -> if (check(WebExtension.PERM_FILES, id)) {
				saveFile(a, id)
			}
			"rasterize" -> if (check(WebExtension.PERM_FILES, id)) {
				rasterize(a, id)
			}
			"printImage" -> if (check(WebExtension.PERM_FILES, id)) {
				printImage(a, id)
			}
			"viewImage" -> if (check(WebExtension.PERM_FILES, id)) {
				viewImage(a, id)
			}
			"share" -> if (check(WebExtension.PERM_FILES, id)) share(a, id)
			"print" -> if (check(WebExtension.PERM_PRINT, id)) {
				host.print(a.optString("title", extension.name))
				host.resolve(id, true, null)
			}
			"declination" -> {
				val field = GeomagneticField(a.getDouble("lat").toFloat(), a.getDouble("lon").toFloat(),
					0f, System.currentTimeMillis())
				host.resolve(id, field.declination.toDouble(), null)
			}
			"getTheme" -> host.resolve(id, theme(), null)
			"storageGet" -> host.resolve(id, prefs.getString(a.getString("key"), null), null)
			"storageSet" -> {
				val value = if (a.isNull("value")) null else a.getString("value")
				prefs.edit().putString(a.getString("key"), value).apply()
				host.resolve(id, true, null)
			}
			"toast" -> {
				app.showShortToastMessage(a.optString("text"))
				host.resolve(id, true, null)
			}
			"setPanel" -> {
				host.setPanelHeight(a.optDouble("height", extension.panelHeight.toDouble()).toFloat())
				host.resolve(id, true, null)
			}
			"close" -> {
				host.resolve(id, true, null)
				host.dismiss()
			}
			else -> host.resolve(id, null, "unknown method $method")
		}
	}

	private fun check(permission: String, id: String): Boolean {
		if (extension.hasPermission(permission)) {
			return true
		}
		host.resolve(id, null, "permission '$permission' is not declared in manifest.json")
		return false
	}

	private fun renderMap(a: JSONObject, id: String) {
		val name = "render_${outputTimestamp()}_${outputCounter.incrementAndGet()}.png"
		val out = File(host.outDir, name)
		// {terrain: {...}} switches to the v2 GL backend (terrain + georef corners).
		val terrain = a.optJSONObject("terrain")
		if (terrain != null) {
			renderMapTerrain(a, terrain, out, id)
			return
		}
		val density = a.optDouble("density", 2.0).toFloat()
		val mapDensity = a.optDouble("mapDensity", density.toDouble()).toFloat()
		OffscreenMapRenderer(app).render(
			a.getDouble("north"), a.getDouble("south"), a.getDouble("west"), a.getDouble("east"),
			a.getInt("width"), a.getInt("height"), density, mapDensity, out
		) { result, error ->
			if (error == null) pruneOutputs("render_", 2, out)
			host.resolve(id, result?.put("url", "${WebExtensionFragment.OUT_PATH}$name"), error)
		}
	}

	/**
	 * v2 terrain render through the core OpenGL engine: the box is rasterized
	 * with terrain exaggeration and shadows (the live map's elevation stack),
	 * and the result carries the true lat/lon of the raster corners (raycast
	 * georef) so the extension can compose exact-gridded sheets.
	 *
	 * The raster covers exactly the requested box at `width × height` px — the
	 * caller owns any overscan margin (the print pipeline's box is already
	 * 1.1× the map frame), and passes the frame itself as `frameWidth`/
	 * `frameHeight` for the capture gate.
	 *
	 * Options: `{north, south, west, east, width, height, renderDpi?}`,
	 * `frameWidth?`/`frameHeight?` (map frame inside the raster, meters —
	 * defaults to the full box), `symbolsScale?` (label size override),
	 * `spherical?` (default true), `terrain?`: `{exaggeration?,
	 * shadows? (0-100), disabled?}` — omitted fields follow the app's
	 * terrain settings.
	 */
	/**
	 * Bridges the renderer's stage/tile reports to the extension's
	 * `osmand.on('render-progress', …)` listeners: `{text}` for stage
	 * changes, `{done,total,activity?}` for tile progress, `{reset}` to
	 * clear the tile dimension between stages.
	 */
	private fun terrainProgressListener(): TerrainOffscreenRenderer.ProgressListener {
		var activity: String? = null
		return object : TerrainOffscreenRenderer.ProgressListener {
			override fun onProgress(message: String) {
				host.emitEvent("render-progress", JSONObject().put("text", message))
			}

			override fun onTileProgress(done: Int, total: Int) {
				val data = JSONObject()
				if (done < 0) data.put("reset", true) else data.put("done", done).put("total", total)
				activity?.let { data.put("activity", it) }
				host.emitEvent("render-progress", data)
			}

			override fun onActivity(a: String?) {
				activity = a
				if (a != null) host.emitEvent("render-progress", JSONObject().put("activity", a))
			}
		}
	}

	private fun renderMapTerrain(a: JSONObject, terrain: JSONObject, out: File, id: String) {
		val north = a.getDouble("north")
		val south = a.getDouble("south")
		val west = a.getDouble("west")
		val east = a.getDouble("east")
		val widthPx = a.getInt("width")
		val heightPx = a.getInt("height")
		if (widthPx <= 0 || heightPx <= 0 || east <= west || north <= south) {
			host.resolve(id, null, "bad box or size")
			return
		}
		val centerLat = (north + south) / 2.0
		val centerLon = (west + east) / 2.0
		val widthMeters = MapUtils.getDistance(centerLat, west, centerLat, east)
		val heightMeters = MapUtils.getDistance(north, centerLon, south, centerLon)
		val options = TerrainOffscreenRenderer.TerrainOptions(
			terrain.optDouble("exaggeration", Double.NaN).takeUnless { it.isNaN() }?.toFloat(),
			terrain.optDouble("shadows", Double.NaN).takeUnless { it.isNaN() }?.toFloat(),
			terrain.optBoolean("disabled", false)
		)
		val request = TerrainOffscreenRenderer.Request(
			LatLon(centerLat, centerLon), widthMeters, heightMeters, widthPx, heightPx,
			a.optBoolean("spherical", true)
		)
		val renderDpi = a.optDouble("renderDpi", STYLE_DPI).coerceIn(1.0, MAX_RENDER_DPI)
		// Style anchor (identical to the native print pipeline): the style is
		// laid out for the 300 DPI reference view, so a finer raster is pure
		// supersampling — presentationScale — while the camera keeps the
		// 300 DPI detail level. Without the anchor the dpi-derived zoom climbs
		// one integer level per DPI doubling, dragging in the z+1 symbol
		// payload that never settles on large viewports (A3@600dpi).
		val presentationScale = (renderDpi / STYLE_DPI).toFloat()
		request.presentationScale = presentationScale
		request.initialFractionalZoom = request.targetFractionalZoom()
				- Math.log(presentationScale.toDouble()) / Math.log(2.0)
		request.frameWidthMeters = a.optDouble("frameWidth", widthMeters)
		request.frameHeightMeters = a.optDouble("frameHeight", heightMeters)
		request.symbolsScale = a.optDouble("symbolsScale", 1.0).toFloat()
		request.terrain = options
		val start = System.currentTimeMillis()
		TerrainOffscreenRenderer(app, request, terrainProgressListener(), { result ->
			if (closed.get()) {
				result?.bitmap?.recycle()
				return@TerrainOffscreenRenderer
			}
			// Heavy IO (PNG encode of a 200 MB raster) must not run on the
			// UI thread; resolve()/js() re-posts to the main looper.
			executeRender(onDiscard = {
				result?.bitmap?.recycle()
			}) {
				if (result == null) {
					host.resolve(id, null, "terrain render failed " +
							"(interrupted, exceeds the memory budget, or no verified capture)")
					return@executeRender
				}
				if (closed.get() || Thread.currentThread().isInterrupted) {
					result.bitmap.recycle()
					return@executeRender
				}
				try {
					try {
						FileOutputStream(out).use { result.bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
					} finally {
						// The 200 MB-scale raster is dead once encoded — free it now,
						// not at the next GC, or the following print's read-back
						// buffer allocation OOMs on the crowded heap.
						result.bitmap.recycle()
					}
					if (closed.get()) return@executeRender
					pruneOutputs("render_", 2, out)
					val g = result.georef
					val corners = JSONArray()
						.put(cornerLatLon(g.topLeft))
						.put(cornerLatLon(g.topRight))
						.put(cornerLatLon(g.bottomRight))
						.put(cornerLatLon(g.bottomLeft))
					val json = JSONObject()
						.put("width", g.widthPx)
						.put("height", g.heightPx)
						.put("corners", corners)
						.put("ms", System.currentTimeMillis() - start)
						.put("url", "${WebExtensionFragment.OUT_PATH}${out.name}")
					host.resolve(id, json, null)
				} catch (e: Exception) {
					LOG.error("Failed to save terrain render", e)
					host.resolve(id, null, e.message)
				}
			}
		}, BooleanSupplier { closed.get() }).start()
	}

	private fun cornerLatLon(point: LatLon): JSONObject =
		JSONObject().put("lat", point.latitude).put("lon", point.longitude)

	/** Keeps only the newest generated outputs so extension caches stay bounded. */
	private fun pruneOutputs(prefix: String, keep: Int, current: File? = null) {
		try {
			val files = host.outDir.listFiles { f ->
				f.isFile && f.name.startsWith(prefix) && f.name.endsWith(".png")
			} ?: return
			if (files.size <= keep) return
			files.sortWith(compareByDescending<File> { it == current }
				.thenByDescending { it.lastModified() }
				.thenByDescending { it.name })
			for (i in keep until files.size) {
				try { files[i].delete() } catch (_: Exception) {}
			}
		} catch (_: Exception) {
			// cache pruning is best effort
		}
	}

	/**
	 * Generic elevation sampling: accepts either `{coordsBase64}` (little-endian
	 * Float64 interleaved lat,lon pairs) or `{coords:[lat,lon,...]}` and resolves
	 * `{count, available, heightsBase64?}` where heights are little-endian Float32
	 * metres. Uses the app's existing GeoTIFF heightmaps; `available:false` means
	 * no height data is currently installed.
	 */
	private fun sampleHeights(a: JSONObject, id: String) {
		executeRender(onDiscard = null) {
			if (closed.get()) return@executeRender
			try {
				val points = decodeLatLonPoints(a)
				val context = NativeCoreContext.getMapRendererContext()
				val heights = context?.calculateHeights(points)
				val json = JSONObject().put("count", points.size)
				if (heights != null && heights.size == points.size) {
					val buf = ByteBuffer.allocate(heights.size * 4).order(ByteOrder.LITTLE_ENDIAN)
					for (h in heights) buf.putFloat(h)
					json.put("available", true)
						.put("heightsBase64", Base64.encodeToString(buf.array(), Base64.NO_WRAP))
				} else {
					json.put("available", false)
				}
				host.resolve(id, json, null)
			} catch (e: Exception) {
				if (closed.get() || Thread.currentThread().isInterrupted) return@executeRender
				LOG.error("sampleHeights failed", e)
				host.resolve(id, null, e.message ?: "height sampling failed")
			}
		}
	}

	private fun decodeLatLonPoints(a: JSONObject): List<LatLon> {
		val points = ArrayList<LatLon>()
		fun addPoint(lat: Double, lon: Double) {
			if (!lat.isFinite() || !lon.isFinite() || lat !in -90.0..90.0 || lon !in -180.0..180.0) {
				throw IllegalArgumentException("coordinates must be finite lat/lon values")
			}
			points.add(LatLon(lat, lon))
		}
		val base64 = a.optString("coordsBase64", "")
		if (base64.isNotEmpty()) {
			if (base64.length > MAX_HEIGHT_POINTS * 24) {
				throw IllegalArgumentException("too many points (max $MAX_HEIGHT_POINTS)")
			}
			val bytes = Base64.decode(base64, Base64.DEFAULT)
			if (bytes.size % 16 != 0) throw IllegalArgumentException("invalid coordinate buffer")
			val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
			val n = bytes.size / 16
			if (n > MAX_HEIGHT_POINTS) throw IllegalArgumentException("too many points (max $MAX_HEIGHT_POINTS)")
			for (i in 0 until n) addPoint(buf.double, buf.double)
		} else {
			val arr = a.optJSONArray("coords")
				?: throw IllegalArgumentException("coordsBase64 or coords is required")
			if (arr.length() > MAX_HEIGHT_POINTS * 2) {
				throw IllegalArgumentException("too many points (max $MAX_HEIGHT_POINTS)")
			}
			if (arr.length() % 2 != 0) throw IllegalArgumentException("coords must contain lat,lon pairs")
			var i = 0
			while (i + 1 < arr.length()) {
				addPoint(arr.getDouble(i), arr.getDouble(i + 1))
				i += 2
			}
		}
		return points
	}

	/**
	 * Generic polygon query over local OBF map data:
	 * `{north, south, west, east, matchTags?:[...], attributeTags?:[...], zoom?}`.
	 * Returns compact binary geometry + per-polygon tag objects:
	 * `{count, pointsBase64 (Float64 lat,lon), ringOffsetsBase64 (Int32 cumulative
	 * point indices), attributes:[{tag:value,...}]}`. Only outer rings are returned;
	 * OBF tags whose encoded value is null are normalised to "yes".
	 */
	private fun getMapPolygons(a: JSONObject, id: String) {
		val north = a.getDouble("north")
		val south = a.getDouble("south")
		val west = a.getDouble("west")
		val east = a.getDouble("east")
		if (!north.isFinite() || !south.isFinite() || !west.isFinite() || !east.isFinite()
			|| north > 90.0 || south < -90.0 || west < -180.0 || east > 180.0
			|| !(north > south && east > west)) {
			host.resolve(id, null, "bad bounding box")
			return
		}
		val midLat = (north + south) / 2.0
		val midLon = (west + east) / 2.0
		val widthM = MapUtils.getDistance(midLat, west, midLat, east)
		val heightM = MapUtils.getDistance(north, midLon, south, midLon)
		if (widthM * heightM > MAX_POLYGON_AREA_M2) {
			host.resolve(id, null, "bounding box too large (max ${(MAX_POLYGON_AREA_M2 / 1_000_000).toInt()} km²)")
			return
		}
		val matchTags = readStringList(a.optJSONArray("matchTags"))
		val attributeTags = readStringList(a.optJSONArray("attributeTags"))
		val zoom = a.optInt("zoom", 16).coerceIn(9, 22)
		executeRender(onDiscard = null) {
			if (closed.get()) return@executeRender
			try {
				val result = collectMapPolygons(north, south, west, east, matchTags, attributeTags, zoom)
				host.resolve(id, result, null)
			} catch (e: Exception) {
				if (closed.get() || Thread.currentThread().isInterrupted) return@executeRender
				LOG.error("getMapPolygons failed", e)
				host.resolve(id, null, e.message ?: "map polygon query failed")
			}
		}
	}

	private fun readStringList(arr: JSONArray?): List<String> {
		if (arr == null) return emptyList()
		val out = ArrayList<String>(arr.length())
		for (i in 0 until arr.length()) {
			val s = arr.optString(i, "")
			if (s.isNotEmpty()) out.add(s)
		}
		return out
	}

	private fun collectMapPolygons(
		north: Double, south: Double, west: Double, east: Double,
		matchTags: List<String>, attributeTags: List<String>, zoom: Int
	): JSONObject {
		val left31 = MapUtils.get31TileNumberX(west)
		val right31 = MapUtils.get31TileNumberX(east)
		val top31 = MapUtils.get31TileNumberY(north)
		val bottom31 = MapUtils.get31TileNumberY(south)
		val points = DoubleArrayBuilder(4096)
		val offsets = IntArrayBuilder(512)
		offsets.add(0)
		val attributes = JSONArray()
		val seenIds = HashSet<Long>()
		var count = 0
		var limitError: String? = null
		var cancelled = false
		val matcher = object : ResultMatcher<BinaryMapDataObject> {
			override fun publish(obj: BinaryMapDataObject): Boolean {
				if (cancelled || closed.get() || Thread.currentThread().isInterrupted) {
					cancelled = true
					return false
				}
				if (!obj.isArea) return false
				val objectId = obj.id
				if (objectId > 0 && seenIds.contains(objectId)) return false
				val tags = readDecodedTags(obj)
				if (matchTags.isNotEmpty()) {
					val matched = matchTags.any { tag ->
						val value = tags[tag]
						value != null && value != "no"
					}
					if (!matched) return false
				}
				val coords = obj.coordinates ?: return false
				if (coords.size < 6) return false
				val startPoints = points.size / 2
				if (startPoints + coords.size / 2 > MAX_POLYGON_POINTS) {
					limitError = "too many polygon points (max $MAX_POLYGON_POINTS)"
					cancelled = true
					return false
				}
				if (count >= MAX_POLYGONS) {
					limitError = "too many polygons (max $MAX_POLYGONS)"
					cancelled = true
					return false
				}
				var valid = true
				var i = 0
				while (i + 1 < coords.size) {
					val x = coords[i]
					val y = coords[i + 1]
					if (x == 0 && y == 0) { valid = false; break }
					val lat = MapUtils.get31LatitudeY(y)
					val lon = MapUtils.get31LongitudeX(x)
					if (!lat.isFinite() || !lon.isFinite()) { valid = false; break }
					points.add(lat)
					points.add(lon)
					i += 2
				}
				if (!valid || points.size / 2 - startPoints < 3) {
					points.truncate(startPoints * 2)
					return false
				}
				if (objectId > 0) seenIds.add(objectId)
				offsets.add(points.size / 2)
				val attr = JSONObject()
				if (attributeTags.isEmpty()) {
					for ((k, v) in tags) attr.put(k, v)
				} else {
					for (key in attributeTags) {
						val value = tags[key] ?: continue
						attr.put(key, value)
					}
				}
				attributes.put(attr)
				count++
				return false // collected directly; avoid buffering a second object list
			}

			override fun isCancelled(): Boolean =
				cancelled || closed.get() || Thread.currentThread().isInterrupted
		}
		for (resource in app.resourceManager.fileReaders) {
			if (matcher.isCancelled()) break
			val reader = resource.getReader(ResourceManager.BinaryMapReaderResourceType.REVERSE_GEOCODING) ?: continue
			if (reader.isBasemap) continue
			val search = BinaryMapIndexReader.buildSearchRequest(
				left31, right31, top31, bottom31, zoom, null, matcher)
			synchronized(reader) {
				search.clearSearchResults()
				reader.searchMapIndex(search)
			}
			limitError?.let { throw IllegalArgumentException(it) }
		}
		limitError?.let { throw IllegalArgumentException(it) }
		if (cancelled || closed.get() || Thread.currentThread().isInterrupted) {
			throw InterruptedException("map polygon query cancelled")
		}
		val pointArr = points.toArray()
		val pointBuf = ByteBuffer.allocate(pointArr.size * 8).order(ByteOrder.LITTLE_ENDIAN)
		for (v in pointArr) pointBuf.putDouble(v)
		val offsetArr = offsets.toArray()
		val offsetBuf = ByteBuffer.allocate(offsetArr.size * 4).order(ByteOrder.LITTLE_ENDIAN)
		for (v in offsetArr) offsetBuf.putInt(v)
		return JSONObject()
			.put("count", count)
			.put("pointsBase64", Base64.encodeToString(pointBuf.array(), Base64.NO_WRAP))
			.put("ringOffsetsBase64", Base64.encodeToString(offsetBuf.array(), Base64.NO_WRAP))
			.put("attributes", attributes)
	}
	private fun readDecodedTags(obj: BinaryMapDataObject): Map<String, String> {
		val tags = HashMap<String, String>()
		val index = obj.mapIndex ?: return tags
		val types = obj.types
		if (types != null) {
			for (t in types) {
				val pair = index.decodeType(t) ?: continue
				val tag = pair.tag ?: continue
				tags[tag] = pair.value ?: "yes"
			}
		}
		val additional = obj.additionalTypes
		if (additional != null) {
			for (t in additional) {
				val pair = index.decodeType(t) ?: continue
				val tag = pair.tag ?: continue
				if (!tags.containsKey(tag)) tags[tag] = pair.value ?: "yes"
			}
		}
		return tags
	}

	// ---------------------------------------------------------- chunked files
	private data class PendingFile(
		val finalFile: File,
		val tempFile: File,
		val stream: FileOutputStream,
		var size: Long = 0L
	)

	private val openFiles = ConcurrentHashMap<String, PendingFile>()

	private fun beginFile(a: JSONObject, id: String) {
		executeRender(onDiscard = null) {
			if (closed.get()) return@executeRender
			val name = sanitizeFileName(a.optString("name", ""))
			if (name.isEmpty() || name == "file" && a.optString("name").isBlank()) {
				host.resolve(id, null, "name is required")
				return@executeRender
			}
			try {
				val finalFile = File(host.outDir, name)
				val tempFile = File(host.outDir, ".${name}.part.${fileCounter.incrementAndGet()}")
				val stream = FileOutputStream(tempFile)
				val fileId = "f" + fileCounter.incrementAndGet()
				openFiles[fileId] = PendingFile(finalFile, tempFile, stream)
				host.resolve(id, JSONObject().put("id", fileId), null)
			} catch (e: Exception) {
				LOG.error("beginFile failed", e)
				host.resolve(id, null, e.message ?: "cannot open file")
			}
		}
	}

	private fun appendFile(a: JSONObject, id: String) {
		val fileId = a.optString("id", "")
		val payload = a.optString("base64", "")
		executeRender(onDiscard = null) {
			if (closed.get()) return@executeRender
			val pending = openFiles[fileId]
			if (pending == null) {
				host.resolve(id, null, "unknown file id")
				return@executeRender
			}
			try {
				if (payload.length > MAX_FILE_CHUNK_BASE64) throw IllegalArgumentException("chunk too large")
				val bytes = if (payload.isEmpty()) ByteArray(0) else Base64.decode(payload, Base64.DEFAULT)
				val size = synchronized(pending) {
					pending.stream.write(bytes)
					pending.size += bytes.size
					pending.size
				}
				host.resolve(id, JSONObject().put("size", size), null)
			} catch (e: Exception) {
				LOG.error("appendFile failed", e)
				host.resolve(id, null, e.message ?: "cannot write file")
			}
		}
	}

	private fun finishFile(a: JSONObject, id: String) {
		val fileId = a.optString("id", "")
		executeRender(onDiscard = null) {
			if (closed.get()) return@executeRender
			val pending = openFiles.remove(fileId)
			if (pending == null) {
				host.resolve(id, null, "unknown file id")
				return@executeRender
			}
			try {
				synchronized(pending) { pending.stream.close() }
				var backup: File? = null
				if (pending.finalFile.exists()) {
					val old = File(pending.finalFile.parentFile,
						".${pending.finalFile.name}.bak.${System.nanoTime()}")
					if (!pending.finalFile.renameTo(old)) {
						throw IOException("cannot replace ${pending.finalFile.name}")
					}
					backup = old
				}
				if (!pending.tempFile.renameTo(pending.finalFile)) {
					restoreFile(backup, pending.finalFile)
					throw IOException("cannot finalize ${pending.finalFile.name}")
				}
				if (backup != null && backup.exists() && !backup.delete()) {
					LOG.warn("Could not remove backup ${backup.name}")
				}
				host.resolve(id, JSONObject()
					.put("path", pending.finalFile.absolutePath)
					.put("size", pending.size), null)
			} catch (e: Exception) {
				pending.tempFile.delete()
				LOG.error("finishFile failed", e)
				host.resolve(id, null, e.message ?: "cannot finalize file")
			}
		}
	}

	private fun restoreFile(backup: File?, target: File) {
		if (backup == null || !backup.exists()) return
		if (backup.renameTo(target)) return
		try {
			backup.copyTo(target, overwrite = true)
			backup.delete()
		} catch (e: Exception) {
			LOG.error("Could not restore ${target.name} from ${backup.name}", e)
		}
	}

	private fun abortFile(a: JSONObject, id: String) {
		val fileId = a.optString("id", "")
		executeRender(onDiscard = null) {
			val pending = openFiles.remove(fileId)
			if (pending != null) {
				try { synchronized(pending) { pending.stream.close() } } catch (_: Exception) {}
				pending.tempFile.delete()
			}
			host.resolve(id, true, null)
		}
	}

	private fun cleanupOpenFiles() {
		val entries = openFiles.entries.toList()
		openFiles.clear()
		for ((_, pending) in entries) {
			try { synchronized(pending) { pending.stream.close() } } catch (_: Exception) {}
			pending.tempFile.delete()
		}
	}

	/**
	 * The app's UI palette, so an extension can style itself exactly like
	 * OsmAnd (light/dark theme + the user's accent colour). Values mirror
	 * what OsmAnd settings screens use.
	 */
	private fun theme(): JSONObject {
		val nightMode = app.daynightHelper.isNightMode(app.settings.applicationMode, ThemeUsageContext.APP)
		return JSONObject()
			.put("night", nightMode)
			.put("accent", colorString(ColorUtilities.getActiveColor(app, nightMode)))
			.put("accentSecondary", colorString(ColorUtilities.getSecondaryActiveColor(app, nightMode)))
			.put("text", colorString(ColorUtilities.getPrimaryTextColor(app, nightMode)))
			.put("textSecondary", colorString(ColorUtilities.getSecondaryTextColor(app, nightMode)))
			.put("background", colorString(ColorUtilities.getActivityBgColor(app, nightMode)))
			.put("surface", colorString(ColorUtilities.getCardAndListBackgroundColor(app, nightMode)))
			.put("divider", colorString(ColorUtilities.getDividerColor(app, nightMode)))
	}

	/** Android ARGB -> CSS hex: opaque as #RRGGBB, translucent as #RRGGBBAA. */
	private fun colorString(color: Int): String {
		val alpha = (color ushr 24) and 0xFF
		val rgb = "%06X".format(color and 0xFFFFFF)
		return if (alpha == 0xFF) "#$rgb" else "#$rgb${"%02X".format(alpha)}"
	}

	private fun share(a: JSONObject, id: String) {
		val mime = a.optString("mime", "application/octet-stream")
		val uri: Uri
		val name: String
		val savedUri = a.optString("uri", "")
		if (savedUri.isNotEmpty()) {
			uri = Uri.parse(savedUri)
			name = uri.lastPathSegment ?: "shared"
		} else {
			val file = File(a.getString("path"))
			// Both the exports dir and the rasterisation out dir are
			// private app-owned storage the extension may share from.
			val allowed = listOf(exportDir, host.outDir).any {
				file.canonicalPath.startsWith(it.canonicalPath + File.separator)
			}
			if (!allowed) {
				host.resolve(id, null, "only files saved by this extension can be shared")
				return
			}
			uri = AndroidUtils.getUriForFile(app, file)
			name = file.name
		}
		val intent = Intent(Intent.ACTION_SEND)
			.setType(mime)
			.putExtra(Intent.EXTRA_STREAM, uri)
			.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
		host.requireActivity().startActivity(Intent.createChooser(intent, name))
		host.resolve(id, true, null)
	}

	/** Opens a generated image in the system viewer with read access through FileProvider. */
	private fun viewImage(a: JSONObject, id: String) {
		try {
			val file = File(a.getString("path")).canonicalFile
			val root = host.outDir.canonicalPath + File.separator
			if (!file.path.startsWith(root) || !file.isFile) {
				host.resolve(id, null, "only files generated by this extension can be viewed")
				return
			}
			val uri = AndroidUtils.getUriForFile(app, file)
			val intent = Intent(Intent.ACTION_VIEW)
				.setDataAndType(uri, a.optString("mime", "image/png"))
				.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
			host.requireActivity().startActivity(intent)
			host.resolve(id, true, null)
		} catch (e: Exception) {
			LOG.error("viewImage failed", e)
			host.resolve(id, null, e.message.toString())
		}
	}

	/** Validates an extension-owned `{fromPath}` source file, if present. */
	private fun sourceFileOf(a: JSONObject): File? {
		if (!a.has("fromPath")) return null
		val file = File(a.getString("fromPath")).canonicalFile
		val allowed = listOf(exportDir, host.outDir).any {
			file.path.startsWith(it.canonicalPath + File.separator)
		}
		if (!allowed) throw SecurityException("only files generated by this extension can be read")
		if (!file.isFile) throw IOException("source file not found: ${file.name}")
		return file
	}

	/** Decodes inline `{text}`, `{base64}` or `{dataUrl}` payloads. */
	private fun payloadBytes(a: JSONObject): ByteArray = when {
		a.has("text") -> a.getString("text").toByteArray(Charsets.UTF_8)
		a.has("base64") -> Base64.decode(a.getString("base64"), Base64.DEFAULT)
		else -> a.getString("dataUrl").substringAfter(',').let { Base64.decode(it, Base64.DEFAULT) }
	}

	/** Copies either a streamed source file or inline bytes in bounded chunks. */
	private fun copyPayload(out: OutputStream, source: File?, inlineData: ByteArray?): Long {
		if (source != null) {
			FileInputStream(source).use { input ->
				val buf = ByteArray(64 * 1024)
				var total = 0L
				while (true) {
					if (closed.get() || Thread.currentThread().isInterrupted) {
						throw InterruptedException("save cancelled")
					}
					val n = input.read(buf)
					if (n <= 0) break
					out.write(buf, 0, n)
					total += n
				}
				return total
			}
		}
		val data = inlineData ?: ByteArray(0)
		out.write(data)
		return data.size.toLong()
	}

	/**
	 * `{name, text}`, `{name, base64}` or `{name, dataUrl}` — saved into
	 * the public `DCIM/OsmAnd` folder through MediaStore (scoped storage);
	 * falls back to the app's exports dir when MediaStore is unavailable.
	 * Resolves `{path,size}` for a real file or `{uri,size}` for a
	 * MediaStore entry. An existing file with the same name is offered
	 * replace/rename/cancel; cancelling resolves `{cancelled:true}`.
	 */
	private fun sanitizeFileName(rawName: String): String {
		val safe = rawName.trim()
			.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001F\\u007F]+"), "_")
			.replace(Regex("\\s+"), " ")
			.replace(Regex("\\s*_\\s*"), "_")
			.replace(Regex("_+"), "_")
			.replace(Regex("^[\\s._]+|[\\s._]+$"), "")
		return safe.ifEmpty { "file" }
	}

	private fun saveFile(a: JSONObject, id: String) {
		val name = sanitizeFileName(a.getString("name"))
		val source: File?
		try {
			source = sourceFileOf(a)
		} catch (e: Exception) {
			host.resolve(id, null, e.message ?: "cannot read payload")
			return
		}
		if (!destinationFileExists(name)) {
			scheduleSave(name, source, a, id)
			return
		}
		// Overwriting a previous export must never happen silently.
		val activity = host.requireActivity()
		val nightMode = app.daynightHelper.isNightMode(app.settings.applicationMode, ThemeUsageContext.APP)
		val builder = AlertDialog.Builder(UiUtilities.getThemedContext(activity, nightMode))
			.setMessage(app.getString(R.string.file_already_exists_description, name))
			.setPositiveButton(R.string.shared_string_replace) { _, _ ->
				deleteExistingFile(name)
				scheduleSave(name, source, a, id)
			}
			.setNeutralButton(R.string.shared_string_rename) { _, _ ->
				scheduleSave(uniqueFileName(name), source, a, id)
			}
			.setNegativeButton(R.string.shared_string_cancel) { _, _ ->
				host.resolve(id, JSONObject().put("cancelled", true), null)
			}
			.setOnCancelListener {
				host.resolve(id, JSONObject().put("cancelled", true), null)
			}
		builder.show()
	}

	/** Runs the potentially large save copy on the worker, not the UI thread. */
	private fun scheduleSave(name: String, source: File?, a: JSONObject, id: String) {
		executeRender(onDiscard = {
			host.resolve(id, JSONObject().put("cancelled", true), null)
		}) {
			if (closed.get() || Thread.currentThread().isInterrupted) {
				host.resolve(id, JSONObject().put("cancelled", true), null)
				return@executeRender
			}
			doSaveFile(name, source, a, id)
		}
	}
	/**
	 * `{svg, width, height, paperWidthMm, basemap?, frame?}` — renders the
	 * inline SVG with the native AndroidSVG engine (exact viewBox
	 * scaling/clipping) on a worker thread and saves a timestamped PNG into
	 * the extension out dir; resolves `{path,width,height}`. Save, share and
	 * view work from this raster.
	 */
	private fun rasterize(a: JSONObject, id: String) {
		executeRender { renderRaster(a, id) }
	}

	private fun renderRaster(a: JSONObject, id: String) {
		val finalFile = File(host.outDir,
			"sheet_${outputTimestamp()}_${outputCounter.incrementAndGet()}.png")
		val tempFile = File(host.outDir, finalFile.name + ".tmp")
		try {
			val w = a.optInt("width", 2480).coerceIn(200, 16000)
			val h = a.optInt("height", 3508).coerceIn(200, 40000)
			val paperWmm = a.optDouble("paperWidthMm", 0.0)
			if (paperWmm <= 0.0) throw IllegalArgumentException("paperWidthMm is required")
			val pxPerMm = w / paperWmm
			val svg = SVG.getFromInputStream(
				java.io.ByteArrayInputStream(a.getString("svg").toByteArray(Charsets.UTF_8)))
			// The SVG arrives without the basemap <image>: each strip is
			// rendered vector-only, and the exact raster region under it is
			// region-decoded from the basemap file and composited beneath
			// (no full decode, no downsampling, flat memory).
			val basemap = a.optJSONObject("basemap")
			val layer = basemap?.let { bm ->
				val rawPath = bm.getString("path")
				if (rawPath.isEmpty()) throw IOException("basemap path is required")
				val relative = rawPath.removePrefix("/__osmand/out/").removePrefix("/")
				val rasterFile = File(host.outDir, relative).canonicalFile
				if (!rasterFile.path.startsWith(host.outDir.canonicalPath + File.separator)) {
					throw SecurityException("basemap must be inside the extension output directory")
				}
				if (!rasterFile.isFile) throw IOException("basemap not found: $relative")
				val bx = bm.getDouble("x")
				val by = bm.getDouble("y")
				val bw = bm.getDouble("w")
				val bh = bm.getDouble("h")
				if (!bx.isFinite() || !by.isFinite() || !bw.isFinite() || !bh.isFinite()
					|| bw <= 0.0 || bh <= 0.0) {
					throw IllegalArgumentException("basemap placement must be finite and positive")
				}
				val paperHmm = h / pxPerMm
				val frame = a.optJSONObject("frame")
				val fx = frame?.optDouble("x", 0.0) ?: 0.0
				val fy = frame?.optDouble("y", 0.0) ?: 0.0
				val fw = frame?.optDouble("w", paperWmm) ?: paperWmm
				val fh = frame?.optDouble("h", paperHmm) ?: paperHmm
				if (!fx.isFinite() || !fy.isFinite() || !fw.isFinite() || !fh.isFinite()
					|| fw <= 0.0 || fh <= 0.0) {
					throw IllegalArgumentException("frame must be finite and positive")
				}
				val ix0 = maxOf(bx, fx, 0.0)
				val iy0 = maxOf(by, fy, 0.0)
				val ix1 = minOf(bx + bw, fx + fw, paperWmm)
				val iy1 = minOf(by + bh, fy + fh, paperHmm)
				if (ix1 <= ix0 || iy1 <= iy0) {
					throw IllegalArgumentException("basemap does not intersect the printed frame")
				}
				BasemapLayer(
					rasterFile, bx, by, bw, bh, fx, fy, fw, fh, pxPerMm, w)
			}
			writePngTiled(tempFile, svg, w, h, layer, pxPerMm)
			if (layer != null && !layer.drewAny) {
				throw IOException("basemap did not render any pixels")
			}
			if (Thread.currentThread().isInterrupted) throw InterruptedException("rasterization interrupted")
			if (!tempFile.renameTo(finalFile)) throw IOException("cannot finalize raster ${finalFile.name}")
			pruneOutputs("sheet_", 2, finalFile)
			host.resolve(id, JSONObject().put("path", finalFile.absolutePath)
				.put("width", w).put("height", h), null)
		} catch (e: Exception) {
			tempFile.delete()
			finalFile.delete()
			LOG.error("rasterize failed", e)
			host.resolve(id, null, e.message.toString())
		}
	}

	/** The basemap raster, read region by region at full resolution:
	 *  no full decode, no downsampling. Each strip computes the exact
	 *  source rectangle from the placement (in paper millimetres) and
	 *  composites it beneath the vector overlay. */
	private inner class BasemapLayer(
		file: File,
		xMm: Double, yMm: Double,
		wMm: Double, hMm: Double,
		frameXMm: Double, frameYMm: Double,
		frameWMm: Double, frameHMm: Double,
		private val pxPerMm: Double,
		private val wOutPx: Int
	) {
		private val decoder = BitmapRegionDecoder.newInstance(file.absolutePath, false)
		private val srcW = decoder.width
		private val srcH = decoder.height
		private val dx0 = xMm * pxPerMm
		private val dy0 = yMm * pxPerMm
		private val dx1 = dx0 + wMm * pxPerMm
		private val dy1 = dy0 + hMm * pxPerMm
		private val fx0 = frameXMm * pxPerMm
		private val fy0 = frameYMm * pxPerMm
		private val fx1 = fx0 + frameWMm * pxPerMm
		private val fy1 = fy0 + frameHMm * pxPerMm
		var drewAny = false
			private set

		/** Draws the basemap part of the strip [yTopPx, yTopPx + tileH). */
		fun drawTile(canvas: Canvas, yTopPx: Double, tileH: Int) {
			val ix0 = maxOf(dx0, fx0, 0.0)
			val iy0 = maxOf(dy0, fy0, yTopPx)
			val ix1 = minOf(dx1, fx1, wOutPx.toDouble())
			val iy1 = minOf(dy1, fy1, yTopPx + tileH)
			if (ix1 <= ix0 || iy1 <= iy0) return
			val sx0 = ((ix0 - dx0) / (dx1 - dx0) * srcW).roundToInt().coerceIn(0, srcW)
			val sy0 = ((iy0 - dy0) / (dy1 - dy0) * srcH).roundToInt().coerceIn(0, srcH)
			val sx1 = ((ix1 - dx0) / (dx1 - dx0) * srcW).roundToInt().coerceIn(0, srcW)
			val sy1 = ((iy1 - dy0) / (dy1 - dy0) * srcH).roundToInt().coerceIn(0, srcH)
			if (sx1 <= sx0 || sy1 <= sy0) return
			val region = decoder.decodeRegion(Rect(sx0, sy0, sx1, sy1), null)
				?: throw IOException("cannot decode basemap region")
			try {
				canvas.drawBitmap(region, null,
					RectF(ix0.toFloat(), (iy0 - yTopPx).toFloat(), ix1.toFloat(), (iy1 - yTopPx).toFloat()), null)
				drewAny = true
			} finally {
				region.recycle()
			}
		}

		fun release() {
			decoder.recycle()
		}
	}
	/** Renders the SVG in horizontal strips into a PNG file: every strip
	 *  draws white, then the basemap strip (region-decoded), then the
	 *  vector overlay, and is deflated straight into the output stream
	 *  (8-bit RGB) — memory stays flat for any paper size or dpi. */
	private fun writePngTiled(
		file: File, svg: SVG, w: Int, h: Int,
		layer: BasemapLayer?, pxPerMm: Double
	) {
		svg.setDocumentWidth(w.toFloat())
		svg.setDocumentHeight(h.toFloat())
		val tileH = (2_000_000 / w).coerceIn(64, 512)
		val pixels = IntArray(w * min(tileH, h))
		val crc = CRC32()
		val deflater = Deflater()
		val defBuf = ByteArray(64 * 1024)
		val row = ByteArray(1 + w * 3)
		try {
			file.outputStream().buffered().use { out ->
				out.write(PNG_SIGNATURE)
				val ihdr = ByteArray(13)
				be32(ihdr, 0, w)
				be32(ihdr, 4, h)
				ihdr[8] = 8 // bit depth
				ihdr[9] = 2 // colour type: truecolour RGB
				writePngChunk(out, "IHDR", ihdr, 0, ihdr.size, crc)
				var y = 0
				while (y < h) {
					if (Thread.currentThread().isInterrupted) throw InterruptedException("rasterization interrupted")
					val th = min(tileH, h - y)
					val strip = Bitmap.createBitmap(w, th, Bitmap.Config.ARGB_8888)
					try {
						val canvas = Canvas(strip)
						canvas.drawColor(Color.WHITE)
						layer?.drawTile(canvas, y.toDouble(), th)
						canvas.save()
						canvas.translate(0f, -y.toFloat())
						svg.renderToCanvas(canvas)
						canvas.restore()
						strip.getPixels(pixels, 0, w, 0, 0, w, th)
					} finally {
						// Recycle on the exception path too (SVG render errors).
						strip.recycle()
					}
					for (r in 0 until th) {
						if (Thread.currentThread().isInterrupted) throw InterruptedException("rasterization interrupted")
						row[0] = 0 // filter: None
						var o = 1
						var off = r * w
						for (x in 0 until w) {
							val p = pixels[off + x]
							row[o++] = (p shr 16).toByte()
							row[o++] = (p shr 8).toByte()
							row[o++] = p.toByte()
						}
						deflater.setInput(row)
						while (!deflater.needsInput()) {
							val n = deflater.deflate(defBuf)
							if (n <= 0) break
							writePngChunk(out, "IDAT", defBuf, 0, n, crc)
						}
					}
					y += th
				}
				deflater.finish()
				while (!deflater.finished()) {
					val n = deflater.deflate(defBuf)
					if (n <= 0) break
					writePngChunk(out, "IDAT", defBuf, 0, n, crc)
				}
				writePngChunk(out, "IEND", ByteArray(0), 0, 0, crc)
			}
		} finally {
			// Native resources must be freed on the exception path too.
			deflater.end()
			layer?.release()
		}
	}
	private fun be32(buf: ByteArray, off: Int, v: Int) {
		buf[off] = (v ushr 24).toByte()
		buf[off + 1] = (v ushr 16).toByte()
		buf[off + 2] = (v ushr 8).toByte()
		buf[off + 3] = v.toByte()
	}

	private fun writePngChunk(
		out: java.io.OutputStream, type: String, data: ByteArray, off: Int, len: Int, crc: CRC32
	) {
		val lenBytes = ByteArray(4)
		be32(lenBytes, 0, len)
		out.write(lenBytes)
		val typeBytes = type.toByteArray(Charsets.US_ASCII)
		out.write(typeBytes)
		out.write(data, off, len)
		crc.reset()
		crc.update(typeBytes)
		crc.update(data, off, len)
		val crcBytes = ByteArray(4)
		be32(crcBytes, 0, crc.value.toInt())
		out.write(crcBytes)
	}

	/** `{path, jobName}` — prints the raster through the Android print
	 *  framework: the PNG is fitted onto the chosen paper as a one-page PDF. */
	private fun printImage(a: JSONObject, id: String) {
		try {
			val file = File(a.getString("path"))
			if (!file.canonicalPath.startsWith(host.outDir.canonicalPath + File.separator)) {
				host.resolve(id, null, "only files generated by this extension can be printed")
				return
			}
			val jobName = a.optString("jobName", extension.name)
			val printManager = host.requireActivity()
				.getSystemService(Context.PRINT_SERVICE) as PrintManager
			printManager.print(jobName, ImagePrintDocumentAdapter(file), null)
			host.resolve(id, true, null)
		} catch (e: Exception) {
			LOG.error("printImage failed", e)
			host.resolve(id, null, e.message.toString())
		}
	}

	/** Writes a source file or inline payload as `name` and resolves the saved location. */
	private fun doSaveFile(name: String, source: File?, a: JSONObject, id: String) {
		val inlineData: ByteArray?
		try {
			inlineData = if (source == null) payloadBytes(a) else null
		} catch (e: Exception) {
			host.resolve(id, null, e.message ?: "cannot read payload")
			return
		}
		if (Build.VERSION.SDK_INT >= 29) {
			try {
				val mime = mimeType(name)
				// MediaStore.Files only allows Download/Documents for generic
				// files; image/* entries may live in DCIM/OsmAnd via Images.
				val image = mime.startsWith("image/")
				val values = ContentValues().apply {
					put(MediaStore.MediaColumns.DISPLAY_NAME, name)
					put(MediaStore.MediaColumns.MIME_TYPE, mime)
					put(MediaStore.MediaColumns.RELATIVE_PATH, mediaStoreDir(image))
					put(MediaStore.MediaColumns.IS_PENDING, 1)
				}
				val uri = app.contentResolver.insert(mediaCollection(image), values)
				if (uri != null) {
					var size: Long
					try {
						val stream = app.contentResolver.openOutputStream(uri)
							?: throw IOException("cannot open MediaStore output")
						size = stream.use { copyPayload(it, source, inlineData) }
					} catch (e: Exception) {
						try { app.contentResolver.delete(uri, null, null) } catch (_: Exception) {}
						throw e
					}
					values.clear()
					values.put(MediaStore.MediaColumns.IS_PENDING, 0)
					app.contentResolver.update(uri, values, null, null)
					host.resolve(id, JSONObject().put("size", size).put("uri", uri.toString()), null)
					return
				}
			} catch (e: Exception) {
				if (saveCancelled(e)) {
					host.resolve(id, JSONObject().put("cancelled", true), null)
					return
				}
				LOG.warn("MediaStore save failed, falling back to the app dir", e)
			}
		}
		val finalFile = File(exportDir, name)
		val tempFile = File(exportDir, ".${name}.part.${fileCounter.incrementAndGet()}")
		try {
			val size = tempFile.outputStream().use { copyPayload(it, source, inlineData) }
			if (finalFile.exists() && !finalFile.delete()) throw IOException("cannot replace $name")
			if (!tempFile.renameTo(finalFile)) throw IOException("cannot finalize $name")
			host.resolve(id, JSONObject().put("size", size).put("path", finalFile.absolutePath), null)
		} catch (e: Exception) {
			tempFile.delete()
			if (saveCancelled(e)) {
				host.resolve(id, JSONObject().put("cancelled", true), null)
				return
			}
			LOG.error("Failed to save $name", e)
			host.resolve(id, null, e.message ?: "cannot save file")
		}
	}

	private fun saveCancelled(e: Exception): Boolean =
		closed.get() || Thread.currentThread().isInterrupted || e is InterruptedException
	/** Whether `name` already exists at the save destination. */
	private fun destinationFileExists(name: String): Boolean {
		val image = mimeType(name).startsWith("image/")
		if (Build.VERSION.SDK_INT >= 29) {
		try {
				val dir = mediaStoreDir(image)
				app.contentResolver.query(
					mediaCollection(image),
					arrayOf(MediaStore.MediaColumns._ID),
					"_display_name=? AND (relative_path=? OR relative_path LIKE ?)",
					arrayOf(name, dir, "$dir/%"), null
				)?.use { cursor ->
					if (cursor.moveToFirst()) return true
				}
			} catch (e: Exception) {
				LOG.warn("MediaStore lookup failed, falling back to the app dir", e)
			}
		}
		return File(exportDir, name).exists()
	}

	/** Removes a previous MediaStore entry so the replacement keeps its name. */
	private fun deleteExistingFile(name: String) {
		val image = mimeType(name).startsWith("image/")
		if (Build.VERSION.SDK_INT >= 29) {
		try {
				val dir = mediaStoreDir(image)
				app.contentResolver.delete(mediaCollection(image),
					"_display_name=? AND (relative_path=? OR relative_path LIKE ?)",
					arrayOf(name, dir, "$dir/%"))
			} catch (e: Exception) {
				// best effort: the save below still works
			}
		}
		try { File(exportDir, name).delete() } catch (_: Exception) {}
	}

	/** `sheet (3).svg`-style first free name for the rename option. */
	private fun uniqueFileName(name: String): String {
		val dot = name.lastIndexOf('.')
		val base = if (dot > 0) name.substring(0, dot) else name
		val ext = if (dot > 0) name.substring(dot) else ""
		var n = 1
		while (destinationFileExists("$base ($n)$ext")) {
			n++
		}
		return "$base ($n)$ext"
	}

	private fun mediaStoreDir(image: Boolean): String =
		if (image) "DCIM/OsmAnd" else "Download/OsmAnd"

	private fun mediaCollection(image: Boolean): Uri =
		if (image)
			MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
		else
			MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)

	private fun mimeType(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
		"svg" -> "image/svg+xml"
		"html" -> "text/html"
		"png" -> "image/png"
		"jpg", "jpeg" -> "image/jpeg"
		"json" -> "application/json"
		"stl" -> "model/stl"
		"3mf" -> "model/3mf"
		"glb" -> "model/gltf-binary"
		else -> "application/octet-stream"
	}

	companion object {
		private val LOG = PlatformUtil.getLog(WebExtensionCalls::class.java)
		private val outputCounter = AtomicInteger()
		private val fileCounter = AtomicLong()
		private const val MAX_HEIGHT_POINTS = 2_000_000
		private const val MAX_FILE_CHUNK_BASE64 = 4 * 1024 * 1024
		private const val MAX_POLYGON_POINTS = 1_000_000
		private const val MAX_POLYGONS = 50_000
		private const val MAX_POLYGON_AREA_M2 = 2_500_000_000.0

		const val JS_INTERFACE = "OsmAndHost"
		/** DPI the map style is laid out for — the anchor of the print presentation. */
		private const val STYLE_DPI = 300.0
		/**
		 * Raster DPI cap: finer prints keep the vector grid/text sharp, the
		 * embedded basemap is rendered at this cap because a full-resolution
		 * offscreen bitmap exceeds the device memory budget (A4@1200dpi ARGB
		 * alone is ~556 MB).
		 */
		private const val MAX_RENDER_DPI = 600.0
		private val PNG_SIGNATURE = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)

		val API_JS = """
			(function () {
			  const pending = {};
			  const listeners = {};
			  let seq = 0;
			  function call(method, args) {
			    return new Promise((resolve, reject) => {
			      const id = 'c' + (++seq);
			      pending[id] = { resolve, reject };
			      OsmAndHost.call(method, JSON.stringify(args || {}), id);
			    });
			  }
			  window.osmand = {
			    apiVersion: Number(OsmAndHost.apiVersion()),
			    call,
			    getMap: () => call('getMap'),
			    setMap: (a) => call('setMap', a),
			    setOverlay: (a) => call('setOverlay', a),
			    renderMap: (a) => call('renderMap', a),
			    sampleHeights: (a) => call('sampleHeights', a),
			    getMapPolygons: (a) => call('getMapPolygons', a),
			    beginFile: (a) => call('beginFile', a),
			    appendFile: (a) => call('appendFile', a),
			    finishFile: (a) => call('finishFile', a),
			    abortFile: (a) => call('abortFile', a),
			    saveFile: (a) => call('saveFile', a),
			    rasterize: (a) => call('rasterize', a),
			    printImage: (a) => call('printImage', a),
			    viewImage: (a) => call('viewImage', a),
			    share: (a) => call('share', a),
			    print: (a) => call('print', a),
			    declination: (a) => call('declination', a),
			    getTheme: () => call('getTheme'),
			    toast: (text) => call('toast', { text }),
			    setPanel: (a) => call('setPanel', a),
			    close: () => call('close'),
			    storage: {
			      get: (key) => call('storageGet', { key }),
			      set: (key, value) => call('storageSet', { key, value })
			    },
			    on: (event, fn) => { (listeners[event] = listeners[event] || []).push(fn); },
			    _resolve: (id, r) => {
			      const p = pending[id];
			      if (!p) return;
			      delete pending[id];
			      if (r.error) p.reject(new Error(r.error)); else p.resolve(r.result);
			    },
			    _emit: (event, data) => { (listeners[event] || []).forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } }); }
			  };
			})();
		""".trimIndent()
	}
}

/** Prints a raster image as a one-page PDF through the Android print
 *  framework: the bitmap is fitted (contain, centred) onto the paper the
 *  user picks in the print dialog. */
	private class ImagePrintDocumentAdapter(
		private val file: File
	) : PrintDocumentAdapter() {

		@Volatile
		private var layoutAttributes: PrintAttributes? = null

		override fun onLayout(
			oldAttributes: PrintAttributes?,
			newAttributes: PrintAttributes?,
			cancellationSignal: CancellationSignal?,
			callback: LayoutResultCallback,
			extras: android.os.Bundle?
		) {
			if (cancellationSignal?.isCanceled == true) {
				callback.onLayoutCancelled()
				return
			}
			layoutAttributes = newAttributes
			val info = PrintDocumentInfo.Builder(file.name)
				.setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
				.setPageCount(1)
				.build()
			callback.onLayoutFinished(info, newAttributes != oldAttributes)
		}

		override fun onWrite(
			pages: Array<out PageRange>,
			destination: ParcelFileDescriptor,
			cancellationSignal: CancellationSignal?,
			callback: WriteResultCallback
		) {
			if (cancellationSignal?.isCanceled == true) {
				callback.onWriteCancelled()
				return
			}
			try {
				// Print at up to ~12M pixels: a 600 dpi A4 raster is 139 MB
				// decoded, far beyond what the PDF page needs.
				val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
				BitmapFactory.decodeFile(file.absolutePath, bounds)
				var sample = 1
				while ((bounds.outWidth / sample).toLong() * (bounds.outHeight / sample) > 12_000_000L) {
					sample *= 2
				}
				val bitmap = BitmapFactory.decodeFile(file.absolutePath,
					BitmapFactory.Options().apply { inSampleSize = sample })
					?: throw IllegalStateException("cannot decode ${file.name}")
				val media = layoutAttributes?.mediaSize ?: PrintAttributes.MediaSize.ISO_A4
				val size = if (bitmap.width > bitmap.height) media.asLandscape() else media.asPortrait()
				// mils (1/1000 in) -> points (1/72 in)
				val pageW = size.widthMils / 2540f * 72f
				val pageH = size.heightMils / 2540f * 72f
				val pdf = PdfDocument()
				try {
					val page = pdf.startPage(
						PdfDocument.PageInfo.Builder(pageW.toInt(), pageH.toInt(), 1).create())
					val scale = min(pageW / bitmap.width, pageH / bitmap.height)
					val dw = bitmap.width * scale
					val dh = bitmap.height * scale
					val dx = (pageW - dw) / 2f
					val dy = (pageH - dh) / 2f
					page.canvas.drawBitmap(bitmap, null, RectF(dx, dy, dx + dw, dy + dh), null)
					bitmap.recycle()
					pdf.finishPage(page)
					java.io.FileOutputStream(destination.fileDescriptor).use { pdf.writeTo(it) }
				} finally {
					pdf.close()
				}
			callback.onWriteFinished(arrayOf(PageRange.ALL_PAGES))
		} catch (e: Exception) {
			callback.onWriteFailed(e.message)
		}
	}
}

private class DoubleArrayBuilder(initialCapacity: Int = 1024) {
	private var data = DoubleArray(initialCapacity.coerceAtLeast(16))
	var size = 0
		private set

	private fun ensure(extra: Int) {
		val needed = size + extra
		if (needed > data.size) {
			var cap = data.size
			while (cap < needed) cap = cap shl 1
			data = data.copyOf(cap)
		}
	}

	fun add(value: Double) {
		ensure(1)
		data[size++] = value
	}

	fun truncate(newSize: Int) {
		if (newSize in 0..size) size = newSize
	}

	fun toArray(): DoubleArray = data.copyOf(size)
}

private class IntArrayBuilder(initialCapacity: Int = 512) {
	private var data = IntArray(initialCapacity.coerceAtLeast(16))
	var size = 0
		private set

	private fun ensure(extra: Int) {
		val needed = size + extra
		if (needed > data.size) {
			var cap = data.size
			while (cap < needed) cap = cap shl 1
			data = data.copyOf(cap)
		}
	}

	fun add(value: Int) {
		ensure(1)
		data[size++] = value
	}

	fun toArray(): IntArray = data.copyOf(size)
}
