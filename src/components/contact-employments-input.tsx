"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Plus, Trash2 } from "lucide-react";
import { OrgPicker } from "@/components/org-picker";
import {
  emptyDraftEmployment,
  initialDrafts,
  type DraftContactEmployment,
  type LinkAgain,
} from "@/lib/contact-employment-draft";
import { formatEmploymentPeriod } from "@/lib/employment-period";
import type { ContactEmploymentDTO } from "@/lib/db/queries/contact-dto";

type Row = DraftContactEmployment & { rowId: string };

interface ContactEmploymentsInputProps {
  defaultEmployments?: ContactEmploymentDTO[];
  defaultCompany?: string | null;
  defaultTitle?: string | null;
  defaultOrgId?: string;
  /** Its jobs are further rows from the start. */
  linkAgain?: LinkAgain;
  /** `missing` asks for the company of each role that has none, except one in which nothing was typed. It is empty when there is none. */
  onChange: (employments: DraftContactEmployment[], missing: string) => void;
}

export function ContactEmploymentsInput({
  defaultEmployments,
  defaultCompany,
  defaultTitle,
  defaultOrgId,
  linkAgain,
  onChange,
}: ContactEmploymentsInputProps) {
  const initialRows = initialDrafts({ employments: defaultEmployments, company: defaultCompany, title: defaultTitle, orgId: defaultOrgId }, linkAgain)
    .map((employment, index) => ({ ...employment, rowId: `employment-row-${index}` }));

  const nextRowId = useRef(initialRows.length);
  const [rows, setRows] = useState<Row[]>(initialRows);
  /** The rows as they are now: a company that was created can come after other changes. */
  const latest = useRef(rows);

  /** What stands in the company field of each row, chosen or not. */
  const companyTexts = useRef(new Map<string, string>());

  function report(next: Row[]) {
    const missing = next.flatMap(({ rowId, id, orgId, orgName, title }, index) => {
      if (orgId?.trim() || orgName?.trim()) return [];
      // A stored role would be deleted without its company.
      const isEmpty = !id && !title?.trim() && !companyTexts.current.get(rowId)?.trim();
      return isEmpty ? [] : [`Choose a company for role ${index + 1} from its list, or remove that role.`];
    });
    onChange(next.map(({ rowId: _rowId, ...employment }) => employment), missing.join(" "));
  }

  function sync(next: Row[]) {
    latest.current = next;
    setRows(next);
    report(next);
  }

  function noteCompanyText(rowId: string, text: string) {
    companyTexts.current.set(rowId, text);
    report(latest.current);
  }

  function updateRow(rowId: string, patch: Partial<DraftContactEmployment>) {
    sync(latest.current.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row)));
  }

  function addRow() {
    const rowId = `employment-row-${nextRowId.current++}`;
    sync([...latest.current, { ...emptyDraftEmployment(), rowId }]);
  }

  function removeRow(rowId: string) {
    sync(latest.current.filter((row) => row.rowId !== rowId));
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <Label>Employment</Label>
        <Button type="button" size="sm" variant="outline" onClick={addRow}>
          <Plus className="mr-2 h-4 w-4" />
          Add Role
        </Button>
      </div>

      {linkAgain && rows.some((row) => !row.id && row.orgId === linkAgain.orgId) ? (
        <p className="rounded-md border p-3 text-sm">
          {linkAgain.orgName} was rejected for this contact. Saving links it again.
        </p>
      ) : null}

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Optional — add current or past roles.</p>
      ) : (
        <div className="space-y-3">
          {rows.map((row, index) => (
            <div key={row.rowId} className="rounded-md border p-3 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">Role {index + 1}</span>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  onClick={() => removeRow(row.rowId)}
                  aria-label={`Remove role ${index + 1}`}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>

              {/* Of a removed job, what the fields don't show. */}
              {!row.id && row.scope ? (
                <p className="text-xs text-muted-foreground">
                  {formatEmploymentPeriod({ startedAt: row.startedAt ?? null, endedAt: row.endedAt ?? null, isCurrent: Boolean(row.isCurrent) })}
                  {row.scope === "local_only" ? " · Private" : ""}
                </p>
              ) : null}

              {/* What is typed comes up from the field. It is only text until a company is chosen or created, also over one that was. */}
              <div onInput={(e) => noteCompanyText(row.rowId, (e.target as HTMLInputElement).value)}>
                <OrgPicker
                  id={`${row.rowId}-org`}
                  defaultOrgId={row.orgId}
                  defaultOrgName={row.orgName ?? ""}
                  onChange={(value) => {
                    companyTexts.current.set(row.rowId, value.company);
                    updateRow(row.rowId, {
                      orgId: value.orgId || undefined,
                      orgName: value.orgId ? value.company : "",
                    });
                  }}
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor={`${row.rowId}-title`}>Title</Label>
                <Input
                  id={`${row.rowId}-title`}
                  value={row.title ?? ""}
                  onChange={(e) => updateRow(row.rowId, { title: e.target.value })}
                  placeholder="Job title"
                />
              </div>

              <div className="flex items-center gap-2">
                <Switch
                  id={`${row.rowId}-current`}
                  checked={Boolean(row.isCurrent)}
                  onCheckedChange={(checked) => updateRow(row.rowId, { isCurrent: checked })}
                />
                <Label htmlFor={`${row.rowId}-current`}>Current role</Label>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
