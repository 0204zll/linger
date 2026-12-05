package localmodels

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestToolCapabilitiesFromToolJSONTakesPrecedenceOverFilenameProbes(t *testing.T) {
	t.Run("list_capabilities_allow_without_legacy_py_files", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		if err := os.MkdirAll(filepath.Join(modDir, "localmodels"), 0o700); err != nil {
			t.Fatal(err)
		}
		// Present __main__.py, intentionally omit speech_cli.py, tts_cli.py, and library_unload.py.
		if err := os.WriteFile(filepath.Join(modDir, "localmodels", "__main__.py"), []byte(""), 0o600); err != nil {
			t.Fatal(err)
		}
		manifest := `{
			"schemaVersion": 1,
			"version": "0.1.0.dev50",
			"capabilities": ["library_status_v1", "speech_http_v1", "tts", "library_unload_all"]
		}`
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}

		tool := &Tool{ModuleDirectory: modDir}
		if supported, known := tool.HasCapabilityFromDisk("speech"); !known || !supported {
			t.Fatalf("HasCapabilityFromDisk(speech) = (%v, %v), want (true, true)", supported, known)
		}
		if supported, known := tool.HasSubcommandFromDisk("speech"); !known || !supported {
			t.Fatalf("HasSubcommandFromDisk(speech) = (%v, %v), want (true, true)", supported, known)
		}
		if supported, known := tool.HasSubcommandFromDisk("tts"); !known || !supported {
			t.Fatalf("HasSubcommandFromDisk(tts) = (%v, %v), want (true, true)", supported, known)
		}
		if !toolMightSupportFullShutdown(tool) {
			t.Fatalf("toolMightSupportFullShutdown = false, want true from capabilities")
		}
	})

	t.Run("partial_list_capabilities_fall_back_instead_of_negating_unmentioned_features", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		pkgDir := filepath.Join(modDir, "localmodels")
		if err := os.MkdirAll(pkgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"__main__.py", "speech_cli.py", "tts_cli.py", "library_unload.py"} {
			if err := os.WriteFile(filepath.Join(pkgDir, name), []byte(""), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		// A decoupled kit publishing only new opt-in features in capabilities alongside
		// subcommands must never disable speech, tts, or full shutdown.
		manifest := `{
			"schemaVersion": 1,
			"version": "0.2.0",
			"subcommands": ["library", "speech", "tts"],
			"capabilities": ["mlx"]
		}`
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}

		tool := &Tool{ModuleDirectory: modDir}
		if supported, known := tool.HasCapabilityFromDisk("speech"); known || supported {
			t.Fatalf("HasCapabilityFromDisk(speech) = (%v, %v), want (false, false)", supported, known)
		}
		if supported, known := tool.HasCapabilityFromDisk("library_unload_all"); known || supported {
			t.Fatalf("HasCapabilityFromDisk(library_unload_all) = (%v, %v), want (false, false)", supported, known)
		}
		if supported, known := tool.HasSubcommandFromDisk("speech"); !known || !supported {
			t.Fatalf("HasSubcommandFromDisk(speech) = (%v, %v), want (true, true) via subcommands fallback", supported, known)
		}
		if supported, known := tool.HasSubcommandFromDisk("tts"); !known || !supported {
			t.Fatalf("HasSubcommandFromDisk(tts) = (%v, %v), want (true, true) via subcommands fallback", supported, known)
		}
		if !toolMightSupportFullShutdown(tool) {
			t.Fatalf("toolMightSupportFullShutdown = false, want true via library_unload.py fallback")
		}
	})

	t.Run("explicit_map_false_disables_without_spawning_python", func(t *testing.T) {
		fake := newFakeTool(t)
		pkgDir := filepath.Join(fake.tool.ModuleDirectory, "localmodels")
		if err := os.MkdirAll(pkgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"__main__.py", "speech_cli.py", "tts_cli.py", "library_unload.py"} {
			if err := os.WriteFile(filepath.Join(pkgDir, name), []byte(""), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		manifest := `{
			"schemaVersion": 1,
			"version": "0.2.0",
			"capabilities": {
				"speech": false,
				"tts": {"enabled": false},
				"library_unload_all": false
			}
		}`
		if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}

		if toolMightSupportFullShutdown(&fake.tool) {
			t.Fatalf("toolMightSupportFullShutdown = true, want false when explicitly false in capabilities map")
		}
		speech := NewSpeech(SpeechOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "speech-jobs"),
		})
		defer speech.Close()
		if snap := speech.Refresh(context.Background()); snap.Available || snap.Reason == nil || snap.Reason.Code != CodeSpeechUnsupported {
			t.Fatalf("expected SPEECH_UNSUPPORTED from tool.json capabilities map, got %+v", snap)
		}

		tts := NewTts(TtsOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "tts-jobs"),
		})
		defer tts.Close()
		if snap := tts.Refresh(context.Background()); snap.Available || snap.Reason == nil || snap.Reason.Code != CodeTtsUnsupported {
			t.Fatalf("expected TTS_UNSUPPORTED from tool.json capabilities map, got %+v", snap)
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions when capabilities map explicitly disables, got %v", calls)
		}
	})

	t.Run("map_capabilities_support_booleans_objects_and_ignore_ambiguous_values", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		pkgDir := filepath.Join(modDir, "localmodels")
		if err := os.MkdirAll(pkgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"__main__.py", "speech_cli.py", "tts_cli.py"} {
			if err := os.WriteFile(filepath.Join(pkgDir, name), []byte(""), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		// Ambiguous non-boolean values ("disabled", {"reason": "not_built"}) must NOT
		// evaluate as supported and must instead fall back cleanly.
		manifest := `{
			"schemaVersion": 1,
			"capabilities": {
				"speech": "disabled",
				"tts": {"reason": "not_built"},
				"library_unload_all": {"supported": true}
			}
		}`
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}

		tool := &Tool{ModuleDirectory: modDir}
		if supported, known := tool.HasCapabilityFromDisk("speech"); known || supported {
			t.Fatalf("HasCapabilityFromDisk(speech='disabled') = (%v, %v), want (false, false)", supported, known)
		}
		if supported, known := tool.HasCapabilityFromDisk("tts"); known || supported {
			t.Fatalf("HasCapabilityFromDisk(tts={reason}) = (%v, %v), want (false, false)", supported, known)
		}
		if !toolMightSupportFullShutdown(tool) {
			t.Fatalf("toolMightSupportFullShutdown = false, want true from capability object")
		}
		if supported, known := tool.HasSubcommandFromDisk("tts"); !known || !supported {
			t.Fatalf("HasSubcommandFromDisk(tts) fallback = (%v, %v), want (true, true)", supported, known)
		}
	})

	t.Run("legacy_tool_json_without_capabilities_preserves_existing_fallback", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		pkgDir := filepath.Join(modDir, "localmodels")
		if err := os.MkdirAll(pkgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		manifest := `{
			"schemaVersion": 1,
			"version": "0.1.0.dev111",
			"assets": {
				"modules/localmodels/__main__.py": "abc",
				"modules/localmodels/speech_cli.py": "def"
			}
		}`
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}

		tool := &Tool{ModuleDirectory: modDir}
		if _, known := tool.HasCapabilityFromDisk("speech"); known {
			t.Fatalf("legacy tool.json without capabilities should report known=false")
		}
		if supported, known := tool.HasSubcommandFromDisk("speech"); !known || !supported {
			t.Fatalf("legacy speech asset fallback = (%v, %v), want (true, true)", supported, known)
		}
		if supported, known := tool.HasSubcommandFromDisk("tts"); !known || supported {
			t.Fatalf("legacy tts asset fallback = (%v, %v), want (false, true)", supported, known)
		}
		if !toolMightSupportFullShutdown(tool) {
			t.Fatalf("legacy dev111 full shutdown fallback = false, want true")
		}
	})
}
