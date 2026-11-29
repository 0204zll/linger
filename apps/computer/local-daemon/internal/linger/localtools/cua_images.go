package localtools

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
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
