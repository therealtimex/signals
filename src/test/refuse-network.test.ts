import dns, { lookup } from "node:dns";
import { lookup as lookupPromise, resolveMx, Resolver } from "node:dns/promises";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { connect, Socket, type AddressInfo, type LookupFunction } from "node:net";
import { connect as connectTls } from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { refuseNetwork } from "./refuse-network";

// Replaces the guard of the set-up, so that what is refused here doesn't fail these tests.
const { check, restore } = refuseNetwork();
afterAll(restore);

/** A lookup of the caller's own, which never asks a name server. */
const answers = (...addresses: string[]): LookupFunction => (_name, options, done) =>
  options.all ? done(null, addresses.map((address) => ({ address, family: 4 }))) : done(null, addresses[0]!, 4);
const never = () => { throw new Error("the lookup went through"); };

describe("the guard against the network", () => {
  beforeEach(() => { try { check(); } catch { /* from the test before */ } });

  it.each<[string, () => unknown]>([
    ["dns.lookup of mail.example", () => lookup("mail.example", never)],
    ["dns.lookup of mail.example", () => promisify(lookup)("mail.example")],
    ["dns.promises.lookup of mail.example", () => lookupPromise("mail.example", { all: true })],
    ["dns.resolve4 of mail.example", () => dns.resolve4("mail.example", never)],
    ["dns.reverse of 127.0.0.1", () => dns.reverse("127.0.0.1", never)],
    ["dns.lookupService of 127.0.0.1", () => dns.lookupService("127.0.0.1", 25, never)],
    ["dns.resolveTxt of mail.example", () => new dns.Resolver().resolveTxt("mail.example", never)],
    ["dns.promises.resolveMx of mail.example", () => resolveMx("mail.example")],
    ["dns.promises.resolveMx of localhost", () => resolveMx("localhost")],
    ["dns.promises.resolveMx of mail.example", () => new Resolver().resolveMx("mail.example")],
    ["dns.lookup of mail.example", () => connect(25, "mail.example")],
    ["dns.lookup of mail.example", () => get("http://mail.example/")],
    ["a connection to 192.0.2.1", () => connect(25, "192.0.2.1")],
    ["a connection to 192.0.2.1", () => new Socket().connect(25, "192.0.2.1")],
    ["a connection to 2001:db8::1", () => connect({ port: 25, host: "2001:db8::1" })],
    ["a connection to 192.0.2.1", () => connectTls({ port: 443, host: "192.0.2.1" })],
    ...[["192.0.2.1"], ["127.0.0.1", "192.0.2.1"]].map((addresses): [string, () => unknown] => ["a connection to 192.0.2.1 (mail.example)", async () => {
      const [error] = await once(connect({ port: 25, host: "mail.example", lookup: answers(...addresses) }), "error");
      throw error;
    }]),
  ])("refuses %s, and says what to do", async (what, call) => {
    await expect((async () => call())()).rejects.toThrow(`uses the network: ${what}. A unit test gets a fixed answer`);
    expect(check).toThrow(what);
    expect(check).not.toThrow();
  });

  it("notices a request whose error the code swallows", async () => {
    await fetch("https://mail.example/").catch(() => undefined);
    await fetch("https://192.0.2.1/").catch(() => undefined);
    expect(check).toThrow("dns.lookup of mail.example; a connection to 192.0.2.1.");
  });

  it("lets through what stays on this computer", async () => {
    expect((await lookupPromise("localhost")).address).toMatch(/^(127\.0\.0\.1|::1)$/);
    expect(await lookupPromise("192.0.2.1")).toEqual({ address: "192.0.2.1", family: 4 });
    const server = createServer((_request, response) => response.end("here")).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    for (const host of ["127.0.0.1", "localhost"]) {
      expect(await (await fetch(`http://${host}:${port}/`)).text()).toBe("here");
    }
    const [response] = await once(get({ host: "mail.example", port, lookup: answers("127.0.0.1") }), "response");
    expect(response.resume().statusCode).toBe(200);
    server.closeAllConnections();
    server.close();
    expect(check).not.toThrow();
  });
});

it("puts Node's own functions back, also when a guard before it never did", () => {
  const isGuarded = (call: object) => Symbol.for("signals.test.real-network-call") in call;
  const second = refuseNetwork();
  expect([dns.lookup, resolveMx, Socket.prototype.connect].map(isGuarded)).toEqual([true, true, true]);
  second.restore();
  expect([dns.lookup, resolveMx, Socket.prototype.connect].map(isGuarded)).toEqual([false, false, false]);
});
