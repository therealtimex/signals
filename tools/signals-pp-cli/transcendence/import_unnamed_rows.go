package cli

import (
	"fmt"
	"strconv"
	"strings"
)

// Rows without a name (#743). A contact needs a name, so such a row isn't sent to Signals, but the
// report has it with a reason. The others keep the numbers that scripts read mapping by: in a JSON
// file the place in the array, in a CSV file the place among the rows with a name.

// maxLinesInNote bounds how many rows without a name the note lists; rows has all of them.
const maxLinesInNote = 20

const (
	noName       = "the row has no name"
	noNameColumn = `the file has no column "name"`
)

// firstColumns names up to ten columns of the file; they show a typo in the header.
func firstColumns(header []string) string {
	names := []string{}
	for _, name := range header {
		if name = strings.Join(strings.Fields(name), " "); name != "" {
			names = append(names, name)
		}
	}
	more := ""
	if len(names) > 10 {
		names, more = names[:10], fmt.Sprintf(" and %d more", len(names)-10)
	}
	return strings.Join(names, ", ") + more
}

// rowWithoutName is what the report needs of such a row. Nothing else in it is read, so a bad value
// there doesn't refuse the file.
func rowWithoutName(item map[string]any) contactRow {
	row := contactRow{WithoutName: noName}
	if key, err := readRowKey(item); err == nil {
		row.Key = key
	}
	if _, isText := item["name"].(string); !isText && item["name"] != nil {
		row.WithoutName = "the row's name isn't text"
	}
	return row
}

func leftOutReport(index int, row contactRow, outcome, reason string) rowReport {
	return newRowReport(index, row, rowMatch{Outcome: outcome, Reason: reason}, rowActionSkip)
}

// leaveOut reports a row for which nothing was sent to Signals. Skipped doesn't count it: that is
// for rows that were looked up.
func (summary *importContactsSummary) leaveOut(row contactRow, outcome, reason string) {
	if row.WithoutName != "" {
		outcome, reason = rowOutcomeNoName, row.WithoutName
		summary.RowsWithoutName++
	}
	report := leftOutReport(len(summary.Rows)+1, row, outcome, reason)
	summary.Rows = append(summary.Rows, report)
	summary.addMapping(row, report)
}

// addWithoutNameNote says in one line how many rows have no name, and where they are.
func addWithoutNameNote(notes []string, rows []contactRow) []string {
	places := []string{}
	place, cause := "row", ""
	for index, row := range rows {
		if row.WithoutName == "" {
			continue
		}
		number := index + 1
		if row.Line > 0 {
			place, number = "line", row.Line
			if row.WithoutName == noNameColumn {
				cause = "; " + noNameColumn
			}
			if row.FileColumns != "" {
				cause += "; its columns: " + row.FileColumns
			}
		}
		places = append(places, strconv.Itoa(number))
	}
	switch count := len(places); {
	case count == 0:
		return notes
	case count == 1:
		return append(notes, fmt.Sprintf("1 row has no name and isn't imported: %s %s%s", place, places[0], cause))
	default:
		more := ""
		if count > maxLinesInNote {
			places, more = places[:maxLinesInNote], fmt.Sprintf(" and %d more", count-maxLinesInNote)
		}
		return append(notes, fmt.Sprintf("%d rows have no name and aren't imported: %ss %s%s%s", count, place, strings.Join(places, ", "), more, cause))
	}
}
