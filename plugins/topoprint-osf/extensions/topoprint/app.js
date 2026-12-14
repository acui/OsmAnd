'use strict';
/**
 * TopoPrint web extension — UI flow on the osmand.* bridge:
 * settings -> live map frame preview (setOverlay) -> renderMap (terrain GL
 * backend with raycast georef corners) -> SVG sheet composition ->
 * print / save / share.
 *
 * Pure HTML/JS, no frameworks, no network: everything ships in this .osf.
 */
(function () {
	var Utm = window.TopoPrintUtm;
	var G = window.TopoPrintGeometry;
	var Composer = window.TopoPrintSvgComposer;
	var osmand = window.osmand || null; // injected as /__osmand/api.js by the app
	var $ = function (id) { return document.getElementById(id); };

	// ------------------------------------------------------------- settings
	var SETTINGS_KEY = 'settings';
	var settings = {
		paper: 'A4',
		orientation: 'PORTRAIT',
		scaleDenominator: 25000,
		dpi: 300,
		projection: 'spherical',
		terrainMode: 'app', // app | custom | off
		terrainExaggeration: null,
		terrainShadows: null,
		customWidthMm: 400,
		customHeightMm: 600,
		label: 'map'
	};

	function loadSettings() {
		if (!osmand) return Promise.resolve();
		return osmand.storage.get(SETTINGS_KEY).then(function (raw) {
			if (raw) {
				try {
					var saved = JSON.parse(raw);
					for (var key in settings) {
						if (saved[key] !== undefined) settings[key] = saved[key];
					}
				} catch (e) { /* keep defaults */ }
			}
		}).catch(function () { /* fresh install */ });
	}

	var saveTimer = null;
	function persistSettings() {
		if (!osmand) return;
		clearTimeout(saveTimer);
		saveTimer = setTimeout(function () {
			osmand.storage.set(SETTINGS_KEY, JSON.stringify(settings)).catch(function () {});
		}, 300);
	}

	// ------------------------------------------------------------ map state
	var mapCenter = null; // {lat, lon, zoom}
	var lastGeomKey = '';

	// Collapsed panel: only the header bar + Generate stay on screen, so the
	// map and its dashed sheet frame are visible while adjusting nothing.
	var collapsed = false;
	// Panel dock fraction per orientation: bottom height in portrait, left
	// width in landscape (the native side picks the dock side from the
	// screen aspect).
	var PANEL = {
		portrait: { expanded: 0.62, collapsed: 0.06 },
		landscape: { expanded: 0.42, collapsed: 0.16 }
	};
	var uiOrientation = '';

	function updateSummary() {
		var el = $('panel-summary');
		if (!el) return;
		el.classList.remove('hidden');
		var paper = settings.paper === 'CUSTOM'
			? Math.round(settings.customWidthMm) + '×' + Math.round(settings.customHeightMm) + ' mm'
			: settings.paper;
		el.textContent = paper
			+ ' · ' + (settings.orientation === 'PORTRAIT' ? 'portrait' : 'landscape')
			+ ' · 1:' + String(settings.scaleDenominator).replace(/(\d)(?=(\d{3})+$)/g, '$1 ')
			+ ' · ' + settings.dpi + ' dpi';
	}

	function setCollapsed(on) {
		collapsed = on;
		document.body.classList.toggle('collapsed', on);
		var btn = $('btn-collapse');
		if (btn) btn.textContent = on ? 'Settings' : 'Preview';
		updateSummary();
		// The panel is an app-side FrameLayout; shrinking it is the only way to
		// give the map (and the frame overlay) room on screen.
		applyPanelFraction();
		if (on) updateOverlay();
	}

	/** Pushes the orientation-appropriate dock fraction to the native panel. */
	function applyPanelFraction() {
		if (!osmand || !osmand.setPanel) return;
		var mode = uiOrientation || 'portrait';
		osmand.setPanel({ height: PANEL[mode][collapsed ? 'collapsed' : 'expanded'] })
			.catch(function () {});
	}

	/** Switches the panel styling and dock fraction when the screen rotates. */
	function applyUiOrientation() {
		if (!mapCenter) return;
		var mode = mapCenter.width > mapCenter.height ? 'landscape' : 'portrait';
		if (mode === uiOrientation) return;
		uiOrientation = mode;
		document.body.classList.toggle('landscape', mode === 'landscape');
		applyPanelFraction();
	}

	function updateReadout() {
		var el = $('utm-readout');
		if (!mapCenter) { el.textContent = '—'; return; }
		var utm = Utm.fromLatLon(mapCenter.lat, mapCenter.lon);
		el.textContent = mapCenter.lat.toFixed(5) + ', ' + mapCenter.lon.toFixed(5)
			+ '  ·  ' + utm.zoneNumber + Utm.latitudeBand(mapCenter.lat)
			+ '  E ' + Math.trunc(utm.easting) + '  N ' + Math.trunc(utm.northing);
	}

	function currentGeometry() {
		var custom = settings.paper === 'CUSTOM';
		return G.computeGeometry(settings.paper, settings.orientation,
			settings.scaleDenominator, mapCenter.lat, mapCenter.lon, 0,
			custom ? settings.customWidthMm : 0, custom ? settings.customHeightMm : 0);
	}

	/** Live preview: the printed frame on the map (border + fill only). */
	function updateOverlay() {
		updateSummary();
		if (!osmand || !mapCenter) return;
		var geom;
		try {
			geom = currentGeometry();
		} catch (e) { return; }
		// The frame geometry is a function of the print settings and the UTM
		// zone only — never of the map centre. The native side re-centres the
		// shapes on the live tile box every frame, so panning and zooming do
		// not need to round-trip through JS at all (a centre round-trip under
		// a pinch gesture lags by hundreds of ms and missed states leave the
		// frame stuck at the old position until the next pan).
		var geomKey = [settings.paper, settings.orientation, settings.scaleDenominator,
			settings.dpi, geom.bbox.zoneNumber, geom.bbox.zoneLetter,
			settings.paper === 'CUSTOM'
				? Math.round(settings.customWidthMm) + 'x' + Math.round(settings.customHeightMm) : ''].join('|');
		if (geomKey === lastGeomKey) return;
		lastGeomKey = geomKey;
		// Everything is sent relative to the current centre: the native layer
		// shifts the whole set onto whatever the centre is at draw time.
		var origin = { lat: mapCenter.lat, lon: mapCenter.lon };
		console.log('tp: setOverlay origin ' + origin.lat + ',' + origin.lon + ' zone ' + geom.bbox.zoneNumber);
		osmand.setOverlay({
			shapes: [{
				type: 'polygon',
				points: framePoints(geom, origin),
				stroke: '#000000',
				fill: '#3332CD32',
				width: 2,
				origin: origin
			}]
		}).catch(function () {});
	}

	/** Frame corners in lat/lon: the UTM bbox rectangle of the sheet. */
	function framePoints(geom, origin) {
		var bbox = geom.bbox, zone = bbox.zoneNumber;
		function corner(e, n) {
			var ll = Utm.toLatLon({ zoneNumber: zone, zoneLetter: bbox.zoneLetter, easting: e, northing: n });
			return [ll.lat - origin.lat, ll.lon - origin.lon];
		}
		return [
			corner(bbox.left, bbox.top), corner(bbox.right, bbox.top),
			corner(bbox.right, bbox.bottom), corner(bbox.left, bbox.bottom),
			corner(bbox.left, bbox.top)
		];
	}

	// -------------------------------------------------------------- screens
	function showScreen(name) {
		// The result screen needs the full panel (preview + actions).
		if (name === 'result' && collapsed) setCollapsed(false);
		$('screen-settings').classList.toggle('hidden', name !== 'settings');
		$('screen-result').classList.toggle('hidden', name !== 'result');
		window.scrollTo(0, 0);
	}

	function showError(message) {
		var el = $('error-text');
		el.textContent = message || '';
		el.classList.toggle('hidden', !message);
	}

	function setProgress(text, fraction) {
		var row = $('progress');
		row.classList.toggle('hidden', !text);
		if (text) {
			$('progress-text').textContent = text;
			$('progress-fill').style.width = Math.round((fraction || 0) * 100) + '%';
		}
	}

	// ------------------------------------------------------------- generate
	var sheet = null; // {svg, geometry, renderResult, fileName}
	var generating = false;
	// Native render stages -> the fraction each stage reaches on the bar.
	var RENDER_STAGES = [
		['Preparing the render viewport', 0.2],
		['Setting up the GL renderer', 0.3],
		['Loading map tiles', 0.35],
		['Waiting for a stable frame', 0.85],
		['Captured', 0.95]
	];
	var renderBase = 0.35;

	function stageFraction(text) {
		for (var i = 0; i < RENDER_STAGES.length; i++) {
			if (text.indexOf(RENDER_STAGES[i][0]) === 0) return RENDER_STAGES[i][1];
		}
		return 0.9;
	}

	/** `osmand.on('render-progress')`: native stage + tile-load reports. */
	function onRenderProgress(d) {
		if (!generating) return;
		if (d.text) {
			renderBase = stageFraction(d.text);
			setProgress(d.text, renderBase);
		} else if (d.reset) {
			renderBase = Math.max(renderBase, 0.35);
		} else if (d.done != null && d.total > 0) {
			var text = (d.activity ? d.activity + ' · ' : '') + 'tiles ' + d.done + '/' + d.total;
			var f = renderBase + (0.9 - renderBase) * (d.done / d.total);
			setProgress(text, Math.min(0.9, Math.max(renderBase, f)));
		}
	}

	function terrainOptions() {
		if (settings.terrainMode === 'off') return { disabled: true };
		if (settings.terrainMode === 'custom') {
			var t = {};
			if (settings.terrainExaggeration != null && !isNaN(settings.terrainExaggeration)) {
				t.exaggeration = settings.terrainExaggeration;
			}
			if (settings.terrainShadows != null && !isNaN(settings.terrainShadows)) {
				t.shadows = settings.terrainShadows;
			}
			return t;
		}
		return {}; // follow the app's terrain settings
	}

	function generate() {
		if (!osmand) { showError('No OsmAnd bridge.'); return; }
		if (!mapCenter) { showError('Map position unavailable.'); return; }
		if (generating) return;
		generating = true;
		showError('');
		var btn = $('btn-generate');
		btn.disabled = true;
		btn.classList.add('busy');
		btn.textContent = 'Generating…';
		setProgress('Computing the sheet geometry…', 0.05);

		var declination = 0;
		osmand.declination({ lat: mapCenter.lat, lon: mapCenter.lon })
			.then(function (decl) { declination = decl; })
			.catch(function () { declination = 0; })
			.then(function () {
				var geom = currentGeometry();
				geom.declinationDeg = declination;
				geom.convergenceDeg = Utm.gridConvergenceFromBBox(geom.bbox);
				geom.rotatedCoverageWidthMeters =
					(geom.bbox.right - geom.bbox.left) * Math.cos(Math.abs(geom.convergenceDeg) * Math.PI / 180)
					+ (geom.bbox.top - geom.bbox.bottom) * Math.sin(Math.abs(geom.convergenceDeg) * Math.PI / 180);
				geom.rotatedCoverageHeightMeters =
					(geom.bbox.top - geom.bbox.bottom) * Math.cos(Math.abs(geom.convergenceDeg) * Math.PI / 180)
					+ (geom.bbox.right - geom.bbox.left) * Math.sin(Math.abs(geom.convergenceDeg) * Math.PI / 180);
				setProgress('Rendering the basemap (terrain + labels)…', 0.15);
				var size = G.renderPixelSize(geom, settings.dpi);
				var box = G.latLonBox(mapCenter.lat, mapCenter.lon,
					geom.rotatedCoverageWidthMeters, geom.rotatedCoverageHeightMeters);
				// The raster covers the overscanned box; the printed map frame
				// (no overscan) is what the render's capture gate must cover.
				var request = {
					north: box.north, south: box.south, west: box.west, east: box.east,
					width: size.widthPx, height: size.heightPx,
					renderDpi: size.renderDpi,
					frameWidth: geom.layout.mapWidthMm * geom.scaleDenominator / 1000.0,
					frameHeight: geom.layout.mapHeightMm * geom.scaleDenominator / 1000.0,
					spherical: settings.projection === 'spherical',
					terrain: terrainOptions()
				};
				return osmand.renderMap(request).then(function (render) {
					return composeSheet(geom, render);
				});
			})
			.then(function () {
				setProgress('');
				finishGenerate(btn);
				showScreen('result');
			})
			.catch(function (error) {
				setProgress('');
				finishGenerate(btn);
				showError('Render failed: ' + (error && error.message ? error.message : error));
			});
	}

	function finishGenerate(btn) {
		generating = false;
		btn.disabled = false;
		btn.classList.remove('busy');
		btn.textContent = 'Generate sheet';
	}

	function composeSheet(geometry, renderResult) {
		// All sheet geometry is expressed in the centre's UTM zone and
		// hemisphere, so northings stay continuous near boundaries/equator.
		var zone = geometry.bbox.zoneNumber;
		var northern = geometry.bbox.zoneLetter === 'N';
		var c = renderResult.corners; // [tl, tr, br, bl]
		var quad = Utm.quadrilateralFromLatLons(zone, northern,
			{ lat: c[0].lat, lon: c[0].lon }, { lat: c[1].lat, lon: c[1].lon },
			{ lat: c[2].lat, lon: c[2].lon }, { lat: c[3].lat, lon: c[3].lon });
		var raster = {
			href: renderResult.url,
			eastingTopLeft: quad.topLeft.easting,
			northingTopLeft: quad.topLeft.northing,
			eastingTopRight: quad.topRight.easting,
			northingTopRight: quad.topRight.northing,
			eastingBottomLeft: quad.bottomLeft.easting,
			northingBottomLeft: quad.bottomLeft.northing,
			eastingBottomRight: quad.bottomRight.easting,
			northingBottomRight: quad.bottomRight.northing
		};
		var svg = Composer.compose(geometry, settings.label, raster, Date.now());
		var size = G.renderPixelSize(geometry, settings.dpi);
		var safeLabel = (settings.label || 'map').replace(/[^\w-]+/g, '_');
		sheet = {
			svg: svg,
			geometry: geometry,
			renderUrl: renderResult.url,
			fileName: safeLabel + '_' + geometry.layout.sizeTag + '_'
				+ Math.round(geometry.scaleDenominator / 1000) + 'K_'
				+ geometry.layout.orientation.toLowerCase(),
			sizePx: size
		};
		$('sheet-preview').innerHTML = svg;
		$('print-sheet').innerHTML = svg;
		$('result-title').textContent = sheet.fileName;
		$('result-meta').textContent = geometry.zoneLabel + ' · 1:' + geometry.scaleDenominator
			+ ' · ' + renderResult.width + '×' + renderResult.height + ' px'
			+ ' · rendered in ' + (renderResult.ms / 1000).toFixed(1) + ' s';
	}

	function withEmbeddedBasemap() {
		// The saved SVG must be self-contained: fetch the render PNG through
		// the app's local file server and embed it as a data URI.
		return fetch(sheet.renderUrl).then(function (response) {
			if (!response.ok) throw new Error('basemap fetch failed');
			return response.blob();
		}).then(function (blob) {
			return new Promise(function (resolve, reject) {
				var reader = new FileReader();
				reader.onload = function () { resolve(reader.result); };
				reader.onerror = function () { reject(new Error('basemap encode failed')); };
				reader.readAsDataURL(blob);
			});
		}).then(function (dataUri) {
			return sheet.svg.replace('href="' + sheet.renderUrl + '"', 'href="' + dataUri + '"')
				.replace('xlink:href="' + sheet.renderUrl + '"', 'xlink:href="' + dataUri + '"');
		});
	}

	function saveSvg() {
		if (!sheet || !osmand) return;
		setProgress('Embedding the basemap…', 0.5);
		withEmbeddedBasemap().then(function (svgText) {
			return osmand.saveFile({ name: sheet.fileName + '.svg', text: svgText });
		}).then(function (saved) {
			setProgress('');
			if (osmand.toast) osmand.toast('Saved ' + saved.path);
		}).catch(function (error) {
			setProgress('');
			if (osmand.toast) osmand.toast('Save failed: ' + error.message);
		});
	}

	function shareSheet() {
		if (!sheet || !osmand) return;
		setProgress('Preparing…', 0.5);
		withEmbeddedBasemap().then(function (svgText) {
			return osmand.saveFile({ name: sheet.fileName + '.svg', text: svgText });
		}).then(function (saved) {
			setProgress('');
			return osmand.share({ path: saved.path, mime: 'image/svg+xml' });
		}).catch(function (error) {
			setProgress('');
			if (osmand.toast) osmand.toast('Share failed: ' + error.message);
		});
	}

	function printSheet() {
		if (!sheet || !osmand) return;
		osmand.print({ title: 'TopoPrint ' + sheet.fileName }).catch(function () {});
	}

	// ----------------------------------------------------------------- init
	function initUi() {
		$('btn-collapse').addEventListener('click', function () {
			setCollapsed(!collapsed);
		});
		// Paper segmented (+ custom sizes row).
		segment('seg-paper', settings.paper, function (value) {
			settings.paper = value;
			$('custom-paper').classList.toggle('hidden', value !== 'CUSTOM');
			persistSettings(); updateOverlay();
		});
		segment('seg-orientation', settings.orientation, function (value) {
			settings.orientation = value; persistSettings(); updateOverlay();
		});
		segment('seg-dpi', String(settings.dpi), function (value) {
			settings.dpi = parseInt(value, 10); persistSettings();
		});
		segment('seg-projection', settings.projection, function (value) {
			settings.projection = value; persistSettings();
		});
		segment('seg-terrain', settings.terrainMode, function (value) {
			settings.terrainMode = value;
			$('terrain-custom').classList.toggle('hidden', value !== 'custom');
			persistSettings();
		});

		var scaleSelect = $('sel-scale');
		G.SUPPORTED_SCALES.forEach(function (scale) {
			var option = document.createElement('option');
			option.value = String(scale);
			option.textContent = '1:' + scale.toLocaleString('en-US');
			scaleSelect.appendChild(option);
		});
		scaleSelect.value = String(settings.scaleDenominator);
		if (scaleSelect.selectedIndex < 0) {
			scaleSelect.value = '25000';
			settings.scaleDenominator = 25000;
		}
		scaleSelect.addEventListener('change', function () {
			settings.scaleDenominator = parseInt(scaleSelect.value, 10);
			persistSettings(); updateOverlay();
		});

		$('custom-w').value = settings.customWidthMm;
		$('custom-h').value = settings.customHeightMm;
		$('custom-w').addEventListener('change', function () {
			settings.customWidthMm = parseFloat($('custom-w').value) || 400;
			persistSettings(); updateOverlay();
		});
		$('custom-h').addEventListener('change', function () {
			settings.customHeightMm = parseFloat($('custom-h').value) || 600;
			persistSettings(); updateOverlay();
		});

		$('terrain-exag').value = settings.terrainExaggeration == null ? '' : settings.terrainExaggeration;
		$('terrain-shadows').value = settings.terrainShadows == null ? '' : settings.terrainShadows;
		$('terrain-exag').addEventListener('change', function () {
			var v = parseFloat($('terrain-exag').value);
			settings.terrainExaggeration = isNaN(v) ? null : v;
			persistSettings();
		});
		$('terrain-shadows').addEventListener('change', function () {
			var v = parseFloat($('terrain-shadows').value);
			settings.terrainShadows = isNaN(v) ? null : Math.min(Math.max(v, 0), 100);
			persistSettings();
		});
		$('custom-paper').classList.toggle('hidden', settings.paper !== 'CUSTOM');
		$('terrain-custom').classList.toggle('hidden', settings.terrainMode !== 'custom');

		$('in-label').value = settings.label;
		$('in-label').addEventListener('change', function () {
			settings.label = $('in-label').value.trim() || 'map';
			persistSettings();
		});

		$('btn-generate').addEventListener('click', generate);
		$('btn-back').addEventListener('click', function () { showScreen('settings'); });
		$('btn-print').addEventListener('click', printSheet);
		$('btn-save').addEventListener('click', saveSvg);
		$('btn-share').addEventListener('click', shareSheet);
	}

	function segment(id, activeValue, onPick) {
		var root = $(id);
		Array.prototype.forEach.call(root.querySelectorAll('button'), function (button) {
			button.classList.toggle('active', button.dataset.value === activeValue);
			button.addEventListener('click', function () {
				Array.prototype.forEach.call(root.querySelectorAll('button'), function (b) {
					b.classList.remove('active');
				});
				button.classList.add('active');
				onPick(button.dataset.value);
			});
		});
	}

	function initBridge() {
		if (!osmand) {
			$('bridge-warning').classList.remove('hidden');
			// A synthetic stand-in position so the panel is explorable in a
			// plain browser (no render/print without the bridge).
			mapCenter = { lat: 40.0665, lon: 116.183, zoom: 14 };
			updateReadout();
			return;
		}
		osmand.getMap().then(function (state) {
			mapCenter = { lat: state.lat, lon: state.lon, zoom: state.zoom,
				width: state.width, height: state.height };
			applyUiOrientation();
			updateReadout(); updateOverlay();
		}).catch(function () {});
		osmand.on('render-progress', onRenderProgress);
		osmand.on('map', function (state) {
			console.log('tp: map event ' + state.lat + ',' + state.lon + ' z' + state.zoom);
			mapCenter = { lat: state.lat, lon: state.lon, zoom: state.zoom,
				width: state.width, height: state.height };
			applyUiOrientation();
			updateReadout(); updateOverlay();
		});
	}

	loadSettings().then(function () {
		initUi();
		initBridge();
	});
})();
