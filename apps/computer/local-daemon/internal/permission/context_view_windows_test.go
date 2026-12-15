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

func TestContextViewPathSpellings(t *testing.T) {
	for _, tc := range []struct{ workspace, other string }{
		{`C:\data\context-views\abc\workspace`, `C:/data/context-views/def/workspace/file`},
		{`C:\data\context-views\abc\workspace`, `\\?\C:\data\context-views\def\workspace\file`},
		{`\\server\share\context-views\abc\workspace`, `\\server\share\context-views\def\workspace\file`},
		{`\\server\share\context-views\abc\workspace`, `\\?\UNC\server\share\context-views\def\workspace\file`},
		{`\\server\share\context-views\abc\workspace`, `\\?\unc\server\share\context-views\def\workspace\file`},
		{`C:\data\context-views\abc\workspace`, `\\.\C:\data\context-views\def\workspace\file`},
		{`\\server\share\context-views\abc\workspace`, `\\.\UNC\server\share\context-views\def\workspace\file`},
	} {
		if !OtherContextView(tc.workspace, tc.other) {
			t.Errorf("missed other workspace %q", tc.other)
		}
	}
}
