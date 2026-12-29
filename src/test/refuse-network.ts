import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net, { BlockList, isIP, type LookupFunction } from "node:net";

type Call = (...args: unknown[]) => unknown;
type Calls = Record<string, Call>;
type Target = { host?: string; path?: string; lookup?: LookupFunction };

const HOW = "A unit test gets a fixed answer instead: "
  + 'replace resolveMx or lookup with vi.mock("node:dns/promises", ...) as src/lib/agent-tools/dev-instance-guard.test.ts does, '
  + "pass the code a resolver or transport of your own, or stub fetch.";
/** The functions of node:dns besides `lookup` that ask a name server. */
const ASKS = /^(resolve|reverse$|lookupService$)/;
const REAL = Symbol.for("signals.test.real-network-call");

const thisComputer = new BlockList();
thisComputer.addSubnet("127.0.0.0", 8, "ipv4");
thisComputer.addAddress("::1", "ipv6");
const isHere = (address: string) => thisComputer.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
const needsNoServer = (host: unknown) => !host || isIP(String(host)) !== 0 || String(host).toLowerCase() === "localhost";

/**
 * From now on, every question to a name server fails in this process, and every connection to an
 * address other than 127.0.0.0/8 and ::1. Only `lookup` of `localhost` or of a plain address goes
 * through. `check` throws if anything was refused since the last check, also when the code under test
 * caught the error. `restore` puts Node's own functions back. A second call replaces the first, so
 * a file that never restored leaves nothing to the next one in the same process.
 *
 * Not noticed: child processes, worker threads, UDP packets to a plain address, and what a test
 * file mocks itself.
 */
export function refuseNetwork() {
  const refused: string[] = [];
  const undo: (() => void)[] = [];

  function refusal(what: string): Error {
    refused.push(what);
    return new Error(`This test uses the network: ${what}. ${HOW}`);
  }
  function replace(owner: unknown, name: string, instead: (real: Call, self: unknown, args: unknown[]) => unknown) {
    const calls = owner as Calls;
    const current = calls[name] as Call & { [REAL]?: Call };
    const real = current[REAL] ?? current;
    // A proxy keeps what else Node put on the function, which util.promisify needs.
    const own = new Proxy(real, {
      apply: (_, self, args) => instead(real, self, args),
      get: (target, key) => (key === REAL ? real : Reflect.get(target, key)),
      has: (target, key) => key === REAL || Reflect.has(target, key),
    });
    calls[name] = own;
    undo.push(() => { if (calls[name] === own) calls[name] = real; });
  }

  for (const [module, label, fail] of [
    [dns, "dns", (error: Error) => { throw error; }],
    [dns.promises, "dns.promises", (error: Error) => Promise.reject(error)],
  ] as const) {
    replace(module, "lookup", (real, self, args) =>
      needsNoServer(args[0]) ? Reflect.apply(real, self, args) : fail(refusal(`${label}.lookup of ${args[0]}`)));
    for (const owner of [module, module.Resolver.prototype]) {
      for (const name of Object.getOwnPropertyNames(owner).filter((one) => ASKS.test(one))) {
        replace(owner, name, (_real, _self, args) => fail(refusal(`${label}.${name} of ${args[0]}`)));
      }
    }
  }

  replace(net.Socket.prototype, "connect", (real, socket, args) => {
    // net.connect hands over [options, callback] as one array.
    const list = Array.isArray(args[0]) ? args[0] : args;
    const target: Target = typeof list[0] === "object" && list[0] !== null
      ? list[0]
      : { host: typeof list[1] === "string" ? list[1] : undefined };
    const { host, path, lookup } = target;
    if (host && !path && isIP(host) && !isHere(host)) throw refusal(`a connection to ${host}`);
    if (host && !path && lookup) {
      const checked: LookupFunction = (name, options, done) => lookup(name, options, (error, address, family) => {
        const away = error ? undefined : [address].flat().map((one) => (typeof one === "string" ? one : one.address)).find((one) => !isHere(one));
        if (away) done(refusal(`a connection to ${away} (${name})`), "");
        else done(error, address, family);
      });
      list[0] = { ...target, lookup: checked };
    }
    return Reflect.apply(real, socket, args);
  });
  // For code that imports the functions by name.
  syncBuiltinESMExports();

  return {
    check() {
      const found = refused.splice(0);
      if (found.length > 0) throw new Error(`This test, or something that one before it left running, uses the network: ${found.join("; ")}. ${HOW}`);
    },
    restore() {
      for (const putBack of undo) putBack();
      syncBuiltinESMExports();
    },
  };
}
