const LOCAL = /^((get|set)(?!UTC|Time$)\w+|to(Date|Time)?String|toLocale\w+)$/;
// A date alone is UTC. An offset counts only after a time, because "15-Jan-2026" ends like one.
const TEXT_WITH_ZONE = /^\d{4}(-\d\d){0,2}$|(Z|GMT|UTC|:\d\d(\.\d+)? ?[+-]\d\d:?\d\d)( \(\w+\))?$/i;
const { parse } = Date;
const isLocalText = (text: unknown) => typeof text === "string" && !TEXT_WITH_ZONE.test(text.trim()) && !Number.isNaN(parse(text));
const namesZone = (options: unknown) => Boolean((options as Intl.DateTimeFormatOptions | undefined)?.timeZone);

/**
 * From now on, local time throws, and the name of the call is in `used`. Not checked: a date that is
 * made while a file loads, also at the top of a test file or in an `it.each` table, and local time
 * inside SQLite.
 */
export function refuseLocalTime() {
  const used: string[] = [];
  const refuse = (what: string): never => {
    used.push(what);
    throw new Error(`${what} depends on the time zone, and this file isn't tested in other zones (src/test/combination-files.ts)`);
  };
  const proto = Date.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of Object.getOwnPropertyNames(proto).filter((one) => LOCAL.test(one))) {
    const own = proto[name]!;
    proto[name] = function (this: Date, ...args: unknown[]) {
      return name.startsWith("toLocale") && namesZone(args[1]) ? own.apply(this, args) : refuse(`Date.${name}`);
    };
  }
  // Making a formatter is allowed, because modules do it while they load. Using it isn't.
  const make = (Format: typeof Intl.DateTimeFormat, args: unknown[]) => {
    const format = Reflect.construct(Format, args) as Intl.DateTimeFormat;
    return namesZone(args[1]) ? format : new Proxy(format, { get: (_, key) => refuse(`DateTimeFormat.${String(key)}`) });
  };
  Intl.DateTimeFormat = new Proxy(Intl.DateTimeFormat, { construct: make, apply: (Format, _, args) => make(Format, args) });
  /** For after the test file has loaded, because a library makes such dates while it loads. */
  const refuseLocalDates = () => {
    Date.parse = (text) => (isLocalText(text) ? refuse("Date.parse without a zone") : parse(text));
    globalThis.Date = new Proxy(Date, {
      apply: () => refuse("Date()"),
      construct(target, args: unknown[], self) {
        return args.length > 1 || isLocalText(args[0]) ? refuse("new Date without a zone") : (Reflect.construct(target, args, self) as Date);
      },
    });
  };
  return { used, refuseLocalDates };
}
