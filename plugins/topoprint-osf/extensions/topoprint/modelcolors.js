'use strict';
/**
 * Printing palette helpers for the TopoPrint 3D model export.
 * Pure JS so the same parsing/validation runs in Node tests and the WebView.
 */
(function (root) {
	var WCMYK = ['#FFFFFF', '#00FFFF', '#FF00FF', '#FFFF00', '#000000'];
	var DEFAULT_PALETTE = [
		'#000000', '#FFFFFF', '#2E7D32', '#1976D2',
		'#FBC02D', '#8D6E63', '#E53935', '#9E9E9E'
	];
	var MAX_DITHER_COLORS = 10;

	/**
	 * Parses a comma/space/newline separated color list. Accepts #RRGGBB,
	 * RRGGBB and #RGB shorthand; normalizes to uppercase #RRGGBB.
	 * Returns { colors, error }; error is a user-facing English string.
	 */
	function parse(text, maxColors) {
		var raw = String(text == null ? '' : text).trim();
		if (!raw) return { colors: [], error: 'Enter at least one color' };
		var tokens = raw.split(/[\s,;]+/).filter(function (token) { return token.length > 0; });
		var colors = [];
		for (var i = 0; i < tokens.length; i++) {
			var normalized = normalize(tokens[i]);
			if (!normalized) {
				return { colors: [], error: 'Invalid color "' + tokens[i] + '" (use #RRGGBB)' };
			}
			if (colors.indexOf(normalized) < 0) colors.push(normalized);
		}
		if (colors.length < 2) {
			return { colors: colors, error: 'Use at least 2 colors' };
		}
		if (maxColors && colors.length > maxColors) {
			return { colors: colors, error: 'Use at most ' + maxColors + ' colors' };
		}
		return { colors: colors, error: null };
	}

	function normalize(token) {
		var s = String(token == null ? '' : token).trim().replace(/^#/, '');
		if (/^[0-9a-fA-F]{3}$/.test(s)) {
			s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
		}
		if (!/^[0-9a-fA-F]{6}$/.test(s)) return null;
		return '#' + s.toUpperCase();
	}

	function format(colors) {
		return (colors || []).join(',');
	}

	function effectivePalette(mode, customText) {
		if (mode === 'wcmyk') return { colors: WCMYK.slice(), error: null };
		var parsed = parse(customText, mode === 'dither' ? MAX_DITHER_COLORS : 32);
		if (parsed.error) return { colors: [], error: parsed.error };
		return { colors: parsed.colors, error: null };
	}

	var api = {
		WCMYK: WCMYK,
		DEFAULT_PALETTE: DEFAULT_PALETTE,
		MAX_DITHER_COLORS: MAX_DITHER_COLORS,
		parse: parse,
		normalize: normalize,
		format: format,
		effectivePalette: effectivePalette
	};
	if (typeof module !== 'undefined' && module.exports) {
		module.exports = api;
	}
	root.TopoPrintModelColors = api;
})(typeof window !== 'undefined' ? window : globalThis);
