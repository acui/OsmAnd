'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const ModelColors = require('../extensions/topoprint/modelcolors.js');

test('parses normalized uppercase hex colors and deduplicates', () => {
	const result = ModelColors.parse('#fff, 00ffff\nff00ff #ffff00', 10);
	assert.equal(result.error, null);
	assert.deepEqual(result.colors, ['#FFFFFF', '#00FFFF', '#FF00FF', '#FFFF00']);
});

test('rejects invalid colors and enforces the dither color cap', () => {
	assert.match(ModelColors.parse('#12345').error, /Invalid color/);
	assert.match(ModelColors.parse('#000000').error, /at least 2/);
	const eleven = Array.from({ length: 11 }, (_, i) => '#' + (i + 1).toString(16).padStart(2, '0').repeat(3)).join(',');
	assert.match(ModelColors.parse(eleven, 10).error, /at most 10/);
	assert.equal(ModelColors.parse(eleven, 11).error, null);
});

test('effective palette handles WCMYK and custom modes', () => {
	assert.deepEqual(ModelColors.effectivePalette('wcmyk', '').colors, ModelColors.WCMYK);
	const custom = ModelColors.effectivePalette('palette', '#000000,#ffffff');
	assert.equal(custom.error, null);
	assert.deepEqual(custom.colors, ['#000000', '#FFFFFF']);
	const dither = ModelColors.effectivePalette('dither', '#000000');
	assert.match(dither.error, /at least 2/);
});
