package cli

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Multi-identity and profile fields on import rows (#567).
//
// JSON rows carry them natively:
//
//	{"key": "luma-123", "name": "...", "bio": "...", "headline": "...", "website": "...",
//	 "location": "...", "tags": ["hackwithbay-4"],
//	 "identities": [{"platform": "x", "handle": "@trung_rta", "url": "...",
//	                 "provenance": {"kind": "self_declared", "sourceUrl": "..."}}]}
//
// CSV cells hold the same arrays as JSON text (JSON-in-cell): `identities` is a JSON array of
// those objects, and `tags` is a JSON array or, for hand-written sheets, a `;`-separated list.
// Repeated columns (identity_1_platform, identity_1_handle, ...) were the alternative, but they
// need a numbering scheme, cap the count at whatever the header declares, and cannot carry the
// nested provenance object; JSON-in-cell round-trips exactly the JSON row shape instead.
//
// How the identities combine: the legacy platform / platform_user_id / platform_handle columns
// are the row's primary identity and identities[] adds to it. A row with no legacy platform
// promotes identities[0] to primary. The flat provenance_* columns always describe the primary.

// signalsPlatforms mirrors PLATFORMS in src/lib/db/platforms.ts, the enum every identity tool
// validates against. A row naming another platform is rejected when the file is read, so it
// fails with the row and the allowed list rather than as an opaque VALIDATION_ERROR from
// resolve_platform_claim mid-import (or an aborted reconcile). platform-registry-sync.test.ts
// fails if the two lists drift apart.
var signalsPlatforms = []string{
	"x",
	"linkedin",
	"gmail",
	"substack",
	"instagram",
	"facebook",
	"threads",
	"tiktok",
	"youtube",
	"bluesky",
	"telegram",
	"whatsapp",
}

func isSignalsPlatform(platform string) bool {
	for _, known := range signalsPlatforms {
		if platform == known {
			return true
		}
	}
	return false
}

func unsupportedPlatformErr(rowName, field, platform string) error {
	return usageErr(fmt.Errorf(
		"row %q: %s %q is not a Signals platform (use one of %s; put a personal site in website)",
		rowName, field, platform, strings.Join(signalsPlatforms, ", "),
	))
}

const (
	maxRowIdentities = 20
	maxRowTags       = 50
	maxRowTagLength  = 100
)

// maxExactRowKey is the largest whole number a JSON number keeps exactly once decoded to float64
// (2^53 - 1). A larger numeric key may already be rounded, so the mapping could name a key the
// caller never sent.
const maxExactRowKey = 1<<53 - 1

// readRowKey reads the row's optional `key`, a string or a whole number.
func readRowKey(item map[string]any) (string, error) {
	switch v := item["key"].(type) {
	case nil:
		return "", nil
	case string:
		return strings.TrimSpace(v), nil
	case float64:
		if v != math.Trunc(v) || math.IsInf(v, 0) {
			return "", usageErr(fmt.Errorf("row key %v must be a string or a whole number", v))
		}
		if math.Abs(v) > maxExactRowKey {
			return "", usageErr(fmt.Errorf("row key %s is too large to keep exactly as a number; quote it as a string", strconv.FormatFloat(v, 'f', -1, 64)))
		}
		return strconv.FormatFloat(v, 'f', -1, 64), nil
	default:
		return "", usageErr(fmt.Errorf("row key must be a string or a whole number"))
	}
}

// readRowContactID reads the row's own `contactId` (or `contact_id`), the contact an earlier run
// mapped it to (#582). A dry run's "row:<n>" placeholder is refused: it names no contact. CSV
// headers arrive lowercased (normalizeColumn), so a `contactId` column is `contactid`.
func readRowContactID(item map[string]any) (string, error) {
	for _, key := range []string{"contactId", "contact_id", "contactid"} {
		switch v := item[key].(type) {
		case nil:
			continue
		case string:
			id := strings.TrimSpace(v)
			if id == "" {
				continue
			}
			if strings.HasPrefix(id, "row:") {
				return "", usageErr(fmt.Errorf(
					"contactId %q is a dry-run placeholder, not a contact; use the contact ID a real run mapped the row to", id,
				))
			}
			return id, nil
		default:
			return "", usageErr(fmt.Errorf("contactId must be a string"))
		}
	}
	return "", nil
}

// rejectForcedContactIDs stops an import without --dedupe that has rows with a contactId:
// only dedupe looks a row's contact up, so the row would be created again.
func rejectForcedContactIDs(rows []contactRow) error {
	for _, row := range rows {
		if row.ContactID != "" {
			return usageErr(fmt.Errorf("%s: contactId needs --dedupe, which matches the row to that contact", row.Name))
		}
	}
	return nil
}

// readRowTags reads `tags` as a JSON array, a JSON-array string (CSV) or a `;`-separated
// string. Tags are trimmed, deduped in order, and bounded.
func readRowTags(item map[string]any) ([]string, error) {
	var raw []any
	switch v := item["tags"].(type) {
	case nil:
		return nil, nil
	case []any:
		raw = v
	case string:
		text := strings.TrimSpace(v)
		if text == "" {
			return nil, nil
		}
		if strings.HasPrefix(text, "[") {
			if err := json.Unmarshal([]byte(text), &raw); err != nil {
				return nil, usageErr(fmt.Errorf("tags cell is not a JSON array: %v", err))
			}
		} else {
			for _, part := range strings.Split(text, ";") {
				raw = append(raw, part)
			}
		}
	default:
		return nil, usageErr(fmt.Errorf("tags must be an array of strings"))
	}

	tags := make([]string, 0, len(raw))
	seen := map[string]struct{}{}
	for _, entry := range raw {
		tag, ok := entry.(string)
		if !ok {
			return nil, usageErr(fmt.Errorf("tags must be an array of strings"))
		}
		tag = strings.TrimSpace(tag)
		if tag == "" {
			continue
		}
		if utf8.RuneCountInString(tag) > maxRowTagLength {
			return nil, usageErr(fmt.Errorf("tag %q is longer than %d characters", tag, maxRowTagLength))
		}
		if _, exists := seen[tag]; exists {
			continue
		}
		seen[tag] = struct{}{}
		tags = append(tags, tag)
	}
	if len(tags) > maxRowTags {
		return nil, usageErr(fmt.Errorf("a row has at most %d tags (got %d)", maxRowTags, len(tags)))
	}
	return tags, nil
}

// readRowIdentities reads `identities` as a JSON array or a JSON-array string (CSV).
func readRowIdentities(item map[string]any) ([]rowIdentity, error) {
	var raw []any
	switch v := item["identities"].(type) {
	case nil:
		return nil, nil
	case []any:
		raw = v
	case string:
		text := strings.TrimSpace(v)
		if text == "" {
			return nil, nil
		}
		if err := json.Unmarshal([]byte(text), &raw); err != nil {
			return nil, usageErr(fmt.Errorf("identities cell is not a JSON array: %v", err))
		}
	default:
		return nil, usageErr(fmt.Errorf("identities must be an array of objects"))
	}
	if len(raw) > maxRowIdentities {
		return nil, usageErr(fmt.Errorf("a row has at most %d identities (got %d)", maxRowIdentities, len(raw)))
	}

	identities := make([]rowIdentity, 0, len(raw))
	for index, entry := range raw {
		object, ok := entry.(map[string]any)
		if !ok {
			return nil, usageErr(fmt.Errorf("identities[%d] must be an object", index))
		}
		get := func(keys ...string) string {
			for _, key := range keys {
				if s, ok := object[key].(string); ok {
					return strings.TrimSpace(s)
				}
			}
			return ""
		}
		identity := rowIdentity{
			Platform:       strings.ToLower(get("platform")),
			PlatformUserID: get("platformUserId", "platform_user_id"),
			PlatformHandle: get("handle", "platformHandle", "platform_handle"),
			ProfileURL:     get("url", "profileUrl", "profile_url"),
		}
		if identity.Platform == "" {
			return nil, usageErr(fmt.Errorf("identities[%d] requires platform", index))
		}
		if !isSignalsPlatform(identity.Platform) {
			return nil, unsupportedPlatformErr(rowNameOf(item), fmt.Sprintf("identities[%d].platform", index), identity.Platform)
		}
		if identity.claimKey() == "" {
			return nil, usageErr(fmt.Errorf("identities[%d] (%s) requires platformUserId or handle", index, identity.Platform))
		}
		provenance, err := mapRowProvenance(map[string]any{"provenance": object["provenance"]}, func(...string) string { return "" })
		if err != nil {
			return nil, fmt.Errorf("identities[%d]: %w", index, err)
		}
		identity.Provenance = provenance
		identities = append(identities, identity)
	}
	return identities, nil
}

// applyRowIdentities combines identities[] with the legacy primary-identity columns.
func applyRowIdentities(row *contactRow, identities []rowIdentity) error {
	if len(identities) == 0 {
		return nil
	}
	if row.Platform == "" {
		primary := identities[0]
		identities = identities[1:]
		row.Platform = primary.Platform
		row.PlatformUserID = primary.PlatformUserID
		row.PlatformHandle = primary.PlatformHandle
		if row.ProfileURL == "" {
			row.ProfileURL = primary.ProfileURL
		}
		if primary.Provenance != nil {
			if row.Provenance != nil {
				return usageErr(fmt.Errorf(
					"row %q gives provenance twice: provenance_* columns and identities[0].provenance describe the same primary identity",
					row.Name,
				))
			}
			row.Provenance = primary.Provenance
		}
	}
	row.SecondaryIdentities = append(row.SecondaryIdentities, identities...)
	return nil
}

// assignRowKeys gives every row its rowKey (its own `key`, else its 1-based row number) and
// rejects duplicates, since the result's mapping is keyed by it. A row without a name gets the key
// only when no other row has it, and never makes one a duplicate.
func assignRowKeys(rows []contactRow) error {
	seen := make(map[string]int, len(rows))
	keyOf := func(index int) string {
		if rows[index].Key != "" {
			return rows[index].Key
		}
		return strconv.Itoa(index + 1)
	}
	for index := range rows {
		if rows[index].WithoutName != "" {
			continue
		}
		key := keyOf(index)
		if first, exists := seen[key]; exists {
			return usageErr(fmt.Errorf("rows %d and %d share row key %q; keys must be unique", first, index+1, key))
		}
		seen[key] = index + 1
		rows[index].RowKey = key
	}
	for index := range rows {
		if _, exists := seen[keyOf(index)]; !exists {
			seen[keyOf(index)] = index + 1
			rows[index].RowKey = keyOf(index)
		}
	}
	return nil
}

func rowNameOf(item map[string]any) string {
	name, _ := item["name"].(string)
	return strings.TrimSpace(name)
}
