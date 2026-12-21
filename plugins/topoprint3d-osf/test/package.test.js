'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const pluginDir = path.join(__dirname, '..');

test('TopoPrint 3D OSF registers its own plugin and extension', () => {
	const itemsJson = execFileSync('unzip', ['-p', 'topoprint3d.osf', 'items.json'], {
		cwd: pluginDir,
		encoding: 'utf8'
	});
	const items = JSON.parse(itemsJson).items;
	const plugin = items.find(item => item.type === 'PLUGIN');
	assert.equal(plugin.pluginId, 'topoprint3d');
	const files = items.filter(item => item.type === 'FILE')
		.map(item => ({ file: item.file, subtype: item.subtype }));
	assert.deepEqual(files, [
		{ file: 'extensions/topoprint3d', subtype: 'other' },
		{ file: 'plugins/topoprint3d', subtype: 'other' }
	]);
	const quick = items.find(item => item.type === 'QUICK_ACTIONS');
	assert.equal(quick.pluginId, 'topoprint3d');
	assert.equal(quick.items[0].actionType, 'extension.open');
	assert.equal(JSON.parse(quick.items[0].params).extension, 'topoprint3d');

	// The packaged extension must not lag behind the source files.
	for (const rel of [
		'extensions/topoprint3d/manifest.json',
		'extensions/topoprint3d/index.html',
		'extensions/topoprint3d/style.css',
		'extensions/topoprint3d/app.js',
		'extensions/topoprint3d/model3d.js'
	]) {
		const packaged = execFileSync('unzip', ['-p', 'topoprint3d.osf', rel], { cwd: pluginDir });
		const source = fs.readFileSync(path.join(pluginDir, rel));
		assert.ok(packaged.equals(source), `${rel} in topoprint3d.osf matches source`);
	}
});
