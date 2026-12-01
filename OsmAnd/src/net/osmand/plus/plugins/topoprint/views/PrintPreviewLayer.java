package net.osmand.plus.plugins.topoprint.views;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PointF;
import android.graphics.Typeface;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import net.osmand.core.android.MapRendererView;
import net.osmand.core.jni.FColorARGB;
import net.osmand.core.jni.PointI;
import net.osmand.core.jni.QVectorPointI;
import net.osmand.core.jni.VectorLine;
import net.osmand.core.jni.VectorLineBuilder;
import net.osmand.core.jni.VectorLinesCollection;
import net.osmand.data.LatLon;
import net.osmand.data.QuadPoint;
import net.osmand.data.RotatedTileBox;
import net.osmand.plus.OsmandApplication;
import net.osmand.plus.R;
import net.osmand.plus.plugins.topoprint.PrintParameters;
import net.osmand.plus.plugins.topoprint.TopoPrintPlugin;
import net.osmand.plus.plugins.topoprint.compose.UtmCoordinate;
import net.osmand.plus.plugins.topoprint.compose.UtmMath;
import net.osmand.plus.utils.AndroidUtils;
import net.osmand.plus.utils.NativeUtilities;
import net.osmand.plus.views.layers.base.OsmandMapLayer;
import net.osmand.plus.views.layers.base.OsmandMapLayer.DrawSettings;

/**
 * Overlays the map with a semi-transparent frame marking the area that will be
 * covered by the printed map. The frame is computed from the current map
 * center in UTM coordinates, so its edges stay aligned with the UTM grid of
 * the future printout. Moving or zooming the map re-frames the selection live.
 */
public class PrintPreviewLayer extends OsmandMapLayer {

	private static final int FRAME_STROKE_COLOR_DAY = Color.rgb(51, 51, 51);
	private static final int FRAME_STROKE_COLOR_NIGHT = Color.WHITE;
	private static final int FRAME_FILL_COLOR_DAY = Color.argb(48, 255, 255, 255);
	private static final int FRAME_FILL_COLOR_NIGHT = Color.argb(48, 0, 0, 0);
	private static final int CORNER_COLOR = Color.rgb(255, 136, 0);

	/** Per-edge ring subdivisions so the draped line can sample the heightmap between corners. */
	private static final int FRAME_SUBDIVISIONS_PER_EDGE = 64;

	private final OsmandApplication app;
	private final TopoPrintPlugin plugin;

	private final Paint framePaint = new Paint();
	private final Paint fillPaint = new Paint();
	private final Paint cornerPaint = new Paint();
	private final Paint labelPaint = new Paint();
	private final Path framePath = new Path();

	private VectorLinesCollection vectorLinesCollection;
	private VectorLine frameLine;

	// The frame the draped ring was last built for: the ring is expensive
	// (257 JNI-marshalled points + a core-side symbol rebuild) and onDraw
	// runs at frame rate while panning — rebuild it only when it moves.
	private LatLon lastFrameCenter;
	private double lastFrameWidthMeters;
	private double lastFrameHeightMeters;

	public PrintPreviewLayer(@NonNull Context context, @NonNull TopoPrintPlugin plugin) {
		super(context);
		app = (OsmandApplication) context.getApplicationContext();
		this.plugin = plugin;

		framePaint.setStyle(Paint.Style.STROKE);
		framePaint.setAntiAlias(true);
		framePaint.setStrokeWidth(AndroidUtils.dpToPx(app, 2f));

		fillPaint.setStyle(Paint.Style.FILL);

		cornerPaint.setStyle(Paint.Style.FILL);
		cornerPaint.setAntiAlias(true);
		cornerPaint.setColor(CORNER_COLOR);

		labelPaint.setAntiAlias(true);
		labelPaint.setTypeface(Typeface.DEFAULT_BOLD);
		labelPaint.setTextSize(AndroidUtils.dpToPx(app, 12f));
		labelPaint.setShadowLayer(AndroidUtils.dpToPx(app, 2f), 0, 0, Color.BLACK);
	}

	@Override
	public void onDraw(@NonNull Canvas canvas, @NonNull RotatedTileBox tb, @Nullable DrawSettings drawSettings) {
		if (!plugin.isActive() || !plugin.PREVIEW.get()) {
			hideFrameLine();
			return;
		}
		boolean nightMode = drawSettings != null && drawSettings.isNightMode();
		framePaint.setColor(nightMode ? FRAME_STROKE_COLOR_NIGHT : FRAME_STROKE_COLOR_DAY);
		fillPaint.setColor(nightMode ? FRAME_FILL_COLOR_NIGHT : FRAME_FILL_COLOR_DAY);
		labelPaint.setColor(nightMode ? FRAME_STROKE_COLOR_NIGHT : FRAME_STROKE_COLOR_DAY);

		PrintParameters params = plugin.getPrintParameters();
		LatLon center = tb.getCenterLatLon();
		UtmCoordinate centerUtm;
		try {
			centerUtm = UtmMath.INSTANCE.fromLatLon(center.getLatitude(), center.getLongitude());
		} catch (Exception e) {
			return;
		}
		double halfWidthMeters = params.getMapWidthMeters() / 2;
		double halfHeightMeters = params.getMapHeightMeters() / 2;

		LatLon[] corners = {
				toLatLon(centerUtm, centerUtm.getEasting() - halfWidthMeters, centerUtm.getNorthing() + halfHeightMeters),
				toLatLon(centerUtm, centerUtm.getEasting() + halfWidthMeters, centerUtm.getNorthing() + halfHeightMeters),
				toLatLon(centerUtm, centerUtm.getEasting() + halfWidthMeters, centerUtm.getNorthing() - halfHeightMeters),
				toLatLon(centerUtm, centerUtm.getEasting() - halfWidthMeters, centerUtm.getNorthing() - halfHeightMeters)
		};

		framePath.reset();
		for (int i = 0; i < corners.length; i++) {
			PointF point = getPixelFromLatLon(tb, corners[i]);
			if (point == null) {
				return;
			}
			if (i == 0) {
				framePath.moveTo(point.x, point.y);
			} else {
				framePath.lineTo(point.x, point.y);
			}
		}
		framePath.close();

		canvas.drawPath(framePath, fillPaint);

		// The frame stroke is drawn by the core as a terrain-draped vector
		// line (same mechanism the coordinate grid uses to follow the
		// relief); the flat canvas stroke stays only as a fallback for the
		// v1 engine / missing renderer.
		if (!updateFrameLine(corners, nightMode, center, params)) {
			canvas.drawPath(framePath, framePaint);
		}

		drawCornerHandles(canvas, tb, corners);
		drawCenterCross(canvas, tb);
		drawLabel(canvas, tb, params);
	}

	/**
	 * Draws the frame ring as a core vector line that hugs the terrain: the
	 * on-surface vector shader samples the heightmap at every ring vertex,
	 * so the ring is subdivided finely enough for the relief to be followed
	 * between the corners. Returns false when the native renderer is not
	 * available.
	 */
	private boolean updateFrameLine(@NonNull LatLon[] corners, boolean nightMode,
			@NonNull LatLon center, @NonNull PrintParameters params) {
		MapRendererView mapRenderer = getMapRenderer();
		if (mapRenderer == null) {
			return false;
		}
		if (vectorLinesCollection == null) {
			vectorLinesCollection = new VectorLinesCollection();
			VectorLineBuilder builder = new VectorLineBuilder();
			builder.setBaseOrder(getPointsOrder() - 10);
			builder.setLineId(1);
			// VectorLine width unit: the core multiplies by screenScale/8, so
			// a constant 8*2 = 16 yields a 2 dp stroke on any density
			// (dpToPx here would scale twice — very thick on the phone).
			builder.setLineWidth(16.0);
			builder.setIsHidden(true);
			frameLine = builder.buildAndAddToCollection(vectorLinesCollection);
		}
		if (!mapRenderer.hasSymbolsProvider(vectorLinesCollection)) {
			mapRenderer.addSymbolsProvider(vectorLinesCollection);
		}
		// Rebuild the 257-point ring only when the frame actually moved:
		// onDraw runs at frame rate while panning, and every setPoints()
		// costs a core-side symbol rebuild.
		boolean frameMoved = lastFrameCenter == null
				|| lastFrameWidthMeters != params.getMapWidthMeters()
				|| lastFrameHeightMeters != params.getMapHeightMeters()
				|| Math.abs(lastFrameCenter.getLatitude() - center.getLatitude()) > 1e-6
				|| Math.abs(lastFrameCenter.getLongitude() - center.getLongitude()) > 1e-6;
		if (frameMoved) {
			lastFrameCenter = center;
			lastFrameWidthMeters = params.getMapWidthMeters();
			lastFrameHeightMeters = params.getMapHeightMeters();
			QVectorPointI points = new QVectorPointI();
			for (int edge = 0; edge < corners.length; edge++) {
				LatLon from = corners[edge];
				LatLon to = corners[(edge + 1) % corners.length];
				PointI from31 = NativeUtilities.getPoint31FromLatLon(from);
				PointI to31 = NativeUtilities.getPoint31FromLatLon(to);
				for (int i = 0; i < FRAME_SUBDIVISIONS_PER_EDGE; i++) {
					double t = (double) i / FRAME_SUBDIVISIONS_PER_EDGE;
					points.add(new PointI(
							(int) Math.round(from31.getX() + (to31.getX() - from31.getX()) * t),
							(int) Math.round(from31.getY() + (to31.getY() - from31.getY()) * t)));
				}
			}
			points.add(points.get(0)); // close the ring
			frameLine.setPoints(points);
		}
		int color = nightMode ? FRAME_STROKE_COLOR_NIGHT : FRAME_STROKE_COLOR_DAY;
		frameLine.setFillColor(new FColorARGB(
				Color.alpha(color) / 255f, Color.red(color) / 255f,
				Color.green(color) / 255f, Color.blue(color) / 255f));
		frameLine.setIsHidden(false);
		return true;
	}

	private void hideFrameLine() {
		if (frameLine != null) {
			frameLine.setIsHidden(true);
		}
		lastFrameCenter = null;
	}

	@Override
	public void destroyLayer() {
		hideFrameLine();
		MapRendererView mapRenderer = getMapRenderer();
		if (mapRenderer != null && vectorLinesCollection != null
				&& mapRenderer.hasSymbolsProvider(vectorLinesCollection)) {
			mapRenderer.removeSymbolsProvider(vectorLinesCollection);
		}
		vectorLinesCollection = null;
		frameLine = null;
	}

	private void drawCornerHandles(@NonNull Canvas canvas, @NonNull RotatedTileBox tb, @NonNull LatLon[] corners) {
		float radius = AndroidUtils.dpToPx(app, 4f);
		for (LatLon corner : corners) {
			PointF point = getPixelFromLatLon(tb, corner);
			if (point != null) {
				canvas.drawCircle(point.x, point.y, radius, cornerPaint);
			}
		}
	}

	private void drawCenterCross(@NonNull Canvas canvas, @NonNull RotatedTileBox tb) {
		QuadPoint center = tb.getCenterPixelPoint();
		float arm = AndroidUtils.dpToPx(app, 8f);
		canvas.drawLine(center.x - arm, center.y, center.x + arm, center.y, framePaint);
		canvas.drawLine(center.x, center.y - arm, center.x, center.y + arm, framePaint);
	}

	private void drawLabel(@NonNull Canvas canvas, @NonNull RotatedTileBox tb, @NonNull PrintParameters params) {
		String scaleLabel = app.getString(R.string.ltr_or_rtl_combine_via_colon,
				"1", String.valueOf(params.getScaleDenominator()));
		String extentLabel = app.getString(R.string.ltr_or_rtl_combine_via_space,
				String.valueOf(params.getMapWidthMeters() / 1000), "km");
		String label = app.getString(R.string.ltr_or_rtl_combine_via_space, scaleLabel, extentLabel);
		float textWidth = labelPaint.measureText(label);
		float x = tb.getPixWidth() / 2f - textWidth / 2f;
		float y = tb.getPixHeight() / 2f - AndroidUtils.dpToPx(app, 16f);
		canvas.drawText(label, x, y, labelPaint);
	}

	@Nullable
	private static LatLon toLatLon(@NonNull UtmCoordinate template, double easting, double northing) {
		try {
			kotlin.Pair<Double, Double> latLon = UtmMath.INSTANCE.toLatLon(
					new UtmCoordinate(template.getZoneNumber(), template.getZoneLetter(),
							easting, northing));
			return new LatLon(latLon.getFirst(), latLon.getSecond());
		} catch (Exception e) {
			return null;
		}
	}

	@Nullable
	private PointF getPixelFromLatLon(@NonNull RotatedTileBox tb, @NonNull LatLon latLon) {
		return NativeUtilities.getElevatedPixelFromLatLon(getMapRenderer(), tb, latLon);
	}

	@Override
	public boolean drawInScreenPixels() {
		return true;
	}
}
