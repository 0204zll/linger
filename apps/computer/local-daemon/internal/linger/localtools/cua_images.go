package localtools

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
	"math"
	"regexp"
	"slices"
	"strings"
)

// screenshotJPEGQuality keeps text in a browser window legible to the model
// while a 1 MB PNG of it becomes about 120 KB.
const screenshotJPEGQuality = 72

var errJPEGNotSmaller = errors.New("the JPEG is not smaller than the PNG")

// compactScreenshots re-encodes the PNG screenshots of a tool result as JPEG
// of the same dimensions. The Runtime sends every earlier screenshot again on
// each model turn, so each PNG of a browser window slowed every turn after it
// and first-token latency grew from three seconds to over twenty in one task.
// The model's image token count depends on dimensions, not bytes, and x,y
// clicks keep addressing the same pixels. A PNG that is already smaller, as a
// flat native window can be, stays as it is.
func compactScreenshots(result json.RawMessage) json.RawMessage {
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	if reply["_window_frame"] != nil {
		// The visual read already compacted this frame while fingerprinting it.
		return result
	}
	var content []json.RawMessage
	if json.Unmarshal(reply["content"], &content) != nil {
		return result
	}
	changed := false
	for index, item := range content {
		var image struct {
			Type     string `json:"type"`
			MimeType string `json:"mimeType"`
			Data     string `json:"data"`
		}
		if json.Unmarshal(item, &image) != nil || image.Type != "image" || image.MimeType != "image/png" {
			continue
		}
		data, err := compactPNG(image.Data)
		if err != nil {
			continue
		}
		var fields map[string]json.RawMessage
		if json.Unmarshal(item, &fields) != nil {
			continue
		}
		fields["mimeType"], _ = json.Marshal("image/jpeg")
		fields["data"], _ = json.Marshal(data)
		content[index], _ = json.Marshal(fields)
		changed = true
	}
	if !changed {
		return result
	}
	reply["content"], _ = json.Marshal(content)
	compacted, err := json.Marshal(reply)
	if err != nil {
		return result
	}
	return compacted
}

func compactPNG(encoded string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", err
	}
	decoded, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	return compactDecodedPNG(decoded, len(raw))
}

func compactDecodedPNG(decoded image.Image, originalBytes int) (string, error) {
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, decoded, &jpeg.Options{Quality: screenshotJPEGQuality}); err != nil {
		return "", err
	}
	if buffer.Len() >= originalBytes {
		return "", errJPEGNotSmaller
	}
	return base64.StdEncoding.EncodeToString(buffer.Bytes()), nil
}

// windowFrame caches the conversion of one driver image. Delivery belongs
// to uiExecution, where returned and emitted image handles are selected.
type windowFrame struct {
	source      [sha256.Size]byte
	part        json.RawMessage
	fingerprint frameFingerprint
}

type frameFingerprint struct {
	Width  int
	Height int
	Pixels string
}

func (cache *windowFrame) prepare(part json.RawMessage) (json.RawMessage, frameFingerprint, bool) {
	source := sha256.Sum256(part)
	if cache.part != nil && source == cache.source {
		return cache.part, cache.fingerprint, true
	}
	var block struct{ Data, MimeType string }
	if json.Unmarshal(part, &block) != nil {
		return nil, frameFingerprint{}, false
	}
	decoded, format, err := image.Decode(base64.NewDecoder(base64.StdEncoding, strings.NewReader(block.Data)))
	if err != nil {
		return nil, frameFingerprint{}, false
	}
	bounds := decoded.Bounds()
	pixels := image.NewRGBA(bounds)
	draw.Draw(pixels, bounds, decoded, bounds.Min, draw.Src)
	digest := sha256.Sum256(pixels.Pix)
	frame := frameFingerprint{bounds.Dx(), bounds.Dy(), hex.EncodeToString(digest[:])}
	if format == "png" && block.MimeType == "image/png" {
		rawSize := base64.RawStdEncoding.DecodedLen(len(strings.TrimRight(block.Data, "=")))
		if compact, err := compactDecodedPNG(decoded, rawSize); err == nil {
			var fields map[string]json.RawMessage
			_ = json.Unmarshal(part, &fields)
			fields["data"], _ = json.Marshal(compact)
			fields["mimeType"] = json.RawMessage(`"image/jpeg"`)
			part, _ = json.Marshal(fields)
		}
	}
	*cache = windowFrame{source, part, frame}
	return part, frame, true
}

// The Windows driver can substitute a desktop crop without identifying its
// source. Keep its window tree, including when the driver also supplied pixels.
func (cache *windowFrame) visualRead(platform string, read func(map[string]any) []json.RawMessage, merged map[string]json.RawMessage) []json.RawMessage {
	capture := platform == "darwin"
	parts := read(map[string]any{"include_screenshot": capture})
	merged["visual_status"] = json.RawMessage(`"unavailable"`)
	if !capture {
		return slices.DeleteFunc(parts, isImagePart)
	}
	for i, part := range parts {
		if !isImagePart(part) {
			continue
		}
		prepared, frame, ok := cache.prepare(part)
		if !ok {
			return slices.DeleteFunc(parts, isImagePart)
		}
		parts[i] = prepared
		merged["_window_frame"], _ = json.Marshal(frame)
		merged["visual_status"] = json.RawMessage(`"available"`)
		break
	}
	return parts
}

// windowCoordScale maps delivered logical screenshot coordinates back to the
// physical screenshot pixels that cua-driver expects for x/y clicks.
type windowCoordScale struct {
	scaleX float64
	scaleY float64
}

var windowHeaderSizePattern = regexp.MustCompile(`\bsize=\d+x\d+\b`)

// downscaleImage resizes src down to (dstW, dstH) using a clean bilinear filter
// so downscaled Retina window screenshots stay crisp for UI text legibility.
func downscaleImage(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	srcW, srcH := sb.Dx(), sb.Dy()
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
		for dx := range dstW {
			sx := (float64(dx)+0.5)*xRatio - 0.5
			x0 := max(0, int(math.Floor(sx)))
			x1 := min(srcW-1, x0+1)
			wx := sx - float64(x0)
			if wx < 0 {
				wx = 0
			}
			i00 := y0*rgba.Stride + x0*4
			i10 := y0*rgba.Stride + x1*4
			i01 := y1*rgba.Stride + x0*4
			i11 := y1*rgba.Stride + x1*4
			out := dy*dst.Stride + dx*4
			for c := range 4 {
				top := float64(rgba.Pix[i00+c])*(1-wx) + float64(rgba.Pix[i10+c])*wx
				bot := float64(rgba.Pix[i01+c])*(1-wx) + float64(rgba.Pix[i11+c])*wx
				val := top*(1-wy) + bot*wy
				dst.Pix[out+c] = uint8(min(255, max(0, math.Round(val))))
			}
		}
	}
	return dst
}

// normalizeMacWindowScreenshot downscales Retina macOS window screenshots to
// match the window's logical window_bounds so bounds, size=WxH, image pixels,
// and click({x, y}) coordinates share one unified 1:1 coordinate space.
// Returns the updated result, the scale factor needed to map logical click
// coordinates back to cua-driver's screenshot pixels, and whether an image was
// observed.
func normalizeMacWindowScreenshot(result json.RawMessage) (json.RawMessage, windowCoordScale, bool) {
	var meta struct {
		IsError    bool `json:"isError"`
		Structured struct {
			WindowBounds *cuaWindowBounds `json:"window_bounds"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &meta) != nil || meta.IsError || meta.Structured.WindowBounds == nil {
		return result, windowCoordScale{1, 1}, false
	}
	logicalW := int(math.Round(meta.Structured.WindowBounds.Width))
	logicalH := int(math.Round(meta.Structured.WindowBounds.Height))
	if logicalW <= 0 || logicalH <= 0 {
		return result, windowCoordScale{1, 1}, false
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil {
		return result, windowCoordScale{1, 1}, false
	}
	var content []json.RawMessage
	if json.Unmarshal(reply["content"], &content) != nil {
		return result, windowCoordScale{1, 1}, false
	}
	scale := windowCoordScale{1, 1}
	sawImage := false
	resized := false
	for i, item := range content {
		var imgPart struct {
			Type     string `json:"type"`
			MimeType string `json:"mimeType"`
			Data     string `json:"data"`
		}
		if json.Unmarshal(item, &imgPart) != nil || imgPart.Type != "image" || imgPart.Data == "" {
			continue
		}
		sawImage = true
		decoded, _, err := image.Decode(base64.NewDecoder(base64.StdEncoding, strings.NewReader(imgPart.Data)))
		if err != nil {
			continue
		}
		srcW, srcH := decoded.Bounds().Dx(), decoded.Bounds().Dy()
		// Only downscale when physical screenshot exceeds logical window bounds
		// (e.g. Retina 2x or capped 1366px). Never upscale larger windows.
		if float64(srcW) <= float64(logicalW)*1.05 || float64(srcH) <= float64(logicalH)*1.05 {
			scale = windowCoordScale{1, 1}
			continue
		}
		downscaled := downscaleImage(decoded, logicalW, logicalH)
		var pngBuf bytes.Buffer
		if err := png.Encode(&pngBuf, downscaled); err != nil {
			continue
		}
		mimeType := "image/png"
		encoded := base64.StdEncoding.EncodeToString(pngBuf.Bytes())
		if compact, err := compactDecodedPNG(downscaled, pngBuf.Len()); err == nil {
			mimeType = "image/jpeg"
			encoded = compact
		}
		var fields map[string]json.RawMessage
		if json.Unmarshal(item, &fields) != nil {
			continue
		}
		fields["mimeType"], _ = json.Marshal(mimeType)
		fields["data"], _ = json.Marshal(encoded)
		content[i], _ = json.Marshal(fields)
		scale = windowCoordScale{
			scaleX: float64(srcW) / float64(logicalW),
			scaleY: float64(srcH) / float64(logicalH),
		}
		resized = true
	}
	if !resized {
		return result, scale, sawImage
	}
	wantSize := fmt.Sprintf("size=%dx%d", logicalW, logicalH)
	for i, item := range content {
		var part map[string]any
		if json.Unmarshal(item, &part) != nil || part["type"] != "text" {
			continue
		}
		text, ok := part["text"].(string)
		if !ok {
			continue
		}
		head, rest, hasRest := strings.Cut(text, "\n")
		if !strings.HasPrefix(head, "window_id=") || !windowHeaderSizePattern.MatchString(head) {
			continue
		}
		head = windowHeaderSizePattern.ReplaceAllString(head, wantSize)
		if hasRest {
			part["text"] = head + "\n" + rest
		} else {
			part["text"] = head
		}
		if encoded, err := json.Marshal(part); err == nil {
			content[i] = encoded
		}
	}
	reply["content"], _ = json.Marshal(content)
	if updated, err := json.Marshal(reply); err == nil {
		return updated, scale, true
	}
	return result, scale, sawImage
}
