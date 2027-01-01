package cli

import (
	"fmt"
	"maps"
	"slices"
	"sort"
	"strings"

	"github.com/spf13/cobra"

	"signals-pp-cli/internal/client"
)

// Row classification for import dedupe, `import contacts --dry-run` and `reconcile` (#568).
//
// Every identity on a row is checked, not just the primary one: a row whose primary identity
// is unknown but whose secondary identity is already claimed belongs to that claimant. The
// claim check is the server's own (`resolve_platform_claim`, the same resolution
// `upsert_contact_identity` enforces), so the CLI and the write guard always agree on what
// "claimed" means. All three commands decide through classifyContactRow and plannedRowAction,
// so a dry run reports exactly what a real run does.
//
// Two people can have one email address, so for an email and a "gmail" account the server also
// compares the name, by the rule of create_contact (#766). The CLI only passes the name on.

const (
	rowOutcomeNew      = "new"
	rowOutcomeMatch    = "match"
	rowOutcomeConflict = "conflict"
	// rowOutcomePossibleDuplicate is a row nothing else matches whose name is the same, after
	// normalization, as an existing contact's (#582). It is skipped unless
	// --allow-possible-duplicates is passed.
	rowOutcomePossibleDuplicate = "possible_duplicate"
	// rowOutcomeUnchecked is a row imported without --dedupe: no lookup ran.
	rowOutcomeUnchecked = "unchecked"
	// rowOutcomeNoName is a row that names nobody. It is never sent to Signals.
	rowOutcomeNoName = "no_name"
	// rowOutcomeNotReached is a row behind the place where an import stopped.
	rowOutcomeNotReached = "not_reached"

	rowActionCreate = "create"
	rowActionUpdate = "update"
	rowActionSkip   = "skip"
	rowActionFailed = "failed"
)

// readOnlyImportTools are the lookups dedupe makes. They run against Signals even under
// --dry-run (they change nothing), which is what lets a dry run classify rows at all.
var readOnlyImportTools = map[string]struct{}{
	"query_contacts":         {},
	"resolve_platform_claim": {},
	"query_niches":           {},
	"query_events":           {},
}

// rowIdentity is one platform identity on an import row.
type rowIdentity struct {
	Platform       string
	PlatformUserID string
	PlatformHandle string
	ProfileURL     string
	// Provenance of this identity; for the primary it lives on contactRow.Provenance.
	Provenance *identityProvenance
	// primary is set by contactRow.identities for the row's own platform columns.
	primary bool
}

// claimKey is the account key resolve_platform_claim and create_contact use: the platform
// user ID, else the handle, without a leading "@".
func (id rowIdentity) claimKey() string {
	key := id.PlatformUserID
	if key == "" {
		key = id.PlatformHandle
	}
	return strings.TrimPrefix(strings.TrimSpace(key), "@")
}

// person is what create_contact would get for this identity, so that the server decides whether
// it names an account or an address that several people can have.
func (id rowIdentity) person(name string) map[string]any {
	person := map[string]any{"name": name}
	if id.PlatformUserID != "" {
		person["platformUserId"] = id.PlatformUserID
	}
	if id.PlatformHandle != "" {
		person["platformHandle"] = id.PlatformHandle
	}
	return person
}

// identities returns every platform identity on the row, primary first, without repeats.
// The primary comes from platform / platform_user_id / platform_handle (or identities[0]);
// SecondaryIdentities holds the rest of `identities[]` (#567).
func (row contactRow) identities() []rowIdentity {
	all := make([]rowIdentity, 0, 1+len(row.SecondaryIdentities))
	if row.Platform != "" {
		all = append(all, rowIdentity{
			Platform:       row.Platform,
			PlatformUserID: row.PlatformUserID,
			PlatformHandle: row.PlatformHandle,
			primary:        true,
		})
	}
	for _, identity := range row.SecondaryIdentities {
		identity.primary = false
		all = append(all, identity)
	}

	out := make([]rowIdentity, 0, len(all))
	seen := map[string]struct{}{}
	for _, identity := range all {
		key := identity.claimKey()
		if identity.Platform == "" || key == "" {
			continue
		}
		dedupeKey := strings.ToLower(identity.Platform) + "\x00" + key
		if _, exists := seen[dedupeKey]; exists {
			continue
		}
		seen[dedupeKey] = struct{}{}
		out = append(out, identity)
	}
	return out
}

// identityClaim is one row identity that an existing owner already holds.
type identityClaim struct {
	Platform       string `json:"platform"`
	PlatformUserID string `json:"platformUserId"`
	Primary        bool   `json:"primary"`
	ClaimantKind   string `json:"claimantKind"`
	ContactID      string `json:"contactId,omitempty"`
	OrgID          string `json:"orgId,omitempty"`
	Archived       bool   `json:"archived,omitempty"`
	// notHeld is a contact found by its address and name that may not have the account yet.
	notHeld bool
}

// rowMatch is the classification of one row against existing contacts.
type rowMatch struct {
	Outcome      string
	ContactID    string
	Archived     bool
	Claims       []identityClaim
	EmailMatches []string
	Reason       string
	// ForcedContactID is the row's own contactId (#582): the row matches that contact or
	// nothing.
	ForcedContactID string
	// NameKey is the server's normalized form of the row's name, set when the name was looked
	// up; NameMatches are the contacts with that name.
	NameKey     string
	NameMatches []string
	// MergedIntoContactID is set when the row's contactId names a contact that was merged into
	// another one.
	MergedIntoContactID string
	// NamesNotCompared is set when Signals was asked to compare the row's name and didn't answer.
	NamesNotCompared bool
	// Takes is set when the matched contact gets its name from the row.
	Takes *takenName
}

// takenName is the name that a contact without a full one gets from a row, so that the next person
// with the address isn't put there too (#766). Signals decides which name that is.
type takenName struct {
	person  map[string]any // what enrich_contact gets
	nameKey string         // the server's normalized form of the new name
	keys    []string       // plannedClaimKey of each address at which others are compared with it
}

// checkTakenName asks which name the matched contact gets from the row. An older Signals doesn't
// answer, and the contact keeps its name.
func checkTakenName(row contactRow, match *rowMatch, invoke agentToolInvoker) error {
	if strings.TrimSpace(row.Name) == "" {
		return nil
	}
	// The user's own file says who the contact is, so a short name that fits is completed also when an
	// account or the row's contactId found it. Otherwise the next person with the address would fit it.
	person := map[string]any{"name": row.Name, "byAddress": true}
	result, err := invoke("query_contacts", map[string]any{"contactId": match.ContactID, "pageSize": 1, "person": person})
	if err != nil {
		return err
	}
	answer, _ := result["person"].(map[string]any)
	taken, _ := answer["takesName"].(map[string]any)
	name, hasName := nonEmptyString(taken["name"])
	nameKey, hasKey := nonEmptyString(taken["nameKey"])
	if !hasName || !hasKey {
		return nil
	}
	match.Takes = &takenName{person: person, nameKey: nameKey}
	for field, platform := range map[string]string{"emails": "email", "handles": "gmail"} {
		values, _ := taken[field].([]any)
		for _, value := range values {
			if address, ok := nonEmptyString(value); ok {
				match.Takes.keys = append(match.Takes.keys, plannedClaimKey(platform, address))
			}
		}
	}
	if match.Reason == "" {
		match.Reason = fmt.Sprintf("contact %s gets the name %q", match.ContactID, name)
	} else {
		match.Reason += fmt.Sprintf(", which gets the name %q", name)
	}
	return nil
}

// personAnswer is what the server says about the people with an email address or "gmail"
// account: which of them have a name that fits the row's.
type personAnswer struct {
	// isAccount means that the ID is one person's account, so its holder counts, whatever the name.
	isAccount bool
	ids       []string
}

// readPersonAnswer returns nil when the names weren't compared: by an older Signals, or because
// it couldn't read the request.
func readPersonAnswer(result map[string]any) *personAnswer {
	person, ok := result["person"].(map[string]any)
	if !ok {
		return nil
	}
	isAccount, isBool := person["isAccount"].(bool)
	list, isList := person["contactIds"].([]any)
	if !isBool || !isList {
		return nil
	}
	answer := &personAnswer{isAccount: isAccount}
	for _, item := range list {
		id, ok := nonEmptyString(item)
		if !ok {
			return nil
		}
		answer.ids = append(answer.ids, id)
	}
	return answer
}

// forRow is the contacts that count for a row. When several fit, its own contactId decides. When Signals
// says that it is somebody else, the row is a conflict.
func (answer *personAnswer) forRow(row contactRow) []string {
	if row.ContactID != "" && slices.Contains(answer.ids, row.ContactID) {
		return []string{row.ContactID}
	}
	return answer.ids
}

// rowReport is the per-row line of `import contacts --dedupe` (real and dry run) and
// `reconcile` output.
type rowReport struct {
	Row int `json:"row"`
	// Line is where the row starts in a CSV file.
	Line         int             `json:"line,omitempty"`
	Key          string          `json:"key,omitempty"`
	Name         string          `json:"name"`
	Outcome      string          `json:"outcome"`
	Action       string          `json:"action"`
	ContactID    string          `json:"contactId,omitempty"`
	MatchedBy    []identityClaim `json:"matchedBy,omitempty"`
	EmailMatches []string        `json:"emailMatches,omitempty"`
	// MatchedByContactID is set when the row's own contactId chose the contact (#582).
	MatchedByContactID bool `json:"matchedByContactId,omitempty"`
	// NameMatches are the existing contacts a possible_duplicate row shares its name with.
	NameMatches []string `json:"nameMatches,omitempty"`
	// MergedIntoContactID is the contact a row's merged-away contactId was merged into; the row
	// should name that one instead.
	MergedIntoContactID string `json:"mergedIntoContactId,omitempty"`
	Reason              string `json:"reason,omitempty"`
	Error               string `json:"error,omitempty"`
	// Notes is "stored" when the contact has the row's notes, or will have them in a preview, and
	// "not_stored" when not (#119). A row without notes, or one that is skipped, has none.
	Notes string `json:"notes,omitempty"`
	// RejectedIdentities are identities dropped before dedupe because their values fail the
	// server's checks (#569).
	RejectedIdentities []identityViolation `json:"rejectedIdentities,omitempty"`
}

func newRowReport(index int, row contactRow, match rowMatch, action string) rowReport {
	return rowReport{
		Row:                 index,
		Line:                row.Line,
		Key:                 row.Key,
		Name:                row.Name,
		Outcome:             match.Outcome,
		Action:              action,
		ContactID:           match.ContactID,
		MatchedBy:           match.Claims,
		EmailMatches:        match.EmailMatches,
		MatchedByContactID:  match.ForcedContactID != "",
		NameMatches:         match.NameMatches,
		MergedIntoContactID: match.MergedIntoContactID,
		Reason:              match.Reason,
		RejectedIdentities:  row.RejectedIdentities,
	}
}

// plannedRowAction is what import does with a classified row. A match on an archived contact
// is skipped (enriching a hidden contact would be invisible, and un-archiving would undo a
// deliberate user action); a conflict is always skipped and never created. A possible duplicate
// is created only with --allow-possible-duplicates.
func plannedRowAction(match rowMatch, allowPossibleDuplicates bool) string {
	switch match.Outcome {
	case rowOutcomeNew:
		return rowActionCreate
	case rowOutcomePossibleDuplicate:
		if allowPossibleDuplicates {
			return rowActionCreate
		}
		return rowActionSkip
	case rowOutcomeMatch:
		if match.Archived {
			return rowActionSkip
		}
		return rowActionUpdate
	default:
		return rowActionSkip
	}
}

// classifyContactRow looks the row up by email and by every identity, then classifies it:
//
//   - new: nothing matches.
//   - match: exactly one existing contact matches, and every claimed identity and the email
//     agree on it. An email address, and a "gmail" account named by one, only match a contact
//     whose name fits.
//   - conflict: the matches point at two or more contacts (identities claimed by different
//     contacts, or an identity and the email disagreeing), the email alone matches several
//     contacts, or an org holds one of the row's accounts.
//   - possible_duplicate: nothing above matches, but an existing contact has the same name
//     after normalization (#582).
//
// A row with its own contactId (from an earlier run's mapping) matches that contact: it is a
// match, or a conflict when an identity or the email points elsewhere, never new. A contactId
// that names no contact is an error. One that names a merged-away contact is skipped and names
// the contact it was merged into: restoring it would bring the duplicate back.
func classifyContactRow(row contactRow, invoke agentToolInvoker) (rowMatch, error) {
	match := rowMatch{ForcedContactID: row.ContactID}
	forcedArchived := false
	if row.ContactID != "" {
		forced, err := lookupForcedContact(row, invoke)
		if err != nil {
			return rowMatch{}, err
		}
		if forced.mergedInto != "" {
			// Checked before the email and identities, which the merge moved to the survivor:
			// they would only make this a conflict between the two.
			match.Outcome = rowOutcomeMatch
			match.ContactID = row.ContactID
			match.Archived = true
			match.MergedIntoContactID = forced.mergedInto
			match.Reason = fmt.Sprintf(
				"contactId %s was merged into %s; use %s as this row's contactId",
				row.ContactID, forced.mergedInto, forced.mergedInto,
			)
			return match, nil
		}
		forcedArchived = forced.archived
	}
	byName := []string{} // who was found by an address and the name
	email := normalizeEmail(row.Email)
	if email != "" {
		// Exact normalized match, server-side. Trust the filter rather than re-checking
		// payload fields the server may not send (#207).
		input := map[string]any{"email": email, "pageSize": 20, "person": map[string]any{"name": row.Name}}
		result, err := invoke("query_contacts", input)
		if err != nil {
			return rowMatch{}, err
		}
		candidateIDs, err := distinctContactIDs(result)
		if err != nil {
			return rowMatch{}, err
		}
		if person := readPersonAnswer(result); person != nil {
			candidateIDs = person.forRow(row)
			byName = append(byName, candidateIDs...)
		} else {
			match.NamesNotCompared = true
		}
		match.EmailMatches = candidateIDs
	}

	for _, identity := range row.identities() {
		// platformUserId is an exact identity-claim filter: free-text search does not cover
		// contact_identities (#202), and resolve_platform_claim cannot disagree with the
		// upsert_contact_identity guard the way a query_contacts reconstruction could (#206).
		input := map[string]any{
			"platform":       identity.Platform,
			"platformUserId": identity.claimKey(),
		}
		askName := strings.EqualFold(identity.Platform, "gmail")
		if askName {
			input["person"] = identity.person(row.Name)
		}
		result, err := invoke("resolve_platform_claim", input)
		if err != nil {
			return rowMatch{}, err
		}
		claimant, err := platformClaimMatch(result)
		if err != nil {
			return rowMatch{}, err
		}
		found := []contactMatch{claimant}
		if person := readPersonAnswer(result); askName && person == nil {
			match.NamesNotCompared = true
		} else if askName && !(person.isAccount && claimant.matched()) {
			// Whoever has the address and another name is somebody else. An archived contact still
			// counts when nobody else is found, and an org always: Signals refuses its account.
			ids := person.forRow(row)
			if claimant.OrgID == "" && (len(ids) > 0 || !claimant.Archived) {
				found = nil
			}
			for _, id := range ids {
				found = append(found, contactMatch{ID: id, notHeld: id != claimant.ID})
			}
			byName = append(byName, ids...)
		}
		for _, owner := range found {
			if !owner.matched() {
				continue
			}
			claim := identityClaim{
				Platform:       identity.Platform,
				PlatformUserID: identity.claimKey(),
				Primary:        identity.primary,
				ClaimantKind:   "contact",
				ContactID:      owner.ID,
				OrgID:          owner.OrgID,
				Archived:       owner.Archived,
				notHeld:        owner.notHeld,
			}
			if owner.OrgID != "" {
				claim.ClaimantKind = "org"
			}
			match.Claims = append(match.Claims, claim)
		}
	}

	if len(match.EmailMatches) > 1 && match.ForcedContactID == "" {
		// Still a conflict, but only after every identity was looked up, so the report names
		// every claimant too.
		match.Outcome = rowOutcomeConflict
		match.Reason = fmt.Sprintf(
			"email %s matches multiple contacts; candidate contact IDs: %s",
			email, strings.Join(match.EmailMatches, ", "),
		)
		if len(match.Claims) > 0 {
			match.Reason += "; identities: " + strings.Join(describeClaims(match.Claims), "; ")
		}
		match.Reason += "; merge or disambiguate them before importing this row"
		return match, nil
	}

	owners := map[string]bool{} // contact ID → archived
	orgs := map[string]struct{}{}
	for _, claim := range match.Claims {
		if claim.OrgID != "" {
			orgs[claim.OrgID] = struct{}{}
			continue
		}
		owners[claim.ContactID] = owners[claim.ContactID] || claim.Archived
	}
	if len(match.EmailMatches) == 1 {
		if _, exists := owners[match.EmailMatches[0]]; !exists {
			owners[match.EmailMatches[0]] = false
		}
	}
	if match.ForcedContactID != "" {
		// Every email match counts against the forced contact, so a second one is a conflict.
		for _, id := range match.EmailMatches {
			if _, exists := owners[id]; !exists {
				owners[id] = false
			}
		}
		owners[match.ForcedContactID] = owners[match.ForcedContactID] || forcedArchived
	}

	switch {
	case len(owners) == 0 && len(orgs) == 0:
		match.Outcome = rowOutcomeNew
	case len(orgs) > 0 && len(owners) == 0 && len(orgs) == 1:
		match.Outcome = rowOutcomeConflict
		claim := firstClaim(match.Claims, func(c identityClaim) bool { return c.OrgID != "" })
		match.Reason = fmt.Sprintf(
			"%s/%s is already claimed by org %s; reassign the account before importing this row",
			claim.Platform, claim.PlatformUserID, claim.OrgID,
		)
	case len(owners)+len(orgs) > 1:
		match.Outcome = rowOutcomeConflict
		match.Reason = describeConflict(match, email) +
			"; merge or disambiguate these records before importing this row"
	default:
		match.Outcome = rowOutcomeMatch
		for id, archived := range owners {
			match.ContactID = id
			match.Archived = archived
		}
		if match.Archived && match.ForcedContactID != "" {
			match.Reason = fmt.Sprintf(
				"contactId %s is an archived contact; restore it to import this row", match.ContactID,
			)
		} else if match.Archived {
			claim := firstClaim(match.Claims, func(c identityClaim) bool { return c.ContactID == match.ContactID })
			match.Reason = fmt.Sprintf(
				"%s/%s is already claimed by archived contact %s; restore it to import this row",
				claim.Platform, claim.PlatformUserID, match.ContactID,
			)
		} else if match.ForcedContactID == "" && slices.Contains(byName, match.ContactID) {
			match.Reason = fmt.Sprintf("the address and the name fit contact %s", match.ContactID)
		}
	}
	if match.Outcome == rowOutcomeNew {
		if err := checkSameName(row, &match, invoke); err != nil {
			return rowMatch{}, err
		}
	}
	if match.Outcome == rowOutcomeMatch && !match.Archived && !match.NamesNotCompared {
		if err := checkTakenName(row, &match, invoke); err != nil {
			return rowMatch{}, err
		}
	}
	return match, nil
}

// lookupForcedContact confirms the row's contactId names a contact and reports whether it is
// archived. The check compares IDs, so a server that ignores the contactId filter (and lists
// other contacts) still reads as "not found" rather than matching the wrong contact.
// forcedContact is what query_contacts says about a row's own contactId.
type forcedContact struct {
	archived   bool
	mergedInto string
}

func lookupForcedContact(row contactRow, invoke agentToolInvoker) (forcedContact, error) {
	result, err := invoke("query_contacts", map[string]any{"contactId": row.ContactID, "pageSize": 1})
	if err != nil {
		return forcedContact{}, err
	}
	contacts, _ := result["contacts"].([]any)
	for _, item := range contacts {
		contact, ok := item.(map[string]any)
		if !ok || contact["id"] != row.ContactID {
			continue
		}
		archived, _ := contact["archived"].(bool)
		mergedInto, _ := contact["mergedIntoContactId"].(string)
		return forcedContact{archived: archived, mergedInto: strings.TrimSpace(mergedInto)}, nil
	}
	return forcedContact{}, notFoundErr(fmt.Errorf(
		"%s: contactId %s names no contact; fix or remove it, since the row would otherwise be created again",
		row.Name, row.ContactID,
	))
}

// sameNamePageSize is query_contacts' largest page. sameNameMaxPages bounds the lookup for a
// name thousands of contacts share; a var only so a test can lower the cap.
const sameNamePageSize = 100

var sameNameMaxPages = 50

// hasNextPage says whether query_contacts has rows after this page: by its total, or, from a
// server that sends none, by a full page.
func hasNextPage(result map[string]any, page, pageSize int) bool {
	if total, ok := result["total"].(float64); ok {
		return page*pageSize < int(total)
	}
	if total, ok := result["total"].(int); ok {
		return page*pageSize < total
	}
	contacts, _ := result["contacts"].([]any)
	return len(contacts) >= pageSize
}

// checkSameName turns a new row into possible_duplicate when an existing contact has the same
// name after the server's normalization (#582). The server's response carries the nameKey it
// compared; a server without the filter sends none, and the row fails rather than being created
// unchecked.
func checkSameName(row contactRow, match *rowMatch, invoke agentToolInvoker) error {
	if strings.TrimSpace(row.Name) == "" {
		return nil
	}
	// Every same-name contact is listed, not just the first page, so the one the operator needs
	// to pick is never hidden.
	seen := map[string]struct{}{}
	for page := 1; ; page++ {
		result, err := invoke("query_contacts", map[string]any{
			"name": row.Name, "page": page, "pageSize": sameNamePageSize,
		})
		if err != nil {
			return err
		}
		nameKey, _ := result["nameKey"].(string)
		if nameKey == "" {
			return apiErr(fmt.Errorf(
				"%s: this Signals doesn't support the query_contacts name filter, so the row can't be checked for a same-name contact; update Signals",
				row.Name,
			))
		}
		match.NameKey = nameKey
		pageIDs, err := distinctContactIDs(result)
		if err != nil {
			return err
		}
		for _, id := range pageIDs {
			seen[id] = struct{}{}
		}
		if !hasNextPage(result, page, sameNamePageSize) {
			break
		}
		if page >= sameNameMaxPages {
			return apiErr(fmt.Errorf(
				"%s: more than %d contacts share this name; the row can't be checked", row.Name, sameNamePageSize*sameNameMaxPages,
			))
		}
	}
	if len(seen) == 0 {
		return nil
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	match.Outcome = rowOutcomePossibleDuplicate
	match.NameMatches = ids
	match.Reason = fmt.Sprintf(
		"name %q is the same as existing contact %s, and no email or identity matched; add the contact's ID as the row's contactId to update it, or pass --allow-possible-duplicates to create a new contact",
		row.Name, strings.Join(ids, ", "),
	)
	return nil
}

func firstClaim(claims []identityClaim, keep func(identityClaim) bool) identityClaim {
	for _, claim := range claims {
		if keep(claim) {
			return claim
		}
	}
	return identityClaim{}
}

// describeConflict names every match, e.g.
// "matches disagree: linkedin/jane → contact A; x/jane_x → contact B; email jane@x.com → contact C".
func describeConflict(match rowMatch, email string) string {
	parts := describeClaims(match.Claims)
	if match.ForcedContactID != "" {
		parts = append([]string{"contactId → contact " + match.ForcedContactID}, parts...)
		for _, id := range match.EmailMatches {
			parts = append(parts, fmt.Sprintf("email %s → contact %s", email, id))
		}
	} else if len(match.EmailMatches) == 1 {
		parts = append(parts, fmt.Sprintf("email %s → contact %s", email, match.EmailMatches[0]))
	}
	return "matches disagree: " + strings.Join(parts, "; ")
}

// describeClaims names each identity claim's owner, e.g. "x/jane_x → contact B".
func describeClaims(claims []identityClaim) []string {
	parts := make([]string, 0, len(claims)+1)
	for _, claim := range claims {
		owner := "contact " + claim.ContactID
		if claim.OrgID != "" {
			owner = "org " + claim.OrgID
		} else if claim.Archived {
			owner = "archived contact " + claim.ContactID
		}
		parts = append(parts, fmt.Sprintf("%s/%s → %s", claim.Platform, claim.PlatformUserID, owner))
	}
	return parts
}

// dryRunPlan stands in for the writes a dry run or reconcile does not make. A real run
// classifies each row against data that already holds the rows before it: a contact it just
// created, an identity it just attached. Without the plan, a later row repeating an earlier
// row's identity or email would preview as `new` while the real run matches it. Lookups through
// plan.invoker see those planned writes, and a contact the file will create is named
// "row:<n>", the row that creates it.
type dryRunPlan struct {
	claims map[string]string   // platform + "\x00" + claim key → owner
	emails map[string]string   // normalized email → owner
	names  map[string][]string // server nameKey → planned owners (#582)
	// people has everybody who will have an address, for the server to compare the names (#766):
	// the key is plannedClaimKey("email" or "gmail", address).
	people   map[string][]string
	created  map[string]string           // "row:<n>" → name
	takes    map[string][]map[string]any // owner → the persons whose name it was given, in this order
	nameKeys map[string]string           // owner → server nameKey after that
}

func newDryRunPlan() *dryRunPlan {
	return &dryRunPlan{
		claims: map[string]string{}, emails: map[string]string{}, names: map[string][]string{},
		people: map[string][]string{}, created: map[string]string{},
		takes: map[string][]map[string]any{}, nameKeys: map[string]string{},
	}
}

// addPerson notes that owner will have the address.
func (p *dryRunPlan) addPerson(key, owner string) {
	if !slices.Contains(p.people[key], owner) {
		p.people[key] = append(p.people[key], owner)
	}
}

// person is what the server needs to know of owner: the name when the file creates the contact,
// its ID alone when Signals has it, and in both cases who gave it a name since.
func (p *dryRunPlan) person(owner string) map[string]any {
	person := map[string]any{"id": owner}
	if name, isNew := p.created[owner]; isNew {
		person["name"] = name
	}
	if takes := p.takes[owner]; len(takes) > 0 {
		person["takes"] = slices.Clone(takes)
	}
	return person
}

// takeName notes that owner gets another name: from now on it is compared with that one, at each of
// its addresses and by the name alone.
func (p *dryRunPlan) takeName(owner string, taken *takenName) {
	p.takes[owner] = append(p.takes[owner], taken.person)
	for _, key := range taken.keys {
		p.addPerson(key, owner)
	}
	for nameKey, owners := range p.names {
		p.names[nameKey] = slices.DeleteFunc(owners, func(one string) bool { return one == owner })
	}
	p.names[taken.nameKey] = append(p.names[taken.nameKey], owner)
	p.nameKeys[owner] = taken.nameKey
}

// withPlanned adds the people whom the plan gives one of the addresses to a lookup's person, or
// the contact that the lookup is about.
func (p *dryRunPlan) withPlanned(input map[string]any) map[string]any {
	person, ok := input["person"].(map[string]any)
	if !ok {
		return input
	}
	owners := []string{}
	if id, _ := input["contactId"].(string); id != "" {
		owners = append(owners, id)
	}
	for _, value := range []any{input["email"], input["platformUserId"], person["platformHandle"]} {
		text, _ := value.(string)
		address := strings.TrimPrefix(strings.TrimSpace(text), "@")
		for _, key := range []string{plannedClaimKey("email", normalizeEmail(address)), plannedClaimKey("gmail", address)} {
			for _, owner := range p.people[key] {
				if !slices.Contains(owners, owner) {
					owners = append(owners, owner)
				}
			}
		}
	}
	if len(owners) == 0 {
		return input
	}
	planned := []map[string]any{}
	for _, owner := range owners {
		planned = append(planned, p.person(owner))
	}
	out, asked := maps.Clone(input), maps.Clone(person)
	asked["planned"] = planned
	out["person"] = asked
	return out
}

func plannedRowOwner(index int) string {
	return fmt.Sprintf("row:%d", index)
}

func plannedClaimKey(platform, key string) string {
	return platform + "\x00" + key
}

// record notes what a real run writes for the row: create_contact stores the row's email and
// primary identity on a new contact, and every further identity is then attached to it; an
// update attaches all of the row's identities to the matched contact (enrich_contact does not
// add the email).
func (p *dryRunPlan) record(index int, row contactRow, match rowMatch, action string) {
	var owner string
	switch action {
	case rowActionCreate:
		owner = plannedRowOwner(index)
		p.created[owner] = row.Name
		if email := normalizeEmail(row.Email); email != "" {
			if _, exists := p.emails[email]; !exists {
				p.emails[email] = owner
			}
			p.addPerson(plannedClaimKey("email", email), owner)
		}
		if match.NameKey != "" {
			p.names[match.NameKey] = append(p.names[match.NameKey], owner)
		}
	case rowActionUpdate:
		owner = match.ContactID
		if match.Takes != nil {
			p.takeName(owner, match.Takes)
		}
	default:
		return
	}
	for _, identity := range row.identities() {
		key := plannedClaimKey(identity.Platform, identity.claimKey())
		if _, exists := p.claims[key]; !exists {
			p.claims[key] = owner
		}
		if strings.EqualFold(identity.Platform, "gmail") {
			p.addPerson(plannedClaimKey("gmail", identity.claimKey()), owner)
			// An address next to an ID of its own counts too, a plain handle there doesn't.
			if handle := strings.TrimPrefix(strings.TrimSpace(identity.PlatformHandle), "@"); strings.Contains(handle, "@") {
				p.addPerson(plannedClaimKey("gmail", handle), owner)
			}
		}
	}
}

// invoker answers lookups as if the planned writes had happened: an unclaimed account the plan
// assigns reads as claimed by its planned owner, and a planned email joins query_contacts.
func (p *dryRunPlan) invoker(next agentToolInvoker) agentToolInvoker {
	return func(tool string, input map[string]any) (map[string]any, error) {
		result, err := next(tool, p.withPlanned(input))
		if err != nil {
			return result, err
		}
		switch tool {
		case "resolve_platform_claim":
			platform, _ := input["platform"].(string)
			key, _ := input["platformUserId"].(string)
			owner, planned := p.claims[plannedClaimKey(platform, key)]
			if claimed, _ := result["claimed"].(bool); planned && !claimed {
				return map[string]any{
					"claimed": true,
					"claimant": map[string]any{
						"kind": "contact", "contactId": owner, "identityId": "planned", "archived": false,
					},
					"person": result["person"],
				}, nil
			}
		case "query_contacts":
			email, _ := input["email"].(string)
			owners := []string{}
			if owner, planned := p.emails[normalizeEmail(email)]; planned && email != "" {
				owners = append(owners, owner)
			}
			contacts, ok := result["contacts"].([]any)
			merged := slices.Clone(contacts)
			if _, byName := input["name"]; byName {
				nameKey, _ := result["nameKey"].(string)
				owners = append(owners, p.names[nameKey]...)
				merged = slices.DeleteFunc(merged, func(item any) bool {
					contact, _ := item.(map[string]any)
					id, _ := contact["id"].(string)
					taken, isRenamed := p.nameKeys[id]
					return isRenamed && taken != nameKey
				})
			}
			if ok && (len(owners) > 0 || len(merged) < len(contacts)) {
				for _, owner := range owners {
					merged = append(merged, map[string]any{"id": owner})
				}
				out := map[string]any{}
				for k, v := range result {
					out[k] = v
				}
				out["contacts"] = merged
				return out, nil
			}
		}
		return result, nil
	}
}

// newImportInvoker routes dedupe lookups to a client that never short-circuits, and every
// other call to c, which honours --dry-run. A dry run therefore classifies rows against real
// data while still writing nothing.
func newImportInvoker(cmd *cobra.Command, flags *rootFlags, c *client.Client) (agentToolInvoker, error) {
	readClient, err := flags.newClient()
	if err != nil {
		return nil, err
	}
	readClient.DryRun = false
	return func(tool string, input map[string]any) (map[string]any, error) {
		if _, readOnly := readOnlyImportTools[tool]; readOnly {
			return invokeAgentTool(cmd, readClient, flags, tool, input)
		}
		return invokeAgentTool(cmd, c, flags, tool, input)
	}, nil
}
