package agentregistry

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// EffectiveResourcesDigest folds the connected app capability, the apps the
// Agent may query, and any saved web search key backends into the Skill digest,
// so saving a Composio key, connecting an app, or adding/removing a web search
// key changes it and the Agent Service rebuilds the next Run's instructions.
// With connected apps, no app account, and no web search key it stays the
// Skill digest.
func EffectiveResourcesDigest(skillDigest string, connectedApps bool, appKeys []string, webSearchBackends ...string) string {
	if connectedApps && len(appKeys) == 0 && len(webSearchBackends) == 0 {
		return skillDigest
	}
	var b strings.Builder
	b.WriteString(skillDigest)
	if !connectedApps {
		b.WriteString("\nconnected_apps=false")
	} else if len(appKeys) > 0 {
		b.WriteString("\nconnected_app_keys=")
		b.WriteString(strings.Join(appKeys, ","))
	}
	if len(webSearchBackends) > 0 {
		b.WriteString("\nweb_search_key_backends=")
		b.WriteString(strings.Join(webSearchBackends, ","))
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}
