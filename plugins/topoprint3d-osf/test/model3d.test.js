'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const M = require('../extensions/topoprint3d/model3d.js');

function checkClosed(mesh, label) {
	const edges = new Map();
	const directed = new Set();
	for (let t = 0; t < mesh.tCount; t++) {
		const a = mesh.indices[t * 3];
		const b = mesh.indices[t * 3 + 1];
		const c = mesh.indices[t * 3 + 2];
		for (const [u, v] of [[a, b], [b, c], [c, a]]) {
			const key = u < v ? `${u}:${v}` : `${v}:${u}`;
			edges.set(key, (edges.get(key) || 0) + 1);
			const dkey = `${u}>${v}`;
			assert.ok(!directed.has(dkey), `${label}: duplicate directed edge ${dkey}`);
			directed.add(dkey);
		}
	}
	for (const [key, count] of edges) {
		assert.equal(count, 2, `${label}: edge ${key} appears ${count} times`);
	}
	for (const dkey of directed) {
		const [u, v] = dkey.split('>').map(Number);
		assert.ok(directed.has(`${v}>${u}`), `${label}: missing opposite edge for ${dkey}`);
	}
}

function testMapper() {
	const corners = [
		{ lat: 40.02, lon: 116.10 },
		{ lat: 40.02, lon: 116.12 },
		{ lat: 40.00, lon: 116.12 },
		{ lat: 40.00, lon: 116.10 }
	];
	const placement = { x: 0, y: 0, widthMm: 200, heightMm: 200 };
	return new M.GeoMapper(corners, placement, 180, 180);
}

function originalColorizer(cols, rows) {
	const colorizer = new M.Colorizer(cols, rows, 180, 180);
	colorizer.prepare(() => 0x2E7D32);
	return colorizer;
}

test('terrain and buildings produce closed oriented meshes', () => {
	const colorizer = originalColorizer(3, 3);
	const mesh = new M.Mesh(16);
	const surface = new M.TerrainSurface(3, 3, 100, 100);
	const maxZ = M.buildTerrain(mesh, surface, 100, 100, 2, 1, 0,
		new Float32Array([0, 0, 0, 0, 5, 0, 0, 0, 0]), colorizer, () => 0x2E7D32);
	assert.equal(maxZ, 7, 'base 2 + 5 m relief at 1:1000 scale');
	assert.equal(mesh.tCount, 48); // 8 top + 8*2*2 side layers + 8 bottom fan
	checkClosed(mesh, 'terrain');
	// Side walls use the original surface colour on top and a grey layer below.
	const usedColors = new Set();
	for (let t = 0; t < mesh.tCount; t++) usedColors.add(mesh.colors[t]);
	assert.ok(usedColors.has(0x2E7D32), 'surface skin keeps original surface colour');
	assert.ok(usedColors.has(M.SIDE_GRAY), 'side walls use grey layer');
	assert.equal(M.BOTTOM_COLOR, M.SIDE_GRAY, 'bottom cap uses the same uniform grey');
	assert.equal(usedColors.size, 2, 'only original surface colour and grey are used');

	const mapper = testMapper();
	const b = new M.Mesh(16);
	const corners = [
		{ lat: 40.009, lon: 116.109 },
		{ lat: 40.009, lon: 116.111 },
		{ lat: 40.011, lon: 116.111 },
		{ lat: 40.011, lon: 116.109 }
	];
	const points = new Float64Array(b ? corners.length * 2 : 0);
	for (let i = 0; i < corners.length; i++) {
		points[i * 2] = corners[i].lat;
		points[i * 2 + 1] = corners[i].lon;
	}
	const polygons = {
		points,
		offsets: new Int32Array([0, 4]),
		attributes: [{ building: 'yes', height: '10' }]
	};
	const bColor = originalColorizer(3, 3);
	const count = M.buildBuildings(b, polygons, mapper, surface, {
		mapWidthMm: 180, mapHeightMm: 180, scaleDenominator: 1000, verticalExaggeration: 1
	}, bColor, () => 0x2E7D32);
	assert.equal(count, 1);
	assert.equal(b.tCount, 12, '4 walls * 2 + bottom 2 + flat roof 2');
	checkClosed(b, 'building flat roof');

	const gable = new M.Mesh(16);
	const gableCount = M.buildBuildings(gable, {
		points,
		offsets: new Int32Array([0, 4]),
		attributes: [{ building: 'yes', height: '10', 'roof:shape': 'gabled' }]
	}, mapper, surface, {
		mapWidthMm: 180, mapHeightMm: 180, scaleDenominator: 1000, verticalExaggeration: 1
	}, originalColorizer(3, 3), () => 0x2E7D32);
	assert.equal(gableCount, 1);
	assert.ok(gable.tCount > 12, 'pitched roof adds triangles');
	checkClosed(gable, 'building gabled roof');
});

test('parseLength and building shape follow OSM tags', () => {
	assert.equal(M.parseLength('10 m'), 10);
	assert.ok(Math.abs(M.parseLength("30'") - 9.144) < 1e-6);
	const shape = M.parseBuildingShape({
		height: '12', 'building:levels': '4', 'roof:shape': 'gabled', 'roof:height': '2'
	}, false);
	assert.equal(shape.wallHeightM, 10);
	assert.equal(shape.roofHeightM, 2);
	assert.equal(shape.roofShape, 'gabled');
	assert.equal(M.parseBuildingShape({ 'building:part': 'yes' }, true), null);
	const angled = M.parseBuildingShape({ height: '10', 'roof:shape': 'gabled', 'roof:angle': '35' }, false);
	assert.equal(angled.roofHeightM, 0, 'roof:angle resolved from footprint span later');
});

test('colors map directly to original basemap values without quantization', () => {
	const colorizer = new M.Colorizer(8, 8, 80, 80);
	colorizer.prepare((u, v) => {
		const x = Math.round(u * 7), y = Math.round(v * 7);
		return (x * 17 << 16) | (y * 19 << 8) | ((x + y) & 255);
	});
	for (let y = 0; y < 8; y++) {
		for (let x = 0; x < 8; x++) {
			const expected = (x * 17 << 16) | (y * 19 << 8) | ((x + y) & 255);
			assert.equal(colorizer.gridColorIndices[y * 8 + x], expected);
			assert.equal(colorizer.gridSourceRgb[y * 8 + x], expected);
		}
	}
	assert.equal(colorizer.colorIndexAtModelPoint(0, 0, () => 0x123456), 0x123456);
	const avg = colorizer.averageColorIndex(
		[{ x: -40, y: 40 }, { x: 40, y: -40 }],
		(u) => u < 0.5 ? 0x100000 : 0x300000);
	assert.equal(avg, 0x200000);
});


test('roof:angle uses the footprint span and keeps total tagged height', () => {
	const scale = 25000;
	const widthM = 100, heightM = 100;
	const lat = 40, lon = 116;
	const cosLat = Math.cos(lat * Math.PI / 180);
	const dLatMap = heightM / 2 / 111320;
	const dLonMap = widthM / 2 / (111320 * cosLat);
	const corners = [
		{ lat: lat + dLatMap, lon: lon - dLonMap },
		{ lat: lat + dLatMap, lon: lon + dLonMap },
		{ lat: lat - dLatMap, lon: lon + dLonMap },
		{ lat: lat - dLatMap, lon: lon - dLonMap }
	];
	const mmPerMeter = 1000 / scale;
	const placement = {
		x: (180 - widthM * mmPerMeter) / 2,
		y: (180 - heightM * mmPerMeter) / 2,
		widthMm: widthM * mmPerMeter,
		heightMm: heightM * mmPerMeter
	};
	const mapper = new M.GeoMapper(corners, placement, 180, 180);
	const bLat = 5 / 111320;
	const bLon = 5 / (111320 * cosLat);
	const cornersLonLat = [
		[lat - bLat, lon - bLon],
		[lat - bLat, lon + bLon],
		[lat + bLat, lon + bLon],
		[lat + bLat, lon - bLon]
	];
	const points = new Float64Array(cornersLonLat.length * 2);
	cornersLonLat.forEach((p, i) => { points[i * 2] = p[0]; points[i * 2 + 1] = p[1]; });
	const mesh = new M.Mesh(32);
	const surface = new M.TerrainSurface(3, 3, 180, 180);
	surface.zValues = new Float32Array(9);
	const count = M.buildBuildings(mesh, {
		points,
		offsets: new Int32Array([0, 4]),
		attributes: [{ building: 'yes', height: '12', 'roof:shape': 'gabled', 'roof:angle': '45' }]
	}, mapper, surface, {
		mapWidthMm: 180, mapHeightMm: 180, scaleDenominator: scale, verticalExaggeration: 1
	}, originalColorizer(3, 3), () => 0x2E7D32);
	assert.equal(count, 1);
	checkClosed(mesh, 'roof angle building');
	let maxZ = -Infinity;
	const zs = [];
	for (let i = 0; i < mesh.vCount; i++) {
		const z = mesh.vertices[i * 3 + 2];
		zs.push(z);
		if (z > maxZ) maxZ = z;
	}
	const eaveZ = Math.max(...zs.filter(z => z > 0 && z < maxZ - 1e-9));
	// 10 m footprint span => 5 m roof, 7 m wall at 45°; 12 m total at 1:25000.
	assert.ok(Math.abs(maxZ - 12 * mmPerMeter) < 1e-4, `total height ${maxZ} mm`);
	assert.ok(Math.abs(eaveZ - 7 * mmPerMeter) < 1e-4, `eave height ${eaveZ} mm`);
});


test('missing DEM cells are filled from nearest finite neighbours', () => {
	const heights = new Float32Array([
		10, NaN, NaN,
		12, NaN, 14,
		NaN, NaN, 16
	]);
	M.fillMissingHeights(heights, 3, 3, 0);
	for (let i = 0; i < heights.length; i++) {
		assert.ok(isFinite(heights[i]), `cell ${i} finite`);
	}
	assert.equal(heights[0], 10);
	assert.equal(heights[3], 12);
	assert.equal(heights[5], 14);
	assert.equal(heights[8], 16);
	assert.ok(heights[1] === 10 || heights[1] === 12);
});


test('GLB uses a two-triangle rectangular bottom cap', () => {
	const surface = new M.TerrainSurface(3, 3, 100, 100);
	const scene = M.buildGlbScene({
		surface: surface,
		widthMm: 100, heightMm: 100,
		baseThicknessMm: 2, mmPerMeter: 1, minElevationM: 0,
		heights: new Float32Array([0, 0, 0, 0, 5, 0, 0, 0, 0]),
		mapUv: (x, y) => [(x + 50) / 100, (50 - y) / 100],
		polygons: { points: new Float64Array(0), offsets: new Int32Array([0]), attributes: [] },
		corners: [], placement: { x: 0, y: 0, widthMm: 100, heightMm: 100 },
		scaleDenominator: 1000, verticalExaggeration: 1
	});
	// 3x3 grid: perimeter has 8 segments -> 16 grey side triangles + 2 bottom.
	assert.equal(scene.gray.iCount / 3, 18);
	scene.gray.computeNormals();
	const bottomNormals = scene.gray.normals.subarray((scene.gray.vCount - 6) * 3);
	for (let i = 0; i < 6; i++) {
		assert.ok(bottomNormals[i * 3 + 1] < -0.99, 'bottom faces down in glTF Y-up');
	}
	for (let i = 0; i < 6; i++) {
		const vi = scene.gray.vCount - 6 + i;
		assert.equal(scene.gray.positions[vi * 3 + 1], 0, 'bottom sits at z=0');
		assert.ok(Math.abs(Math.abs(scene.gray.positions[vi * 3]) - 50) < 1e-4);
		assert.ok(Math.abs(Math.abs(scene.gray.positions[vi * 3 + 2]) - 50) < 1e-4);
	}
});

test('binary STL chunks have valid count, sizes and normals', () => {
	const mesh = new M.Mesh(4);
	const a = mesh.addVertex(0, 0, 0);
	const b = mesh.addVertex(10, 0, 0);
	const c = mesh.addVertex(0, 10, 0);
	mesh.addTriangle(a, b, c, 0);
	const chunks = Array.from(M.writeStlChunks([mesh], 50));
	const bytes = Buffer.concat(chunks.map(c => Buffer.from(c)));
	assert.equal(bytes.length, 84 + 50);
	assert.equal(bytes.readUInt32LE(80), 1);
	assert.equal(bytes.readFloatLE(84 + 8), 1, 'normal +z');
	assert.equal(bytes.readUInt16LE(84 + 48), 0);
});

test('3MF chunks form a valid stored ZIP with colours and mesh XML', () => {
	const terrain = new M.Mesh(4);
	const a = terrain.addVertex(0, 0, 0);
	const b = terrain.addVertex(10, 0, 0);
	const c = terrain.addVertex(0, 10, 0);
	const d = terrain.addVertex(0, 0, 10);
	terrain.addTriangle(a, b, c, 0x2E7D32);
	terrain.addTriangle(a, b, d, 0x123456);
	const chunks = Array.from(M.write3mfChunks('Test & Map', terrain, null));
	const zip = Buffer.concat(chunks.map(c => Buffer.from(c)));
	// Parse central directory (stored entries with data descriptors).
	const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	assert.ok(eocd >= 0, 'EOCD present');
	const count = zip.readUInt16LE(eocd + 10);
	const cdSize = zip.readUInt32LE(eocd + 12);
	const cdOffset = zip.readUInt32LE(eocd + 16);
	assert.equal(count, 3);
	assert.equal(cdOffset + cdSize, eocd);
	const entries = {};
	let off = cdOffset;
	for (let i = 0; i < count; i++) {
		assert.equal(zip.readUInt32LE(off), 0x02014b50);
		const crc = zip.readUInt32LE(off + 16);
		const size = zip.readUInt32LE(off + 24);
		const nameLen = zip.readUInt16LE(off + 28);
		const extraLen = zip.readUInt16LE(off + 30);
		const commentLen = zip.readUInt16LE(off + 32);
		const localOffset = zip.readUInt32LE(off + 42);
		const name = zip.slice(off + 46, off + 46 + nameLen).toString('utf8');
		assert.equal(zip.readUInt32LE(localOffset), 0x04034b50);
		const lNameLen = zip.readUInt16LE(localOffset + 26);
		const lExtraLen = zip.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + lNameLen + lExtraLen;
		const data = zip.slice(dataStart, dataStart + size);
		let crcCheck = 0xFFFFFFFF;
		for (const byte of data) {
			crcCheck ^= byte;
			for (let k = 0; k < 8; k++) crcCheck = (crcCheck & 1) ? (0xEDB88320 ^ (crcCheck >>> 1)) : (crcCheck >>> 1);
		}
		assert.equal((crcCheck ^ 0xFFFFFFFF) >>> 0, crc, `${name} CRC matches`);
		entries[name] = data.toString('utf8');
		off += 46 + nameLen + extraLen + commentLen;
	}
	assert.ok(entries['[Content_Types].xml'].includes('3dmodel+xml'));
	assert.ok(entries['_rels/.rels'].includes('3D/3dmodel.model'));
	const xml = entries['3D/3dmodel.model'];
	assert.ok(xml.includes('<m:color color="#2E7D32"/>'));
	assert.ok(xml.includes('<m:color color="#123456"/>'));
	assert.ok(xml.includes('Test &amp; Map'));
	assert.equal((xml.match(/<triangle /g) || []).length, 2);
	assert.ok(xml.includes('name="terrain"'));
});

test('base64 coordinate/height round trips', () => {
	const pairs = [40.1, 116.2, 39.9, 116.3];
	const b64 = M.bytesToBase64(M.encodeFloat64Pairs(pairs));
	const bytes = M.base64ToBytes(b64);
	const dv = new DataView(bytes.buffer);
	assert.ok(Math.abs(dv.getFloat64(0, true) - 40.1) < 1e-9);
	assert.ok(Math.abs(dv.getFloat64(24, true) - 116.3) < 1e-9);
	const heights = new Float32Array([1.5, -2.25]);
	const hb64 = M.bytesToBase64(new Uint8Array(heights.buffer));
	const back = M.decodeFloat32Base64(hb64, 2);
	assert.ok(Math.abs(back[0] - 1.5) < 1e-6);
	assert.ok(Math.abs(back[1] + 2.25) < 1e-6);
});
