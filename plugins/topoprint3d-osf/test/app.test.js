'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Model3D = require('../extensions/topoprint3d/model3d.js');

const APP_SOURCE = fs.readFileSync(
	path.join(__dirname, '../extensions/topoprint3d/app.js'), 'utf8');

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function flush() {
	return new Promise(resolve => setImmediate(resolve));
}

async function flushMany(count) {
	for (let i = 0; i < (count || 40); i++) await flush();
}

function fakeElement() {
	const classes = new Set();
	return {
		style: { setProperty() {} },
		classList: {
			add(name) { classes.add(name); },
			remove(name) { classes.delete(name); },
			toggle(name, force) {
				if (force === undefined) force = !classes.has(name);
				if (force) classes.add(name); else classes.delete(name);
				return force;
			},
			contains(name) { return classes.has(name); }
		},
		listeners: {},
		addEventListener(type, listener) {
			(this.listeners[type] = this.listeners[type] || []).push(listener);
		},
		children: [],
		appendChild(child) { this.children.push(child); },
		insertBefore(child) { this.children.unshift(child); },
		querySelector() { return fakeElement(); },
		click() {
			(this.listeners.click || []).forEach(listener => listener.call(this, { target: this }));
		},
		textContent: '',
		value: '',
		checked: false,
		disabled: false,
		_html: '',
		get innerHTML() { return this._html; },
		set innerHTML(v) { this._html = v; if (v === '') this.children = []; },
		scrollWidth: 0,
		offsetHeight: 0
	};
}

function launchApp(options) {
	options = options || {};
	const elements = new Map();
	const document = {
		documentElement: { style: { setProperty() {} } },
		body: fakeElement(),
		getElementById(id) {
			if (!elements.has(id)) elements.set(id, fakeElement());
			return elements.get(id);
		},
		querySelector() { return fakeElement(); },
		createElement(tag) {
			if (tag === 'canvas') {
				return {
					width: 0, height: 0,
					toDataURL(type) {
						return 'data:' + (type || 'image/png') + ';base64,'
							+ Buffer.from('FAKE_GLB_TEXTURE').toString('base64');
					},
					getContext() {
						return {
							drawImage() {},
							getImageData(x, y, w, h) {
								const data = new Uint8ClampedArray(w * h * 4);
								if (options.imageData) {
									data.set(options.imageData);
								} else {
									for (let i = 0; i < data.length; i += 4) {
										data[i] = 46; data[i + 1] = 125; data[i + 2] = 50; data[i + 3] = 255;
									}
								}
								return { data };
							}
						};
					}
				};
			}
			return fakeElement();
		}
	};
	function FakeImage() {
		this.naturalWidth = options.imageWidth || 40;
		this.naturalHeight = options.imageHeight || 40;
		this.width = this.naturalWidth;
		this.height = this.naturalHeight;
		const self = this;
		Object.defineProperty(this, 'src', {
			set(value) {
				self._src = value;
				Promise.resolve().then(() => { if (self.onload) self.onload(); });
			}
		});
	}
	const renders = [];
	const overlays = [];
	const panels = [];
	const modelCalls = {
		sampleHeights: [], heightRequests: [], getMapPolygons: [],
		files: [], finished: [], aborted: []
	};
	const saves = [];
	const shares = [];
	const closeCalls = [];
	const listeners = {};
	const openFiles = new Map();
	let fileSeq = 0;
	const osmand = {
		storage: {
			get: () => Promise.resolve(options.storedSettings || null),
			set: () => Promise.resolve(true)
		},
		getTheme: () => Promise.resolve(null),
		getMap: () => Promise.resolve({
			lat: 39.9895, lon: 116.1189, zoom: 13, width: 1000, height: 800
		}),
		setOverlay: args => { overlays.push(args); return Promise.resolve(true); },
		setPanel: args => { panels.push(args); return Promise.resolve(true); },
		renderMap: args => {
			const request = deferred();
			renders.push({ args, request, resolve: request.resolve, reject: request.reject });
			return request.promise;
		},
		sampleHeights: args => {
			modelCalls.sampleHeights.push(args);
			const count = Model3D.base64ToBytes(args.coordsBase64).length / 16;
			const result = () => {
				if (options.noElevation) return Promise.resolve({ available: false, count });
				const heights = new Float32Array(count);
				for (let i = 0; i < count; i++) heights[i] = 50 + (i % 13);
				return Promise.resolve({
					available: true, count,
					heightsBase64: Model3D.bytesToBase64(new Uint8Array(heights.buffer))
				});
			};
			if (options.deferHeightSample) {
				const d = deferred();
				modelCalls.heightRequests.push({ count, resolve: () => d.resolve(result()) });
				return d.promise;
			}
			return result();
		},
		getMapPolygons: args => {
			modelCalls.getMapPolygons.push(args);
			if (options.polygons) return Promise.resolve(options.polygons);
			return Promise.resolve({
				count: 0, pointsBase64: '', ringOffsetsBase64: '', attributes: []
			});
		},
		beginFile: args => {
			const id = 'f' + (++fileSeq);
			modelCalls.files.push({ id, name: args.name });
			openFiles.set(id, { name: args.name, chunks: [], size: 0 });
			return Promise.resolve({ id });
		},
		appendFile: args => {
			const f = openFiles.get(args.id);
			if (!f) return Promise.reject(new Error('unknown file'));
			const bytes = Model3D.base64ToBytes(args.base64);
			f.chunks.push(Buffer.from(bytes));
			f.size += bytes.length;
			return Promise.resolve({ size: f.size });
		},
		finishFile: args => {
			const f = openFiles.get(args.id);
			if (!f) return Promise.reject(new Error('unknown file'));
			if (options.failFinish) return Promise.reject(new Error('disk full'));
			openFiles.delete(args.id);
			const data = Buffer.concat(f.chunks);
			modelCalls.finished.push({ id: args.id, name: f.name, data });
			return Promise.resolve({ path: '/out/' + f.name, size: data.length });
		},
		abortFile: args => { modelCalls.aborted.push(args.id); openFiles.delete(args.id); return Promise.resolve(true); },
		viewImage: () => Promise.resolve(true),
		saveFile: args => {
			saves.push(args);
			return Promise.resolve({ cancelled: false, path: args.name });
		},
		share: args => { shares.push(args); return Promise.resolve(true); },
		close: () => { closeCalls.push(true); return Promise.resolve(true); },
		toast: () => {},
		on: (event, listener) => { listeners[event] = listener; }
	};
	const sandbox = {
		console: { log() {}, error() {} },
		document,
		Promise,
		setTimeout: (fn, ms) => { if (!ms) Promise.resolve().then(fn); return 1; },
		clearTimeout() {},
		scrollTo() {},
		Image: FakeImage
	};
	sandbox.window = sandbox;
	sandbox.TopoPrintModel3D = Model3D;
	sandbox.osmand = osmand;
	vm.runInNewContext(APP_SOURCE, sandbox, { filename: 'app.js' });
	return {
		elements, renders, overlays, panels, modelCalls, saves, shares, closeCalls,
		fire(id) { elements.get(id).click(); },
		selectOption(cellId, textPart) {
			elements.get(cellId).click();
			const options = elements.get('dialog-options').children || [];
			const option = options.find(o => o.textContent.indexOf(textPart) >= 0);
			assert.ok(option, `option "${textPart}" exists in ${cellId}`);
			option.listeners.click[0]();
		}
	};
}

function renderResult() {
	const box = {
		north: 40.017, south: 39.962, west: 116.092, east: 116.146
	};
	return {
		corners: [
			{ lat: box.north, lon: box.west },
			{ lat: box.north, lon: box.east },
			{ lat: box.south, lon: box.east },
			{ lat: box.south, lon: box.west }
		],
		url: '/__osmand/out/render_1.png',
		width: 1446,
		height: 1446,
		ms: 100
	};
}

test('settings preview and generation use common printer bed sizes', async () => {
	const app = launchApp();
	await flushMany(10);
	assert.equal(app.elements.get('val-bed').textContent, '240×240 mm');
	assert.ok(app.overlays.length >= 1, 'live model frame overlay sent');
	app.fire('btn-generate');
	await flush();
	await flush();
	assert.equal(app.renders.length, 1);
	const args = app.renders[0].args;
	assert.equal(args.frameWidth, 6000, '240 mm at 1:25,000 = 6,000 m');
	assert.equal(args.frameHeight, 6000);
	assert.equal(args.width, 1446);
	assert.equal(args.height, 1446);
	assert.equal(args.renderDpi, 150);
	assert.equal(args.spherical, true);

	app.renders[0].resolve(renderResult());
	await flushMany(10);
	assert.equal(app.elements.get('result-title').textContent, 'model_240x240_25K');
	assert.match(app.elements.get('result-meta').textContent, /240×240 mm/);
});

test('300x300 and custom printer beds drive the frame and render request', async () => {
	const app = launchApp();
	await flushMany(10);
	app.selectOption('cell-bed', '300 × 300');
	await flush();
	assert.equal(app.elements.get('val-bed').textContent, '300×300 mm');
	app.fire('btn-generate');
	await flush();
	await flush();
	assert.equal(app.renders[0].args.frameWidth, 7500);
	assert.equal(app.renders[0].args.width, 1808);
	app.renders[0].resolve(renderResult());
	await flushMany(10);

	app.fire('btn-back');
	app.selectOption('cell-bed', 'Custom');
	await flush();
	assert.equal(app.elements.get('custom-bed').classList.contains('hidden'), false);
	app.elements.get('custom-w').value = '250';
	app.elements.get('custom-w').listeners.change[0]();
	app.elements.get('custom-h').value = '200';
	app.elements.get('custom-h').listeners.change[0]();
	await flush();
	assert.equal(app.elements.get('val-bed').textContent, 'Custom 250×200 mm');
	app.fire('btn-generate');
	await flush();
	await flush();
	assert.equal(app.renders[1].args.frameWidth, 6250);
	assert.equal(app.renders[1].args.frameHeight, 5000);
});

test('preview button collapses the panel and shows the quick action', async () => {
	const app = launchApp();
	await flushMany(10);
	const before = app.panels.length;
	app.fire('btn-collapse');
	assert.equal(app.elements.get('btn-collapse').textContent, 'Settings');
	assert.equal(app.elements.get('quick-bar').classList.contains('hidden'), false);
	assert.ok(app.panels.length > before);
	assert.equal(app.panels[app.panels.length - 1].height, 0.14, 'landscape collapsed side fraction');
	app.fire('btn-collapse');
	assert.equal(app.elements.get('btn-collapse').textContent, 'Preview');
	assert.equal(app.elements.get('quick-bar').classList.contains('hidden'), true);
});

test('CJK title is preserved in the generated model filename', async () => {
	const app = launchApp();
	await flushMany(10);
	const label = app.elements.get('in-label');
	label.value = '富士山模型';
	label.listeners.change[0]();
	app.selectOption('cell-bed', '120 × 120');
	await flush();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flushMany(10);
	assert.equal(app.elements.get('result-title').textContent, '富士山模型_120x120_25K');
});

test('Save 3MF builds the model in JS from generic bridge data and saves it', async () => {
	const app = launchApp();
	await flushMany(10);
	app.selectOption('cell-bed', '120 × 120');
	await flush();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flushMany(10);

	app.fire('btn-save-3mf');
	await flushMany(80);
	assert.equal(app.modelCalls.sampleHeights.length, 1);
	assert.equal(app.modelCalls.getMapPolygons.length, 1);
	const q = app.modelCalls.getMapPolygons[0];
	assert.ok(q.north > q.south && q.east > q.west);
	assert.deepEqual(q.matchTags, ['building', 'building:part']);
	assert.equal(app.modelCalls.finished.length, 1, '3MF only on Save 3MF');
	const model = app.modelCalls.finished[0];
	assert.match(model.name, /\.3mf$/);
	assert.equal(model.data.readUInt32LE(0), 0x04034b50);
	assert.ok(model.data.includes(Buffer.from('3D/3dmodel.model')));

	await flushMany(20);
	assert.equal(app.saves.length, 1);
	assert.match(app.saves[0].name, /_120x120_25K\.3mf$/);
	assert.equal(app.saves[0].fromPath, '/out/model_cache.3mf');
	assert.match(app.elements.get('model-meta').textContent, /triangles/);

	app.fire('btn-save-stl');
	await flushMany(80);
	assert.equal(app.modelCalls.sampleHeights.length, 2, 'STL built on demand separately');
	assert.equal(app.modelCalls.finished.length, 2);
	const stl = app.modelCalls.finished.find(f => /\.stl$/.test(f.name));
	assert.ok(stl && stl.data.readUInt32LE(80) > 0);
	assert.equal(app.saves.length, 2);
	assert.match(app.saves[1].name, /\.stl$/);
	assert.equal(app.saves[1].fromPath, '/out/model_cache.stl');

	const beforeCount = app.modelCalls.finished.length;
	app.fire('btn-share-stl');
	await flushMany(20);
	assert.equal(app.modelCalls.finished.length, beforeCount, 'cached STL reused for share');
	assert.equal(app.shares.length, 1);
	assert.equal(app.shares[0].mime, 'model/stl');
});

function polygonFixture(pointsLatLon, attributes) {
	const bytes = Model3D.encodeFloat64Pairs(pointsLatLon);
	const offsets = new Int32Array([0, pointsLatLon.length / 2]);
	const offsetBytes = new Uint8Array(offsets.buffer);
	return {
		count: 1,
		pointsBase64: Model3D.bytesToBase64(bytes),
		ringOffsetsBase64: Model3D.bytesToBase64(offsetBytes),
		attributes: [attributes]
	};
}

test('Save 3MF includes decoded OSM building polygons as a buildings object', async () => {
	const lat = 39.9895, lon = 116.1189;
	const polygons = polygonFixture([
		lat - 0.0006, lon - 0.0006,
		lat - 0.0006, lon + 0.0006,
		lat + 0.0006, lon + 0.0006,
		lat + 0.0006, lon - 0.0006
	], { building: 'yes', height: '12', 'roof:shape': 'gabled' });
	const app = launchApp({ polygons });
	await flushMany(10);
	app.selectOption('cell-bed', '120 × 120');
	await flush();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flushMany(10);
	app.fire('btn-save-3mf');
	await flushMany(100);
	assert.equal(app.modelCalls.finished.length, 1);
	const model = app.modelCalls.finished[0].data;
	assert.ok(model.includes(Buffer.from('name="buildings"')));
	assert.ok(model.includes(Buffer.from('name="terrain"')));
	assert.match(app.elements.get('model-meta').textContent, /1 buildings/);
});


test('basemap colours are sampled as exact RGB pixels without interpolation', async () => {
	const size = 16;
	const pixels = new Uint8ClampedArray(size * size * 4);
	const sourceColors = new Set();
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const off = (y * size + x) * 4;
			pixels[off] = (x * 17 + 3) & 255;
			pixels[off + 1] = (y * 17 + 5) & 255;
			pixels[off + 2] = (x * 31 + y * 13) & 255;
			pixels[off + 3] = 255;
			sourceColors.add((pixels[off] << 16) | (pixels[off + 1] << 8) | pixels[off + 2]);
		}
	}
	const app = launchApp({ imageWidth: size, imageHeight: size, imageData: pixels });
	await flushMany(10);
	app.selectOption('cell-bed', '120 × 120');
	await flush();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flushMany(10);
	app.fire('btn-save-3mf');
	await flushMany(100);
	const model = app.modelCalls.finished[0].data;
	const xmlStart = model.indexOf(Buffer.from('<m:colorgroup'));
	const xmlEnd = model.indexOf(Buffer.from('</m:colorgroup>'), xmlStart);
	assert.ok(xmlStart >= 0 && xmlEnd > xmlStart);
	const xml = model.slice(xmlStart, xmlEnd).toString('utf8');
	const palette = [...xml.matchAll(/<m:color color="#([0-9A-F]{6})"\/>/g)]
		.map(m => parseInt(m[1], 16));
	const usedSource = palette.filter(c => sourceColors.has(c));
	assert.ok(usedSource.length > 1, 'multiple original source colours preserved');
	const allowed = new Set(sourceColors);
	allowed.add(Model3D.SIDE_GRAY);
	allowed.add(Model3D.BOTTOM_COLOR);
	for (const c of palette) {
		assert.ok(allowed.has(c), `unexpected interpolated colour #${c.toString(16)}`);
	}
});


test('settings are snapshot per sheet and busy controls stay disabled during a model op', async () => {
	const app = launchApp({ deferHeightSample: true });
	await flushMany(10);
	app.selectOption('cell-bed', '120 × 120');
	await flush();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flushMany(10);

	app.fire('btn-save-3mf');
	await flushMany(10);
	assert.equal(app.modelCalls.heightRequests.length, 1);
	assert.equal(app.elements.get('btn-generate').disabled, true, 'Generate guarded while busy');
	assert.equal(app.elements.get('btn-save-3mf').disabled, true);

	// Navigate back and change model settings while the build is still waiting.
	app.fire('btn-back');
	app.fire('cell-model-buildings');
	app.selectOption('cell-model-resolution', '1 mm');
	await flush();

	app.modelCalls.heightRequests[0].resolve();
	await flushMany(100);
	assert.equal(app.modelCalls.getMapPolygons.length, 1,
		'snapshot keeps buildings enabled for the in-flight sheet');
	assert.equal(app.saves.length, 1);
	assert.equal(app.modelCalls.finished.length, 1);
	assert.equal(app.elements.get('btn-generate').disabled, false, 'busy cleared after operation');
});

test('corrupt persisted settings fall back to safe defaults', async () => {
	const app = launchApp({
		storedSettings: JSON.stringify({
			bedPreset: 'CUSTOM', customWidthMm: -10, customHeightMm: 99999,
			scaleDenominator: 0, dpi: -5, modelExaggeration: -2,
			modelResolutionMm: 0, modelBaseThicknessMm: -1, modelBuildings: 'yes'
		})
	});
	await flushMany(10);
	assert.equal(app.elements.get('val-bed').textContent, 'Custom 240×240 mm');
	assert.equal(app.elements.get('val-scale').textContent, '1:25,000');
	assert.equal(app.elements.get('val-model-buildings').textContent, 'Buildings On');
	assert.equal(app.elements.get('val-model-base').textContent, 'Base 2 mm');
});


function parseGlb(bytes) {
	assert.equal(bytes.readUInt32LE(0), 0x46546C67, 'glTF magic');
	assert.equal(bytes.readUInt32LE(4), 2, 'glTF version 2');
	assert.equal(bytes.readUInt32LE(8), bytes.length, 'glTF total length');
	const jsonLen = bytes.readUInt32LE(12);
	assert.equal(bytes.readUInt32LE(16), 0x4E4F534A, 'JSON chunk');
	const json = JSON.parse(bytes.slice(20, 20 + jsonLen).toString('utf8'));
	const binHeader = 20 + jsonLen;
	assert.equal(bytes.readUInt32LE(binHeader + 4), 0x004E4942, 'BIN chunk');
	const binLen = bytes.readUInt32LE(binHeader);
	const bin = bytes.slice(binHeader + 8, binHeader + 8 + binLen);
	assert.equal(bytes.length, binHeader + 8 + binLen);
	return { json, bin };
}

test('Save GLB writes a textured simplified viewing model', async () => {
	const lat = 39.9895, lon = 116.1189;
	const polygons = polygonFixture([
		lat - 0.0006, lon - 0.0006,
		lat - 0.0006, lon + 0.0006,
		lat + 0.0006, lon + 0.0006,
		lat + 0.0006, lon - 0.0006
	], { building: 'yes', height: '12' });
	const app = launchApp({ polygons });
	await flushMany(10);
	app.selectOption('cell-bed', '120 × 120');
	await flush();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flushMany(10);
	app.fire('btn-save-glb');
	await flushMany(120);
	assert.equal(app.modelCalls.finished.length, 1);
	const file = app.modelCalls.finished[0];
	assert.equal(file.name, 'model_cache.glb');
	const glb = parseGlb(Buffer.from(file.data));
	const gltf = glb.json;
	assert.equal(gltf.asset.version, '2.0');
	assert.equal(gltf.images.length, 1);
	assert.equal(gltf.images[0].mimeType, 'image/jpeg');
	const imageView = gltf.bufferViews[gltf.images[0].bufferView];
	assert.ok(imageView.byteLength > 0);
	assert.ok(imageView.byteOffset + imageView.byteLength <= glb.bin.length);
	assert.equal(gltf.materials[0].pbrMetallicRoughness.baseColorTexture.index, 0);
	assert.equal(gltf.textures[0].source, 0);
	assert.equal(gltf.meshes[0].primitives.length, 2);
	const textured = gltf.meshes[0].primitives[0];
	const gray = gltf.meshes[0].primitives[1];
	assert.ok(textured.attributes.TEXCOORD_0 != null, 'textured primitive has UVs');
	assert.ok(textured.attributes.NORMAL != null, 'textured primitive has normals');
	assert.equal(gray.attributes.TEXCOORD_0, undefined, 'gray primitive has no texture');
	assert.equal(textured.attributes.COLOR_0, undefined, 'no per-vertex colours');
	assert.equal(gray.attributes.COLOR_0, undefined, 'no per-vertex colours');
	assert.ok(gltf.materials[1].pbrMetallicRoughness.baseColorFactor[0] > 0.49);
	assert.ok(gltf.accessors[textured.attributes.POSITION].count < 20000,
		'GLB terrain mesh is simplified compared to 3MF');
	assert.ok(gltf.accessors[textured.indices].count > 0);
	assert.match(app.elements.get('model-meta').textContent, /1 buildings/);

	await flushMany(20);
	assert.equal(app.saves.length, 1);
	assert.match(app.saves[0].name, /_120x120_25K\.glb$/);
	assert.equal(app.saves[0].fromPath, '/out/model_cache.glb');

	app.fire('btn-share-glb');
	await flushMany(20);
	assert.equal(app.modelCalls.finished.length, 1, 'cached GLB reused for share');
	assert.equal(app.shares.length, 1);
	assert.equal(app.shares[0].mime, 'model/gltf-binary');
	assert.equal(app.shares[0].path, '/out/model_cache.glb');
});

test('no elevation data still builds a flat model and failure aborts the chunked file', async () => {
	const flat = launchApp({ noElevation: true });
	await flushMany(10);
	flat.selectOption('cell-bed', '120 × 120');
	await flush();
	flat.fire('btn-generate');
	await flush();
	await flush();
	flat.renders[0].resolve(renderResult());
	await flushMany(10);
	flat.fire('btn-save-3mf');
	await flushMany(80);
	assert.equal(flat.modelCalls.finished.length, 1);
	assert.match(flat.elements.get('model-meta').textContent, /no elevation data/);

	const failing = launchApp({ failFinish: true });
	await flushMany(10);
	failing.selectOption('cell-bed', '120 × 120');
	await flush();
	failing.fire('btn-generate');
	await flush();
	await flush();
	failing.renders[0].resolve(renderResult());
	await flushMany(10);
	failing.fire('btn-save-3mf');
	await flushMany(80);
	assert.equal(failing.modelCalls.finished.length, 0);
	assert.equal(failing.modelCalls.aborted.length, 1, 'temp file aborted on write failure');
	assert.match(failing.elements.get('model-meta').textContent, /disk full/);
});
