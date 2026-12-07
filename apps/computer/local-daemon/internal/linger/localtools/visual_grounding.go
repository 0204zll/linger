package localtools

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"math"
	"strconv"
	"strings"
)

const (
	// optimalScreenshotMaxEdge caps delivered full-frame screenshots along the
	// long edge so high-DPI and wide displays do not inflate vision token counts
	// while keeping UI controls sharp for visual grounding.
	optimalScreenshotMaxEdge = 1280

	// maxDecodeImagePixels bounds pre-decode image dimensions (width*height)
	// before allocating full RGBA buffers so compressed decompression bombs
	// (such as 4096x16384 full-page JPEGs) cannot spike daemon memory.
	maxDecodeImagePixels int64 = 25_000_000

	// zoomTargetDisplayEdge upscales small region crops up to 4x (capped here)
	// so dense controls, canvas grids, and coordinate labels occupy full vision
	// encoder patches.
	zoomTargetDisplayEdge = 720
	zoomMaxUpscaleFactor  = 4.0

	// visualPNGMaxBytes enforces a hard delivered byte cap on annotated and
	// zoomed frames; compact frames stay lossless PNG while larger frames fall
	// back to JPEG (and downscale if necessary) so responses stay within 200 KiB.
	visualPNGMaxBytes = 200 * 1024

	somGridMin         = 2
	somGridMax         = 12
	somLegendCellLimit = 48
	zoomMaxPadding     = 200

	// maxZoomSourceBytes bounds total raw unscaled source buffers retained in
	// memory for v.zoom crops within one uiExecution.
	maxZoomSourceBytes = 16 * 1024 * 1024
)

type imageScaleInfo struct {
	LogicalWidth  int     `json:"logical_width"`
	LogicalHeight int     `json:"logical_height"`
	ImageWidth    int     `json:"image_width"`
	ImageHeight   int     `json:"image_height"`
	ScaleX        float64 `json:"scale_x"`
	ScaleY        float64 `json:"scale_y"`
	Scaled        bool    `json:"scaled"`
}

type visualRect struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type visualPoint struct {
	X int `json:"x"`
	Y int `json:"y"`
}

type visualTransformRequest struct {
	ImageID      string       `json:"image_id"`
	Crop         *visualRect  `json:"crop,omitempty"`
	ElementToken string       `json:"element_token,omitempty"`
	WindowOrigin *visualPoint `json:"window_origin,omitempty"`
	Padding      int          `json:"padding,omitempty"`
	SOM          bool         `json:"som,omitempty"`
	GridCols     int          `json:"grid_cols,omitempty"`
	GridRows     int          `json:"grid_rows,omitempty"`
	Rulers       *bool        `json:"rulers,omitempty"`
	Surface      string       `json:"surface,omitempty"`
}

type visualTransformResult struct {
	ImagePart       json.RawMessage
	LegendText      string
	LogicalCrop     image.Rectangle
	LogicalWidth    int
	LogicalHeight   int
	DeliveredWidth  int
	DeliveredHeight int
	GridCols        int
	GridRows        int
	HasSOM          bool
}

var errDecodePixelBudgetExceeded = errors.New("image dimensions exceed decode pixel budget")

// decodeImageBounded checks image dimensions via image.DecodeConfig before
// allocating pixel buffers, rejecting decompression bombs exceeding
// maxDecodeImagePixels.
func decodeImageBounded(raw []byte) (image.Image, string, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return nil, "", err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, "", errors.New("image has non-positive dimensions")
	}
	if int64(cfg.Width) > maxDecodeImagePixels/int64(cfg.Height) {
		return nil, "", fmt.Errorf("%w: %dx%d (max %d pixels)", errDecodePixelBudgetExceeded, cfg.Width, cfg.Height, maxDecodeImagePixels)
	}
	return image.Decode(bytes.NewReader(raw))
}

// optimalGroundingSize computes aspect-ratio-preserving dimensions whose long
// edge does not exceed maxEdge. Images already within maxEdge are unchanged.
func optimalGroundingSize(srcW, srcH, maxEdge int) (dstW, dstH int, scaled bool) {
	if srcW <= 0 || srcH <= 0 || maxEdge <= 0 {
		return srcW, srcH, false
	}
	longEdge := max(srcW, srcH)
	if longEdge <= maxEdge {
		return srcW, srcH, false
	}
	ratio := float64(maxEdge) / float64(longEdge)
	dstW = max(1, int(math.Round(float64(srcW)*ratio)))
	dstH = max(1, int(math.Round(float64(srcH)*ratio)))
	if dstW > maxEdge {
		dstW = maxEdge
	}
	if dstH > maxEdge {
		dstH = maxEdge
	}
	return dstW, dstH, dstW != srcW || dstH != srcH
}

// resizeImageRGBA resizes src to (dstW, dstH) using downscaleImage when
// shrinking and clean bilinear interpolation when enlarging.
func resizeImageRGBA(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	srcW, srcH := sb.Dx(), sb.Dy()
	if dstW <= 0 || dstH <= 0 || srcW <= 0 || srcH <= 0 {
		return image.NewRGBA(image.Rect(0, 0, max(1, dstW), max(1, dstH)))
	}
	if dstW == srcW && dstH == srcH {
		dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
		draw.Draw(dst, dst.Bounds(), src, sb.Min, draw.Src)
		return dst
	}
	if dstW <= srcW && dstH <= srcH {
		return downscaleImage(src, dstW, dstH)
	}
	rgba := image.NewRGBA(image.Rect(0, 0, srcW, srcH))
	draw.Draw(rgba, rgba.Bounds(), src, sb.Min, draw.Src)
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	xRatio := float64(srcW) / float64(dstW)
	yRatio := float64(srcH) / float64(dstH)
	for dy := range dstH {
		sy := (float64(dy)+0.5)*yRatio - 0.5
		y0 := max(0, int(math.Floor(sy)))
		y1 := min(srcH-1, y0+1)
		wy := sy - float64(y0)
		if wy < 0 {
			wy = 0
		}
		invWy := 1 - wy
		row0 := y0 * rgba.Stride
		row1 := y1 * rgba.Stride
		outRow := dy * dst.Stride
		for dx := range dstW {
			sx := (float64(dx)+0.5)*xRatio - 0.5
			x0 := max(0, int(math.Floor(sx)))
			x1 := min(srcW-1, x0+1)
			wx := sx - float64(x0)
			if wx < 0 {
				wx = 0
			}
			invWx := 1 - wx
			i00 := row0 + x0*4
			i10 := row0 + x1*4
			i01 := row1 + x0*4
			i11 := row1 + x1*4
			out := outRow + dx*4
			for c := range 4 {
				top := float64(rgba.Pix[i00+c])*invWx + float64(rgba.Pix[i10+c])*wx
				bot := float64(rgba.Pix[i01+c])*invWx + float64(rgba.Pix[i11+c])*wx
				val := top*invWy + bot*wy + 0.5
				if val < 0 {
					dst.Pix[out+c] = 0
				} else if val > 255 {
					dst.Pix[out+c] = 255
				} else {
					dst.Pix[out+c] = uint8(val)
				}
			}
		}
	}
	return dst
}

// prepareOptimalImagePart scales oversized screenshots to optimalScreenshotMaxEdge
// while returning the original raw bytes and logical dimensions so zoom crops
// retain full source resolution. Images already within maxEdge preserve existing
// PNG/JPEG compaction semantics.
func prepareOptimalImagePart(part json.RawMessage, maxEdge int, surface string, isViewport bool) (deliveredPart json.RawMessage, info imageScaleInfo, rawSource []byte, scaleNote string, ok bool, err error) {
	var imgPart struct {
		Type     string `json:"type"`
		MimeType string `json:"mimeType"`
		Data     string `json:"data"`
	}
	if json.Unmarshal(part, &imgPart) != nil || imgPart.Type != "image" || imgPart.Data == "" {
		return part, imageScaleInfo{}, nil, "", false, nil
	}
	rawBytes, decErr := base64.StdEncoding.DecodeString(imgPart.Data)
	if decErr != nil {
		return part, imageScaleInfo{}, nil, "", false, nil
	}
	decoded, format, decodeErr := decodeImageBounded(rawBytes)
	if decodeErr != nil {
		if errors.Is(decodeErr, errDecodePixelBudgetExceeded) {
			return nil, imageScaleInfo{}, nil, "", false, decodeErr
		}
		return part, imageScaleInfo{}, nil, "", false, nil
	}
	srcW, srcH := decoded.Bounds().Dx(), decoded.Bounds().Dy()
	if srcW <= 0 || srcH <= 0 {
		return part, imageScaleInfo{}, nil, "", false, nil
	}
	dstW, dstH, scaled := optimalGroundingSize(srcW, srcH, maxEdge)
	info = imageScaleInfo{
		LogicalWidth:  srcW,
		LogicalHeight: srcH,
		ImageWidth:    dstW,
		ImageHeight:   dstH,
		ScaleX:        float64(srcW) / float64(dstW),
		ScaleY:        float64(srcH) / float64(dstH),
		Scaled:        scaled,
	}
	if !scaled {
		deliveredPart = part
		if format == "png" && imgPart.MimeType == "image/png" {
			if compact, compactErr := compactDecodedPNG(decoded, len(rawBytes)); compactErr == nil {
				var fields map[string]json.RawMessage
				if json.Unmarshal(part, &fields) == nil {
					fields["mimeType"], _ = json.Marshal("image/jpeg")
					fields["data"], _ = json.Marshal(compact)
					if encodedPart, marshalErr := json.Marshal(fields); marshalErr == nil {
						deliveredPart = encodedPart
					}
				}
			}
		}
		return deliveredPart, info, rawBytes, "", true, nil
	}

	downscaled := downscaleImage(decoded, dstW, dstH)
	mimeType, encodedData, err := encodeCompactedImage(downscaled, screenshotJPEGQuality)
	if err != nil {
		return part, imageScaleInfo{
			LogicalWidth:  srcW,
			LogicalHeight: srcH,
			ImageWidth:    srcW,
			ImageHeight:   srcH,
			ScaleX:        1,
			ScaleY:        1,
			Scaled:        false,
		}, rawBytes, "", true, nil
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(part, &fields) != nil {
		return part, info, rawBytes, "", true, nil
	}
	fields["mimeType"], _ = json.Marshal(mimeType)
	fields["data"], _ = json.Marshal(encodedData)
	updated, err := json.Marshal(fields)
	if err != nil {
		return part, info, rawBytes, "", true, nil
	}
	switch {
	case isViewport:
		scaleNote = fmt.Sprintf(
			"Viewport screenshot: logical %dx%d CSS px (delivered scaled to %dx%d, scale=%.3fx/%.3fy). Pass full-viewport logical CSS coordinates (0..%d, 0..%d) to clickAt(x, y) or call v.zoom({x, y, width, height}, {som: true}) for a full-resolution crop.",
			srcW, srcH, dstW, dstH, info.ScaleX, info.ScaleY, srcW-1, srcH-1,
		)
	case surface == "desktop":
		scaleNote = fmt.Sprintf(
			"Screenshot: logical %dx%d px (delivered scaled to %dx%d, scale=%.3fx/%.3fy). Pass full-frame logical coordinates (0..%d, 0..%d) to click or v.zoom({x, y, width, height}, {som: true}).",
			srcW, srcH, dstW, dstH, info.ScaleX, info.ScaleY, srcW-1, srcH-1,
		)
	default:
		scaleNote = fmt.Sprintf(
			"Screenshot: source %dx%d px (delivered scaled to %dx%d, scale=%.3fx/%.3fy).",
			srcW, srcH, dstW, dstH, info.ScaleX, info.ScaleY,
		)
	}
	return updated, info, rawBytes, scaleNote, true, nil
}

func encodeCompactedImage(img image.Image, jpegQuality int) (mimeType, base64Data string, err error) {
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		return "", "", err
	}
	var jpegBuf bytes.Buffer
	if err := jpeg.Encode(&jpegBuf, img, &jpeg.Options{Quality: jpegQuality}); err == nil && jpegBuf.Len() < pngBuf.Len() {
		return "image/jpeg", base64.StdEncoding.EncodeToString(jpegBuf.Bytes()), nil
	}
	return "image/png", base64.StdEncoding.EncodeToString(pngBuf.Bytes()), nil
}

// encodeAnnotatedImage keeps compact annotated/zoomed frames lossless PNG up to
// visualPNGMaxBytes (200 KiB), and falls back to JPEG (and progressive
// downscaling if needed) so delivered encoded bytes strictly stay within cap.
func encodeAnnotatedImage(img image.Image) (mimeType, base64Data string, outW, outH int, err error) {
	return encodeAnnotatedImageWithCap(img, visualPNGMaxBytes)
}

func encodeAnnotatedImageWithCap(img image.Image, maxBytes int) (mimeType, base64Data string, outW, outH int, err error) {
	if maxBytes <= 0 {
		return "", "", 0, 0, errors.New("annotated image byte cap must be positive")
	}
	bounds := img.Bounds()
	outW, outH = bounds.Dx(), bounds.Dy()
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		return "", "", 0, 0, err
	}
	if pngBuf.Len() <= maxBytes {
		return "image/png", base64.StdEncoding.EncodeToString(pngBuf.Bytes()), outW, outH, nil
	}

	tryJPEG := func(src image.Image, qualities []int) (bool, []byte) {
		for _, q := range qualities {
			var jpegBuf bytes.Buffer
			if encErr := jpeg.Encode(&jpegBuf, src, &jpeg.Options{Quality: q}); encErr != nil {
				continue
			}
			raw := jpegBuf.Bytes()
			if len(raw) <= maxBytes {
				return true, raw
			}
		}
		return false, nil
	}

	if ok, raw := tryJPEG(img, []int{85, 75, 62}); ok {
		return "image/jpeg", base64.StdEncoding.EncodeToString(raw), outW, outH, nil
	}

	// Extreme high-entropy noise frames that still exceed maxBytes at Q62
	// downscale smoothly until the JPEG fits strictly within maxBytes. Never
	// return an encoded buffer exceeding maxBytes.
	cur := img
	for range 12 {
		cb := cur.Bounds()
		if cb.Dx() <= 32 && cb.Dy() <= 32 {
			break
		}
		nextW := max(1, int(math.Round(float64(cb.Dx())*0.80)))
		nextH := max(1, int(math.Round(float64(cb.Dy())*0.80)))
		if nextW == cb.Dx() && nextH == cb.Dy() {
			break
		}
		cur = downscaleImage(cur, nextW, nextH)
		if ok, raw := tryJPEG(cur, []int{72, 58, 45}); ok {
			return "image/jpeg", base64.StdEncoding.EncodeToString(raw), nextW, nextH, nil
		}
	}
	return "", "", 0, 0, fmt.Errorf("annotated image exceeds %d-byte cap after downscaling", maxBytes)
}

func validateAndClampCropRect(crop visualRect, padding, logicalW, logicalH int) (image.Rectangle, error) {
	if logicalW <= 0 || logicalH <= 0 {
		return image.Rectangle{}, errors.New("source image has invalid dimensions")
	}
	if crop.Width <= 0 || crop.Height <= 0 {
		return image.Rectangle{}, errors.New("zoom rect requires positive width and height")
	}
	if padding < 0 || padding > zoomMaxPadding {
		return image.Rectangle{}, fmt.Errorf("zoom padding must be between 0 and %d", zoomMaxPadding)
	}
	// Check intersection before applying padding so completely out-of-bounds
	// requests fail explicitly rather than silently cropping a distant edge.
	if crop.X >= logicalW || crop.Y >= logicalH || crop.X+crop.Width <= 0 || crop.Y+crop.Height <= 0 {
		return image.Rectangle{}, fmt.Errorf(
			"zoom rect {x:%d, y:%d, width:%d, height:%d} lies outside the %dx%d frame",
			crop.X, crop.Y, crop.Width, crop.Height, logicalW, logicalH,
		)
	}
	x0 := max(0, crop.X-padding)
	y0 := max(0, crop.Y-padding)
	x1 := min(logicalW, crop.X+crop.Width+padding)
	y1 := min(logicalH, crop.Y+crop.Height+padding)
	if x1 <= x0 || y1 <= y0 {
		return image.Rectangle{}, fmt.Errorf(
			"zoom rect {x:%d, y:%d, width:%d, height:%d} has empty intersection with the %dx%d frame",
			crop.X, crop.Y, crop.Width, crop.Height, logicalW, logicalH,
		)
	}
	return image.Rect(x0, y0, x1, y1), nil
}

func resolveSOMGridDimensions(req visualTransformRequest, cropW, cropH int, isCrop bool) (cols, rows int, drawGrid bool, err error) {
	if req.GridCols != 0 && (req.GridCols < somGridMin || req.GridCols > somGridMax) {
		return 0, 0, false, fmt.Errorf("grid columns must be between %d and %d", somGridMin, somGridMax)
	}
	if req.GridRows != 0 && (req.GridRows < somGridMin || req.GridRows > somGridMax) {
		return 0, 0, false, fmt.Errorf("grid rows must be between %d and %d", somGridMin, somGridMax)
	}
	if req.GridCols > 0 || req.GridRows > 0 {
		cols = req.GridCols
		rows = req.GridRows
		if cols == 0 {
			cols = rows
		}
		if rows == 0 {
			rows = cols
		}
		return cols, rows, true, nil
	}
	if !req.SOM {
		return 0, 0, false, nil
	}
	if isCrop {
		cols = clampInt(int(math.Round(float64(cropW)/80.0)), 4, 6)
		rows = clampInt(int(math.Round(float64(cropH)/80.0)), 4, 6)
		if cropW < 160 {
			cols = clampInt(cropW/40, somGridMin, 4)
		}
		if cropH < 160 {
			rows = clampInt(cropH/40, somGridMin, 4)
		}
		return cols, rows, true, nil
	}
	cols = clampInt(int(math.Round(float64(cropW)/160.0)), 4, 8)
	rows = clampInt(int(math.Round(float64(cropH)/150.0)), 3, 6)
	if cropW < 240 {
		cols = clampInt(cropW/60, somGridMin, 4)
	}
	if cropH < 240 {
		rows = clampInt(cropH/60, somGridMin, 4)
	}
	return cols, rows, true, nil
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// renderVisualTransform crops and/or overlays non-destructive coordinate rulers
// and Set-of-Mark grid labels purely on the Go image buffer without mutating
// any live page DOM or native window.
func renderVisualTransform(srcBytes []byte, logicalW, logicalH int, req visualTransformRequest) (*visualTransformResult, error) {
	if len(srcBytes) == 0 {
		return nil, errors.New("source image pixels are unavailable; capture or observe again")
	}
	decoded, _, err := decodeImageBounded(srcBytes)
	if err != nil {
		return nil, fmt.Errorf("failed to decode source image: %w", err)
	}
	sb := decoded.Bounds()
	physW, physH := sb.Dx(), sb.Dy()
	if physW <= 0 || physH <= 0 {
		return nil, errors.New("source image has empty bounds")
	}
	if logicalW <= 0 || logicalH <= 0 {
		logicalW, logicalH = physW, physH
	}

	isCrop := req.Crop != nil
	var logicalCrop image.Rectangle
	if isCrop {
		logicalCrop, err = validateAndClampCropRect(*req.Crop, req.Padding, logicalW, logicalH)
		if err != nil {
			return nil, err
		}
	} else {
		if req.Padding != 0 {
			return nil, errors.New("zoom padding requires a crop rectangle")
		}
		logicalCrop = image.Rect(0, 0, logicalW, logicalH)
	}

	cols, rows, drawGrid, err := resolveSOMGridDimensions(req, logicalCrop.Dx(), logicalCrop.Dy(), isCrop || req.Surface == "browser_element")
	if err != nil {
		return nil, err
	}
	drawRulers := drawGrid || isCrop
	if req.Rulers != nil {
		drawRulers = *req.Rulers
	}

	// Map logicalCrop into physical source pixel coordinates.
	physScaleX := float64(physW) / float64(logicalW)
	physScaleY := float64(physH) / float64(logicalH)
	px0 := clampInt(int(math.Floor(float64(logicalCrop.Min.X)*physScaleX)), 0, physW-1)
	py0 := clampInt(int(math.Floor(float64(logicalCrop.Min.Y)*physScaleY)), 0, physH-1)
	px1 := clampInt(int(math.Ceil(float64(logicalCrop.Max.X)*physScaleX)), px0+1, physW)
	py1 := clampInt(int(math.Ceil(float64(logicalCrop.Max.Y)*physScaleY)), py0+1, physH)

	cropRegion := image.NewRGBA(image.Rect(0, 0, px1-px0, py1-py0))
	draw.Draw(cropRegion, cropRegion.Bounds(), decoded, image.Pt(sb.Min.X+px0, sb.Min.Y+py0), draw.Src)

	cropPhysW, cropPhysH := cropRegion.Bounds().Dx(), cropRegion.Bounds().Dy()
	outW, outH := cropPhysW, cropPhysH
	upscaleEligible := isCrop || req.Surface == "browser_element"
	if max(cropPhysW, cropPhysH) > optimalScreenshotMaxEdge {
		outW, outH, _ = optimalGroundingSize(cropPhysW, cropPhysH, optimalScreenshotMaxEdge)
	} else if upscaleEligible && max(cropPhysW, cropPhysH) < zoomTargetDisplayEdge {
		factor := float64(zoomTargetDisplayEdge) / float64(max(cropPhysW, cropPhysH))
		if factor > zoomMaxUpscaleFactor {
			factor = zoomMaxUpscaleFactor
		}
		outW = max(1, int(math.Round(float64(cropPhysW)*factor)))
		outH = max(1, int(math.Round(float64(cropPhysH)*factor)))
	}

	canvas := resizeImageRGBA(cropRegion, outW, outH)

	if drawGrid {
		drawSOMGridOverlay(canvas, cols, rows)
	}
	if drawRulers {
		rulerCols, rulerRows := cols, rows
		if !drawGrid {
			rulerCols = clampInt(outW/120, 3, 6)
			rulerRows = clampInt(outH/120, 3, 6)
		}
		drawCoordinateRulers(canvas, logicalCrop, rulerCols, rulerRows, drawGrid)
	}

	mimeType, encodedData, finalW, finalH, err := encodeAnnotatedImage(canvas)
	if err != nil {
		return nil, fmt.Errorf("failed to encode transformed image: %w", err)
	}
	imagePart, err := json.Marshal(map[string]string{
		"type":     "image",
		"mimeType": mimeType,
		"data":     encodedData,
	})
	if err != nil {
		return nil, err
	}

	legend := formatVisualLegend(req.Surface, isCrop, req.WindowOrigin, logicalW, logicalH, logicalCrop, finalW, finalH, cols, rows, drawGrid, drawRulers)
	return &visualTransformResult{
		ImagePart:       imagePart,
		LegendText:      legend,
		LogicalCrop:     logicalCrop,
		LogicalWidth:    logicalW,
		LogicalHeight:   logicalH,
		DeliveredWidth:  finalW,
		DeliveredHeight: finalH,
		GridCols:        cols,
		GridRows:        rows,
		HasSOM:          drawGrid,
	}, nil
}

func formatVisualLegend(surface string, isCrop bool, winOrigin *visualPoint, logicalW, logicalH int, crop image.Rectangle, outW, outH, cols, rows int, drawGrid, drawRulers bool) string {
	var b strings.Builder
	xEnd := max(crop.Min.X, crop.Max.X-1)
	yEnd := max(crop.Min.Y, crop.Max.Y-1)
	switch surface {
	case "desktop":
		if isCrop {
			fmt.Fprintf(&b, "Zoom crop: logical window x=[%d..%d], y=[%d..%d] (%dx%d px, rendered %dx%d; full window %dx%d). Pass full-window logical (x, y) to v.click({x, y}).",
				crop.Min.X, xEnd, crop.Min.Y, yEnd, crop.Dx(), crop.Dy(), outW, outH, logicalW, logicalH)
		} else {
			fmt.Fprintf(&b, "Window frame: %dx%d logical px (rendered %dx%d). Pass full-window logical (x, y) to v.click({x, y}) or refine with v.zoom({x, y, width, height}, {som: true}).",
				logicalW, logicalH, outW, outH)
		}
	case "desktop_linux":
		originNote := ""
		if winOrigin != nil && (winOrigin.X != 0 || winOrigin.Y != 0) {
			originNote = fmt.Sprintf(", window origin +%d,+%d", winOrigin.X, winOrigin.Y)
		}
		if isCrop {
			fmt.Fprintf(&b, "Zoom crop: logical desktop x=[%d..%d], y=[%d..%d] (%dx%d px%s, rendered %dx%d; full desktop %dx%d). Pass full-desktop logical (x, y) to ui.computer.click({x, y}).",
				crop.Min.X, xEnd, crop.Min.Y, yEnd, crop.Dx(), crop.Dy(), originNote, outW, outH, logicalW, logicalH)
		} else {
			fmt.Fprintf(&b, "Desktop frame: %dx%d logical desktop px (rendered %dx%d). Pass full-desktop logical (x, y) to ui.computer.click({x, y}) or refine with v.zoom({x, y, width, height}, {som: true}).",
				logicalW, logicalH, outW, outH)
		}
	case "browser_element":
		fmt.Fprintf(&b, "Element preview: %dx%d element px (rendered %dx%d). Element previews are for inspection only and cannot authorize ui.clickAt; use v.capture({som: true}) or v.zoom({x, y, width, height}, {som: true}) for full-viewport clickAt(x, y) coordinates.",
			logicalW, logicalH, outW, outH)
	case "browser_fullpage":
		fmt.Fprintf(&b, "Full-page preview: %dx%d CSS document px (rendered %dx%d). Full-page screenshots are for visual inspection only and cannot authorize ui.clickAt; scroll and call v.capture({som: true}) for viewport coordinate clicks.",
			logicalW, logicalH, outW, outH)
	case "browser_fullpage_device":
		fmt.Fprintf(&b, "Full-page device-pixel preview: %dx%d device px (rendered %dx%d; device pixel scale may differ from CSS viewport coordinates). Full-page previews cannot authorize ui.clickAt; scroll and call v.capture({som: true}) for 1:1 CSS viewport coordinate clicks.",
			logicalW, logicalH, outW, outH)
	case "browser_device":
		fmt.Fprintf(&b, "Device-pixel preview: %dx%d device px (rendered %dx%d; device pixel scale may differ from CSS viewport coordinates). Previews cannot authorize ui.clickAt; call v.capture({som: true}) for 1:1 CSS viewport coordinate clicks.",
			logicalW, logicalH, outW, outH)
	case "browser_preview":
		fmt.Fprintf(&b, "Screenshot preview: %dx%d CSS px (rendered %dx%d). Previews cannot authorize ui.clickAt; call v.capture({som: true}) or v.zoom({x, y, width, height}, {som: true}) to click by viewport coordinates.",
			logicalW, logicalH, outW, outH)
	default:
		if isCrop {
			fmt.Fprintf(&b, "Zoom crop: logical viewport x=[%d..%d], y=[%d..%d] (%dx%d CSS px, rendered %dx%d; full viewport %dx%d). Click directly via ui.clickAt(x, y, {visual: 'always', som: true}) in the next call (do not call ui.page() before ui.clickAt).",
				crop.Min.X, xEnd, crop.Min.Y, yEnd, crop.Dx(), crop.Dy(), outW, outH, logicalW, logicalH)
		} else {
			fmt.Fprintf(&b, "Viewport frame: %dx%d logical CSS px (rendered %dx%d). Click directly via ui.clickAt(x, y, {visual: 'always', som: true}) (do not call ui.page() first) or refine with v.zoom({x, y, width, height}, {som: true}).",
				logicalW, logicalH, outW, outH)
		}
	}

	if !drawGrid {
		if drawRulers && surface != "browser_element" {
			b.WriteString(" Top yellow ruler shows logical X; left yellow ruler shows logical Y.")
		}
		return b.String()
	}

	cellW := crop.Dx() / cols
	cellH := crop.Dy() / rows
	fmt.Fprintf(&b, "\nSoM grid %dx%d (cell ~%dx%d):", cols, rows, max(1, cellW), max(1, cellH))
	b.WriteString("\nCols:")
	colCenters := make([]int, cols)
	for c := range cols {
		x0 := crop.Min.X + (c*crop.Dx())/cols
		x1 := crop.Min.X + ((c+1)*crop.Dx())/cols
		cx := (x0 + x1) / 2
		colCenters[c] = cx
		fmt.Fprintf(&b, " %s=x[%d..%d](cx=%d)", somColName(c), x0, max(x0, x1-1), cx)
	}
	b.WriteString("\nRows:")
	rowCenters := make([]int, rows)
	for r := range rows {
		y0 := crop.Min.Y + (r*crop.Dy())/rows
		y1 := crop.Min.Y + ((r+1)*crop.Dy())/rows
		cy := (y0 + y1) / 2
		rowCenters[r] = cy
		fmt.Fprintf(&b, " %d=y[%d..%d](cy=%d)", r+1, y0, max(y0, y1-1), cy)
	}
	if cols*rows <= somLegendCellLimit {
		b.WriteString("\nCenters:")
		for r := range rows {
			b.WriteByte('\n')
			for c := range cols {
				if c > 0 {
					b.WriteByte(' ')
				}
				fmt.Fprintf(&b, "%s%d=(%d,%d)", somColName(c), r+1, colCenters[c], rowCenters[r])
			}
		}
	}
	return b.String()
}

func somColName(col int) string {
	return string(rune('A' + col))
}

func drawSOMGridOverlay(img *image.RGBA, cols, rows int) {
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	if w < 8 || h < 8 || cols < 1 || rows < 1 {
		return
	}
	lineShadow := color.RGBA{R: 15, G: 23, B: 42, A: 135}
	lineAccent := color.RGBA{R: 14, G: 165, B: 233, A: 185}
	for c := 1; c < cols; c++ {
		x := (c * w) / cols
		drawVLineBlend(img, x-1, 0, h, lineShadow)
		drawVLineBlend(img, x, 0, h, lineAccent)
	}
	for r := 1; r < rows; r++ {
		y := (r * h) / rows
		drawHLineBlend(img, 0, w, y-1, lineShadow)
		drawHLineBlend(img, 0, w, y, lineAccent)
	}

	cellW := w / cols
	cellH := h / rows
	fontScale := 1
	if cellW >= 80 && cellH >= 64 {
		fontScale = 2
	}
	pillBg := color.RGBA{R: 15, G: 23, B: 42, A: 215}
	pillBorder := color.RGBA{R: 56, G: 189, B: 248, A: 230}
	pillFg := color.RGBA{R: 255, G: 255, B: 255, A: 255}

	type badgeSpec struct {
		scale, padX, padY, margin int
	}
	var specs []badgeSpec
	if fontScale == 2 {
		specs = []badgeSpec{{2, 4, 3, 3}, {1, 3, 2, 2}, {1, 2, 1, 1}}
	} else {
		specs = []badgeSpec{{1, 3, 2, 2}, {1, 2, 1, 1}}
	}

	for r := range rows {
		y0 := (r * h) / rows
		y1 := ((r + 1) * h) / rows
		cy := (y0 + y1) / 2
		for c := range cols {
			x0 := (c * w) / cols
			x1 := ((c + 1) * w) / cols
			cx := (x0 + x1) / 2
			label := somColName(c) + strconv.Itoa(r+1)
			for _, sp := range specs {
				tw, th := measureBitmapText(label, sp.scale)
				bw := tw + sp.padX*2
				bh := th + sp.padY*2
				bx := x1 - bw - sp.margin
				by := y1 - bh - sp.margin
				if bx < x0+1 || by < y0+1 {
					continue
				}
				// Never cover the cell center pixel (with a 1px clear buffer).
				if bx <= cx+1 && by <= cy+1 {
					continue
				}
				drawPillLabel(img, bx, by, label, sp.scale, sp.padX, sp.padY, pillBg, pillBorder, pillFg)
				break
			}
		}
	}
}

func drawCoordinateRulers(img *image.RGBA, logicalCrop image.Rectangle, cols, rows int, gridAlreadyDrawn bool) {
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	if w < 24 || h < 24 || cols < 1 || rows < 1 {
		return
	}
	fontScale := 1
	if w >= 520 && h >= 420 && w/cols >= 72 && h/rows >= 64 {
		fontScale = 2
	}
	padX, padY := 3, 2
	if fontScale == 2 {
		padX, padY = 4, 2
	}
	tickColor := color.RGBA{R: 250, G: 204, B: 21, A: 235}
	tickShadow := color.RGBA{R: 15, G: 23, B: 42, A: 190}
	pillBg := color.RGBA{R: 15, G: 23, B: 42, A: 225}
	pillBorder := color.RGBA{R: 250, G: 204, B: 21, A: 220}
	pillFg := color.RGBA{R: 254, G: 240, B: 138, A: 255}

	// Top ruler (logical X ticks).
	_, sampleH := measureBitmapText("0", fontScale)
	topBandH := sampleH + padY*2 + 4
	lastTopRight := -1
	for c := range cols {
		px := (c * w) / cols
		lx := logicalCrop.Min.X + (c*logicalCrop.Dx())/cols
		drawVLineBlend(img, px, 0, min(h, 8), tickColor)
		if !gridAlreadyDrawn && c > 0 {
			drawVLineBlend(img, px, 0, min(h, 12), tickShadow)
			drawVLineBlend(img, px+1, 0, min(h, 12), tickColor)
		}
		label := strconv.Itoa(lx)
		tw, _ := measureBitmapText(label, fontScale)
		bw := tw + padX*2
		bx := px + 3
		if bx+bw > w-2 {
			bx = w - bw - 2
		}
		if bx < 2 {
			bx = 2
		}
		if bx <= lastTopRight+4 {
			continue
		}
		drawPillLabel(img, bx, 2, label, fontScale, padX, padY, pillBg, pillBorder, pillFg)
		lastTopRight = bx + bw
	}

	// Left ruler (logical Y ticks), starting cleanly below the top ruler band.
	lastLeftBottom := topBandH
	for r := range rows {
		py := (r * h) / rows
		ly := logicalCrop.Min.Y + (r*logicalCrop.Dy())/rows
		drawHLineBlend(img, 0, min(w, 8), py, tickColor)
		if !gridAlreadyDrawn && r > 0 {
			drawHLineBlend(img, 0, min(w, 12), py, tickShadow)
			drawHLineBlend(img, 0, min(w, 12), py+1, tickColor)
		}
		label := strconv.Itoa(ly)
		_, th := measureBitmapText(label, fontScale)
		bh := th + padY*2
		by := py + 3
		if r == 0 && by < topBandH+2 {
			by = topBandH + 2
		}
		if by+bh > h-2 {
			by = h - bh - 2
		}
		if by <= lastLeftBottom+2 {
			continue
		}
		drawPillLabel(img, 2, by, label, fontScale, padX, padY, pillBg, pillBorder, pillFg)
		lastLeftBottom = by + bh
	}
}

func blendPixel(img *image.RGBA, x, y int, src color.RGBA) {
	b := img.Bounds()
	if x < b.Min.X || x >= b.Max.X || y < b.Min.Y || y >= b.Max.Y || src.A == 0 {
		return
	}
	off := img.PixOffset(x, y)
	if src.A == 255 {
		img.Pix[off+0] = src.R
		img.Pix[off+1] = src.G
		img.Pix[off+2] = src.B
		img.Pix[off+3] = 255
		return
	}
	sa := uint32(src.A)
	inv := 255 - sa
	img.Pix[off+0] = uint8((uint32(src.R)*sa + uint32(img.Pix[off+0])*inv + 127) / 255)
	img.Pix[off+1] = uint8((uint32(src.G)*sa + uint32(img.Pix[off+1])*inv + 127) / 255)
	img.Pix[off+2] = uint8((uint32(src.B)*sa + uint32(img.Pix[off+2])*inv + 127) / 255)
	img.Pix[off+3] = 255
}

func drawHLineBlend(img *image.RGBA, x0, x1, y int, c color.RGBA) {
	b := img.Bounds()
	if y < b.Min.Y || y >= b.Max.Y {
		return
	}
	if x0 < b.Min.X {
		x0 = b.Min.X
	}
	if x1 > b.Max.X {
		x1 = b.Max.X
	}
	for x := x0; x < x1; x++ {
		blendPixel(img, x, y, c)
	}
}

func drawVLineBlend(img *image.RGBA, x, y0, y1 int, c color.RGBA) {
	b := img.Bounds()
	if x < b.Min.X || x >= b.Max.X {
		return
	}
	if y0 < b.Min.Y {
		y0 = b.Min.Y
	}
	if y1 > b.Max.Y {
		y1 = b.Max.Y
	}
	for y := y0; y < y1; y++ {
		blendPixel(img, x, y, c)
	}
}

func fillRectBlend(img *image.RGBA, x0, y0, w, h int, c color.RGBA) {
	for y := y0; y < y0+h; y++ {
		drawHLineBlend(img, x0, x0+w, y, c)
	}
}

func drawPillLabel(img *image.RGBA, x, y int, text string, scale, padX, padY int, bg, border, fg color.RGBA) {
	tw, th := measureBitmapText(text, scale)
	bw := tw + padX*2
	bh := th + padY*2
	fillRectBlend(img, x, y, bw, bh, bg)
	drawHLineBlend(img, x, x+bw, y, border)
	drawHLineBlend(img, x, x+bw, y+bh-1, border)
	drawVLineBlend(img, x, y, y+bh, border)
	drawVLineBlend(img, x+bw-1, y, y+bh, border)
	drawBitmapText(img, x+padX, y+padY, text, scale, fg)
}

func measureBitmapText(text string, scale int) (w, h int) {
	if scale < 1 {
		scale = 1
	}
	n := len(text)
	if n == 0 {
		return 0, 7 * scale
	}
	return (n*6 - 1) * scale, 7 * scale
}

func drawBitmapText(img *image.RGBA, x, y int, text string, scale int, fg color.RGBA) {
	if scale < 1 {
		scale = 1
	}
	cx := x
	for i := range len(text) {
		ch := text[i]
		if ch >= 'a' && ch <= 'z' {
			ch = ch - 'a' + 'A'
		}
		glyph, ok := bitmapFont5x7[ch]
		if !ok {
			cx += 6 * scale
			continue
		}
		for row := range 7 {
			bits := glyph[row]
			for col := range 5 {
				if bits&(1<<(4-col)) != 0 {
					for sy := range scale {
						for sx := range scale {
							blendPixel(img, cx+col*scale+sx, y+row*scale+sy, fg)
						}
					}
				}
			}
		}
		cx += 6 * scale
	}
}

// bitmapFont5x7 holds a compact 5x7 uppercase/numeric bitmap font for
// non-destructive coordinate rulers and Set-of-Mark cell badges.
var bitmapFont5x7 = map[byte][7]uint8{
	'0': {0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E},
	'1': {0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E},
	'2': {0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F},
	'3': {0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E},
	'4': {0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02},
	'5': {0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E},
	'6': {0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E},
	'7': {0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08},
	'8': {0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E},
	'9': {0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C},
	'A': {0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11},
	'B': {0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E},
	'C': {0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E},
	'D': {0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C},
	'E': {0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F},
	'F': {0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10},
	'G': {0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F},
	'H': {0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11},
	'I': {0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E},
	'J': {0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C},
	'K': {0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11},
	'L': {0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F},
	'M': {0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11},
	'N': {0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11},
	'O': {0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E},
	'P': {0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10},
	'Q': {0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D},
	'R': {0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11},
	'S': {0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E},
	'T': {0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04},
	'U': {0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E},
	'V': {0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04},
	'W': {0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11},
	'X': {0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11},
	'Y': {0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04},
	'Z': {0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F},
	'-': {0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00},
	',': {0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x08},
	'.': {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04},
	':': {0x00, 0x04, 0x00, 0x00, 0x00, 0x04, 0x00},
	'=': {0x00, 0x00, 0x1F, 0x00, 0x1F, 0x00, 0x00},
	' ': {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00},
}
