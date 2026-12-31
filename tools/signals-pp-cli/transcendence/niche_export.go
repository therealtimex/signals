package cli

import (
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/spf13/cobra"
)

// nicheExportPage is the most members that export_niche_members gives in one answer.
const nicheExportPage = 500

var nicheExportColumns = []string{
	"kind", "id", "name", "domain", "tags", "fitTier", "fitScore", "missing", "linkedin", "x", "otherAccounts",
	"jobTitle", "company", "companyId", "jobStartedAt", "inNiche", "membershipSource", "membershipWeight", "membershipProperties",
}

func newNicheCmd(flags *rootFlags) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "niche",
		Short: "Export the members of a niche",
		RunE:  refuseUnknownSubcommand(flags),
	}
	cmd.AddCommand(newNicheExportCmd(flags))
	return cmd
}

func newNicheExportCmd(flags *rootFlags) *cobra.Command {
	var file string
	var overwrite bool
	cmd := &cobra.Command{
		Use:   "export --file <file> [flags] [--] <nicheId>",
		Short: "Write the people and companies of a niche to a CSV file (export_niche_members)",
		Long: `Write the people and companies of a niche to a CSV file, one row each, through the agent tool export_niche_members.
Private entries are left out. The file is only there when all rows are in it.

A ' stands before each =, +, - or @ with which a spreadsheet could start a formula, also in IDs and handles,
if it separates the cells by commas, semicolons or tabs. The file has commas. A job's start is a day in UTC.
To compare two exports, use the tool's own JSON.
The file is not for importing: every import that reads it takes a company for a person.
Put the niche ID last, after --, because an ID can start with a dash.`,
		Example: `  signals-pp-cli niche export --file tea-fair.csv -- niche_1`,
		Args: func(_ *cobra.Command, args []string) error {
			if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
				return usageErr(errors.New("give exactly one niche ID"))
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(file) == "" {
				return usageErr(errors.New("--file needs the name of a file"))
			}
			if info, err := os.Stat(file); err == nil && info.IsDir() {
				return usageErr(fmt.Errorf("%s is a folder: name a file in it", file))
			}
			if _, err := os.Lstat(file); err == nil && !overwrite {
				return nameTaken(file)
			}
			c, err := flags.newClient()
			if err != nil {
				return err
			}
			return exportNiche(cmd.OutOrStdout(), args[0], file, overwrite, func(input map[string]any) (map[string]any, error) {
				return invokeAgentTool(cmd, c, flags, "export_niche_members", input)
			})
		},
	}
	cmd.Flags().StringVar(&file, "file", "", "CSV file to write")
	cmd.Flags().BoolVar(&overwrite, "overwrite", false, "Replace the file if it is there already")
	return cmd
}

// exportNiche writes all pages to a file beside the wanted one, and gives it its name at the end.
func exportNiche(out io.Writer, nicheID, file string, overwrite bool, ask func(map[string]any) (map[string]any, error)) (err error) {
	input := map[string]any{"nicheId": nicheID, "limit": nicheExportPage}
	page, err := ask(input)
	if err != nil {
		return err
	}
	if page["dryRun"] == true {
		return json.NewEncoder(out).Encode(page)
	}
	niche, _ := page["niche"].(map[string]any)
	if niche == nil {
		return notFoundErr(fmt.Errorf("no niche %s, or it is a private one", nicheID))
	}
	stop := make(chan os.Signal, 1)
	for _, one := range []os.Signal{os.Interrupt, syscall.SIGTERM, syscall.SIGHUP} {
		if !signal.Ignored(one) {
			signal.Notify(stop, one)
		}
	}
	defer func() {
		signal.Stop(stop)
		close(stop)
	}()
	part, err := os.CreateTemp(filepath.Dir(file), ".niche-export-*.csv")
	if err != nil {
		return usageErr(fmt.Errorf("can't write a file in %s: %w", filepath.Dir(file), errors.Unwrap(err)))
	}
	defer func() {
		if err != nil {
			part.Close()
			os.Remove(part.Name())
		}
	}()
	go removeWhenStopped(stop, part, os.Exit)
	// With the byte-order mark, Excel reads the file as UTF-8.
	if _, err = part.WriteString("\ufeff"); err != nil {
		return err
	}
	rows := csv.NewWriter(part)
	if err = rows.Write(nicheExportColumns); err != nil {
		return err
	}
	counts := map[string]int{}
	for {
		members, _ := page["members"].([]any)
		for _, one := range members {
			member, _ := one.(map[string]any)
			if err = rows.Write(nicheExportRow(member)); err != nil {
				return err
			}
			counts[textOf(member["kind"])]++
		}
		cursor := textOf(page["nextCursor"])
		if cursor == "" {
			break
		}
		if cursor == input["cursor"] {
			return apiErr(errors.New("Signals gave the same page twice"))
		}
		input["cursor"] = cursor
		if page, err = ask(input); err != nil {
			return err
		}
		if page["niche"] == nil {
			return notFoundErr(fmt.Errorf("niche %s went away during the export", nicheID))
		}
	}
	rows.Flush()
	if err = rows.Error(); err != nil {
		return err
	}
	if err = part.Close(); err != nil {
		return err
	}
	if err = giveName(part.Name(), file, overwrite); err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(map[string]any{
		"file": file, "nicheId": nicheID, "name": niche["name"], "status": niche["status"],
		"contacts": counts["contact"], "companies": counts["org"],
	})
}

// removeWhenStopped removes the unfinished file at the first signal and ends the process with the exit code that a shell gives it.
func removeWhenStopped(stop <-chan os.Signal, part *os.File, exit func(int)) {
	got, stopped := <-stop
	if !stopped {
		return
	}
	part.Close()
	os.Remove(part.Name())
	code := 1
	if number, ok := got.(syscall.Signal); ok {
		code = 128 + int(number)
	}
	exit(code)
}

func nameTaken(file string) error {
	return usageErr(fmt.Errorf("%s is there already: name another file, or add --overwrite", file))
}

var hardLink = os.Link

// giveName renames part to file. Without overwrite, a file that got this name during the export stays: a hard link fails then.
// Where a folder has no hard links, it looks for the file right before.
func giveName(part, file string, overwrite bool) error {
	if !overwrite {
		if hardLink(part, file) == nil {
			return os.Remove(part)
		}
		if _, err := os.Lstat(file); err == nil {
			return nameTaken(file)
		}
	}
	return os.Rename(part, file)
}

func nicheExportRow(member map[string]any) []string {
	job, _ := member["currentJob"].(map[string]any)
	membership, _ := member["membership"].(map[string]any)
	accounts := map[string][]string{}
	list, _ := member["accounts"].([]any)
	for _, one := range list {
		account, _ := one.(map[string]any)
		platform := textOf(account["platform"])
		name := textOf(account["handle"])
		if name == "" {
			name = textOf(account["platformUserId"])
		}
		if platform == "linkedin" || platform == "x" {
			accounts[platform] = append(accounts[platform], name)
		} else {
			accounts["other"] = append(accounts["other"], platform+": "+name)
		}
	}
	properties := ""
	if held, _ := membership["properties"].(map[string]any); len(held) > 0 {
		var encoded strings.Builder
		encoder := json.NewEncoder(&encoded)
		encoder.SetEscapeHTML(false)
		_ = encoder.Encode(held)
		properties = strings.TrimSuffix(encoded.String(), "\n")
	}
	return []string{
		cellOf(member["kind"]), cellOf(member["id"]), cellOf(member["name"]), cellOf(member["domain"]), cellOf(joined(member["tags"])),
		cellOf(member["fitTier"]), cellOf(member["fitScore"]), cellOf(joined(member["missing"])),
		cellOf(strings.Join(accounts["linkedin"], "; ")), cellOf(strings.Join(accounts["x"], "; ")), cellOf(strings.Join(accounts["other"], "; ")),
		cellOf(job["title"]), cellOf(job["orgName"]), cellOf(job["orgId"]), cellOf(dayOf(job["startedAt"])),
		cellOf(joined(member["inNiche"])), cellOf(membership["source"]), cellOf(membership["weight"]), cellOf(properties),
	}
}

func textOf(value any) string {
	text, _ := value.(string)
	return text
}

func joined(value any) string {
	list, _ := value.([]any)
	texts := make([]string, 0, len(list))
	for _, one := range list {
		texts = append(texts, textOf(one))
	}
	return strings.Join(texts, "; ")
}

// formulaStart finds what a spreadsheet would run at the start of a cell, behind anything that can't be seen. A program that
// separates cells by semicolon or tab also starts one there, and then a quoted line break starts a row.
var formulaStart = regexp.MustCompile(`(^|[;\t\r\n])([\s\p{Z}\p{C}"]*)([=+\-@＝＋－＠])`)

// cellOf writes a value so that a spreadsheet shows it and doesn't run it. A number stays one, a negative one, too.
func cellOf(value any) string {
	if number, ok := value.(float64); ok {
		return strconv.FormatFloat(number, 'f', -1, 64)
	}
	return formulaStart.ReplaceAllString(textOf(value), "${1}${2}'${3}")
}

// dayOf writes a time in unix seconds as its day in UTC.
func dayOf(value any) string {
	seconds, ok := value.(float64)
	if !ok {
		return ""
	}
	return time.Unix(int64(seconds), 0).UTC().Format(time.DateOnly)
}
