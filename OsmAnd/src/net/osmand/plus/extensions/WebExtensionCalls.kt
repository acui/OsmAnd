package net.osmand.plus.extensions

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.hardware.GeomagneticField
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import androidx.appcompat.app.AlertDialog
import net.osmand.PlatformUtil
import net.osmand.data.LatLon
import net.osmand.plus.R
import net.osmand.plus.settings.enums.ThemeUsageContext
import net.osmand.plus.utils.AndroidUtils
import net.osmand.plus.utils.ColorUtilities
import net.osmand.plus.utils.UiUtilities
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
				saveFile(a, id)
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
			if (!file.canonicalPath.startsWith(exportDir.canonicalPath + File.separator)) {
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

	/**
	 * `{name, text}`, `{name, base64}` or `{name, dataUrl}` — saved into
	 * the public `DCIM/OsmAnd` folder through MediaStore (scoped storage);
	 * falls back to the app's exports dir when MediaStore is unavailable.
	 * Resolves `{path,size}` for a real file or `{uri,size}` for a
	 * MediaStore entry. An existing file with the same name is offered
	 * replace/rename/cancel; cancelling resolves `{cancelled:true}`.
	 */
	private fun saveFile(a: JSONObject, id: String) {
		val name = a.getString("name").replace(Regex("[^A-Za-z0-9._ -]"), "_")
		val data = when {
			a.has("text") -> a.getString("text").toByteArray(Charsets.UTF_8)
			a.has("base64") -> Base64.decode(a.getString("base64"), Base64.DEFAULT)
			else -> a.getString("dataUrl").substringAfter(',').let { Base64.decode(it, Base64.DEFAULT) }
		}
		if (!destinationFileExists(name)) {
			doSaveFile(name, data, id)
			return
		}
		// Overwriting a previous export must never happen silently.
		val activity = host.requireActivity()
		val nightMode = app.daynightHelper.isNightMode(app.settings.applicationMode, ThemeUsageContext.APP)
		val builder = AlertDialog.Builder(UiUtilities.getThemedContext(activity, nightMode))
			.setMessage(app.getString(R.string.file_already_exists_description, name))
			.setPositiveButton(R.string.shared_string_replace) { _, _ ->
				deleteExistingFile(name)
				doSaveFile(name, data, id)
			}
			.setNeutralButton(R.string.shared_string_rename) { _, _ ->
				doSaveFile(uniqueFileName(name), data, id)
			}
			.setNegativeButton(R.string.shared_string_cancel) { _, _ ->
				host.resolve(id, JSONObject().put("cancelled", true), null)
			}
			.setOnCancelListener {
				host.resolve(id, JSONObject().put("cancelled", true), null)
			}
		builder.show()
	}

	/** Writes `data` as `name` and resolves the call with the saved location. */
	private fun doSaveFile(name: String, data: ByteArray, id: String) {
		val result = JSONObject().put("size", data.size)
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
					app.contentResolver.openOutputStream(uri)?.use { it.write(data) }
					values.clear()
					values.put(MediaStore.MediaColumns.IS_PENDING, 0)
					app.contentResolver.update(uri, values, null, null)
					host.resolve(id, result.put("uri", uri.toString()), null)
					return
				}
			} catch (e: Exception) {
				LOG.warn("MediaStore save failed, falling back to the app dir", e)
			}
		}
		val file = File(exportDir, name).also { it.writeBytes(data) }
		host.resolve(id, result.put("path", file.absolutePath), null)
	}

	/** Whether `name` already exists at the save destination. */
	private fun destinationFileExists(name: String): Boolean {
		val image = mimeType(name).startsWith("image/")
		if (Build.VERSION.SDK_INT >= 29) {
			try {
				app.contentResolver.query(
					mediaCollection(image),
					arrayOf(MediaStore.MediaColumns._ID),
					"_display_name=? AND relative_path LIKE ?",
					arrayOf(name, mediaStoreDir(image) + "%"), null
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
				app.contentResolver.delete(mediaCollection(image),
					"_display_name=? AND relative_path LIKE ?",
					arrayOf(name, mediaStoreDir(image) + "%"))
			} catch (e: Exception) {
				// best effort: the save below still works
			}
		}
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
		"png" -> "image/png"
		"jpg", "jpeg" -> "image/jpeg"
		"json" -> "application/json"
		else -> "application/octet-stream"
	}

	companion object {
		private val LOG = PlatformUtil.getLog(WebExtensionCalls::class.java)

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
