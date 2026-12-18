'use strict';
/**
 * Pure HTML/JS 3D model pipeline for TopoPrint:
 *  - convert the printed map frame to a georeferenced terrain grid;
 *  - turn generic map polygons (OSM 3D buildings) into closed solids;
 *  - sample basemap colours and apply palette / WCMYK / custom dithering;
 *  - stream binary STL and coloured 3MF (stored ZIP) chunks.
 *
 * No DOM or native code is required here, so the geometry, colouring and
 * writers run identically in Node tests and in the extension WebView.
 */
(function (root) {
	var MAX_GRID_CELLS = 250000;
	var MAX_GRID_SIDE = 1200;

	// ------------------------------------------------------------ byte helpers
	function bytesToBase64(bytes) {
		var chunk = 0x8000;
		var parts = [];
		for (var i = 0; i < bytes.length; i += chunk) {
			var sub = bytes.subarray(i, Math.min(bytes.length, i + chunk));
			parts.push(String.fromCharCode.apply(null, sub));
		}
		return btoa(parts.join(''));
	}

	function base64ToBytes(text) {
		var binary = atob(String(text || ''));
		var out = new Uint8Array(binary.length);
		for (var i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
		return out;
	}

	function encodeFloat64Pairs(points) {
		// points is a flat [a,b,a,b] array of doubles.
		var count = Math.floor(points.length / 2);
		var bytes = new Uint8Array(count * 16);
		var dv = new DataView(bytes.buffer);
		for (var i = 0; i < count; i++) {
			dv.setFloat64(i * 16, points[i * 2], true);
			dv.setFloat64(i * 16 + 8, points[i * 2 + 1], true);
		}
		return bytes;
	}

	function decodeFloat32Base64(text, count) {
		var bytes = base64ToBytes(text);
		var n = count == null ? Math.floor(bytes.length / 4) : count;
		var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		var out = new Float32Array(n);
		for (var i = 0; i < n; i++) out[i] = dv.getFloat32(i * 4, true);
		return out;
	}

	function decodePolygons(result) {
		if (!result || !result.count) {
			return { points: new Float64Array(0), offsets: new Int32Array([0]), attributes: [] };
		}
		var pointsBytes = base64ToBytes(result.pointsBase64 || '');
		var pdv = new DataView(pointsBytes.buffer, pointsBytes.byteOffset, pointsBytes.byteLength);
		var pointCount = Math.floor(pointsBytes.byteLength / 16);
		var points = new Float64Array(pointCount * 2);
		for (var i = 0; i < pointCount; i++) {
			points[i * 2] = pdv.getFloat64(i * 16, true);
			points[i * 2 + 1] = pdv.getFloat64(i * 16 + 8, true);
		}
		var offsetBytes = base64ToBytes(result.ringOffsetsBase64 || '');
		var odv = new DataView(offsetBytes.buffer, offsetBytes.byteOffset, offsetBytes.byteLength);
		var offsetCount = Math.floor(offsetBytes.byteLength / 4);
		var offsets = new Int32Array(offsetCount);
		for (var j = 0; j < offsetCount; j++) offsets[j] = odv.getInt32(j * 4, true);
		return { points: points, offsets: offsets, attributes: result.attributes || [] };
	}

	// ------------------------------------------------------------------- mesh
	function Mesh(initialTriangles) {
		var capacity = Math.max(16, initialTriangles || 1024);
		this.vertices = new Float32Array(capacity * 6);
		this.vCount = 0;
		this.indices = new Int32Array(capacity * 3);
		this.colors = new Int32Array(capacity);
		this.tCount = 0;
	}

	Mesh.prototype.ensureVertices = function (extra) {
		var needed = (this.vCount + extra) * 3;
		if (needed <= this.vertices.length) return;
		var cap = this.vertices.length;
		while (cap < needed) cap *= 2;
		var next = new Float32Array(cap);
		next.set(this.vertices);
		this.vertices = next;
	};

	Mesh.prototype.addVertex = function (x, y, z) {
		this.ensureVertices(1);
		var off = this.vCount * 3;
		this.vertices[off] = x;
		this.vertices[off + 1] = y;
		this.vertices[off + 2] = z;
		return this.vCount++;
	};

	Mesh.prototype.ensureTriangles = function (extra) {
		var needed = this.tCount + extra;
		if (needed <= this.colors.length) return;
		var cap = this.colors.length;
		while (cap < needed) cap *= 2;
		var nextIdx = new Int32Array(cap * 3);
		nextIdx.set(this.indices);
		this.indices = nextIdx;
		var nextCol = new Int32Array(cap);
		nextCol.set(this.colors);
		this.colors = nextCol;
	};

	Mesh.prototype.addTriangle = function (a, b, c, color) {
		this.ensureTriangles(1);
		var off = this.tCount * 3;
		this.indices[off] = a;
		this.indices[off + 1] = b;
		this.indices[off + 2] = c;
		this.colors[this.tCount] = color;
		this.tCount++;
	};

	// -------------------------------------------------------------- geo mapping
	function GeoMapper(corners, placement, widthMm, heightMm) {
		this.corners = corners; // [tl, tr, br, bl] {lat, lon}
		this.placement = placement;
		this.widthMm = widthMm;
		this.heightMm = heightMm;
	}

	GeoMapper.prototype.modelToUv = function (xMm, yMm) {
		var paperX = xMm + this.widthMm / 2;
		var paperY = this.heightMm / 2 - yMm;
		return [
			(paperX - this.placement.x) / this.placement.widthMm,
			(paperY - this.placement.y) / this.placement.heightMm
		];
	};

	GeoMapper.prototype.uvToLatLon = function (u, v) {
		var c = this.corners;
		var w00 = (1 - u) * (1 - v), w10 = u * (1 - v), w11 = u * v, w01 = (1 - u) * v;
		return {
			lat: c[0].lat * w00 + c[1].lat * w10 + c[2].lat * w11 + c[3].lat * w01,
			lon: c[0].lon * w00 + c[1].lon * w10 + c[2].lon * w11 + c[3].lon * w01
		};
	};

	GeoMapper.prototype.modelToLatLon = function (xMm, yMm) {
		var uv = this.modelToUv(xMm, yMm);
		return this.uvToLatLon(uv[0], uv[1]);
	};

	GeoMapper.prototype.latLonToModel = function (lat, lon) {
		var c = this.corners;
		var minLon = Math.min(c[0].lon, c[3].lon);
		var maxLon = Math.max(c[1].lon, c[2].lon);
		var maxLat = Math.max(c[0].lat, c[1].lat);
		var minLat = Math.min(c[2].lat, c[3].lat);
		var u = (lon - minLon) / Math.max(1e-12, maxLon - minLon);
		var v = (maxLat - lat) / Math.max(1e-12, maxLat - minLat);
		for (var iter = 0; iter < 6; iter++) {
			var p = this.uvToLatLon(u, v);
			var dLat = p.lat - lat, dLon = p.lon - lon;
			var duLat = (c[1].lat - c[0].lat) * (1 - v) + (c[2].lat - c[3].lat) * v;
			var duLon = (c[1].lon - c[0].lon) * (1 - v) + (c[2].lon - c[3].lon) * v;
			var dvLat = (c[3].lat - c[0].lat) * (1 - u) + (c[2].lat - c[1].lat) * u;
			var dvLon = (c[3].lon - c[0].lon) * (1 - u) + (c[2].lon - c[1].lon) * u;
			var det = duLat * dvLon - duLon * dvLat;
			if (Math.abs(det) < 1e-20) break;
			var du = (dLat * dvLon - dLon * dvLat) / det;
			var dv = (duLat * dLon - duLon * dLat) / det;
			u -= du;
			v -= dv;
			if (Math.abs(du) < 1e-9 && Math.abs(dv) < 1e-9) break;
		}
		if (u < -0.05 || u > 1.05 || v < -0.05 || v > 1.05) return null;
		var paperX = this.placement.x + u * this.placement.widthMm;
		var paperY = this.placement.y + v * this.placement.heightMm;
		return [paperX - this.widthMm / 2, this.heightMm / 2 - paperY];
	};

	function frameBounds(mapper) {
		var geo = [
			mapper.modelToLatLon(-mapper.widthMm / 2, -mapper.heightMm / 2),
			mapper.modelToLatLon(mapper.widthMm / 2, -mapper.heightMm / 2),
			mapper.modelToLatLon(mapper.widthMm / 2, mapper.heightMm / 2),
			mapper.modelToLatLon(-mapper.widthMm / 2, mapper.heightMm / 2)
		];
		var north = -Infinity, south = Infinity, east = -Infinity, west = Infinity;
		for (var i = 0; i < geo.length; i++) {
			north = Math.max(north, geo[i].lat);
			south = Math.min(south, geo[i].lat);
			east = Math.max(east, geo[i].lon);
			west = Math.min(west, geo[i].lon);
		}
		return { north: north, south: south, east: east, west: west };
	}

	function chooseGrid(widthMm, heightMm, requestedSpacingMm) {
		var spacing = requestedSpacingMm > 0 ? requestedSpacingMm : 0.5;
		var cols, rows;
		for (;;) {
			cols = Math.max(2, Math.ceil(widthMm / spacing) + 1);
			rows = Math.max(2, Math.ceil(heightMm / spacing) + 1);
			if (cols * rows <= MAX_GRID_CELLS && Math.max(cols, rows) <= MAX_GRID_SIDE) break;
			spacing *= 1.15;
		}
		return { cols: cols, rows: rows, spacingMm: spacing };
	}

	function terrainLatLons(mapper, grid, widthMm, heightMm) {
		var out = new Float64Array(grid.cols * grid.rows * 2);
		var k = 0;
		for (var j = 0; j < grid.rows; j++) {
			var y = heightMm / 2 - heightMm * j / (grid.rows - 1);
			for (var i = 0; i < grid.cols; i++) {
				var x = -widthMm / 2 + widthMm * i / (grid.cols - 1);
				var ll = mapper.modelToLatLon(x, y);
				out[k++] = ll.lat;
				out[k++] = ll.lon;
			}
		}
		return out;
	}

	// -------------------------------------------------------------- colorizer
	function Colorizer(palette, mode, cols, rows, widthMm, heightMm) {
		this.palette = palette.slice();
		this.mode = mode;
		this.cols = cols;
		this.rows = rows;
		this.widthMm = widthMm;
		this.heightMm = heightMm;
		this.paletteR = [];
		this.paletteG = [];
		this.paletteB = [];
		for (var i = 0; i < palette.length; i++) {
			this.paletteR.push((palette[i] >> 16) & 255);
			this.paletteG.push((palette[i] >> 8) & 255);
			this.paletteB.push(palette[i] & 255);
		}
		this.gridColorIndices = new Int32Array(cols * rows);
		this.gridSourceRgb = new Int32Array(cols * rows);
	}

	Colorizer.prototype.nearestIndex = function (r, g, b) {
		var best = 0, bestDist = Infinity;
		for (var i = 0; i < this.palette.length; i++) {
			var dr = r - this.paletteR[i];
			var dg = g - this.paletteG[i];
			var db = b - this.paletteB[i];
			var d = dr * dr + dg * dg + db * db;
			if (d < bestDist) { bestDist = d; best = i; }
		}
		return best;
	};

	Colorizer.prototype.nearestIndexRgb = function (rgb) {
		return this.nearestIndex((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255);
	};

	Colorizer.prototype.prepare = function (sampleFrame, onProgress) {
		var n = this.cols * this.rows;
		var src = new Int32Array(n);
		for (var j = 0; j < this.rows; j++) {
			if (onProgress && (j & 31) === 0) onProgress(j / this.rows);
			var v = this.rows > 1 ? j / (this.rows - 1) : 0.5;
			for (var i = 0; i < this.cols; i++) {
				var u = this.cols > 1 ? i / (this.cols - 1) : 0.5;
				var c = sampleFrame(u, v) & 0xFFFFFF;
				this.gridSourceRgb[j * this.cols + i] = c;
				src[j * this.cols + i] = c;
			}
		}
		if (this.mode === 'palette') {
			for (var k = 0; k < n; k++) this.gridColorIndices[k] = this.nearestIndexRgb(src[k]);
			return;
		}
		// Serpentine Floyd-Steinberg error diffusion over the frame grid.
		var work = new Float32Array(n * 3);
		for (var q = 0; q < n; q++) {
			work[q * 3] = (src[q] >> 16) & 255;
			work[q * 3 + 1] = (src[q] >> 8) & 255;
			work[q * 3 + 2] = src[q] & 255;
		}
		var self = this;
		function diffuse(x, y, factor, er, eg, eb) {
			if (x < 0 || x >= self.cols || y < 0 || y >= self.rows) return;
			var off = (y * self.cols + x) * 3;
			work[off] += er * factor;
			work[off + 1] += eg * factor;
			work[off + 2] += eb * factor;
		}
		for (var y = 0; y < this.rows; y++) {
			var ltr = (y & 1) === 0;
			var xStart = ltr ? 0 : this.cols - 1;
			var xEnd = ltr ? this.cols : -1;
			var step = ltr ? 1 : -1;
			for (var x = xStart; x !== xEnd; x += step) {
				var idx = y * this.cols + x;
				var off = idx * 3;
				var r = Math.min(255, Math.max(0, work[off]));
				var g = Math.min(255, Math.max(0, work[off + 1]));
				var b = Math.min(255, Math.max(0, work[off + 2]));
				var pi = this.nearestIndex(r, g, b);
				this.gridColorIndices[idx] = pi;
				var er = r - this.paletteR[pi];
				var eg = g - this.paletteG[pi];
				var eb = b - this.paletteB[pi];
				diffuse(x + step, y, 7 / 16, er, eg, eb);
				diffuse(x - step, y + 1, 3 / 16, er, eg, eb);
				diffuse(x, y + 1, 5 / 16, er, eg, eb);
				diffuse(x + step, y + 1, 1 / 16, er, eg, eb);
			}
		}
	};

	Colorizer.prototype.colorIndexAtModelPoint = function (xMm, yMm, sampleFrame) {
		var u = (xMm + this.widthMm / 2) / this.widthMm;
		var v = (this.heightMm / 2 - yMm) / this.heightMm;
		if (this.mode !== 'palette' && this.cols > 0 && this.rows > 0) {
			var ci = Math.round(u * (this.cols - 1));
			var cj = Math.round(v * (this.rows - 1));
			ci = Math.min(this.cols - 1, Math.max(0, ci));
			cj = Math.min(this.rows - 1, Math.max(0, cj));
			return this.gridColorIndices[cj * this.cols + ci];
		}
		return this.nearestIndexRgb(sampleFrame(u, v));
	};

	Colorizer.prototype.averageColorIndex = function (points, sampleFrame) {
		if (!points.length) return 0;
		var r = 0, g = 0, b = 0, cx = 0, cy = 0;
		for (var i = 0; i < points.length; i++) {
			var p = points[i];
			cx += p.x; cy += p.y;
			var u = Math.min(1, Math.max(0, (p.x + this.widthMm / 2) / this.widthMm));
			var v = Math.min(1, Math.max(0, (this.heightMm / 2 - p.y) / this.heightMm));
			var c = sampleFrame(u, v);
			r += (c >> 16) & 255; g += (c >> 8) & 255; b += c & 255;
		}
		var n = points.length;
		if (this.mode !== 'palette' && this.cols > 0 && this.rows > 0) {
			cx /= n; cy /= n;
			var pu = Math.min(1, Math.max(0, (cx + this.widthMm / 2) / this.widthMm));
			var pv = Math.min(1, Math.max(0, (this.heightMm / 2 - cy) / this.heightMm));
			var ci = Math.min(this.cols - 1, Math.max(0, Math.round(pu * (this.cols - 1))));
			var cj = Math.min(this.rows - 1, Math.max(0, Math.round(pv * (this.rows - 1))));
			return this.gridColorIndices[cj * this.cols + ci];
		}
		return this.nearestIndex(r / n, g / n, b / n);
	};

	// ---------------------------------------------------------------- terrain
	function TerrainSurface(cols, rows, widthMm, heightMm) {
		this.cols = cols;
		this.rows = rows;
		this.widthMm = widthMm;
		this.heightMm = heightMm;
		this.zValues = new Float32Array(0);
		this.maxZ = 0;
	}

	TerrainSurface.prototype.zAt = function (xMm, yMm) {
		if (!this.zValues.length) return 0;
		var u = Math.min(1, Math.max(0, (xMm + this.widthMm / 2) / this.widthMm));
		var v = Math.min(1, Math.max(0, (this.heightMm / 2 - yMm) / this.heightMm));
		var cf = u * (this.cols - 1), rf = v * (this.rows - 1);
		var c0 = Math.min(this.cols - 1, Math.max(0, Math.floor(cf)));
		var r0 = Math.min(this.rows - 1, Math.max(0, Math.floor(rf)));
		var c1 = Math.min(this.cols - 1, c0 + 1);
		var r1 = Math.min(this.rows - 1, r0 + 1);
		var tx = cf - c0, ty = rf - r0;
		var z00 = this.zValues[r0 * this.cols + c0];
		var z10 = this.zValues[r0 * this.cols + c1];
		var z01 = this.zValues[r1 * this.cols + c0];
		var z11 = this.zValues[r1 * this.cols + c1];
		var top = z00 + (z10 - z00) * tx;
		var bottom = z01 + (z11 - z01) * tx;
		return top + (bottom - top) * ty;
	};

	function majority(a, b, c) {
		return (a === b || a === c) ? a : (b === c ? b : a);
	}

	function buildTerrain(mesh, surface, widthMm, heightMm, baseThicknessMm,
	                       mmPerMeter, minElevationM, heights, colorizer) {
		var cols = surface.cols, rows = surface.rows;
		var zValues = new Float32Array(cols * rows);
		var maxZ = 0;
		for (var j = 0; j < rows; j++) {
			for (var i = 0; i < cols; i++) {
				var h = heights[j * cols + i];
				var dz = isFinite(h) ? Math.max(0, h - minElevationM) * mmPerMeter : 0;
				var z = baseThicknessMm + dz;
				zValues[j * cols + i] = z;
				if (z > maxZ) maxZ = z;
			}
		}
		surface.zValues = zValues;
		surface.maxZ = maxZ;

		var grid = new Int32Array(cols * rows);
		for (var rj = 0; rj < rows; rj++) {
			var y = rows > 1 ? heightMm / 2 - heightMm * rj / (rows - 1) : 0;
			for (var ci = 0; ci < cols; ci++) {
				var x = cols > 1 ? -widthMm / 2 + widthMm * ci / (cols - 1) : 0;
				grid[rj * cols + ci] = mesh.addVertex(x, y, zValues[rj * cols + ci]);
			}
		}
		var cidx = colorizer.gridColorIndices;
		for (var j2 = 0; j2 < rows - 1; j2++) {
			for (var i2 = 0; i2 < cols - 1; i2++) {
				var ia = j2 * cols + i2, ib = ia + 1, id = ia + cols, ic = id + 1;
				var a = grid[ia], b = grid[ib], c = grid[ic], d = grid[id];
				mesh.addTriangle(a, d, c, majority(cidx[ia], cidx[id], cidx[ic]));
				mesh.addTriangle(a, c, b, majority(cidx[ia], cidx[ic], cidx[ib]));
			}
		}
		var perim = [];
		for (var p1 = 0; p1 < cols; p1++) perim.push((rows - 1) * cols + p1);
		for (var p2 = rows - 2; p2 >= 0; p2--) perim.push(p2 * cols + (cols - 1));
		for (var p3 = cols - 2; p3 >= 0; p3--) perim.push(p3);
		for (var p4 = 1; p4 < rows - 1; p4++) perim.push(p4 * cols);
		var bottomIdx = new Int32Array(perim.length);
		for (var p = 0; p < perim.length; p++) {
			var vi = grid[perim[p]] * 3;
			bottomIdx[p] = mesh.addVertex(mesh.vertices[vi], mesh.vertices[vi + 1], 0);
		}
		for (var e = 0; e < perim.length; e++) {
			var n = (e + 1) % perim.length;
			var topI = grid[perim[e]], topN = grid[perim[n]];
			var botI = bottomIdx[e], botN = bottomIdx[n];
			var color = cidx[perim[e]];
			mesh.addTriangle(botI, botN, topN, color);
			mesh.addTriangle(botI, topN, topI, color);
		}
		// Flat bottom cap: a fan from a centre vertex to every perimeter
		// bottom edge. Reusing the wall bottom vertices and their exact edge
		// subdivision keeps the mesh closed (including long subdivided edges).
		var centerBottom = mesh.addVertex(0, 0, 0);
		var sr = 0, sg = 0, sb = 0;
		for (var q = 0; q < perim.length; q++) {
			var c2 = colorizer.gridSourceRgb[perim[q]];
			sr += (c2 >> 16) & 255; sg += (c2 >> 8) & 255; sb += c2 & 255;
		}
		var nn = Math.max(1, perim.length);
		var bottomColor = colorizer.nearestIndex(sr / nn, sg / nn, sb / nn);
		for (var cf = 0; cf < perim.length; cf++) {
			var cn = (cf + 1) % perim.length;
			mesh.addTriangle(centerBottom, bottomIdx[cn], bottomIdx[cf], bottomColor);
		}
		return maxZ;
	}

	// --------------------------------------------------------------- buildings
	var APEX_ROOFS = { pyramidal: true, cone: true, dome: true, onion: true, round: true };

	function parseLength(text) {
		if (text == null) return null;
		var match = /^\s*([0-9]+(?:[.,][0-9]+)?)\s*([a-zA-Z']*)\s*$/.exec(String(text));
		if (!match) return null;
		var value = parseFloat(match[1].replace(',', '.'));
		if (!isFinite(value)) return null;
		switch (match[2].toLowerCase()) {
			case '': case 'm': case 'meter': case 'meters': case 'metre': case 'metres': return value;
			case 'ft': case 'feet': case "'": return value * 0.3048;
			case 'km': return value * 1000;
			case 'cm': return value / 100;
			default: return value;
		}
	}

	function parseNumber(text) {
		if (text == null) return null;
		var cleaned = String(text).trim().replace(/°$/, '').trim();
		var match = /^([0-9]+(?:[.,][0-9]+)?)/.exec(cleaned);
		if (!match) return null;
		var value = parseFloat(match[1].replace(',', '.'));
		return isFinite(value) ? value : null;
	}

	function isFlatShape(shape) {
		var s = String(shape || '').toLowerCase();
		return s === '' || s === 'flat';
	}

	function parseBuildingShape(tags, isPart) {
		var shape = String(tags['roof:shape'] || 'flat').trim().toLowerCase() || 'flat';
		var heightRaw = parseLength(tags.height);
		var heightFound = heightRaw != null;
		var height = heightFound ? heightRaw : 3.0;
		var levelsRaw = parseNumber(tags['building:levels']);
		var levelsFound = levelsRaw != null && levelsRaw > 0;
		if (isPart && !heightFound && !levelsFound) return null;
		if (heightFound && height <= 0) return null;
		var levelHeight = 3.0;
		if (levelsFound) {
			if (!heightFound) height = levelsRaw * levelHeight;
			else if (levelsRaw > 0) levelHeight = height / levelsRaw;
		}
		if (!heightFound && !levelsFound) height = 3.0;
		var roofHeightFound = false;
		var roofHeight = 0;
		var rh = parseLength(tags['roof:height']);
		if (rh != null) { roofHeight = rh; roofHeightFound = true; }
		var rl = parseNumber(tags['roof:levels']);
		if (!roofHeightFound && rl != null && rl > 0) { roofHeight = rl * levelHeight; roofHeightFound = true; }
		var roofAngle = parseNumber(tags['roof:angle']);
		var flat = isFlatShape(shape);
		if (!flat) {
			if (!roofHeightFound) roofHeight = levelHeight;
			if (heightFound) height = Math.max(0.1, height - roofHeight);
		}
		return {
			wallHeightM: Math.max(0.1, height),
			roofHeightM: flat ? 0 : Math.max(0, roofHeight),
			roofShape: shape,
			roofAngleDeg: roofAngle
		};
	}

	function signedArea(points) {
		var sum = 0;
		for (var i = 0; i < points.length; i++) {
			var a = points[i], b = points[(i + 1) % points.length];
			sum += a.x * b.y - b.x * a.y;
		}
		return sum * 0.5;
	}

	function removeClosingDuplicate(points) {
		var out = [];
		for (var i = 0; i < points.length; i++) {
			var p = points[i];
			if (!out.length || Math.abs(out[out.length - 1].x - p.x) > 1e-9 ||
				Math.abs(out[out.length - 1].y - p.y) > 1e-9) out.push(p);
		}
		if (out.length > 1 && Math.abs(out[0].x - out[out.length - 1].x) < 1e-9 &&
			Math.abs(out[0].y - out[out.length - 1].y) < 1e-9) out.pop();
		return out;
	}

	function normalizeRing(points) {
		var out = removeClosingDuplicate(points);
		if (signedArea(out) < 0) out.reverse();
		return out;
	}

	function clipEdge(poly, inside, intersect) {
		var out = [];
		if (!poly.length) return out;
		var prev = poly[poly.length - 1];
		var prevIn = inside(prev);
		for (var i = 0; i < poly.length; i++) {
			var cur = poly[i];
			var curIn = inside(cur);
			if (curIn) {
				if (!prevIn) out.push(intersect(prev, cur));
				out.push(cur);
			} else if (prevIn) {
				out.push(intersect(prev, cur));
			}
			prev = cur;
			prevIn = curIn;
		}
		return out;
	}

	function intersectVertical(a, b, x) {
		var dx = b.x - a.x;
		var t = Math.abs(dx) < 1e-12 ? 0 : (x - a.x) / dx;
		return { x: x, y: a.y + (b.y - a.y) * t };
	}

	function intersectHorizontal(a, b, y) {
		var dy = b.y - a.y;
		var t = Math.abs(dy) < 1e-12 ? 0 : (y - a.y) / dy;
		return { x: a.x + (b.x - a.x) * t, y: y };
	}

	function clipToRect(points, minX, maxX, minY, maxY) {
		var poly = points.slice();
		poly = clipEdge(poly, function (p) { return p.x >= minX; }, function (a, b) { return intersectVertical(a, b, minX); });
		poly = clipEdge(poly, function (p) { return p.x <= maxX; }, function (a, b) { return intersectVertical(a, b, maxX); });
		poly = clipEdge(poly, function (p) { return p.y >= minY; }, function (a, b) { return intersectHorizontal(a, b, minY); });
		poly = clipEdge(poly, function (p) { return p.y <= maxY; }, function (a, b) { return intersectHorizontal(a, b, maxY); });
		return poly;
	}

	function pointInTriangle(p, a, b, c) {
		var d1 = (p.x - b.x) * (a.y - b.y) - (a.x - b.x) * (p.y - b.y);
		var d2 = (p.x - c.x) * (b.y - c.y) - (b.x - c.x) * (p.y - c.y);
		var d3 = (p.x - a.x) * (c.y - a.y) - (c.x - a.x) * (p.y - a.y);
		var hasNeg = d1 < -1e-12 || d2 < -1e-12 || d3 < -1e-12;
		var hasPos = d1 > 1e-12 || d2 > 1e-12 || d3 > 1e-12;
		return !(hasNeg && hasPos);
	}

	/** Ear clipping for a simple CCW polygon; returns index triples into ccw. */
	function triangulate(ccw) {
		var n = ccw.length;
		if (n < 3) return [];
		var idx = [];
		for (var i = 0; i < n; i++) idx.push(i);
		var result = [];
		var guard = 0;
		while (idx.length > 3 && guard < n * n * 2) {
			guard++;
			var clipped = false;
			for (var k = 0; k < idx.length; k++) {
				var i0 = idx[(k + idx.length - 1) % idx.length];
				var i1 = idx[k];
				var i2 = idx[(k + 1) % idx.length];
				var a = ccw[i0], b = ccw[i1], c = ccw[i2];
				var cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
				if (cross <= 1e-12) continue;
				var contains = false;
				for (var j = 0; j < idx.length; j++) {
					var ji = idx[j];
					if (ji === i0 || ji === i1 || ji === i2) continue;
					if (pointInTriangle(ccw[ji], a, b, c)) { contains = true; break; }
				}
				if (contains) continue;
				result.push([i0, i1, i2]);
				idx.splice(k, 1);
				clipped = true;
				break;
			}
			if (!clipped) break;
		}
		if (idx.length === 3) {
			var p0 = ccw[idx[0]], p1 = ccw[idx[1]], p2 = ccw[idx[2]];
			var cr = (p1.x - p0.x) * (p2.y - p1.y) - (p1.y - p0.y) * (p2.x - p1.x);
			if (cr > 0) result.push([idx[0], idx[1], idx[2]]);
			else result.push([idx[0], idx[2], idx[1]]);
		} else if (idx.length > 3) {
			for (var f = 1; f < idx.length - 1; f++) result.push([idx[0], idx[f], idx[f + 1]]);
		}
		return result;
	}

	function buildBuildings(mesh, polygons, mapper, surface, request, colorizer, sampleFrame) {
		var width = request.mapWidthMm, height = request.mapHeightMm;
		var mmPerMeter = 1000 / request.scaleDenominator * request.verticalExaggeration;
		var minX = -width / 2, maxX = width / 2;
		var minY = -height / 2, maxY = height / 2;
		var points = polygons.points, offsets = polygons.offsets, attrs = polygons.attributes;
		var count = 0;
		for (var bi = 0; bi < attrs.length; bi++) {
			var tags = attrs[bi] || {};
			var buildingVal = tags.building;
			var partVal = tags['building:part'];
			var isPart = partVal != null && partVal !== 'no';
			var isBuilding = buildingVal != null && buildingVal !== 'no' && buildingVal !== 'construction';
			if (!isBuilding && !isPart) continue;
			var shape = parseBuildingShape(tags, isPart);
			if (!shape) continue;
			var start = offsets[bi], end = offsets[bi + 1];
			var ring = [];
			var outside = false;
			for (var pi = start; pi < end; pi++) {
				var m = mapper.latLonToModel(points[pi * 2], points[pi * 2 + 1]);
				if (!m) { outside = true; break; }
				ring.push({ x: m[0], y: m[1] });
			}
			if (outside || ring.length < 3) continue;
			ring = normalizeRing(ring);
			ring = clipToRect(ring, minX, maxX, minY, maxY);
			if (ring.length < 3) continue;
			ring = normalizeRing(ring);
			if (ring.length < 3 || Math.abs(signedArea(ring)) < 1e-6) continue;

			var minTerrainZ = Infinity, maxTerrainZ = -Infinity;
			for (var ri = 0; ri < ring.length; ri++) {
				var tz = surface.zAt(ring[ri].x, ring[ri].y);
				if (tz < minTerrainZ) minTerrainZ = tz;
				if (tz > maxTerrainZ) maxTerrainZ = tz;
			}
			if (minTerrainZ === Infinity) continue;
			var baseZ = Math.max(0, minTerrainZ - 1.0);
			var wallHmm = shape.wallHeightM * mmPerMeter;
			var roofHmm = shape.roofHeightM * mmPerMeter;
			if (roofHmm <= 0 && shape.roofAngleDeg != null && !isFlatShape(shape.roofShape)) {
				var spanX = -Infinity, spanY = -Infinity, minXr = Infinity, minYr = Infinity;
				for (var si = 0; si < ring.length; si++) {
					spanX = Math.max(spanX, ring[si].x); minXr = Math.min(minXr, ring[si].x);
					spanY = Math.max(spanY, ring[si].y); minYr = Math.min(minYr, ring[si].y);
				}
				var angle = Math.min(75, Math.max(5, shape.roofAngleDeg));
				roofHmm = Math.tan(angle * Math.PI / 180) * Math.min(spanX - minXr, spanY - minYr) * 0.5 * mmPerMeter;
			}
			var effectiveEave = maxTerrainZ + Math.max(0.25, wallHmm);
			var effectiveTop = effectiveEave + Math.max(0, roofHmm);
			var baseIdx = [], eaveIdx = [];
			for (var vi = 0; vi < ring.length; vi++) {
				baseIdx.push(mesh.addVertex(ring[vi].x, ring[vi].y, baseZ));
				eaveIdx.push(mesh.addVertex(ring[vi].x, ring[vi].y, effectiveEave));
			}
			var wallColor = colorizer.averageColorIndex(ring, sampleFrame);
			for (var wi = 0; wi < ring.length; wi++) {
				var wn = (wi + 1) % ring.length;
				mesh.addTriangle(baseIdx[wi], baseIdx[wn], eaveIdx[wn], wallColor);
				mesh.addTriangle(baseIdx[wi], eaveIdx[wn], eaveIdx[wi], wallColor);
			}
			var bottomTris = triangulate(ring);
			for (var bt = 0; bt < bottomTris.length; bt++) {
				var btri = bottomTris[bt];
				mesh.addTriangle(baseIdx[btri[0]], baseIdx[btri[2]], baseIdx[btri[1]], wallColor);
			}
			var flat = isFlatShape(shape.roofShape) || roofHmm <= 1e-9;
			if (flat) {
				for (var ft = 0; ft < bottomTris.length; ft++) {
					var tri = bottomTris[ft];
					var cx = (ring[tri[0]].x + ring[tri[1]].x + ring[tri[2]].x) / 3;
					var cy = (ring[tri[0]].y + ring[tri[1]].y + ring[tri[2]].y) / 3;
					mesh.addTriangle(eaveIdx[tri[0]], eaveIdx[tri[1]], eaveIdx[tri[2]],
						colorizer.colorIndexAtModelPoint(cx, cy, sampleFrame));
				}
			} else if (APEX_ROOFS[shape.roofShape.toLowerCase()]) {
				var acx = 0, acy = 0;
				for (var ai = 0; ai < ring.length; ai++) { acx += ring[ai].x; acy += ring[ai].y; }
				acx /= ring.length; acy /= ring.length;
				var apexIdx = mesh.addVertex(acx, acy, effectiveTop);
				for (var ap = 0; ap < ring.length; ap++) {
					var an = (ap + 1) % ring.length;
					var amx = (ring[ap].x + ring[an].x + acx) / 3;
					var amy = (ring[ap].y + ring[an].y + acy) / 3;
					mesh.addTriangle(eaveIdx[ap], eaveIdx[an], apexIdx,
						colorizer.colorIndexAtModelPoint(amx, amy, sampleFrame));
				}
			} else {
				var rcx = 0, rcy = 0;
				for (var ci = 0; ci < ring.length; ci++) { rcx += ring[ci].x; rcy += ring[ci].y; }
				rcx /= ring.length; rcy /= ring.length;
				var inset = 0.42;
				var inner = [];
				for (var ii = 0; ii < ring.length; ii++) {
					inner.push({ x: rcx + (ring[ii].x - rcx) * inset, y: rcy + (ring[ii].y - rcy) * inset });
				}
				if (Math.abs(signedArea(inner)) < 1e-6) {
					var apex2 = mesh.addVertex(rcx, rcy, effectiveTop);
					for (var a2 = 0; a2 < ring.length; a2++) {
						var a2n = (a2 + 1) % ring.length;
						mesh.addTriangle(eaveIdx[a2], eaveIdx[a2n], apex2,
							colorizer.colorIndexAtModelPoint((ring[a2].x + ring[a2n].x + rcx) / 3,
								(ring[a2].y + ring[a2n].y + rcy) / 3, sampleFrame));
					}
				} else {
					var innerIdx = [];
					for (var inI = 0; inI < inner.length; inI++) {
						innerIdx.push(mesh.addVertex(inner[inI].x, inner[inI].y, effectiveTop));
					}
					for (var ir = 0; ir < ring.length; ir++) {
						var irn = (ir + 1) % ring.length;
						mesh.addTriangle(eaveIdx[ir], eaveIdx[irn], innerIdx[irn],
							colorizer.colorIndexAtModelPoint(
								(ring[ir].x + ring[irn].x + inner[irn].x) / 3,
								(ring[ir].y + ring[irn].y + inner[irn].y) / 3, sampleFrame));
						mesh.addTriangle(eaveIdx[ir], innerIdx[irn], innerIdx[ir],
							colorizer.colorIndexAtModelPoint(
								(ring[ir].x + inner[irn].x + inner[ir].x) / 3,
								(ring[ir].y + inner[irn].y + inner[ir].y) / 3, sampleFrame));
					}
					var capTris = triangulate(inner);
					for (var ct = 0; ct < capTris.length; ct++) {
						var ct3 = capTris[ct];
						mesh.addTriangle(innerIdx[ct3[0]], innerIdx[ct3[1]], innerIdx[ct3[2]],
							colorizer.colorIndexAtModelPoint(
								(inner[ct3[0]].x + inner[ct3[1]].x + inner[ct3[2]].x) / 3,
								(inner[ct3[0]].y + inner[ct3[1]].y + inner[ct3[2]].y) / 3, sampleFrame));
					}
				}
			}
			count++;
		}
		return count;
	}

	// ------------------------------------------------------------- STL writer
	function fmtNum(v) {
		if (!isFinite(v)) return '0';
		var n = Math.round(v * 10000);
		if (n === 0) return '0';
		var sign = n < 0 ? '-' : '';
		n = Math.abs(n);
		var whole = Math.floor(n / 10000);
		var frac = n % 10000;
		if (!frac) return sign + whole;
		var f = ('0000' + frac).slice(-4).replace(/0+$/, '');
		return sign + whole + '.' + f;
	}

	function* writeStlChunks(meshes, chunkBytes) {
		var totalTriangles = 0;
		for (var m = 0; m < meshes.length; m++) totalTriangles += meshes[m].tCount;
		var header = new Uint8Array(84);
		var tag = 'OsmAnd TopoPrint 3D model';
		for (var h = 0; h < tag.length && h < 80; h++) header[h] = tag.charCodeAt(h);
		new DataView(header.buffer).setUint32(80, totalTriangles, true);
		yield header;

		var maxTris = Math.max(1, Math.floor((chunkBytes || 262144) / 50));
		var batch = new Uint8Array(maxTris * 50);
		var dv = new DataView(batch.buffer);
		var used = 0;
		function flush() {
			if (!used) return null;
			var out = batch.slice(0, used);
			used = 0;
			return out;
		}
		for (var mi = 0; mi < meshes.length; mi++) {
			var mesh = meshes[mi];
			var v = mesh.vertices, idx = mesh.indices;
			for (var t = 0; t < mesh.tCount; t++) {
				var ai = idx[t * 3] * 3, bi = idx[t * 3 + 1] * 3, ci = idx[t * 3 + 2] * 3;
				var ax = v[ai], ay = v[ai + 1], az = v[ai + 2];
				var bx = v[bi], by = v[bi + 1], bz = v[bi + 2];
				var cx = v[ci], cy = v[ci + 1], cz = v[ci + 2];
				var ux = bx - ax, uy = by - ay, uz = bz - az;
				var wx = cx - ax, wy = cy - ay, wz = cz - az;
				var nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
				var len = Math.sqrt(nx * nx + ny * ny + nz * nz);
				if (len > 1e-12) { nx /= len; ny /= len; nz /= len; } else { nx = ny = nz = 0; }
				var o = used;
				dv.setFloat32(o, nx, true); dv.setFloat32(o + 4, ny, true); dv.setFloat32(o + 8, nz, true);
				dv.setFloat32(o + 12, ax, true); dv.setFloat32(o + 16, ay, true); dv.setFloat32(o + 20, az, true);
				dv.setFloat32(o + 24, bx, true); dv.setFloat32(o + 28, by, true); dv.setFloat32(o + 32, bz, true);
				dv.setFloat32(o + 36, cx, true); dv.setFloat32(o + 40, cy, true); dv.setFloat32(o + 44, cz, true);
				dv.setUint16(o + 48, 0, true);
				used += 50;
				if (used >= batch.length) {
					var chunk = flush();
					if (chunk) yield chunk;
				}
			}
		}
		var tail = flush();
		if (tail) yield tail;
	}

	// -------------------------------------------------------------- 3MF writer
	var CRC_TABLE = (function () {
		var table = new Uint32Array(256);
		for (var n = 0; n < 256; n++) {
			var c = n;
			for (var k = 0; k < 8; k++) c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)) >>> 0;
			table[n] = c >>> 0;
		}
		return table;
	})();

	function crc32Update(crc, bytes) {
		var c = crc >>> 0;
		for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
		return c >>> 0;
	}

	function xmlEscape(s) {
		return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;').replace(/'/g, '&apos;');
	}

	function* modelXmlChunks(paletteHex, title, objects) {
		var CHARS = 200000;
		var encoder = new TextEncoder();
		var buf = [];
		var bufLen = 0;
		function add(s) {
			buf.push(s);
			bufLen += s.length;
		}
		function* flush() {
			if (!bufLen) return;
			var text = buf.join('');
			buf = []; bufLen = 0;
			var bytes = encoder.encode(text);
			// Split very large UTF-8 batches to keep each bridge write small.
			var part = 256 * 1024;
			for (var i = 0; i < bytes.length; i += part) {
				yield bytes.subarray(i, Math.min(bytes.length, i + part));
			}
		}
		add('<?xml version="1.0" encoding="UTF-8"?>');
		add('<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">');
		add('<metadata name="Title">' + xmlEscape(title || '') + '</metadata>');
		add('<metadata name="Application">OsmAnd TopoPrint</metadata><resources><m:colorgroup id="1">');
		for (var c = 0; c < paletteHex.length; c++) add('<m:color color="' + paletteHex[c] + '"/>');
		add('</m:colorgroup>');
		for (var oi = 0; oi < objects.length; oi++) {
			var obj = objects[oi];
			var mesh = obj.mesh;
			var id = oi + 2;
			add('<object id="' + id + '" type="model" name="' + xmlEscape(obj.name) + '"><mesh><vertices>');
			var v = mesh.vertices;
			for (var vi = 0; vi < mesh.vCount; vi++) {
				var off = vi * 3;
				add('<vertex x="' + fmtNum(v[off]) + '" y="' + fmtNum(v[off + 1]) + '" z="' + fmtNum(v[off + 2]) + '"/>');
				if (bufLen >= CHARS) yield* flush();
			}
			add('</vertices><triangles>');
			var idx = mesh.indices, cols = mesh.colors, paletteSize = paletteHex.length;
			for (var ti = 0; ti < mesh.tCount; ti++) {
				var col = cols[ti];
				if (col < 0 || col >= paletteSize) col = 0;
				add('<triangle v1="' + idx[ti * 3] + '" v2="' + idx[ti * 3 + 1] + '" v3="' + idx[ti * 3 + 2] +
					'" pid="1" p1="' + col + '" p2="' + col + '" p3="' + col + '"/>');
				if (bufLen >= CHARS) yield* flush();
			}
			add('</triangles></mesh></object>');
		}
		add('</resources><build>');
		for (var bi = 0; bi < objects.length; bi++) add('<item objectid="' + (bi + 2) + '"/>');
		add('</build></model>');
		yield* flush();
	}

	function* write3mfChunks(paletteHex, title, terrain, buildings, chunkBytes) {
		var encoder = new TextEncoder();
		var entries = [
			{ name: '[Content_Types].xml', chunks: [encoder.encode(
				'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
				'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
				'<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')] },
			{ name: '_rels/.rels', chunks: [encoder.encode(
				'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
				'<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')] }
		];
		var objects = [];
		if (terrain && terrain.tCount > 0) objects.push({ name: 'terrain', mesh: terrain });
		if (buildings && buildings.tCount > 0) objects.push({ name: 'buildings', mesh: buildings });
		var xml = modelXmlChunks(paletteHex, title, objects);
		var modelChunks = [];
		var next = xml.next();
		while (!next.done) { modelChunks.push(next.value); next = xml.next(); }
		entries.push({ name: '3D/3dmodel.model', chunks: modelChunks });

		var central = [];
		var offset = 0;
		for (var e = 0; e < entries.length; e++) {
			var nameBytes = encoder.encode(entries[e].name);
			var local = new Uint8Array(30 + nameBytes.length);
			var ldv = new DataView(local.buffer);
			ldv.setUint32(0, 0x04034b50, true);
			ldv.setUint16(4, 20, true);
			ldv.setUint16(6, 0x0808, true); // data descriptor + UTF-8
			ldv.setUint16(8, 0, true); // stored
			ldv.setUint16(10, 0, true);
			ldv.setUint16(12, 0, true);
			ldv.setUint32(14, 0, true);
			ldv.setUint32(18, 0, true);
			ldv.setUint32(22, 0, true);
			ldv.setUint16(26, nameBytes.length, true);
			ldv.setUint16(28, 0, true);
			local.set(nameBytes, 30);
			yield local;
			var localOffset = offset;
			offset += local.length;
			var crc = 0xFFFFFFFF, size = 0;
			var chunks = entries[e].chunks;
			for (var c = 0; c < chunks.length; c++) {
				var bytes = chunks[c];
				crc = crc32Update(crc, bytes);
				size += bytes.length;
				offset += bytes.length;
				yield bytes;
			}
			crc = (crc ^ 0xFFFFFFFF) >>> 0;
			var desc = new Uint8Array(16);
			var ddv = new DataView(desc.buffer);
			ddv.setUint32(0, 0x08074b50, true);
			ddv.setUint32(4, crc, true);
			ddv.setUint32(8, size, true);
			ddv.setUint32(12, size, true);
			yield desc;
			offset += desc.length;
			central.push({ nameBytes: nameBytes, crc: crc, size: size, offset: localOffset });
		}
		var cdStart = offset;
		for (var cd = 0; cd < central.length; cd++) {
			var ce = central[cd];
			var ch = new Uint8Array(46 + ce.nameBytes.length);
			var cdv = new DataView(ch.buffer);
			cdv.setUint32(0, 0x02014b50, true);
			cdv.setUint16(4, 20, true);
			cdv.setUint16(6, 20, true);
			cdv.setUint16(8, 0x0808, true);
			cdv.setUint16(10, 0, true);
			cdv.setUint16(12, 0, true);
			cdv.setUint16(14, 0, true);
			cdv.setUint32(16, ce.crc, true);
			cdv.setUint32(20, ce.size, true);
			cdv.setUint32(24, ce.size, true);
			cdv.setUint16(28, ce.nameBytes.length, true);
			cdv.setUint16(30, 0, true);
			cdv.setUint16(32, 0, true);
			cdv.setUint16(34, 0, true);
			cdv.setUint16(36, 0, true);
			cdv.setUint32(38, 0, true);
			cdv.setUint32(42, ce.offset, true);
			ch.set(ce.nameBytes, 46);
			yield ch;
			offset += ch.length;
		}
		var cdSize = offset - cdStart;
		var eocd = new Uint8Array(22);
		var edv = new DataView(eocd.buffer);
		edv.setUint32(0, 0x06054b50, true);
		edv.setUint16(4, 0, true);
		edv.setUint16(6, 0, true);
		edv.setUint16(8, central.length, true);
		edv.setUint16(10, central.length, true);
		edv.setUint32(12, cdSize, true);
		edv.setUint32(16, cdStart, true);
		edv.setUint16(20, 0, true);
		yield eocd;
	}

	var api = {
		MAX_GRID_CELLS: MAX_GRID_CELLS,
		bytesToBase64: bytesToBase64,
		base64ToBytes: base64ToBytes,
		encodeFloat64Pairs: encodeFloat64Pairs,
		decodeFloat32Base64: decodeFloat32Base64,
		decodePolygons: decodePolygons,
		Mesh: Mesh,
		GeoMapper: GeoMapper,
		frameBounds: frameBounds,
		chooseGrid: chooseGrid,
		terrainLatLons: terrainLatLons,
		Colorizer: Colorizer,
		TerrainSurface: TerrainSurface,
		buildTerrain: buildTerrain,
		buildBuildings: buildBuildings,
		parseBuildingShape: parseBuildingShape,
		parseLength: parseLength,
		triangulate: triangulate,
		writeStlChunks: writeStlChunks,
		write3mfChunks: write3mfChunks,
		fmtNum: fmtNum
	};
	if (typeof module !== 'undefined' && module.exports) {
		module.exports = api;
	}
	root.TopoPrintModel3D = api;
})(typeof window !== 'undefined' ? window : globalThis);
