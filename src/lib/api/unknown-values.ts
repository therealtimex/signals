/** Which values a filter knows: a list of them, or a test for one. */
type Known = readonly string[] | ((value: string) => boolean);

export const YES_NO = ["true", "false"] as const;
export const startsWithNumber = (value: string) => !Number.isNaN(parseInt(value, 10));

/**
 * The names of the filters whose value Signals doesn't know, such as a mistyped stage (#934). The call isn't refused,
 * so the answer says it. The values stay out. A filter that is sent twice counts with its first value, as in the lists.
 */
export function findUnknownValues(params: URLSearchParams, known: Record<string, Known>): { unknownValues?: string[] } {
  const names = Object.entries(known).flatMap(([name, values]) => {
    const value = params.get(name);
    if (!value) return [];
    return (typeof values === "function" ? values(value) : values.includes(value)) ? [] : [name];
  });
  return names.length > 0 ? { unknownValues: names } : {};
}
