package permission

import "testing"

func TestContextViewDrives(t *testing.T) {
	const dir = `C:\data\context-views\abc\workspace`
	if !OtherContextView(dir, `c:\data\context-views\def\workspace\new.json`) {
		t.Error("drive letter case hid another workspace")
	}
	if OtherContextView(dir, `D:\data\context-views\def\workspace\new.json`) {
		t.Error("unrelated volume was rejected")
	}
}
