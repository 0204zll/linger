package localtools

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func windowPNG(t *testing.T) string {
	t.Helper()
	picture := image.NewRGBA(image.Rect(0, 0, 320, 200))
	for y := range 200 {
		for x := range 320 {
			picture.Set(x, y, color.RGBA{R: uint8(x * y), G: uint8(x ^ y), B: uint8(x + y), A: 255})
		}
	}
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, picture); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(buffer.Bytes())
}

func TestCompactScreenshotsReencodesPNGAsJPEGOfTheSameSize(t *testing.T) {
	encoded := windowPNG(t)
	result, _ := json.Marshal(map[string]any{
		"content": []any{
			map[string]string{"type": "text", "text": "size=320x200 snapshot_id=s1"},
			map[string]string{"type": "image", "mimeType": "image/png", "data": encoded},
		},
		"structuredContent": map[string]any{"snapshot_id": "s1"},
	})
	var reply struct {
		Content []struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			MimeType string `json:"mimeType"`
			Data     string `json:"data"`
		} `json:"content"`
		Structured map[string]any `json:"structuredContent"`
	}
	if err := json.Unmarshal(compactScreenshots(result), &reply); err != nil {
		t.Fatal(err)
	}
	if len(reply.Content) != 2 || reply.Content[0].Text != "size=320x200 snapshot_id=s1" || reply.Structured["snapshot_id"] != "s1" {
		t.Fatalf("result shape changed: %+v", reply)
	}
	picture := reply.Content[1]
	if picture.Type != "image" || picture.MimeType != "image/jpeg" {
		t.Fatalf("screenshot = %s %s", picture.Type, picture.MimeType)
	}
	raw, err := base64.StdEncoding.DecodeString(picture.Data)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := jpeg.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Bounds() != image.Rect(0, 0, 320, 200) {
		t.Fatalf("dimensions changed: %v", decoded.Bounds())
	}
	if len(picture.Data) >= len(encoded) {
		t.Fatalf("JPEG (%d) is not smaller than PNG (%d)", len(picture.Data), len(encoded))
	}
}

func TestCompactScreenshotsLeavesOtherResultsAlone(t *testing.T) {
	for _, result := range []string{
		`{"content":[{"type":"text","text":"- [0] AXWindow"}],"structuredContent":{"snapshot_id":"s2"}}`,
		`{"content":[{"type":"image","mimeType":"image/jpeg","data":"already"}]}`,
		`{"content":[{"type":"image","mimeType":"image/png","data":"not base64 png"}]}`,
		`{"isError":true,"content":[]}`,
	} {
		if got := string(compactScreenshots(json.RawMessage(result))); got != result {
			t.Fatalf("result changed:\n%s\n%s", result, got)
		}
	}
}

func TestWindowVisualReadScreenshotSource(t *testing.T) {
	tree := json.RawMessage(`{"type":"text","text":"target tree"}`)
	for _, platform := range []string{"linux", "windows", "darwin"} {
		t.Run(platform, func(t *testing.T) {
			picture, _ := json.Marshal(map[string]string{"type": "image", "mimeType": "image/png", "data": windowPNG(t)})
			var cache windowFrame
			metadata := map[string]json.RawMessage{}
			wantCapture := platform == "darwin" || platform == "windows"
			read := func(args map[string]any) []json.RawMessage {
				if args["include_screenshot"] != wantCapture {
					t.Fatalf("unexpected read: %v", args)
				}
				// A driver can attach pixels even to a text-only read.
				return []json.RawMessage{tree, picture}
			}
			parts := cache.visualRead(platform, read, metadata)
			if len(parts) == 0 || !bytes.Equal(parts[0], tree) {
				t.Fatalf("lost window tree: %v", parts)
			}
			if !wantCapture {
				if len(parts) != 1 || string(metadata["visual_status"]) != `"unavailable"` || metadata["_window_frame"] != nil {
					t.Fatal("unsupported platform pixels escaped")
				}
				return
			}
			var frame frameFingerprint
			if json.Unmarshal(metadata["_window_frame"], &frame) != nil || frame.Width != 320 || frame.Height != 200 || frame.Pixels == "" || len(parts) != 2 || !bytes.Contains(parts[1], []byte("image/jpeg")) {
				t.Fatalf("unexpected visual capture: %+v", frame)
			}
			repeated := cache.visualRead(platform, read, metadata)
			if &parts[1][0] != &repeated[1][0] {
				t.Fatal("identical driver frame was converted twice")
			}
			blank := image.NewGray(image.Rect(0, 0, 320, 200))
			var pngData bytes.Buffer
			if err := png.Encode(&pngData, blank); err != nil {
				t.Fatal(err)
			}
			picture, _ = json.Marshal(map[string]string{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(pngData.Bytes())})
			cache.visualRead(platform, read, metadata)
			if cache.fingerprint.Pixels == frame.Pixels {
				t.Fatal("changed pixels have the same fingerprint")
			}
		})
	}
}
