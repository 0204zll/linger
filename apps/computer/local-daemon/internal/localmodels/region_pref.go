package localmodels

import (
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
// Precedence: explicit SIMPLEX_REGION env, then method:user in regionFile,
// then method:user in legacyRegionFile (ahead of probe/fallback in regionFile
// so auto convergence clears legacy manual preferences), then fresh
// probe/fallback in regionFile, else auto.
func ReadDownloadSourceState(environment map[string]string, regionFile, legacyRegionFile string, now time.Time) DownloadSourceState {
	explicit := ""
	if raw, ok := lookupEnvCaseInsensitive(environment, "SIMPLEX_REGION"); ok {
		explicit = parseExplicitRegion(raw)
	}
	record, ok := readRegionRecord(regionFile)
	userRecord, hasUser := regionRecord{}, false
	if ok && record.Method == "user" {
		userRecord, hasUser = record, true
	} else if legacy, legacyOK := readRegionRecord(legacyRegionFile); legacyOK && legacy.Method == "user" {
		userRecord, hasUser = legacy, true
	}
	if explicit != "" {
		preference := explicit
		if hasUser {
			preference = userRecord.Region
		}
		return DownloadSourceState{
			Preference: preference, EffectiveRegion: explicit, Method: "env", EnvForced: true,
		}
	}
	if hasUser {
		return DownloadSourceState{
			Preference: userRecord.Region, EffectiveRegion: userRecord.Region, Method: "user",
			ResolvedAt: userRecord.ResolvedAt,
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

// SetDownloadSourcePreference writes method:user to regionFile (clearing any
// legacyRegionFile), or removes both files for auto. It never touches
// $LOCALMODELS_STATE/region.json.
func SetDownloadSourcePreference(environment map[string]string, regionFile, legacyRegionFile, preference string) (DownloadSourceState, error) {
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
		if legacyRegionFile != "" && legacyRegionFile != regionFile {
			if err := removeRegionFile(legacyRegionFile); err != nil {
				return DownloadSourceState{}, err
			}
		}
	case "cn", "global":
		if err := writeUserRegion(regionFile, preference, time.Now().UTC()); err != nil {
			return DownloadSourceState{}, err
		}
		if legacyRegionFile != "" && legacyRegionFile != regionFile {
			if err := removeRegionFile(legacyRegionFile); err != nil {
				return DownloadSourceState{}, err
			}
		}
	default:
		return DownloadSourceState{}, errors.New("preference must be auto, cn, or global")
	}
	return ReadDownloadSourceState(environment, regionFile, legacyRegionFile, time.Now().UTC()), nil
}

// RedetectDownloadSource drops Linger's probe or fallback cache. A user
// preference and an explicit environment region stay as they are, and
// $LOCALMODELS_STATE/region.json is never touched.
func RedetectDownloadSource(environment map[string]string, regionFile, legacyRegionFile string) (DownloadSourceState, error) {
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
	if legacyRegionFile != "" && legacyRegionFile != regionFile {
		if legacy, ok := readRegionRecord(legacyRegionFile); !ok || legacy.Method != "user" {
			if err := removeRegionFile(legacyRegionFile); err != nil {
				return DownloadSourceState{}, err
			}
		}
	}
	return ReadDownloadSourceState(environment, regionFile, legacyRegionFile, time.Now().UTC()), nil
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
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
		if removeErr := os.Remove(path); removeErr != nil {
			return removeErr
		}
	}
	doc := map[string]any{
		"schema":      installerRegionSchema,
		"region":      region,
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "user",
	}
	return writePrivateJSON(path, doc)
}
