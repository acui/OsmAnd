'use strict';
/**
 * TopoPrint 3D — printable coloured 3D model generator as a web extension.
 * Settings -> live printer-bed frame preview (setOverlay) -> renderMap
 * (georeferenced basemap) -> Save 3MF / Save STL. All terrain/building mesh,
 * original-colour sampling and STL/3MF writing code lives in model3d.js; the
 * app runtime only supplies generic sampling/vector/file APIs.
 */
(function () {
	var Model3D = window.TopoPrintModel3D;
	var osmand = window.osmand || null;
	var $ = function (id) { return document.getElementById(id); };

	// ------------------------------------------------------------- settings
	var SETTINGS_KEY = 'settings';
	var BED_PRESETS = {
		'120x120': { w: 120, h: 120 },
		'180x180': { w: 180, h: 180 },
		'220x220': { w: 220, h: 220 },
		'240x240': { w: 240, h: 240 },
		'256x256': { w: 256, h: 256 },
		'300x300': { w: 300, h: 300 },
		'350x350': { w: 350, h: 350 },
		'400x400': { w: 400, h: 400 },
		'CUSTOM': { w: 0, h: 0 }
	};
	var SUPPORTED_SCALES = [5000, 10000, 24000, 25000, 50000, 63360, 100000];
	var SUPPORTED_DPI = [150, 300];
	var OVERSCAN = 1.02;
	var settings = {
		bedPreset: '240x240',
		customWidthMm: 240,
		customHeightMm: 240,
		scaleDenominator: 25000,
		dpi: 150,
		label: 'model',
		modelBuildings: true,
		modelExaggeration: 1,
		modelResolutionMm: 0.5,
		modelBaseThicknessMm: 2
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

	function bedDimensions() {
		var preset = BED_PRESETS[settings.bedPreset];
		if (preset && settings.bedPreset !== 'CUSTOM') {
			return { w: preset.w, h: preset.h };
		}
		var w = parseFloat(settings.customWidthMm);
		var h = parseFloat(settings.customHeightMm);
		if (!isFinite(w) || w <= 0) w = 240;
		if (!isFinite(h) || h <= 0) h = 240;
		return { w: Math.min(600, Math.max(30, w)), h: Math.min(600, Math.max(30, h)) };
	}

	function formatNumber(v) {
		return String(Math.round(v * 100) / 100);
	}

	function formatBed(w, h) {
		return formatNumber(w) + '×' + formatNumber(h) + ' mm';
	}

	// ------------------------------------------------------------ map state
	var mapCenter = null;
	var lastGeomKey = '';

	var collapsed = false;
	var uiOrientation = 'portrait';
	var PANEL = {
		portrait: { collapsed: 0.12, expanded: 0.62 },
		landscape: { collapsed: 0.14, expanded: 0.34 }
	};

	function updateSummary() {
		var el = $('panel-summary');
		if (!el) return;
		el.classList.remove('hidden');
		var dims = bedDimensions();
		var extent = dims.w * settings.scaleDenominator / 1000;
		el.textContent = formatBed(dims.w, dims.h)
			+ ' · 1:' + String(settings.scaleDenominator).replace(/(\d)(?=(\d{3})+$)/g, '$1 ')
			+ ' · ' + formatNumber(extent / 1000) + ' km';
	}

	function updateReadout() {
		var el = $('coord-readout');
		if (!mapCenter) { el.textContent = '—'; return; }
		var dims = bedDimensions();
		var groundW = dims.w * settings.scaleDenominator / 1000;
		var groundH = dims.h * settings.scaleDenominator / 1000;
		el.textContent = mapCenter.lat.toFixed(5) + ', ' + mapCenter.lon.toFixed(5)
			+ '  ·  ' + formatNumber(groundW / 1000) + '×' + formatNumber(groundH / 1000) + ' km';
	}

	function applyPanelFraction() {
		if (!osmand || !osmand.setPanel) return;
		var mode = uiOrientation || 'portrait';
		var fraction = collapsed ? PANEL[mode].collapsed : PANEL[mode].expanded;
		osmand.setPanel({ height: fraction }).catch(function () {});
	}

	function relocateQuickControls() {
		var bar = $('quick-bar');
		var row1 = $('quick-row1');
		var generate = $('btn-generate');
		var summary = $('panel-summary');
		if (collapsed) {
			row1.appendChild(summary);
			row1.appendChild(generate);
			bar.classList.remove('hidden');
		} else {
			bar.classList.add('hidden');
			document.querySelector('.panel-header').appendChild(summary);
			$('generate-home').appendChild(generate);
		}
	}

	function setCollapsed(on) {
		collapsed = on;
		document.body.classList.toggle('collapsed', on);
		var btn = $('btn-collapse');
		if (btn) btn.textContent = on ? 'Settings' : 'Preview';
		relocateQuickControls();
		applyPanelFraction();
		if (on) updateOverlay();
	}

	function applyUiOrientation() {
		if (!mapCenter) return;
		var mode = mapCenter.width > mapCenter.height ? 'landscape' : 'portrait';
		if (mode === uiOrientation) return;
		uiOrientation = mode;
		document.body.classList.toggle('landscape', mode === 'landscape');
		applyPanelFraction();
	}

	// -------------------------------------------------------------- geometry
	/** Equirectangular box around a point; small print areas stay accurate. */
	function latLonBox(lat, lon, widthMeters, heightMeters) {
		var metersPerDegreeLat = 111320.0;
		var metersPerDegreeLon = metersPerDegreeLat * Math.cos(lat * Math.PI / 180.0);
		var dLat = heightMeters / 2 / metersPerDegreeLat;
		var dLon = widthMeters / 2 / Math.max(1.0, metersPerDegreeLon);
		return {
			north: lat + dLat,
			south: lat - dLat,
			west: lon - dLon,
			east: lon + dLon
		};
	}

	function haversine(lat1, lon1, lat2, lon2) {
		var R = 6371008.8;
		var p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
		var dp = (lat2 - lat1) * Math.PI / 180;
		var dl = (lon2 - lon1) * Math.PI / 180;
		var a = Math.sin(dp / 2) * Math.sin(dp / 2)
			+ Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
		return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
	}

	function rasterPlacement(corners, scaleDenominator, bedW, bedH) {
		var widthMeters = (haversine(corners[0].lat, corners[0].lon, corners[1].lat, corners[1].lon)
			+ haversine(corners[3].lat, corners[3].lon, corners[2].lat, corners[2].lon)) / 2;
		var heightMeters = (haversine(corners[0].lat, corners[0].lon, corners[3].lat, corners[3].lon)
			+ haversine(corners[1].lat, corners[1].lon, corners[2].lat, corners[2].lon)) / 2;
		var widthMm = widthMeters * 1000 / scaleDenominator;
		var heightMm = heightMeters * 1000 / scaleDenominator;
		return {
			x: (bedW - widthMm) / 2,
			y: (bedH - heightMm) / 2,
			widthMm: widthMm,
			heightMm: heightMm
		};
	}

	/** Live preview: the printer-bed model frame on the map. */
	function updateOverlay() {
		updateSummary();
		if (!osmand || !mapCenter) return;
		var dims = bedDimensions();
		var groundW = dims.w * settings.scaleDenominator / 1000;
		var groundH = dims.h * settings.scaleDenominator / 1000;
		var geomKey = [settings.bedPreset,
			Math.round(dims.w * 100), Math.round(dims.h * 100),
			settings.scaleDenominator].join('|');
		if (geomKey === lastGeomKey) return;
		lastGeomKey = geomKey;
		var box = latLonBox(mapCenter.lat, mapCenter.lon, groundW, groundH);
		var origin = { lat: mapCenter.lat, lon: mapCenter.lon };
		var points = [
			[box.north - origin.lat, box.west - origin.lon],
			[box.north - origin.lat, box.east - origin.lon],
			[box.south - origin.lat, box.east - origin.lon],
			[box.south - origin.lat, box.west - origin.lon],
			[box.north - origin.lat, box.west - origin.lon]
		];
		osmand.setOverlay({
			shapes: [{
				type: 'polygon',
				points: points,
				stroke: '#000000',
				fill: '#3332CD32',
				width: 2,
				origin: origin
			}]
		}).catch(function () {});
	}

	// -------------------------------------------------------------- screens
	function showScreen(name) {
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

	// -------------------------------------------------------------- render
	var sheet = null;
	var generating = false;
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

	function onRenderProgress(d) {
		if (!generating || !d) return;
		if (d.text) {
			renderBase = stageFraction(d.text);
			setProgress(d.text, renderBase);
		} else if (d.reset) {
			renderBase = Math.max(renderBase, 0.35);
		} else if (d.done != null && d.total > 0) {
			var text = (d.activity ? d.activity + ' · ' : '') + ' tiles ' + d.done + '/' + d.total;
			var f = renderBase + (0.9 - renderBase) * (d.done / d.total);
			setProgress(text, Math.min(0.9, Math.max(renderBase, f)));
		}
	}

	function generate() {
		if (generating) return;
		if (!osmand || !osmand.renderMap) {
			showError('No OsmAnd bridge available.');
			return;
		}
		if (!mapCenter) {
			showError('Map position unavailable.');
			return;
		}
		sheet = null;
		generating = true;
		showError('');
		var btn = $('btn-generate');
		btn.disabled = true;
		btn.classList.add('busy');
		btn.textContent = 'Generating…';
		setProgress('Rendering the basemap…', 0.1);

		var dims = bedDimensions();
		var bedW = dims.w, bedH = dims.h;
		var scale = settings.scaleDenominator;
		var frameW = bedW * scale / 1000;
		var frameH = bedH * scale / 1000;
		var box = latLonBox(mapCenter.lat, mapCenter.lon, frameW * OVERSCAN, frameH * OVERSCAN);
		var dpi = Math.max(1, settings.dpi || 150);
		var groundMetersPerPixel = 25.4 * scale / (1000.0 * dpi);
		var widthPx = Math.max(64, Math.ceil(frameW * OVERSCAN / groundMetersPerPixel));
		var heightPx = Math.max(64, Math.ceil(frameH * OVERSCAN / groundMetersPerPixel));
		var request = {
			north: box.north, south: box.south, west: box.west, east: box.east,
			width: widthPx, height: heightPx,
			renderDpi: dpi,
			frameWidth: frameW, frameHeight: frameH,
			spherical: true,
			symbolsScale: 1,
			terrain: {}
		};
		osmand.renderMap(request).then(function (renderResult) {
			composeResult({ bedW: bedW, bedH: bedH, scale: scale, request: request }, renderResult);
			setProgress('');
			finishGenerate(btn);
			showScreen('result');
		}).catch(function (error) {
			setProgress('');
			finishGenerate(btn);
			showError('Render failed: ' + (error && error.message ? error.message : error));
		});
	}

	function finishGenerate(btn) {
		generating = false;
		btn.disabled = false;
		btn.classList.remove('busy');
		btn.textContent = 'Generate 3D model';
	}

	function safeFileLabel(label, fallback) {
		var value = String(label == null ? '' : label).trim()
			.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, '_')
			.replace(/\s+/g, ' ')
			.replace(/\s*_\s*/g, '_')
			.replace(/_+/g, '_')
			.replace(/^[._ ]+|[._ ]+$/g, '');
		return value || fallback || 'model';
	}



	function composeResult(info, renderResult) {
		var corners = renderResult.corners;
		var placement = rasterPlacement(corners, info.scale, info.bedW, info.bedH);
		var safeLabel = safeFileLabel(settings.label, 'model');
		sheet = {
			renderUrl: renderResult.url,
			renderCorners: corners,
			placement: placement,
			bedWidthMm: info.bedW,
			bedHeightMm: info.bedH,
			scaleDenominator: info.scale,
			renderMs: renderResult.ms,
			renderWidthPx: renderResult.width,
			renderHeightPx: renderResult.height,
			fileName: safeLabel + '_' + Math.round(info.bedW) + 'x' + Math.round(info.bedH)
				+ '_' + Math.round(info.scale / 1000) + 'K'
		};
		$('result-title').textContent = sheet.fileName;
		$('result-meta').textContent = formatBed(info.bedW, info.bedH)
			+ ' · 1:' + info.scale + ' · ' + renderResult.width + '×' + renderResult.height + ' px'
			+ ' · rendered in ' + ((renderResult.ms || 0) / 1000).toFixed(1) + ' s';
		$('model-preview').src = renderResult.url;
		var modelMeta = $('model-meta');
		modelMeta.textContent = '';
		modelMeta.classList.add('hidden');
		setModelBusy(false);
	}

	// ------------------------------------------------------------ 3D model
	var MODEL_BUILDING_ATTRS = [
		'building', 'building:part', 'height', 'building:levels',
		'roof:shape', 'roof:height', 'roof:levels',
		'roof:angle', 'roof:direction', 'roof:orientation', 'man_made'
	];
	var modelBusy = false;

	function setModelBusy(busy) {
		modelBusy = busy;
		var ids = ['btn-save-3mf', 'btn-save-stl', 'btn-share-stl'];
		for (var i = 0; i < ids.length; i++) {
			var el = $(ids[i]);
			if (el) el.disabled = busy;
		}
	}

	function modelStaleError() {
		var error = new Error('The model changed; the operation was cancelled.');
		error.stale = true;
		return error;
	}

	function ensureModelCurrent(target) {
		if (target !== sheet) throw modelStaleError();
	}

	function yieldToUi() {
		return new Promise(function (resolve) { setTimeout(resolve, 0); });
	}

	function setModelMeta(text, visible) {
		var el = $('model-meta');
		if (!el) return;
		el.textContent = text || '';
		el.classList.toggle('hidden', !visible || !text);
	}

	function modelMetaText(result) {
		if (!result) return '';
		var parts = [];
		if (result.widthMm && result.heightMm) {
			parts.push(formatBed(result.widthMm, result.heightMm));
		}
		if (result.triangles != null) parts.push(result.triangles.toLocaleString('en-US') + ' triangles');
		if (result.buildings) parts.push(result.buildings + ' buildings');
		if (result.hasElevation === false) parts.push('no elevation data');
		return '3D: ' + parts.join(' · ');
	}

	function loadBasemapSampler(url, maxSide) {
		return new Promise(function (resolve, reject) {
			var img = new Image();
			img.onload = function () {
				try {
					var nw = img.naturalWidth || img.width;
					var nh = img.naturalHeight || img.height;
					if (!nw || !nh) throw new Error('cannot decode basemap');
					var scale = Math.min(1, maxSide / Math.max(nw, nh));
					var w = Math.max(1, Math.round(nw * scale));
					var h = Math.max(1, Math.round(nh * scale));
					var canvas = document.createElement('canvas');
					canvas.width = w;
					canvas.height = h;
					var ctx = canvas.getContext('2d');
					ctx.drawImage(img, 0, 0, w, h);
					var data = ctx.getImageData(0, 0, w, h).data;
					resolve({
						width: w, height: h,
						sampleUv: function (uIn, vIn) {
							var u = Math.min(1, Math.max(0, uIn));
							var v = Math.min(1, Math.max(0, vIn));
							var fx = u * w - 0.5, fy = v * h - 0.5;
							var x0 = Math.min(w - 1, Math.max(0, Math.floor(fx)));
							var y0 = Math.min(h - 1, Math.max(0, Math.floor(fy)));
							var x1 = Math.min(w - 1, x0 + 1);
							var y1 = Math.min(h - 1, y0 + 1);
							var tx = Math.min(1, Math.max(0, fx - Math.floor(fx)));
							var ty = Math.min(1, Math.max(0, fy - Math.floor(fy)));
							function mix(off) {
								var p00 = data[(y0 * w + x0) * 4 + off];
								var p10 = data[(y0 * w + x1) * 4 + off];
								var p01 = data[(y1 * w + x0) * 4 + off];
								var p11 = data[(y1 * w + x1) * 4 + off];
								var top = p00 + (p10 - p00) * tx;
								var bottom = p01 + (p11 - p01) * tx;
								return Math.round(top + (bottom - top) * ty);
							}
							return (mix(0) << 16) | (mix(1) << 8) | mix(2);
						}
					});
				} catch (e) { reject(e); }
			};
			img.onerror = function () { reject(new Error('cannot load basemap')); };
			img.src = url;
		});
	}

	async function writeModelFile(name, iterator, target) {
		var opened = await osmand.beginFile({ name: name });
		var fileId = opened && opened.id;
		if (!fileId) throw new Error('cannot open model file');
		var size = 0;
		try {
			var step = iterator.next();
			while (!step.done) {
				ensureModelCurrent(target);
				var bytes = step.value;
				if (bytes && bytes.length) {
					var res = await osmand.appendFile({
						id: fileId,
						base64: Model3D.bytesToBase64(bytes)
					});
					size = res && res.size != null ? res.size : size + bytes.length;
				}
				step = iterator.next();
			}
			ensureModelCurrent(target);
			var done = await osmand.finishFile({ id: fileId });
			return { path: done.path, size: done.size != null ? done.size : size };
		} catch (error) {
			try { await osmand.abortFile({ id: fileId }); } catch (e) { /* best effort */ }
			throw error;
		}
	}

	async function buildModel(target, format) {
		if (!osmand || !osmand.sampleHeights || !osmand.getMapPolygons ||
			!osmand.beginFile || !osmand.appendFile || !osmand.finishFile) {
			throw new Error('generic 3D APIs are not supported by this app version');
		}
		var widthMm = target.bedWidthMm;
		var heightMm = target.bedHeightMm;
		var placement = target.placement;
		var mapper = new Model3D.GeoMapper(target.renderCorners, placement, widthMm, heightMm);
		var grid = Model3D.chooseGrid(widthMm, heightMm, settings.modelResolutionMm || 0.5);

		setModelMeta('3D: Sampling elevation…', true);
		await yieldToUi();
		ensureModelCurrent(target);
		var latLons = Model3D.terrainLatLons(mapper, grid, widthMm, heightMm);
		var heightResult = await osmand.sampleHeights({
			coordsBase64: Model3D.bytesToBase64(Model3D.encodeFloat64Pairs(latLons))
		});
		ensureModelCurrent(target);
		var pointCount = grid.cols * grid.rows;
		var hasElevation = !!(heightResult && heightResult.available && heightResult.heightsBase64);
		var heights = hasElevation
			? Model3D.decodeFloat32Base64(heightResult.heightsBase64, pointCount)
			: new Float32Array(pointCount);
		var minElevation = Infinity, maxElevation = -Infinity;
		for (var hi = 0; hi < heights.length; hi++) {
			if (isFinite(heights[hi])) {
				minElevation = Math.min(minElevation, heights[hi]);
				maxElevation = Math.max(maxElevation, heights[hi]);
			}
		}
		if (!hasElevation || !isFinite(minElevation)) {
			hasElevation = false;
			minElevation = 0;
			maxElevation = 0;
			heights.fill(0);
		}

		var polygons = { points: new Float64Array(0), offsets: new Int32Array([0]), attributes: [] };
		if (settings.modelBuildings) {
			setModelMeta('3D: Loading 3D buildings…', true);
			await yieldToUi();
			ensureModelCurrent(target);
			var bounds = Model3D.frameBounds(mapper);
			var padLat = Math.max((bounds.north - bounds.south) * 0.01, 0.0005);
			var padLon = Math.max((bounds.east - bounds.west) * 0.01, 0.0005);
			var polygonResult = await osmand.getMapPolygons({
				north: bounds.north + padLat,
				south: bounds.south - padLat,
				west: bounds.west - padLon,
				east: bounds.east + padLon,
				matchTags: ['building', 'building:part'],
				attributeTags: MODEL_BUILDING_ATTRS,
				zoom: 16
			});
			ensureModelCurrent(target);
			polygons = Model3D.decodePolygons(polygonResult);
		}

		setModelMeta('3D: Sampling basemap colors…', true);
		await yieldToUi();
		ensureModelCurrent(target);
		var sampler = await loadBasemapSampler(target.renderUrl,
			Math.min(2048, Math.max(grid.cols, grid.rows) * 2));
		ensureModelCurrent(target);
		function sampleFrame(uFrame, vFrame) {
			var paperX = uFrame * widthMm;
			var paperY = vFrame * heightMm;
			var uRaster = (paperX - placement.x) / placement.widthMm;
			var vRaster = (paperY - placement.y) / placement.heightMm;
			return sampler.sampleUv(uRaster, vRaster);
		}
		var colorizer = new Model3D.Colorizer(grid.cols, grid.rows, widthMm, heightMm);
		colorizer.prepare(sampleFrame);
		ensureModelCurrent(target);
		await yieldToUi();

		var exaggeration = settings.modelExaggeration > 0 ? settings.modelExaggeration : 1;
		var mmPerMeter = 1000 / target.scaleDenominator * exaggeration;
		var terrain = new Model3D.Mesh(Math.ceil(grid.cols * grid.rows * 1.1));
		var surface = new Model3D.TerrainSurface(grid.cols, grid.rows, widthMm, heightMm);
		Model3D.buildTerrain(terrain, surface, widthMm, heightMm,
			settings.modelBaseThicknessMm || 2, mmPerMeter, minElevation, heights, colorizer, sampleFrame);

		setModelMeta('3D: Building meshes…', true);
		await yieldToUi();
		ensureModelCurrent(target);
		var buildingMesh = null;
		var buildingCount = 0;
		if (settings.modelBuildings && polygons.attributes.length > 0) {
			buildingMesh = new Model3D.Mesh(2048);
			buildingCount = Model3D.buildBuildings(buildingMesh, polygons, mapper, surface, {
				mapWidthMm: widthMm,
				mapHeightMm: heightMm,
				scaleDenominator: target.scaleDenominator,
				verticalExaggeration: exaggeration
			}, colorizer, sampleFrame);
		}

		ensureModelCurrent(target);
		var result = {
			widthMm: widthMm,
			heightMm: heightMm,
			triangles: terrain.tCount + (buildingMesh ? buildingMesh.tCount : 0),
			terrainTriangles: terrain.tCount,
			buildingTriangles: buildingMesh ? buildingMesh.tCount : 0,
			buildings: buildingCount,
			effectiveSpacingMm: grid.spacingMm,
			hasElevation: hasElevation,
			minElevationM: minElevation,
			maxElevationM: maxElevation,
			maxHeightMm: surface.maxZ
		};
		if (format === 'stl') {
			setModelMeta('3D: Writing STL…', true);
			await yieldToUi();
			ensureModelCurrent(target);
			var meshes = buildingMesh ? [terrain, buildingMesh] : [terrain];
			var stl = await writeModelFile('model_cache.stl',
				Model3D.writeStlChunks(meshes, 256 * 1024), target);
			result.stlPath = stl.path;
		} else {
			setModelMeta('3D: Writing 3MF…', true);
			await yieldToUi();
			ensureModelCurrent(target);
			var model = await writeModelFile('model_cache.3mf',
				Model3D.write3mfChunks(target.fileName, terrain, buildingMesh), target);
			result.modelPath = model.path;
		}
		return result;
	}

	function ensureModel(target, format) {
		var pathKey = format === 'stl' ? 'stlPath' : 'modelPath';
		if (target.model && target.model[pathKey]) {
			return Promise.resolve(target.model);
		}
		target.modelPromises = target.modelPromises || {};
		if (target.modelPromises[format]) return target.modelPromises[format];
		setModelMeta('3D: Building model…', true);
		var promise = buildModel(target, format).then(function (result) {
			ensureModelCurrent(target);
			target.model = Object.assign({}, target.model || {}, result);
			delete target.modelPromises[format];
			setModelMeta(modelMetaText(target.model), true);
			return target.model;
		}, function (error) {
			delete target.modelPromises[format];
			throw error;
		});
		target.modelPromises[format] = promise;
		return promise;
	}

	function saveModel(format) {
		if (!sheet || !osmand || modelBusy) return;
		var target = sheet;
		var ext = format === 'stl' ? 'stl' : '3mf';
		setModelBusy(true);
		ensureModel(target, ext).then(function (result) {
			if (target !== sheet) return undefined;
			var path = ext === 'stl' ? result.stlPath : result.modelPath;
			if (!path) throw new Error('model file path missing');
			return osmand.saveFile({ name: target.fileName + '.' + ext, fromPath: path });
		}).then(function (saved) {
			if (target !== sheet) return;
			if (!saved || saved.cancelled) return;
			if (osmand.toast) osmand.toast('Saved ' + (saved.path || saved.uri));
		}).then(function () {
			setModelBusy(false);
		}, function (error) {
			setModelBusy(false);
			if (target !== sheet) return;
			if (error && error.stale) return;
			var message = error && error.message ? error.message : error;
			setModelMeta('3D: ' + message, true);
			if (osmand.toast) osmand.toast('3D model failed: ' + message);
		});
	}

	function shareStl() {
		if (!sheet || !osmand || !osmand.share || modelBusy) return;
		var target = sheet;
		setModelBusy(true);
		ensureModel(target, 'stl').then(function (result) {
			if (target !== sheet) return undefined;
			return osmand.share({ path: result.stlPath, mime: 'model/stl' });
		}).then(function () {
			setModelBusy(false);
		}, function (error) {
			setModelBusy(false);
			if (target !== sheet) return;
			if (error && error.stale) return;
			var message = error && error.message ? error.message : error;
			setModelMeta('3D: ' + message, true);
			if (osmand.toast) osmand.toast('Share failed: ' + message);
		});
	}

	// ----------------------------------------------------------- settings UI
	var SETTING_OPTIONS = {
		bedPreset: function () {
			var out = [];
			var keys = Object.keys(BED_PRESETS);
			for (var i = 0; i < keys.length; i++) {
				var key = keys[i];
				var p = BED_PRESETS[key];
				out.push({
					value: key,
					label: key === 'CUSTOM' ? 'Custom size…' : (p.w + ' × ' + p.h + ' mm')
				});
			}
			return out;
		},
		scaleDenominator: function () {
			return SUPPORTED_SCALES.map(function (scale) {
				return { value: String(scale), label: '1:' + scale.toLocaleString('en-US') };
			});
		},
		dpi: function () {
			return SUPPORTED_DPI.map(function (dpi) {
				return { value: String(dpi), label: dpi + ' dpi' };
			});
		},
		modelExaggeration: function () {
			return [
				{ value: '0.5', label: '0.5×' },
				{ value: '1', label: '1× (true scale)' },
				{ value: '1.5', label: '1.5×' },
				{ value: '2', label: '2×' },
				{ value: '3', label: '3×' },
				{ value: '5', label: '5×' }
			];
		},
		modelResolutionMm: function () {
			return [
				{ value: '0.3', label: '0.3 mm (fine)' },
				{ value: '0.5', label: '0.5 mm (standard)' },
				{ value: '1', label: '1 mm (coarse)' }
			];
		},
		modelBaseThicknessMm: function () {
			return [
				{ value: '1', label: '1 mm' },
				{ value: '2', label: '2 mm' },
				{ value: '3', label: '3 mm' }
			];
		},
	};

	function optionLabel(key, value) {
		var options = SETTING_OPTIONS[key]();
		for (var i = 0; i < options.length; i++) {
			if (options[i].value === String(value)) return options[i].label;
		}
		return String(value);
	}

	function refreshSettingValues() {
		var dims = bedDimensions();
		$('val-bed').textContent = settings.bedPreset === 'CUSTOM'
			? 'Custom ' + formatBed(dims.w, dims.h) : formatBed(dims.w, dims.h);
		$('val-scale').textContent = '1:' + settings.scaleDenominator.toLocaleString('en-US');
		$('val-dpi').textContent = settings.dpi + ' dpi';
		$('val-model-buildings').textContent = settings.modelBuildings ? 'Buildings On' : 'Buildings Off';
		$('val-model-exaggeration').textContent = 'Height ' + settings.modelExaggeration + '×';
		$('val-model-resolution').textContent = 'Mesh ' + settings.modelResolutionMm + ' mm';
		$('val-model-base').textContent = 'Base ' + settings.modelBaseThicknessMm + ' mm';
		$('custom-bed').classList.toggle('hidden', settings.bedPreset !== 'CUSTOM');
		updateSummary();
	}

	function bindSettingRow(rowId, key, title, parse, after) {
		$(rowId).addEventListener('click', function () {
			openOptionDialog(title, SETTING_OPTIONS[key](), String(settings[key]), function (value) {
				settings[key] = parse ? parse(value) : value;
				persistSettings();
				refreshSettingValues();
				if (after) after();
			});
		});
	}

	function closeOptionDialog() {
		$('option-dialog').classList.add('hidden');
	}

	function openOptionDialog(title, options, current, onPick) {
		var container = $('dialog-options');
		container.innerHTML = '';
		for (var i = 0; i < options.length; i++) {
			(function (option) {
				var row = document.createElement('button');
				row.className = 'option' + (option.value === String(current) ? ' selected' : '');
				row.textContent = option.label;
				row.addEventListener('click', function () {
					closeOptionDialog();
					onPick(option.value);
				});
				container.appendChild(row);
			})(options[i]);
		}
		$('dialog-title').textContent = title;
		$('option-dialog').classList.remove('hidden');
	}

	function applyTheme(theme) {
		if (!theme) return;
		var style = document.documentElement.style;
		style.setProperty('--primary', theme.accent);
		style.setProperty('--primary-dark', theme.accentSecondary);
		style.setProperty('--bg', theme.background);
		style.setProperty('--surface', theme.surface);
		style.setProperty('--text', theme.text);
		style.setProperty('--text-secondary', theme.textSecondary);
		style.setProperty('--divider', theme.divider);
		document.body.classList.toggle('night', !!theme.night);
	}

	function initUi() {
		$('btn-close').addEventListener('click', function () {
			if (osmand && osmand.close) osmand.close().catch(function () {});
		});
		$('btn-collapse').addEventListener('click', function () {
			setCollapsed(!collapsed);
		});
		bindSettingRow('cell-bed', 'bedPreset', 'Printer bed size', null, updateOverlay);
		bindSettingRow('cell-scale', 'scaleDenominator', 'Map scale', parseInt, updateOverlay);
		bindSettingRow('cell-dpi', 'dpi', 'Basemap resolution', parseInt);
		bindSettingRow('cell-model-exaggeration', 'modelExaggeration', 'Terrain height', parseFloat);
		bindSettingRow('cell-model-resolution', 'modelResolutionMm', '3D mesh resolution', parseFloat);
		bindSettingRow('cell-model-base', 'modelBaseThicknessMm', '3D base thickness', parseFloat);
		$('cell-model-buildings').addEventListener('click', function () {
			settings.modelBuildings = !settings.modelBuildings;
			persistSettings();
			refreshSettingValues();
		});

		$('custom-w').value = settings.customWidthMm;
		$('custom-h').value = settings.customHeightMm;
		$('custom-w').addEventListener('change', function () {
			settings.customWidthMm = parseFloat($('custom-w').value) || 240;
			persistSettings();
			refreshSettingValues();
			updateOverlay();
		});
		$('custom-h').addEventListener('change', function () {
			settings.customHeightMm = parseFloat($('custom-h').value) || 240;
			persistSettings();
			refreshSettingValues();
			updateOverlay();
		});
		$('in-label').value = settings.label;
		$('in-label').addEventListener('focus', function () { this.select(); });
		$('in-label').addEventListener('change', function () {
			settings.label = $('in-label').value.trim() || 'model';
			persistSettings();
			updateSummary();
		});
		$('option-dialog').addEventListener('click', function (event) {
			if (event.target === this) closeOptionDialog();
		});

		refreshSettingValues();
		$('btn-generate').addEventListener('click', generate);
		$('btn-back').addEventListener('click', function () { showScreen('settings'); });
		$('btn-save-3mf').addEventListener('click', function () { saveModel('3mf'); });
		$('btn-save-stl').addEventListener('click', function () { saveModel('stl'); });
		$('btn-share-stl').addEventListener('click', shareStl);
	}

	function initBridge() {
		if (!osmand) {
			$('bridge-warning').classList.remove('hidden');
			mapCenter = { lat: 39.9895, lon: 116.1189, zoom: 13, width: 1000, height: 800 };
			updateReadout();
			updateOverlay();
			return;
		}
		osmand.getTheme().then(applyTheme).catch(function () {});
		osmand.getMap().then(function (state) {
			mapCenter = { lat: state.lat, lon: state.lon, zoom: state.zoom,
				width: state.width, height: state.height };
			applyUiOrientation();
			updateReadout();
			updateOverlay();
		}).catch(function () {});
		osmand.on('render-progress', onRenderProgress);
		osmand.on('map', function (state) {
			mapCenter = { lat: state.lat, lon: state.lon, zoom: state.zoom,
				width: state.width, height: state.height };
			applyUiOrientation();
			updateReadout();
		});
	}

	loadSettings().then(function () {
		initUi();
		initBridge();
	});
})();
