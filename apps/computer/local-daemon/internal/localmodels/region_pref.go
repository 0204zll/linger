package localmodels

import (
	"encoding/json"
	"errors"
	"os"
	"time"
)

// ErrDownloadSourceEnvForced is returned when SIMPLEX_REGION already names a
// region, so a saved preference cannot change it.
var ErrDownloadSourceEnvForced = errors.New("SIMPLEX_REGION overrides the download source")

// DownloadSourceState is the Computer's download-source preference and the
// region currently in effect.
type DownloadSourceState struct {
	Preference      string
	EffectiveRegion string
	Method          string
	ResolvedAt      string
	EnvForced       bool
}

// ReadDownloadSourceState reports the preference without probing the network.
func ReadDownloadSourceState(environment map[string]string, regionFile string, now time.Time) DownloadSourceState {
	explicit := ""
	if raw, ok := lookupEnvCaseInsensitive(environment, "SIMPLEX_REGION"); ok {
		explicit = parseExplicitRegion(raw)
	}
	record, ok := readRegionRecord(regionFile)
	user := ok && record.Method == "user"
	if explicit != "" {
		preference := explicit
		if user {
			preference = record.Region
		}
		return DownloadSourceState{
			Preference: preference, EffectiveRegion: explicit, Method: "env", EnvForced: true,
		}
	}
	if user {
		return DownloadSourceState{
			Preference: record.Region, EffectiveRegion: record.Region, Method: "user",
			ResolvedAt: record.ResolvedAt,
		}
	}
	if ok && regionRecordFresh(record, now) && (record.Method == "probe" || record.Method == "fallback") {
		return DownloadSourceState{
			Preference: "auto", EffectiveRegion: record.Region,
			Method: record.Method, ResolvedAt: record.ResolvedAt,
		}
	}
	return DownloadSourceState{Preference: "auto"}
}

// SetDownloadSourcePreference writes method user, or removes region.json for auto.
func SetDownloadSourcePreference(environment map[string]string, regionFile, preference string) (DownloadSourceState, error) {
	if regionFile == "" {
		return DownloadSourceState{}, errors.New("region file is not configured")
	}
	if raw, ok := lookupEnvCaseInsensitive(environment, "SIMPLEX_REGION"); ok && parseExplicitRegion(raw) != "" {
		return DownloadSourceState{}, ErrDownloadSourceEnvForced
	}
	switch preference {
	case "auto":
		if err := removeRegionFile(regionFile); err != nil {
			return DownloadSourceState{}, err
		}
	case "cn", "global":
		if err := writeUserRegion(regionFile, preference, time.Now().UTC()); err != nil {
			return DownloadSourceState{}, err
		}
	default:
		return DownloadSourceState{}, errors.New("preference must be auto, cn, or global")
	}
	return ReadDownloadSourceState(environment, regionFile, time.Now().UTC()), nil
}

// RedetectDownloadSource drops a probe or fallback cache. A user preference
// and an explicit environment region stay as they are.
func RedetectDownloadSource(environment map[string]string, regionFile string) (DownloadSourceState, error) {
	if regionFile == "" {
		return DownloadSourceState{}, errors.New("region file is not configured")
	}
	if raw, ok := lookupEnvCaseInsensitive(environment, "SIMPLEX_REGION"); ok && parseExplicitRegion(raw) != "" {
		return DownloadSourceState{}, ErrDownloadSourceEnvForced
	}
	if record, ok := readRegionRecord(regionFile); !ok || record.Method != "user" {
		if err := removeRegionFile(regionFile); err != nil {
			return DownloadSourceState{}, err
		}
	}
	return ReadDownloadSourceState(environment, regionFile, time.Now().UTC()), nil
}

func removeRegionFile(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || info.Mode().IsRegular() {
		return os.Remove(path)
	}
	return errors.New("region.json must be a file")
}

func writeUserRegion(path, region string, now time.Time) error {
	doc := map[string]any{}
	if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() && info.Size() <= maxRegionFileBytes {
		if raw, readErr := readBounded(path, maxRegionFileBytes); readErr == nil {
			_ = json.Unmarshal(raw, &doc)
		}
	} else if err == nil && info.Mode()&os.ModeSymlink != 0 {
		if removeErr := os.Remove(path); removeErr != nil {
			return removeErr
		}
	}
	if doc == nil {
		doc = map[string]any{}
	}
	doc["schema"] = regionSchema
	doc["region"] = region
	doc["resolved_at"] = now.Format(time.RFC3339Nano)
	doc["method"] = "user"
	return writePrivateJSON(path, doc)
}
