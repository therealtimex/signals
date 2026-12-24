import { sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contactChannels, contactEmployments, contactIdentities, contacts, contentItems, interactions, orgs } from "@/lib/db/schema";

export function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, chance: (p: number) => next() < p, pick: <T>(all: readonly T[]) => all[Math.floor(next() * all.length)]!, below: (n: number) => Math.floor(next() * n) };
}

type Row<T extends { $inferInsert: unknown }> = T["$inferInsert"];
export type People = {
  contacts: Row<typeof contacts>[]; identities: Row<typeof contactIdentities>[]; channels: Row<typeof contactChannels>[];
  orgs: Row<typeof orgs>[]; employments: Row<typeof contactEmployments>[]; items: Row<typeof contentItems>[]; interactions: Row<typeof interactions>[];
};
export const nobody = (): People => ({ contacts: [], identities: [], channels: [], orgs: [], employments: [], items: [], interactions: [] });

/** Families of names that fit each other in part, with something that speaks against one person. */
const DOUBTFUL = [
  ["Mrs. Hill", "Mr. Hill", "Mrs. Alice Hill", "Dr. Alice Hill", "Bob Hill", "Bob Hill Jr.", "Hill, Bob, Sr.", "Alice & Bob Hill", "Alice Hill", "Alice Hill-King", "Maria Garcia", "Maria Lopez", "Maria Garcia Lopez", "Hill", "B. Hill", "Unknown", "home1@example.com"],
  ["Alice Hill", "Alice Beth Hill", "Alice B. Hill", "Hill, Alice", "Hill, Alice Beth", "Alice, Bob Hill", "Alice Hill, Bob", "Alice", "A. Hill", "Prof. Alice Hill", "Alice Hill, PhD", "Hill", "Unknown"],
  ["Mary-Ann Lee", "Mary Ann Lee", "MaryAnn Lee", "Mary Lee", "Lee, Mary Ann", "Ann Lee", "Lee", "Mary & Ann Lee", "Unknown"],
  ["Nguyễn Văn Đức", "Đức Nguyễn", "Đức Văn Nguyễn", "Nguyễn Đức", "Đ. Nguyễn", "Nguyễn Đức, Nguyễn Lan", "Nguyễn Lan", "Nguyễn Đức Trần Lan", "Nguyễn Anh Thu", "Anh Nguyễn", "Anh Thu Nguyễn", "Nguyen Van Duc", "Unknown"],
  ["Kim Min Jun", "Min Jun Kim", "Min Kim", "Kim Min", "김민준", "민준 김", "王伟", "伟 王", "王小伟", "Wang Wei", "Unknown"],
  ["Bob Hill", "Bob Hill Jr.", "Bob Hill Jnr", "Bob Hill II", "Bob Hill 2nd", "Bob Hill V", "João Silva", "João Silva Filho", "Anna e Marco Rossi", "Anna Rossi", "Marco Rossi", "Unknown"],
];

/** The same people with such names, some with aliases, and some with a part of the name that a merge filled in. */
export function doubtful(n: number, seed: number): People {
  const r = random(seed ^ 0x5eed);
  const all = crowded(n, seed);
  const family = r.pick(DOUBTFUL);
  const names = family.filter(() => r.chance(0.7)).concat(family[0]!);
  for (const contact of all.contacts) {
    contact.name = r.pick(names);
    const [first, ...rest] = r.pick(names).split(" ");
    Object.assign(contact, { firstName: r.chance(0.35) ? first : null, lastName: r.chance(0.3) ? rest.join(" ") : null });
    if (r.chance(0.3)) contact.aliases = JSON.stringify(Array.from({ length: 1 + r.below(2) }, () => r.pick(names)));
  }
  const byId = new Map(all.contacts.map((contact) => [contact.id, contact]));
  for (const { id, lastName, metadata } of all.contacts) {
    const target = byId.get(JSON.parse(metadata ?? "{}").mergedIntoContactId);
    if (!target?.metadata || !lastName || r.chance(0.4)) continue;
    target.lastName = lastName;
    target.metadata = JSON.stringify({ ...JSON.parse(target.metadata), filledByMerge: { lastName: { value: lastName, from: id } } });
  }
  return all;
}

/** Few names, addresses, handles and employers for many contacts, so that everything collides. */
export function crowded(n: number, seed: number): People {
  const r = random(seed);
  const all = nobody();
  const size = 2 + r.below(12);
  const names = ["Alice Hill", "Alice Mary Hill", "Hill, Alice", "A. Hill", "Bob Hill", "Hill", "Alice", "Unknown", "Nguyễn Văn Anh", "Nguyễn Anh", "Trần Văn Anh", "Anh Nguyen Van", "Jim Fan", "Jim Linxi Fan", "Dr. Jim Fan", "Ana María de la Cruz Soto", "Ana Maria de la Cruz", "Ana de la Cruz Soto Lopez", "Maria de la Cruz Soto", "李伟", "home1@example.com", "", "LinkedIn Member"];
  const orgNames = ["Acme", "Acme Inc", "Acme Corp", "Beta", "Beta LLC", "Gamma", "李", "Delta Co"];
  orgNames.slice(0, 2 + r.below(7)).forEach((name, i) => all.orgs.push({ id: `o${i}`, name, source: "bench" }));
  for (let i = 0; i < 4; i++) all.items.push({ id: `i${i}`, contentType: "post", origin: "received", body: "post" } as Row<typeof contentItems>);
  const [pEmail, pHandle, pOrg, pThread] = [r.next(), r.next() * 0.5, r.next(), r.next() * 0.7];
  const pool = 1 + r.below(names.length);
  const ids = Array.from({ length: n }, (_, i) => `c${r.below(1e9).toString(36)}_${i}`);
  ids.forEach((cid, i) => {
    const name = names[r.below(pool)]!;
    const [first, ...rest] = name.split(" ");
    const mergedInto = i > 0 && r.chance(0.08) ? ids[r.below(i)] : null;
    all.contacts.push({
      id: cid, name, firstName: r.chance(0.5) ? first : null, lastName: r.chance(0.5) ? rest.join(" ") : null, enrichmentScore: r.below(3) * 10,
      createdAt: 1000 + r.below(size * 3), isSelf: i === 0 && r.chance(0.3),
      metadata: r.chance(0.02) ? null : JSON.stringify({ ...(mergedInto ? { archived: 1, mergedIntoContactId: mergedInto } : {}), ...(r.chance(0.02) ? { platformActor: 1 } : {}) }),
    });
    for (let k = r.below(3); k > 0; k--) if (r.chance(pHandle * 2)) all.identities.push({ id: `n${all.identities.length}`, contactId: cid, platform: r.pick(["x", "linkedin"]), platformUserId: `u${all.identities.length}`, platformHandle: r.chance(0.2) ? null : `${r.pick(["@", "", " "])}H${r.below(size * 4)}` } as Row<typeof contactIdentities>);
    for (const e of new Set([r.below(size * 2), r.below(size * 2)])) if (r.chance(pEmail)) all.channels.push({ id: `h${all.channels.length}`, contactId: cid, channelType: r.chance(0.9) ? "email" : "phone", value: `m${e}`, valueNormalized: e === 0 ? "info@example.com" : `m${e}@example.com`, source: "bench" });
    for (let k = r.below(3); k > 0; k--) if (r.chance(pOrg)) all.employments.push({ id: `e${all.employments.length}`, contactId: cid, orgId: `o${r.below(all.orgs.length)}`, isCurrent: r.chance(0.85), source: "bench" });
    for (let k = r.below(4); k > 0; k--) if (r.chance(pThread)) all.interactions.push({ id: `a${all.interactions.length}`, contactId: cid, interactionType: "comment", occurredAt: 1, source: "bench", contentItemId: `i${r.below(4)}` } as Row<typeof interactions>);
  });
  return all;
}

/** The same people, and many of them several times: with all they have, or without a part of it. */
export function repeated(n: number, seed: number): People {
  const r = random(seed ^ 0xc0b1);
  const all = (r.chance(0.5) ? crowded : doubtful)(Math.ceil(n / 4), seed);
  for (const contact of [...all.contacts]) {
    const owned = <T extends { contactId?: string | null }>(rows: T[]) => rows.filter(({ contactId }) => contactId === contact.id);
    const mine = { identities: owned(all.identities), channels: owned(all.channels), employments: owned(all.employments), interactions: owned(all.interactions) };
    const keep = r.pick([1, 0.9, 0.6]);
    for (let k = r.below(8); k > 0; k--) {
      const id = `r${all.contacts.length}_${r.below(1e6).toString(36)}`;
      all.contacts.push({ ...contact, id, createdAt: 1000 + r.below(40), isSelf: false, enrichmentScore: r.below(3) * 10 });
      if (r.chance(keep)) all.identities.push(...mine.identities.map((one, i) => ({ ...one, id: `${id}n${i}`, contactId: id, platformUserId: `${id}u${i}` })));
      if (r.chance(keep)) all.channels.push(...mine.channels.map((one, i) => ({ ...one, id: `${id}h${i}`, contactId: id })));
      if (r.chance(keep)) all.employments.push(...mine.employments.map((one, i) => ({ ...one, id: `${id}e${i}`, contactId: id })));
      if (r.chance(keep)) all.interactions.push(...mine.interactions.map((one, i) => ({ ...one, id: `${id}a${i}`, contactId: id })));
    }
  }
  return all;
}

export function store(all: People): void {
  const rows = [[contacts, all.contacts], [orgs, all.orgs], [contentItems, all.items], [contactIdentities, all.identities], [contactChannels, all.channels], [contactEmployments, all.employments], [interactions, all.interactions]] as const;
  db.run(sql`PRAGMA foreign_keys = OFF`);
  for (const [table] of rows) db.delete(table).run();
  db.transaction((tx) => {
    for (const [table, values] of rows) for (let i = 0; i < values.length; i += 200) tx.insert(table).values(values.slice(i, i + 200) as never).run();
  });
}
