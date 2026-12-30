package cli

import (
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
)

// nicheServer answers each call with the next page and records the inputs it got.
func nicheServer(t *testing.T, pages ...string) *[]map[string]any {
	t.Helper()
	inputs := &[]map[string]any{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Tool  string         `json:"tool"`
			Input map[string]any `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.Tool != "export_niche_members" {
			t.Errorf("unexpected request %v: %v", request, err)
		}
		*inputs = append(*inputs, request.Input)
		w.Header().Set("Content-Type", "application/json")
		if len(*inputs) > len(pages) {
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `{"success":false,"tool":"export_niche_members","error":{"code":"VALIDATION_ERROR","message":"no such page"}}`)
			return
		}
		fmt.Fprintf(w, `{"success":true,"tool":"export_niche_members","result":%s}`, pages[len(*inputs)-1])
	}))
	t.Cleanup(server.Close)
	pointCLIAt(t, server)
	return inputs
}

func runNicheExport(t *testing.T, args ...string) (string, error) {
	t.Helper()
	return runCommandCapturingStdout(t, func() error {
		root := RootCmd()
		root.SetArgs(append([]string{"niche", "export"}, args...))
		return root.Execute()
	})
}

// readExport gives each row as a map from its column, and fails without the byte-order mark.
func readExport(t *testing.T, file string) []map[string]string {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	text, marked := strings.CutPrefix(string(data), "\ufeff")
	if !marked {
		t.Fatalf("no byte-order mark: %.20q", data)
	}
	records, err := csv.NewReader(strings.NewReader(text)).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	rows := []map[string]string{}
	for _, record := range records[1:] {
		row := map[string]string{}
		for i, column := range records[0] {
			row[column] = record[i]
		}
		rows = append(rows, row)
	}
	return rows
}

func filesIn(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

const nichePerson = `{"kind":"contact","id":"-c1","name":"Trần Đức An","tags":["speaker","tea; cake"],"fitScore":72.5,"fitTier":"A","missing":["email"],
 "accounts":[{"platform":"linkedin","handle":"an-tran","platformUserId":"1"},{"platform":"x","handle":"@an","platformUserId":"2"},{"platform":"gmail","handle":null,"platformUserId":"an@example.com"}],
 "currentJob":{"orgId":"o1","orgName":"Tea \"House\", Ltd","title":"Head\nof Tea","startedAt":1700000000},
 "membership":{"source":"import","weight":-0.5,"properties":{"note":"a, b & <c>"}}}`

const nicheCompany = `{"kind":"org","id":"o1","name":"=1+1","domain":"tea.example","missing":[],"inNiche":["member","employer"],"membership":null}`

func TestNicheExportWritesEveryPage(t *testing.T) {
	inputs := nicheServer(t,
		`{"niche":{"id":"n1","name":"Tea fair","status":"archived"},"members":[`+nichePerson+`],"nextCursor":"contact:-c1"}`,
		`{"niche":{"id":"n1","name":"Tea fair","status":"archived"},"members":[`+nicheCompany+`]}`)
	file := filepath.Join(t.TempDir(), "trà.csv")
	out, err := runNicheExport(t, "--file", file, "--agent", "--", "-n1")
	if err != nil {
		t.Fatalf("niche export: %v\n%s", err, out)
	}
	want := []map[string]any{{"nicheId": "-n1", "limit": 500.0}, {"nicheId": "-n1", "limit": 500.0, "cursor": "contact:-c1"}}
	if !reflect.DeepEqual(*inputs, want) {
		t.Fatalf("inputs = %v, want %v", *inputs, want)
	}
	rows := readExport(t, file)
	if want := []map[string]string{
		{
			"kind": "contact", "id": "'-c1", "name": "Trần Đức An", "domain": "", "tags": "speaker; tea; cake", "fitTier": "A", "fitScore": "72.5",
			"missing": "email", "linkedin": "an-tran", "x": "'@an", "otherAccounts": "gmail: an@example.com", "jobTitle": "Head\nof Tea",
			"company": `Tea "House", Ltd`, "companyId": "o1", "jobStartedAt": "2023-11-14", "inNiche": "", "membershipSource": "import",
			"membershipWeight": "-0.5", "membershipProperties": `{"note":"a, b & <c>"}`,
		},
		{
			"kind": "org", "id": "o1", "name": "'=1+1", "domain": "tea.example", "tags": "", "fitTier": "", "fitScore": "", "missing": "", "linkedin": "",
			"x": "", "otherAccounts": "", "jobTitle": "", "company": "", "companyId": "", "jobStartedAt": "", "inNiche": "member; employer",
			"membershipSource": "", "membershipWeight": "", "membershipProperties": "",
		},
	}; !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %v\nwant %v", rows, want)
	}
	var said map[string]any
	if err := json.Unmarshal([]byte(out), &said); err != nil || said["contacts"] != 1.0 || said["companies"] != 1.0 || said["name"] != "Tea fair" || said["status"] != "archived" || said["file"] != file {
		t.Fatalf("output %q: %v", out, err)
	}
}

func TestCellOfKeepsFormulasFromRunning(t *testing.T) {
	for text, want := range map[string]string{
		"=1+1": "'=1+1", "+1": "'+1", "-1": "'-1", "@SUM(A1)": "'@SUM(A1)", "＝1": "'＝1", "＠a": "'＠a", "--1": "'--1", "=": "'=",
		" =1": " '=1", "\t=1": "\t'=1", "\n=1": "\n'=1", "\r\n=1": "\r\n'=1", "\u00a0=1": "\u00a0'=1", "\u200b=1": "\u200b'=1",
		"\ufeff=1": "\ufeff'=1", "\u202e=1": "\u202e'=1", "\x00=1": "\x00'=1", `"=1"`: `"'=1"`,
		"tea;=1": "tea;'=1", "tea; =1; -2": "tea; '=1; '-2", "tea\t=1": "tea\t'=1", "tea\n=1": "tea\n'=1", "tea\r\n\"=1": "tea\r\n\"'=1", ";;=1": ";;'=1",
	} {
		if got := cellOf(text); got != want {
			t.Errorf("cellOf(%q) = %q, want %q", text, got, want)
		}
	}
	for _, text := range []string{"", " ", "a=1", "Mai-Anh", " Mai", "'=1", "李娜", "Đại Việt", "1-2", "a, =1", "tea; cake", "https://example.com/?a=1&b=-2"} {
		if got := cellOf(text); got != text {
			t.Errorf("cellOf(%q) = %q, want it unchanged", text, got)
		}
	}
	for number, want := range map[float64]string{-0.5: "-0.5", 0: "0", 1700000000: "1700000000"} {
		if got := cellOf(number); got != want {
			t.Errorf("cellOf(%v) = %q, want %q", number, got, want)
		}
	}
}

func TestDayOf(t *testing.T) {
	for want, value := range map[string]any{"2023-11-14": 1700000000.0, "1970-01-01": 0.0, "1969-12-31": -1.0, "": nil} {
		if got := dayOf(value); got != want {
			t.Errorf("dayOf(%v) = %q, want %q", value, got, want)
		}
	}
	// A day before the year 0 has a sign.
	row := nicheExportRow(map[string]any{"currentJob": map[string]any{"startedAt": -99999999999.0}})
	if day := row[slices.Index(nicheExportColumns, "jobStartedAt")]; day != "'-1199-02-15" {
		t.Errorf("jobStartedAt = %q", day)
	}
}

func TestNicheExportLeavesNoFileBehindWithoutAllRows(t *testing.T) {
	first := `{"niche":{"id":"n1"},"members":[` + nichePerson + `],"nextCursor":"contact:-c1"}`
	for name, pages := range map[string][]string{
		"an unknown or private niche": {`{"niche":null,"members":[]}`},
		"a page that is refused":      {first},
		"a niche that goes away":      {first, `{"niche":null,"members":[]}`},
		"the same page again":         {first, first},
	} {
		t.Run(name, func(t *testing.T) {
			nicheServer(t, pages...)
			dir := t.TempDir()
			if out, err := runNicheExport(t, "--file", filepath.Join(dir, "a.csv"), "--", "n1"); err == nil {
				t.Fatalf("no error: %s", out)
			}
			if names := filesIn(t, dir); len(names) != 0 {
				t.Fatalf("left behind: %v", names)
			}
		})
	}
}

func TestNicheExportNamesTheFolderItCannotWriteIn(t *testing.T) {
	nicheServer(t, `{"niche":{"id":"n1"},"members":[`+nicheCompany+`]}`)
	folder := filepath.Join(t.TempDir(), "gone")
	_, err := runNicheExport(t, "--file", filepath.Join(folder, "a.csv"), "--", "n1")
	if err == nil || !strings.Contains(err.Error(), folder+":") || strings.Contains(err.Error(), ".niche-export") {
		t.Fatalf("err = %v, want one that names %s", err, folder)
	}
}

func TestNicheExportReplacesAFileOnlyWhenAsked(t *testing.T) {
	inputs := nicheServer(t, `{"niche":{"id":"n1"},"members":[`+nicheCompany+`]}`)
	dir := t.TempDir()
	file := filepath.Join(dir, "a.csv")
	if err := os.WriteFile(file, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := runNicheExport(t, "--file", file, "--", "n1"); err == nil || !strings.Contains(err.Error(), "--overwrite") {
		t.Fatalf("err = %v, want a hint to --overwrite", err)
	}
	if data, _ := os.ReadFile(file); string(data) != "mine" || len(*inputs) != 0 {
		t.Fatalf("file = %q after %d requests", data, len(*inputs))
	}
	if out, err := runNicheExport(t, "--file", file, "--overwrite", "--", "n1"); err != nil {
		t.Fatalf("niche export --overwrite: %v\n%s", err, out)
	}
	if rows := readExport(t, file); len(rows) != 1 || !reflect.DeepEqual(filesIn(t, dir), []string{"a.csv"}) {
		t.Fatalf("rows = %v, files = %v", rows, filesIn(t, dir))
	}
}

func TestNicheExportKeepsAFileThatComesDuringTheExport(t *testing.T) {
	link := hardLink
	t.Cleanup(func() { hardLink = link })
	for name, one := range map[string]func(string, string) error{
		"with hard links":    os.Link,
		"without hard links": func(string, string) error { return errors.New("not supported") },
	} {
		for _, overwrite := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, overwrite %v", name, overwrite), func(t *testing.T) {
				hardLink = one
				dir := t.TempDir()
				file := filepath.Join(dir, "a.csv")
				err := exportNiche(io.Discard, "n1", file, overwrite, func(map[string]any) (map[string]any, error) {
					return map[string]any{"niche": map[string]any{"id": "n1"}}, os.WriteFile(file, []byte("mine"), 0o600)
				})
				data, _ := os.ReadFile(file)
				if kept := string(data) == "mine"; kept == overwrite || (err == nil) != overwrite {
					t.Errorf("err = %v, file = %q", err, data)
				}
				if !overwrite && (err == nil || !strings.Contains(err.Error(), "--overwrite")) {
					t.Errorf("err = %v, want a hint to --overwrite", err)
				}
				if names := filesIn(t, dir); !reflect.DeepEqual(names, []string{"a.csv"}) {
					t.Errorf("files = %v", names)
				}
				other := filepath.Join(dir, "b.csv")
				if err := exportNiche(io.Discard, "n1", other, overwrite, func(map[string]any) (map[string]any, error) {
					return map[string]any{"niche": map[string]any{"id": "n1"}}, nil
				}); err != nil || !reflect.DeepEqual(filesIn(t, dir), []string{"a.csv", "b.csv"}) {
					t.Errorf("a free name: err = %v, files = %v", err, filesIn(t, dir))
				}
			})
		}
	}
}

func TestNicheExportNamesAFolderBeforeItAsks(t *testing.T) {
	inputs := nicheServer(t)
	dir := t.TempDir()
	for _, args := range [][]string{{"--file", dir, "--", "n1"}, {"--file", dir, "--overwrite", "--", "n1"}} {
		if _, err := runNicheExport(t, args...); err == nil || !strings.Contains(err.Error(), dir+" is a folder") || len(*inputs) != 0 {
			t.Errorf("%v: err = %v after %d requests", args, err, len(*inputs))
		}
	}
}

func TestNicheExportRemovesItsUnfinishedFileWhenItIsStopped(t *testing.T) {
	if file := os.Getenv("NICHE_EXPORT_TO_STOP"); file != "" {
		out, err := runNicheExport(t, "--file", file, "--", "n1")
		t.Fatalf("not stopped: %v\n%s", err, out)
	}
	part, err := os.CreateTemp(t.TempDir(), "part")
	if err != nil {
		t.Fatal(err)
	}
	stop := make(chan os.Signal, 1)
	stop <- os.Interrupt
	code := 0
	removeWhenStopped(stop, part, func(status int) { code = status })
	if names := filesIn(t, filepath.Dir(part.Name())); code != 130 || len(names) != 0 {
		t.Fatalf("exit code %d, left behind: %v", code, names)
	}
	if runtime.GOOS == "windows" {
		return // One process can't send another a signal there.
	}
	for _, sent := range []syscall.Signal{syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP} {
		if signal.Ignored(sent) {
			continue
		}
		asked := make(chan bool, 1)
		calls := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			io.Copy(io.Discard, r.Body)
			if calls++; calls == 1 {
				fmt.Fprint(w, `{"success":true,"tool":"export_niche_members","result":{"niche":{"id":"n1"},"members":[],"nextCursor":"contact:c1"}}`)
				return
			}
			asked <- true
			<-r.Context().Done()
		}))
		defer server.Close()
		pointCLIAt(t, server)
		dir := t.TempDir()
		command := exec.Command(os.Args[0], "-test.run=^"+t.Name()+"$", "-test.timeout=30s")
		command.Env = append(os.Environ(), "NICHE_EXPORT_TO_STOP="+filepath.Join(dir, "a.csv"))
		var said strings.Builder
		command.Stdout, command.Stderr = &said, &said
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
		ended := make(chan error, 1)
		go func() { ended <- command.Wait() }()
		select {
		case <-asked:
		case err := <-ended:
			t.Fatalf("%v: ended before the second page: %v\n%s", sent, err, said.String())
		}
		if names := filesIn(t, dir); len(names) != 1 || !strings.HasPrefix(names[0], ".niche-export-") {
			t.Errorf("%v: files during the export: %v", sent, names)
		}
		if err := command.Process.Signal(sent); err != nil {
			t.Fatal(err)
		}
		<-ended
		if names, code := filesIn(t, dir), command.ProcessState.ExitCode(); code != 128+int(sent) || len(names) != 0 {
			t.Errorf("%v: exit code %d, left behind: %v\n%s", sent, code, names, said.String())
		}
	}
}

func TestNicheExportRefusesWrongUseAndWritesNothingInADryRun(t *testing.T) {
	inputs := nicheServer(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "a.csv")
	for _, args := range [][]string{{"n1"}, {"--file", file}, {"--file", file, "n1", "n2"}, {"--file", " ", "n1"}, {"--file", file, "--", " "}} {
		if _, err := runNicheExport(t, args...); err == nil {
			t.Errorf("%v: no error", args)
		}
	}
	if out, err := runNicheExport(t, "--file", file, "--dry-run", "--", "n1"); err != nil {
		t.Errorf("dry run: %v\n%s", err, out)
	}
	if names := filesIn(t, dir); len(names) != 0 || len(*inputs) != 0 {
		t.Fatalf("files %v, requests %v", names, *inputs)
	}
}

// The documentation says what an import makes of such a file.
func TestNicheExportReadByTheImport(t *testing.T) {
	nicheServer(t, `{"niche":{"id":"n1"},"members":[`+nichePerson+`,`+nicheCompany+`]}`)
	file := filepath.Join(t.TempDir(), "a.csv")
	if out, err := runNicheExport(t, "--file", file, "--", "n1"); err != nil {
		t.Fatalf("niche export: %v\n%s", err, out)
	}
	rows, err := readContactCSV(file, 10, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if want := []contactRow{
		{Line: 2, Name: "Trần Đức An", Company: `Tea "House", Ltd`, Tags: []string{"speaker", "tea", "cake"}},
		{Line: 4, Name: "'=1+1"}, // the title before it has two lines
	}; !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %+v\nwant %+v", rows, want)
	}
}
