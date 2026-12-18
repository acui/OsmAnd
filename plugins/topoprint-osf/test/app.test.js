'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Utm = require('../extensions/topoprint/utm.js');
const G = require('../extensions/topoprint/geometry.js');
const Composer = require('../extensions/topoprint/svgcomposer.js');
const SheetExport = require('../extensions/topoprint/sheetexport.js');
const ModelColors = require('../extensions/topoprint/modelcolors.js');
const Model3D = require('../extensions/topoprint/model3d.js');

const APP_SOURCE = fs.readFileSync(
	path.join(__dirname, '../extensions/topoprint/app.js'), 'utf8');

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
		innerHTML: '',
		scrollWidth: 0,
		offsetHeight: 0
	};
}

function launchApp() {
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
					getContext() {
						return {
							drawImage() {},
							getImageData(x, y, w, h) {
								const data = new Uint8ClampedArray(w * h * 4);
								for (let i = 0; i < data.length; i += 4) {
									data[i] = 46; data[i + 1] = 125; data[i + 2] = 50; data[i + 3] = 255;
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
		this.naturalWidth = 40;
		this.naturalHeight = 40;
		this.width = 40;
		this.height = 40;
		const self = this;
		Object.defineProperty(this, 'src', {
			set(value) {
				self._src = value;
				Promise.resolve().then(() => { if (self.onload) self.onload(); });
			}
		});
	}
	const renders = [];
	const rasters = [];
	const views = [];
	const modelCalls = { sampleHeights: [], getMapPolygons: [], files: [], finished: [] };
	const saves = [];
	const closeCalls = [];
	const mapListeners = {};
	const openFiles = new Map();
	let fileSeq = 0;
	const osmand = {
		storage: {
			get: () => Promise.resolve(null),
			set: () => Promise.resolve(true)
		},
		getTheme: () => Promise.resolve(null),
		getMap: () => Promise.resolve({
			lat: 40.0665, lon: 116.183, zoom: 13, width: 1000, height: 800
		}),
		declination: () => Promise.resolve(-7.5),
		setOverlay: () => Promise.resolve(true),
		setPanel: () => Promise.resolve(true),
		renderMap: () => {
			const request = deferred();
			renders.push(request);
			return request.promise;
		},
		rasterize: () => {
			const request = deferred();
			rasters.push(request);
			return request.promise;
		},
		sampleHeights: args => {
			modelCalls.sampleHeights.push(args);
			const count = Model3D.base64ToBytes(args.coordsBase64).length / 16;
			const heights = new Float32Array(count);
			for (let i = 0; i < count; i++) heights[i] = 100 + (i % 17);
			return Promise.resolve({
				available: true,
				count,
				heightsBase64: Model3D.bytesToBase64(new Uint8Array(heights.buffer))
			});
		},
		getMapPolygons: args => {
			modelCalls.getMapPolygons.push(args);
			return Promise.resolve({
				count: 0,
				pointsBase64: '',
				ringOffsetsBase64: '',
				attributes: []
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
			openFiles.delete(args.id);
			const data = Buffer.concat(f.chunks);
			modelCalls.finished.push({ id: args.id, name: f.name, data });
			return Promise.resolve({ path: '/out/' + f.name, size: data.length });
		},
		abortFile: args => {
			openFiles.delete(args.id);
			return Promise.resolve(true);
		},
		viewImage: args => { views.push(args); return Promise.resolve(true); },
		saveFile: args => {
			saves.push(args);
			return Promise.resolve({ cancelled: false, path: args.name });
		},
		share: () => Promise.resolve(true),
		close: () => { closeCalls.push(true); return Promise.resolve(true); },
		toast: () => {},
		on: (event, listener) => { mapListeners[event] = listener; }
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
	sandbox.TopoPrintUtm = Utm;
	sandbox.TopoPrintGeometry = G;
	sandbox.TopoPrintSvgComposer = Composer;
	sandbox.TopoPrintSheetExport = SheetExport;
	sandbox.TopoPrintModelColors = ModelColors;
	sandbox.TopoPrintModel3D = Model3D;
	sandbox.osmand = osmand;
	vm.runInNewContext(APP_SOURCE, sandbox, { filename: 'app.js' });
	return {
		elements,
		renders,
		rasters,
		views,
		modelCalls,
		saves,
		closeCalls,
		fire(id) { elements.get(id).click(); }
	};
}

function renderResult() {
	const box = G.latLonBox(40.0665, 116.183, 4375, 5250);
	return {
		corners: [
			{ lat: box.north, lon: box.west },
			{ lat: box.north, lon: box.east },
			{ lat: box.south, lon: box.east },
			{ lat: box.south, lon: box.west }
		],
		url: '/__osmand/out/render_1.png',
		width: 800,
		height: 700,
		ms: 100
	};
}

test('settings Back closes the panel through the bridge', async () => {
	const app = launchApp();
	await flush();
	await flush();

	assert.ok(app.elements.has('btn-close'), 'settings exposes clickable Back');
	app.fire('btn-close');
	assert.equal(app.closeCalls.length, 1);
});

test('CJK title is preserved in the composed sheet filename', async () => {
	const app = launchApp();
	await flush();
	await flush();
	const label = app.elements.get('in-label');
	label.value = '富士山';
	label.listeners.change[0]();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flush();
	await flush();

	assert.equal(app.elements.get('result-title').textContent, '富士山_A4_25K_portrait');
});

test('starting a new generation invalidates pending actions on the old sheet', async () => {
	const app = launchApp();
	await flush();
	await flush();

	app.fire('btn-generate');
	await flush();
	await flush();
	assert.equal(app.renders.length, 1);
	app.renders[0].resolve(renderResult());
	await flush();
	await flush();

	app.fire('btn-view');
	await flush();
	assert.equal(app.rasters.length, 1, 'view started rasterizing sheet A');
	app.fire('btn-back');
	await flush();
	app.fire('btn-generate');
	await flush();
	await flush();
	assert.equal(app.renders.length, 2, 'sheet B render is in flight');

	app.rasters[0].resolve({ path: '/cache/a.png', width: 1055, height: 1266 });
	await flush();
	await flush();

	assert.deepEqual(app.views, [], 'old A view must not open while B is generating');
	assert.equal(app.elements.get('progress').classList.contains('hidden'), false,
		'old A progress completion must not hide B progress');
});

test('Save 3MF builds the model in JS from generic bridge data and saves it', async () => {
	const app = launchApp();
	await flush();
	await flush();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flush();
	await flush();

	app.fire('btn-save-3mf');
	await flushMany(80);

	assert.equal(app.modelCalls.sampleHeights.length, 1, 'elevation grid requested once');
	const coordsBytes = Model3D.base64ToBytes(app.modelCalls.sampleHeights[0].coordsBase64);
	assert.ok(coordsBytes.length > 1000, 'grid coordinates sent as compact base64');
	assert.equal(app.modelCalls.getMapPolygons.length, 1, 'building polygons requested');
	const q = app.modelCalls.getMapPolygons[0];
	assert.ok(q.north > q.south && q.east > q.west);
	assert.deepEqual(q.matchTags, ['building', 'building:part']);
	assert.ok(q.attributeTags.includes('roof:shape'));

	assert.equal(app.modelCalls.finished.length, 2, 'STL and 3MF streamed through chunk files');
	const stlFile = app.modelCalls.finished.find(f => /\.stl$/.test(f.name));
	const modelFile = app.modelCalls.finished.find(f => /\.3mf$/.test(f.name));
	assert.ok(stlFile && modelFile);
	assert.equal(stlFile.data.readUInt32LE(80) > 0, true, 'STL has triangles');
	assert.equal(modelFile.data.readUInt32LE(0), 0x04034b50, '3MF starts with ZIP local header');
	assert.ok(modelFile.data.includes(Buffer.from('3D/3dmodel.model')));

	await flushMany(20);
	const base = app.elements.get('result-title').textContent;
	assert.equal(app.saves.length, 1);
	assert.equal(app.saves[0].name, base + '.3mf');
	assert.match(app.saves[0].fromPath, /\/out\/model_.*\.3mf$/);
	assert.match(app.elements.get('model-meta').textContent, /triangles/);
	assert.match(app.elements.get('model-meta').textContent, /5 colors/);

	const stlCount = app.modelCalls.finished.length;
	app.fire('btn-save-stl');
	await flushMany(30);
	assert.equal(app.modelCalls.sampleHeights.length, 1, 'second action reuses cached model');
	assert.equal(app.modelCalls.finished.length, stlCount);
	assert.equal(app.saves.length, 2);
	assert.equal(app.saves[1].name, base + '.stl');
	assert.match(app.saves[1].fromPath, /\/out\/model_.*\.stl$/);
});

test('custom dither palette is validated before building the model', async () => {
	const app = launchApp();
	await flush();
	await flush();
	const colors = app.elements.get('in-model-colors');
	colors.value = '#000000';
	colors.listeners.change[0]();
	app.fire('cell-model-color');
	const dialog = app.elements.get('dialog-options');
	const dither = (dialog.children || []).find(o => o.textContent.indexOf('Custom') >= 0);
	assert.ok(dither, 'dither option is exposed');
	dither.listeners.click[0]();
	app.fire('btn-generate');
	await flush();
	await flush();
	app.renders[0].resolve(renderResult());
	await flush();
	await flush();
	app.fire('btn-save-3mf');
	await flushMany(20);
	assert.equal(app.modelCalls.sampleHeights.length, 0, 'invalid palette never reaches sampling');
	assert.match(app.elements.get('model-meta').textContent, /at least 2 colors/);
});
