const LOCAL = /^((get|set)(?!UTC|Time$)\w+|to(Date|Time)?String|toLocale\w+)$/;
const TEXT_WITH_ZONE = /^\d{4}(-\d\d){0,2}$|(Z|GMT|UTC|[+-]\d\d:?\d\d)$/i;
const namesZone = (options: unknown) => Boolean((options as Intl.DateTimeFormatOptions | undefined)?.timeZone);

/** From now on, whatever depends on the computer's time zone throws, and its name is in `used`. */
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
  /** For after the imports, because a library makes such dates while it loads. */
  const refuseLocalDates = () => {
    globalThis.Date = new Proxy(Date, {
      construct(target, args: unknown[], self) {
        const isLocal = args.length > 1 || (typeof args[0] === "string" && !TEXT_WITH_ZONE.test(args[0].trim()));
        return isLocal ? refuse("new Date without a zone") : (Reflect.construct(target, args, self) as Date);
      },
    });
  };
  return { used, refuseLocalDates };
}
