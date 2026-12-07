package localtools

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"math"
	"strings"
	"testing"
)

func solidBoardPNG(t *testing.T, w, h int, paint func(img *image.RGBA)) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetRGBA(x, y, color.RGBA{R: 240, G: 244, B: 248, A: 255})
		}
	}
	if paint != nil {
		paint(img)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestOptimalScreenshotScalingPreservesAspectAndKeepsFullResSource(t *testing.T) {
	// 1. Standard <=1280px capture stays unscaled and preserves original PNG when smaller.
	rawSmall := solidBoardPNG(t, 800, 600, nil)
	partSmall, _ := json.Marshal(map[string]string{
		"type":     "image",
		"mimeType": "image/png",
		"data":     base64.StdEncoding.EncodeToString(rawSmall),
	})
	delivered, info, srcBytes, note, ok, prepErr := prepareOptimalImagePart(partSmall, optimalScreenshotMaxEdge, "browser", true)
	if prepErr != nil || !ok || info.Scaled || info.LogicalWidth != 800 || info.LogicalHeight != 600 || info.ImageWidth != 800 || info.ImageHeight != 600 {
		t.Fatalf("small image unexpectedly scaled: ok=%v info=%+v", ok, info)
	}
	if note != "" || len(srcBytes) != len(rawSmall) {
		t.Fatalf("unexpected note=%q or srcBytes len=%d", note, len(srcBytes))
	}
	if !bytes.Contains(delivered, []byte(`"image/png"`)) {
		t.Fatalf("expected small flat PNG to stay image/png, got %s", delivered[:min(len(delivered), 120)])
	}

	// 2. High-DPI / wide captures scale strictly to <=1280px long edge preserving exact aspect ratio.
	cases := []struct {
		name              string
		srcW, srcH        int
		wantW, wantH      int
		surface           string
		isViewport        bool
		wantNoteSubstring string
	}{
		{"retina_16_10", 2560, 1600, 1280, 800, "browser", true, "logical 2560x1600 CSS px (delivered scaled to 1280x800"},
		{"hd_1080p", 1920, 1080, 1280, 720, "browser", true, "logical 1920x1080 CSS px (delivered scaled to 1280x720"},
		{"wide_laptop", 1728, 1117, 1280, 827, "desktop", false, "logical 1728x1117 px (delivered scaled to 1280x827"},
		{"tall_fullpage", 800, 2560, 400, 1280, "browser", false, "source 800x2560 px (delivered scaled to 400x1280"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := solidBoardPNG(t, tc.srcW, tc.srcH, func(img *image.RGBA) {
				// Paint a distinctive marker in the bottom-right quadrant to verify full-res retention.
				for y := tc.srcH - 80; y < tc.srcH-20; y++ {
					for x := tc.srcW - 80; x < tc.srcW-20; x++ {
						img.SetRGBA(x, y, color.RGBA{R: 220, G: 38, B: 38, A: 255})
					}
				}
			})
			part, _ := json.Marshal(map[string]string{
				"type":     "image",
				"mimeType": "image/png",
				"data":     base64.StdEncoding.EncodeToString(raw),
			})
			deliv, sc, keptRaw, scNote, decodedOK, prepErr := prepareOptimalImagePart(part, optimalScreenshotMaxEdge, tc.surface, tc.isViewport)
			if prepErr != nil || !decodedOK || !sc.Scaled || sc.ImageWidth != tc.wantW || sc.ImageHeight != tc.wantH {
				t.Fatalf("got ok=%v info=%+v, want scaled %dx%d", decodedOK, sc, tc.wantW, tc.wantH)
			}
			if !strings.Contains(scNote, tc.wantNoteSubstring) {
				t.Fatalf("scaleNote = %q, want substring %q", scNote, tc.wantNoteSubstring)
			}
			var imgOut struct{ Data string }
			if err := json.Unmarshal(deliv, &imgOut); err != nil {
				t.Fatal(err)
			}
			decBytes, err := base64.StdEncoding.DecodeString(imgOut.Data)
			if err != nil {
				t.Fatal(err)
			}
			decImg, _, err := image.Decode(bytes.NewReader(decBytes))
			if err != nil {
				t.Fatal(err)
			}
			if decImg.Bounds().Dx() != tc.wantW || decImg.Bounds().Dy() != tc.wantH {
				t.Fatalf("decoded delivered dims = %dx%d, want %dx%d", decImg.Bounds().Dx(), decImg.Bounds().Dy(), tc.wantW, tc.wantH)
			}
			// Retained raw source keeps exact original full resolution for zoom crops.
			rawImg, _, err := image.Decode(bytes.NewReader(keptRaw))
			if err != nil || rawImg.Bounds().Dx() != tc.srcW || rawImg.Bounds().Dy() != tc.srcH {
				t.Fatalf("retained raw source = %v err=%v, want %dx%d", rawImg.Bounds(), err, tc.srcW, tc.srcH)
			}
		})
	}

	// 3. Desktop normalizeWindowScreenshot preserves 1x logical window bounds (never
	// distorting existing logical click coordinates) while normalizing Retina 2x frames.
	wideSrc := solidBoardPNG(t, 1920, 1080, nil)
	widePayload, _ := json.Marshal(map[string]any{
		"content": []any{
			map[string]any{"type": "text", "text": "window_id=99 pid=42 size=1920x1080 elements=3 snapshot_id=s1"},
			map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(wideSrc)},
		},
		"structuredContent": map[string]any{
			"window_bounds": map[string]any{"x": 0.0, "y": 0.0, "width": 1920.0, "height": 1080.0},
		},
	})
	norm, scale, saw := normalizeWindowScreenshot(widePayload)
	if !saw || scale.scaleX != 1 || scale.scaleY != 1 {
		t.Fatalf("1x wide normalize mutated click scale: saw=%v scale=%+v, want (1, 1)", saw, scale)
	}
	if !strings.Contains(string(norm), "size=1920x1080") {
		t.Fatalf("1x wide normalize header did not preserve size=1920x1080: %s", norm[:min(len(norm), 240)])
	}
	sess := &cuaSession{}
	sess.setCoordScale(42.0, 99.0, scale)
	scaledArgs := map[string]any{"pid": 42.0, "window_id": 99.0, "x": 960.0, "y": 540.0}
	sess.scalePointerArgs("click", scaledArgs)
	if scaledArgs["x"] != 960.0 || scaledArgs["y"] != 540.0 {
		t.Fatalf("1x wide click coordinates shifted: got %v, want (960, 540)", scaledArgs)
	}
	retinaWinSrc := solidBoardPNG(t, 3840, 2160, nil)
	retinaWinPayload, _ := json.Marshal(map[string]any{
		"content": []any{
			map[string]any{"type": "text", "text": "window_id=99 pid=42 size=3840x2160 elements=3 snapshot_id=s2"},
			map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(retinaWinSrc)},
		},
		"structuredContent": map[string]any{
			"window_bounds": map[string]any{"x": 0.0, "y": 0.0, "width": 1920.0, "height": 1080.0},
		},
	})
	retinaOut, retinaScale, retinaSaw := normalizeWindowScreenshot(retinaWinPayload)
	if !retinaSaw || math.Abs(retinaScale.scaleX-2.0) > 1e-6 || math.Abs(retinaScale.scaleY-2.0) > 1e-6 {
		t.Fatalf("Retina 2x normalize: saw=%v scale=%+v, want (2, 2)", retinaSaw, retinaScale)
	}
	if !strings.Contains(string(retinaOut), "size=1920x1080") {
		t.Fatalf("Retina 2x normalize header did not update to size=1920x1080: %s", retinaOut[:min(len(retinaOut), 240)])
	}
}

func TestVisualTransformZoomCropClampingRulersAndSOMAccuracy(t *testing.T) {
	// Construct a 1280x720 viewport with a 360x360 6x6 canvas grid at (20, 120)
	// and a bright red target square in cell (row=2, col=3) -> logical x=[200..260], y=[240..300], center (230, 270).
	raw := solidBoardPNG(t, 1280, 720, func(img *image.RGBA) {
		for y := 246; y < 294; y++ {
			for x := 206; x < 254; x++ {
				img.SetRGBA(x, y, color.RGBA{R: 220, G: 38, B: 38, A: 255})
			}
		}
	})

	// 1. Zoom into canvas with 6x6 SoM grid: upscales 360x360 -> 720x720 lossless PNG,
	// reports exact full-viewport logical cell centers, and leaves target center unobstructed.
	res, err := renderVisualTransform(raw, 1280, 720, visualTransformRequest{
		Crop:     &visualRect{X: 20, Y: 120, Width: 360, Height: 360},
		SOM:      true,
		GridCols: 6,
		GridRows: 6,
		Surface:  "browser",
	})
	if err != nil {
		t.Fatalf("renderVisualTransform failed: %v", err)
	}
	if res.LogicalCrop != image.Rect(20, 120, 380, 480) {
		t.Fatalf("LogicalCrop = %v, want (20,120)-(380,480)", res.LogicalCrop)
	}
	if res.DeliveredWidth != 720 || res.DeliveredHeight != 720 {
		t.Fatalf("Delivered = %dx%d, want 720x720", res.DeliveredWidth, res.DeliveredHeight)
	}
	for _, want := range []string{
		"Zoom crop: logical viewport x=[20..379], y=[120..479]",
		"SoM grid 6x6",
		"A1=(50,150)",
		"D3=(230,270)",
		"F6=(350,450)",
	} {
		if !strings.Contains(res.LegendText, want) {
			t.Fatalf("legend missing %q:\n%s", want, res.LegendText)
		}
	}
	var imgPart struct {
		MimeType string `json:"mimeType"`
		Data     string `json:"data"`
	}
	if err := json.Unmarshal(res.ImagePart, &imgPart); err != nil {
		t.Fatal(err)
	}
	if imgPart.MimeType != "image/png" {
		t.Fatalf("expected crisp lossless image/png for small canvas crop, got %q", imgPart.MimeType)
	}
	decBytes, err := base64.StdEncoding.DecodeString(imgPart.Data)
	if err != nil {
		t.Fatal(err)
	}
	outImg, err := png.Decode(bytes.NewReader(decBytes))
	if err != nil {
		t.Fatal(err)
	}
	if outImg.Bounds().Dx() != 720 || outImg.Bounds().Dy() != 720 {
		t.Fatalf("decoded PNG dims = %v, want 720x720", outImg.Bounds())
	}
	// Cell D3 center (logical 230, 270) maps to rendered pixel ((230-20)*2, (270-120)*2) = (420, 300).
	// Verify the red square center is 100% unobstructed by badges or rulers.
	cr, cg, cb, _ := outImg.At(420, 300).RGBA()
	if cr>>8 < 200 || cg>>8 > 60 || cb>>8 > 60 {
		t.Fatalf("target cell center pixel obstructed: rgb=(%d,%d,%d)", cr>>8, cg>>8, cb>>8)
	}

	// 2. Partial overlap clamps cleanly into frame bounds with padding.
	clamped, err := renderVisualTransform(raw, 1280, 720, visualTransformRequest{
		Crop:    &visualRect{X: -30, Y: 680, Width: 100, Height: 100},
		Padding: 10,
		Surface: "desktop",
	})
	if err != nil {
		t.Fatalf("clamped transform failed: %v", err)
	}
	if clamped.LogicalCrop != image.Rect(0, 670, 80, 720) {
		t.Fatalf("clamped crop = %v, want (0,670)-(80,720)", clamped.LogicalCrop)
	}
	if !strings.Contains(clamped.LegendText, "logical window x=[0..79], y=[670..719]") {
		t.Fatalf("desktop legend unexpected: %s", clamped.LegendText)
	}

	// 3. Retina 2x physical pixels (2560x1600) with 1280x800 logical coordinates crop at full physical detail.
	retinaRaw := solidBoardPNG(t, 2560, 1600, func(img *image.RGBA) {
		for y := 400; y < 800; y++ {
			for x := 400; x < 800; x++ {
				img.SetRGBA(x, y, color.RGBA{R: 16, G: 185, B: 129, A: 255})
			}
		}
	})
	retinaZoom, err := renderVisualTransform(retinaRaw, 1280, 800, visualTransformRequest{
		Crop:     &visualRect{X: 200, Y: 200, Width: 200, Height: 200},
		SOM:      true,
		GridCols: 4,
		GridRows: 4,
		Surface:  "browser",
	})
	if err != nil {
		t.Fatalf("retina zoom failed: %v", err)
	}
	if retinaZoom.LogicalCrop != image.Rect(200, 200, 400, 400) || retinaZoom.DeliveredWidth < 400 {
		t.Fatalf("unexpected retina zoom: crop=%v delivered=%dx%d", retinaZoom.LogicalCrop, retinaZoom.DeliveredWidth, retinaZoom.DeliveredHeight)
	}
	if !strings.Contains(retinaZoom.LegendText, "A1=(225,225)") {
		t.Fatalf("retina zoom logical coordinates wrong: %s", retinaZoom.LegendText)
	}

	// 4. Invalid / negative / out-of-bounds / out-of-range grid requests fail cleanly.
	invalidReqs := []visualTransformRequest{
		{Crop: &visualRect{X: 0, Y: 0, Width: 0, Height: 100}},
		{Crop: &visualRect{X: 0, Y: 0, Width: 100, Height: -5}},
		{Crop: &visualRect{X: 1280, Y: 0, Width: 50, Height: 50}},
		{Crop: &visualRect{X: -100, Y: 0, Width: 50, Height: 50}},
		{Crop: &visualRect{X: 10, Y: 10, Width: 50, Height: 50}, Padding: -1},
		{Crop: &visualRect{X: 10, Y: 10, Width: 50, Height: 50}, Padding: 250},
		{SOM: true, GridCols: 1},
		{SOM: true, GridRows: 13},
		{Padding: 10},
	}
	for i, req := range invalidReqs {
		if _, err := renderVisualTransform(raw, 1280, 720, req); err == nil {
			t.Fatalf("invalid case %d (%+v) unexpectedly succeeded", i, req)
		}
	}

	// 5. Tiny 1x1 and 12x12 images never panic when drawing grids or rulers.
	for _, dim := range []int{1, 12} {
		tiny := solidBoardPNG(t, dim, dim, nil)
		if _, err := renderVisualTransform(tiny, dim, dim, visualTransformRequest{
			Crop: &visualRect{X: 0, Y: 0, Width: dim, Height: dim},
			SOM:  true,
		}); err != nil {
			t.Fatalf("tiny %dx%d image failed: %v", dim, dim, err)
		}
	}
}

func syntheticOversizedPNGHeader(width, height uint32) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	var ihdr [13]byte
	binary.BigEndian.PutUint32(ihdr[0:4], width)
	binary.BigEndian.PutUint32(ihdr[4:8], height)
	ihdr[8] = 8
	ihdr[9] = 2
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(ihdr)))
	buf.Write(lenBuf[:])
	buf.WriteString("IHDR")
	buf.Write(ihdr[:])
	crc := crc32.NewIEEE()
	_, _ = crc.Write([]byte("IHDR"))
	_, _ = crc.Write(ihdr[:])
	var crcBuf [4]byte
	binary.BigEndian.PutUint32(crcBuf[:], crc.Sum32())
	buf.Write(crcBuf[:])
	return buf.Bytes()
}

func TestVisualDecodePixelBudgetRejectsOversizedHeaders(t *testing.T) {
	hugeHeader := syntheticOversizedPNGHeader(4096, 16384)
	if _, _, err := decodeImageBounded(hugeHeader); err == nil || !strings.Contains(err.Error(), "decode pixel budget") {
		t.Fatalf("decodeImageBounded did not reject 4096x16384 header: err=%v", err)
	}
	if _, err := renderVisualTransform(hugeHeader, 4096, 16384, visualTransformRequest{Surface: "browser"}); err == nil || !strings.Contains(err.Error(), "decode pixel budget") {
		t.Fatalf("renderVisualTransform did not reject oversized header: err=%v", err)
	}
	part, _ := json.Marshal(map[string]string{
		"type":     "image",
		"mimeType": "image/png",
		"data":     base64.StdEncoding.EncodeToString(hugeHeader),
	})
	if _, _, _, _, ok, err := prepareOptimalImagePart(part, optimalScreenshotMaxEdge, "browser", false); ok || !errors.Is(err, errDecodePixelBudgetExceeded) {
		t.Fatalf("prepareOptimalImagePart did not return errDecodePixelBudgetExceeded: ok=%v err=%v", ok, err)
	}
	if _, err := compactPNG(base64.StdEncoding.EncodeToString(hugeHeader)); err == nil {
		t.Fatal("compactPNG unexpectedly accepted 4096x16384 header")
	}
}

func noisyRGBAImage(w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	state := uint64(0x9e3779b97f4a7c15)
	for y := range h {
		for x := range w {
			state = state*6364136223846793005 + 1442695040888963407
			img.SetRGBA(x, y, color.RGBA{
				R: uint8(state >> 56),
				G: uint8(state >> 48),
				B: uint8(state >> 40),
				A: 255,
			})
		}
	}
	return img
}

func TestAnnotatedImageStrictlyEnforces200KiBCap(t *testing.T) {
	for _, dims := range [][2]int{{900, 600}, {1280, 1280}} {
		noisy := noisyRGBAImage(dims[0], dims[1])
		mime, b64, outW, outH, err := encodeAnnotatedImage(noisy)
		if err != nil {
			t.Fatalf("encodeAnnotatedImage(%dx%d) failed: %v", dims[0], dims[1], err)
		}
		raw, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			t.Fatal(err)
		}
		if len(raw) > visualPNGMaxBytes {
			t.Fatalf("encodeAnnotatedImage(%dx%d) returned %d bytes (> %d cap), mime=%s", dims[0], dims[1], len(raw), visualPNGMaxBytes, mime)
		}
		if mime != "image/jpeg" {
			t.Fatalf("expected image/jpeg fallback for oversized noisy frame, got %q (%d bytes)", mime, len(raw))
		}
		dec, _, err := image.Decode(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		if dec.Bounds().Dx() != outW || dec.Bounds().Dy() != outH {
			t.Fatalf("reported dims %dx%d != decoded %dx%d", outW, outH, dec.Bounds().Dx(), dec.Bounds().Dy())
		}
	}
	// Multi-step progressive downscale enforces arbitrary tight caps cleanly.
	noisy := noisyRGBAImage(900, 600)
	mime, b64, w, h, err := encodeAnnotatedImageWithCap(noisy, 12*1024)
	if err != nil || mime != "image/jpeg" || w <= 0 || h <= 0 {
		t.Fatalf("progressive cap failed: mime=%q dims=%dx%d err=%v", mime, w, h, err)
	}
	rawTight, _ := base64.StdEncoding.DecodeString(b64)
	if len(rawTight) > 12*1024 {
		t.Fatalf("progressive cap exceeded 12 KiB: got %d bytes", len(rawTight))
	}
	// Exhausting downscale iterations fails closed instead of returning an oversized buffer.
	if _, _, _, _, capErr := encodeAnnotatedImageWithCap(noisy, 64); capErr == nil || !strings.Contains(capErr.Error(), "exceeds 64-byte cap") {
		t.Fatalf("expected fail-closed error on impossible 64-byte cap, got err=%v", capErr)
	}
}

func TestVisualElementUpscaleTinyGridClearCenterAndSurfaceLegends(t *testing.T) {
	// 1. Small 24x24 browser element zoom upscales 4x to 96x96.
	tinyElem := solidBoardPNG(t, 24, 24, func(img *image.RGBA) {
		for y := 8; y < 16; y++ {
			for x := 8; x < 16; x++ {
				img.SetRGBA(x, y, color.RGBA{R: 37, G: 99, B: 235, A: 255})
			}
		}
	})
	elemRes, err := renderVisualTransform(tinyElem, 24, 24, visualTransformRequest{
		Surface: "browser_element",
	})
	if err != nil {
		t.Fatalf("browser_element transform failed: %v", err)
	}
	if elemRes.DeliveredWidth != 96 || elemRes.DeliveredHeight != 96 {
		t.Fatalf("expected 4x upscale 96x96 for 24x24 element, got %dx%d", elemRes.DeliveredWidth, elemRes.DeliveredHeight)
	}
	if !strings.Contains(elemRes.LegendText, "cannot authorize ui.clickAt") {
		t.Fatalf("browser_element legend must clarify non-clickAt status: %s", elemRes.LegendText)
	}

	// 2. Dense 12x12 SoM grid on 288x240 (24x20 cells) must never cover ANY cell center pixel.
	denseRaw := solidBoardPNG(t, 288, 240, func(img *image.RGBA) {
		for r := range 12 {
			y0 := (r * 240) / 12
			y1 := ((r + 1) * 240) / 12
			cy := (y0 + y1) / 2
			for c := range 12 {
				x0 := (c * 288) / 12
				x1 := ((c + 1) * 288) / 12
				cx := (x0 + x1) / 2
				img.SetRGBA(cx, cy, color.RGBA{R: 0, G: 220, B: 0, A: 255})
			}
		}
	})
	noRulers := false
	denseRes, err := renderVisualTransform(denseRaw, 288, 240, visualTransformRequest{
		SOM:      true,
		GridCols: 12,
		GridRows: 12,
		Rulers:   &noRulers,
		Surface:  "browser",
	})
	if err != nil {
		t.Fatalf("dense 12x12 transform failed: %v", err)
	}
	var imgPart struct{ Data string }
	if err := json.Unmarshal(denseRes.ImagePart, &imgPart); err != nil {
		t.Fatal(err)
	}
	rawOut, _ := base64.StdEncoding.DecodeString(imgPart.Data)
	outImg, _, err := image.Decode(bytes.NewReader(rawOut))
	if err != nil {
		t.Fatal(err)
	}
	for r := range 12 {
		y0 := (r * 240) / 12
		y1 := ((r + 1) * 240) / 12
		cy := (y0 + y1) / 2
		for c := range 12 {
			x0 := (c * 288) / 12
			x1 := ((c + 1) * 288) / 12
			cx := (x0 + x1) / 2
			cr, cg, cb, _ := outImg.At(cx, cy).RGBA()
			if cr>>8 > 40 || cg>>8 < 180 || cb>>8 > 40 {
				t.Fatalf("cell (%d,%d) center (%d,%d) was obstructed by SoM badge: rgb=(%d,%d,%d)", c, r, cx, cy, cr>>8, cg>>8, cb>>8)
			}
		}
	}

	// 3. Preview surfaces never advertise direct ui.clickAt; desktop_linux reports full desktop origin + coords.
	board := solidBoardPNG(t, 800, 600, nil)
	for _, tc := range []struct {
		surface string
		want    string
	}{
		{"browser_preview", "Previews cannot authorize ui.clickAt"},
		{"browser_fullpage", "Full-page screenshots are for visual inspection only"},
		{"browser_device", "Device-pixel preview"},
	} {
		r, err := renderVisualTransform(board, 800, 600, visualTransformRequest{SOM: true, Surface: tc.surface})
		if err != nil {
			t.Fatalf("surface %s failed: %v", tc.surface, err)
		}
		if !strings.Contains(r.LegendText, tc.want) || strings.Contains(r.LegendText, "Click directly via ui.clickAt") {
			t.Fatalf("surface %s legend mismatch:\n%s", tc.surface, r.LegendText)
		}
	}
	linuxRes, err := renderVisualTransform(board, 800, 600, visualTransformRequest{
		Crop:         &visualRect{X: 510, Y: 310, Width: 50, Height: 50},
		WindowOrigin: &visualPoint{X: 500, Y: 300},
		SOM:          true,
		GridCols:     4,
		GridRows:     4,
		Surface:      "desktop_linux",
	})
	if err != nil {
		t.Fatalf("desktop_linux transform failed: %v", err)
	}
	for _, want := range []string{
		"Zoom crop: logical desktop x=[510..559], y=[310..359]",
		"window origin +500,+300",
		"ui.computer.click({x, y})",
	} {
		if !strings.Contains(linuxRes.LegendText, want) {
			t.Fatalf("desktop_linux legend missing %q:\n%s", want, linuxRes.LegendText)
		}
	}
}
