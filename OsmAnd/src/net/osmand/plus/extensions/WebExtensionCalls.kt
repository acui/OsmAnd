package net.osmand.plus.extensions

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.hardware.GeomagneticField
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.JavascriptInterface
import net.osmand.PlatformUtil
import net.osmand.data.LatLon
import net.osmand.plus.utils.AndroidUtils
import net.osmand.util.MapUtils
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicInteger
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
	private val renderCounter = AtomicInteger()

	private val prefs: SharedPreferences
		get() = app.getSharedPreferences("webext_${extension.id}", Context.MODE_PRIVATE)

	private val exportDir: File
		get() = app.getAppPath("exports/${extension.id}").also { it.mkdirs() }

	@JavascriptInterface
	fun apiVersion(): String = WebExtension.API_VERSION.toString()

	@JavascriptInterface
	fun call(method: String, argsJson: String?, callId: String) {
		// JS bridge thread -> UI thread; every answer is asynchronous.
		handler.post {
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
			"saveFile" -> if (check(WebExtension.PERM_FILES, id)) {
				val file = saveFile(a)
				host.resolve(id, JSONObject().put("path", file.absolutePath).put("size", file.length()), null)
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
		val name = "render_${renderCounter.incrementAndGet()}.png"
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
			host.resolve(id, result?.put("url", "${WebExtensionFragment.OUT_PATH}$name"), error)
		}
	}

	/**
	 * v2 terrain render through the core OpenGL engine: the box is rasterized
	 * with terrain exaggeration and shadows (the live map's elevation stack),
	 * and the result carries the true lat/lon of the raster corners (raycast
	 * georef) so the extension can compose exact-gridded sheets.
	 *
	 * Options: `{north, south, west, east, width, height, density?, density?}`,
	 * `symbolsScale?` (label size override), `spherical?` (default true),
	 * `terrain?`: `{exaggeration?, shadows? (0-100), disabled?}` — omitted
	 * fields follow the app's terrain settings.
	 */
	private fun renderMapTerrain(a: JSONObject, terrain: JSONObject, out: File, id: String) {
		val north = a.getDouble("north")
		val south = a.getDouble("south")
		val west = a.getDouble("west")
		val east = a.getDouble("east")
		val width = a.getInt("width")
		val height = a.getInt("height")
		if (width <= 0 || height <= 0 || east <= west || north <= south) {
			host.resolve(id, null, "bad box or size")
			return
		}
		val centerLat = (north + south) / 2.0
		val centerLon = (west + east) / 2.0
		val frameWidthMeters = MapUtils.getDistance(centerLat, west, centerLat, east)
		val frameHeightMeters = MapUtils.getDistance(north, centerLon, south, centerLon)
		// 10% overscan: the raster covers more ground than the requested
		// frame, and the capture gate only requires the frame — the zoom
		// calibration converges onto the coverage target with a small
		// residual, which must not be able to fail the gate. Pixel size is
		// scaled by the same factor, so the ground resolution is unchanged.
		val widthMeters = frameWidthMeters * RENDER_OVERSCAN
		val heightMeters = frameHeightMeters * RENDER_OVERSCAN
		val widthPx = Math.round(width * RENDER_OVERSCAN).toInt()
		val heightPx = Math.round(height * RENDER_OVERSCAN).toInt()
		val options = TerrainOffscreenRenderer.TerrainOptions(
			terrain.optDouble("exaggeration", Double.NaN).takeUnless { it.isNaN() }?.toFloat(),
			terrain.optDouble("shadows", Double.NaN).takeUnless { it.isNaN() }?.toFloat(),
			terrain.optBoolean("disabled", false)
		)
		val request = TerrainOffscreenRenderer.Request(
			LatLon(centerLat, centerLon), widthMeters, heightMeters, widthPx, heightPx,
			a.optBoolean("spherical", true)
		)
		request.frameWidthMeters = frameWidthMeters
		request.frameHeightMeters = frameHeightMeters
		request.symbolsScale = a.optDouble("symbolsScale", 1.0).toFloat()
		request.terrain = options
		val start = System.currentTimeMillis()
		TerrainOffscreenRenderer(app, request, null, { result ->
			if (result == null) {
				host.resolve(id, null, "terrain render failed " +
						"(interrupted, exceeds the memory budget, or no verified capture)")
				return@TerrainOffscreenRenderer
			}
			try {
				FileOutputStream(out).use { result.bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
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
		}, { false }).start()
	}

	private fun cornerLatLon(point: LatLon): JSONObject =
		JSONObject().put("lat", point.latitude).put("lon", point.longitude)

	private fun share(a: JSONObject, id: String) {
		val file = File(a.getString("path"))
		if (!file.canonicalPath.startsWith(exportDir.canonicalPath + File.separator)) {
			host.resolve(id, null, "only files saved by this extension can be shared")
			return
		}
		val intent = Intent(Intent.ACTION_SEND)
			.setType(a.optString("mime", "application/octet-stream"))
			.putExtra(Intent.EXTRA_STREAM, AndroidUtils.getUriForFile(app, file))
			.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
		host.requireActivity().startActivity(Intent.createChooser(intent, file.name))
		host.resolve(id, true, null)
	}

	/** `{name, text}`, `{name, base64}` or `{name, dataUrl}`, written to `<app>/exports/<extension id>/`. */
	private fun saveFile(a: JSONObject): File {
		val name = a.getString("name").replace(Regex("[^A-Za-z0-9._ -]"), "_")
		val data = when {
			a.has("text") -> a.getString("text").toByteArray(Charsets.UTF_8)
			a.has("base64") -> Base64.decode(a.getString("base64"), Base64.DEFAULT)
			else -> a.getString("dataUrl").substringAfter(',').let { Base64.decode(it, Base64.DEFAULT) }
		}
		return File(exportDir, name).also { it.writeBytes(data) }
	}

	companion object {
		private val LOG = PlatformUtil.getLog(WebExtensionCalls::class.java)

		const val JS_INTERFACE = "OsmAndHost"
		/**
		 * Terrain renders overscan the requested box by this factor: the
		 * zoom calibration converges onto the coverage target with a small
		 * residual, and a raster that only just fits the frame would fail
		 * the capture gate on rounding alone.
		 */
		private const val RENDER_OVERSCAN = 1.1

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
			    saveFile: (a) => call('saveFile', a),
			    share: (a) => call('share', a),
			    print: (a) => call('print', a),
			    declination: (a) => call('declination', a),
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
