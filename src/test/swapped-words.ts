import { describe, expect, it } from "vitest";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { contactChannels, contactIdentities, contacts } from "@/lib/db/schema";
import { eventLoopTurn } from "@/test/event-loop-turn";
import type { Incoming } from "@/test/shared-address";

type Way = {
  bring: (...people: Incoming[]) => Promise<unknown>;
  reset: () => void;
  /** Whether the way sends a full name as it is shown, and a first and last name. */
  sends: { shown: boolean; parts: boolean };
  /** To keep it fast, several ways with the same code can share the rows: this one takes one of `of`. */
  share?: { place: number; of: number };
};

type Person = { family: string; given: string[] };
type Written = { label: string; name: string; given: string; family: string };

/** People at one address: the first one, and everybody else with the same words in another order. */
const GROUPS: Person[][] = [
  ["Nguyễn", ["Hà Anh", "Anh Hà"]] as const,
  ["Trần", ["Minh Khôi", "Khôi Minh"]] as const,
  ["Hill", ["Bob Robert", "Robert Bob"]] as const,
  ["Kim", ["Min Jun", "Jun Min"]] as const,
  ["王", ["伟明", "明伟"]] as const,
  ["김", ["민준", "준민"]] as const,
  ["Hill", ["Mary Ann Beth", "Mary Beth Ann", "Ann Mary Beth", "Ann Beth Mary", "Beth Mary Ann", "Beth Ann Mary"]] as const,
].map(([family, givens]) => givens.map((given) => ({ family, given: [given] })));

/** Every way to write one person: the family name behind, in front or before a comma, with and without a first and last name. */
function formsOf({ family, given: [given] }: Person): Written[] {
  const isJoined = /\p{Script=Han}|\p{Script=Hangul}/u.test(family);
  return [`${given} ${family}`, `${family}${isJoined ? "" : " "}${given}`, `${family}, ${given}`].flatMap((name) => [
    { label: name, name, given: "", family: "" },
    { label: `${name} [${given}|${family}]`, name, given: given!, family },
  ]);
}

const written = (name: string, given = "", family = ""): Written => ({ label: given ? `${name} [${given}|${family}]` : name, name, given, family });
/** Names that are two people, or one, for other reasons than those of the groups. "By its parts": only when the longer first name comes separately. "Two by their parts": only when both have them. Google makes the short parts by itself: "Seo Yeon Choi" becomes Seo and Choi. */
const OTHER_PAIRS: { isSame: boolean | "by its parts" | "two by their parts"; pair: [Written, Written] }[] = [
  // Only Vietnamese names are written turned round altogether.
  { isSame: false, pair: [written("Choi Yeon Seo"), written("Seo Yeon Choi", "Seo", "Choi")] },
  { isSame: false, pair: [written("Choi Yeon Seo"), written("Seo Yeon Choi", "Seo Yeon", "Choi")] },
  { isSame: false, pair: [written("Zhang Ming Xiao"), written("Xiao Ming Zhang", "Xiao", "Zhang")] },
  { isSame: false, pair: [written("Hill Bob Robert"), written("Robert Bob Hill", "Robert", "Hill")] },
  { isSame: false, pair: [written("Moss Carla Diana"), written("Diana Carla Moss", "Diana", "Moss")] },
  // Văn is a middle name, and Vân a first name.
  { isSame: false, pair: [written("Thanh Vân Phạm"), written("Pham Van Thanh", "Pham", "Thanh")] },
  { isSame: false, pair: [written("Thanh Vân Phạm"), written("Pham Van Thanh", "Pham Van", "Thanh")] },
  { isSame: false, pair: [written("Thanh Vân Phạm", "Thanh Vân", "Phạm"), written("Phạm Văn Thanh", "Văn Thanh", "Phạm")] },
  { isSame: false, pair: [written("Thanh Vân Phạm", "Vân", "Phạm"), written("Pham Van Thanh")] },
  { isSame: true, pair: [written("Phạm Văn Thanh"), written("Thanh Văn Phạm", "Thanh", "Phạm")] },
  { isSame: true, pair: [written("Phạm Văn Thanh"), written("Thanh Van Pham", "Thanh Van", "Pham")] },
  // Google splits a name at its last space and shows the last word first.
  { isSame: true, pair: [written("Trần Quang Minh"), written("Minh Trần Quang", "Minh", "Trần Quang")] },
  { isSame: true, pair: [written("Trần Quang Minh"), written("Minh Trần Quang")] },
  { isSame: true, pair: [written("Trần Quang Minh", "Quang Minh", "Trần"), written("Minh Trần Quang", "Minh", "Trần Quang")] },
  { isSame: "by its parts", pair: [written("Quang Minh Trần", "Quang Minh", "Trần"), written("Minh Trần Quang")] },
  { isSame: false, pair: [written("Trần Minh Quang", "Minh Quang", "Trần"), written("Minh Trần Quang", "Minh", "Trần Quang")] },
  { isSame: true, pair: [written("Nguyễn Văn Đức"), written("Đức Nguyễn Văn", "Đức", "Nguyễn Văn")] },
  { isSame: true, pair: [written("Lê Ngọc Bảo Trâm"), written("Trâm Lê Ngọc Bảo", "Trâm", "Lê Ngọc Bảo")] },
  // Many of these words are family names too, but Nguyễn or Trần is hardly ever a middle name.
  ...[["Nguyễn", "Ngọc", "Mai"], ["Trần", "Thị", "Hà"], ["Lê", "Hoàng", "Nam"], ["Phạm", "Kim", "Sơn"], ["Nguyễn", "Đình", "Thái"], ["Trần", "Hồng", "Châu"], ["Lê", "Huy", "Hoàng"], ["Nguyễn", "Đăng", "Lâm"]].flatMap(([family, middle, given]) => {
    const [typed, google] = [`${family} ${middle} ${given}`, `${given} ${family} ${middle}`];
    return [
      [written(typed), written(google, given, `${family} ${middle}`)],
      [written(typed), written(google)],
      [written(typed, `${middle} ${given}`, family), written(google, given, `${family} ${middle}`)],
    ].map((pair) => ({ isSame: true, pair: pair as [Written, Written] }));
  }),
  { isSame: true, pair: [written("Trần Chi Mai"), written("Mai Trần Chi")] },
  // Here the parts say that Mai or Hoàng is the family name of one and the first name of the other.
  { isSame: "two by their parts", pair: [written("Trần Chi Mai", "Chi Mai", "Trần"), written("Mai Trần Chi", "Trần Chi", "Mai")] },
  { isSame: "two by their parts", pair: [written("Lê Huy Hoàng", "Huy Hoàng", "Lê"), written("Hoàng Lê Huy", "Lê Huy", "Hoàng")] },
  // Hà is a family name too, so somebody else can be called like that.
  { isSame: false, pair: [written("Phạm Hà Quyên"), written("Quyên Phạm Hà")] },
  { isSame: false, pair: [written("Phạm Hà Quyên", "Hà Quyên", "Phạm"), written("Quyên Phạm Hà", "Quyên Phạm", "Hà")] },
  // Usual family names in front that are missing on the Vietnamese list.
  ...[["Choi", "Seo", "Yeon"], ["Zhang", "Xiao", "Ming"], ["Hà", "Tuấn", "Kiệt"], ["Hồ", "Bảo", "Trâm"]].flatMap(([family, first, second]) => [
    [family!, second!],
    [`${family} ${first}`, second!],
    [family!, `${first} ${second}`],
  ].map(([given, last]) => ({
    isSame: true,
    pair: [written(`${first} ${second} ${family}`, `${first} ${second}`, family), written(`${family} ${first} ${second}`, given, last)] as [Written, Written],
  }))),
];

/** The forms that a way can bring: a file with only a first and a last name has one. */
const broughtForms = (person: Person, { shown, parts }: Way["sends"]) =>
  formsOf(person).filter((form, at) => (parts || !form.given) && (shown || at === 1));

const store = ({ name, given, family }: Written, email: string) =>
  createContact({ name, ...(given ? { firstName: given, lastName: family } : {}), email, company: "Acme" }).id;

/** Every contact as one text, by its id, with its address and accounts. Read at once, because the tables have hundreds of them. */
function allStates(): Map<string, { email: string | null; state: string }> {
  const accounts = Map.groupBy(db.select().from(contactIdentities).all(), (one) => one.contactId);
  const channels = Map.groupBy(db.select().from(contactChannels).all(), (one) => one.contactId);
  return new Map(
    db.select().from(contacts).all().map(({ updatedAt: _updatedAt, ...one }) => {
      const values = channels.get(one.id)?.map(({ channelType, value }) => `${channelType} ${value}`).sort() ?? [];
      const ids = accounts.get(one.id)?.map(({ platformUserId }) => platformUserId).sort();
      const email = values.find((value) => value.startsWith("email "))?.slice("email ".length) ?? null;
      return [one.id, { email, state: JSON.stringify([one, values, ids]) }];
    }),
  );
}

type Row = { label: string; email: string; ids: string[]; brought: Incoming[]; expected: number; touched: (number | undefined)[] };

/** Each of these tests brings in hundreds of names: 48s of 60s were gone in a run on GitHub that passed. */
const TIME_LIMIT = 300_000;

/**
 * Two names with the same words are one person only when the family name moved from one end to the other (#766).
 * Every pair of forms has an address of its own, so that one import brings them all.
 */
export function describeSwappedWords(way: string, { bring, reset, sends, share = { place: 0, of: 1 } }: Way): void {
  let next = 0;
  const incoming = ({ name, given, family }: Written, email: string): Incoming => {
    next += 1;
    return { name, given, family, email, company: `Newco ${next}`, account: `account-${next}` };
  };

  async function check(rows: Row[], least = 50): Promise<void> {
    const before = allStates();
    const wrong: string[] = [];
    let first: Map<string | null, string> | undefined;
    for (let round = 1; round <= 2; round++) {
      await eventLoopTurn();
      await bring(...rows.flatMap((row) => row.brought));
      await eventLoopTurn();
      const states = allStates();
      const byEmail = Map.groupBy(states, ([, { email }]) => email);
      const now = new Map([...byEmail].map(([email, found]) => [email, found.map(([id]) => id).sort().join()]));
      for (const { label, email, ids, expected, touched } of rows) {
        const count = byEmail.get(email)?.length ?? 0;
        if (count !== expected) wrong.push(`${label}: ${count} contacts, not ${expected}`);
        if (first && first.get(email) !== now.get(email)) wrong.push(`${label}: others the second time`);
        ids.forEach((id, at) => {
          const isTouched = states.get(id)?.state !== before.get(id)!.state;
          if (isTouched !== touched.includes(at)) wrong.push(`${label}: contact ${at + 1} ${isTouched ? "changed" : "didn't change"}`);
        });
      }
      first = now;
    }
    expect(rows.length).toBeGreaterThan(least);
    expect(wrong).toEqual([]);
  }

  /** Every form of every group's first person, with every form that the way brings of everybody in the group. */
  const pairs = () =>
    GROUPS.flatMap(([one, ...others]) =>
      [one!, ...others].flatMap((other) =>
        formsOf(one!).flatMap((stored) =>
          broughtForms(other, sends).map((brought) => ({ one: one!, others, other, isSame: other === one, stored, brought })),
        ),
      ),
      // Moved on by one from round to round, so that every way gets every form.
    ).filter((_, n) => (n + Math.floor(n / share.of)) % share.of === share.place);
  const build = (make: (pair: ReturnType<typeof pairs>[number], email: string) => Omit<Row, "email">): Row[] => {
    reset();
    return db.transaction(() =>
      pairs().map((pair, n) => {
        const email = `home@family-${n}.example`;
        return { ...make(pair, email), email };
      }),
    );
  };

  describe(`${way}: names with the same words`, () => {
    it("next to one contact: only the family name can have moved", async () => {
      await check(
        build(({ stored, brought, isSame }, email) => ({
          label: `${stored.label} <- ${brought.label}`,
          ids: [store(stored, email)],
          brought: [incoming(brought, email)],
          expected: isSame ? 1 : 2,
          touched: isSame ? [0] : [],
        })),
      );
    }, TIME_LIMIT);

    it.each(["first", "last"])("next to two contacts, with the right one added %s: only that one changes", async (place) => {
      await check(
        build(({ others, other, isSame, stored, brought }, email) => {
          const second = formsOf(isSame ? others[0]! : other).at(-1)!;
          const isRightFirst = place === "first";
          const right = isSame ? stored : second;
          const wrong = isSame ? second : stored;
          return {
            label: `${stored.label} and ${second.label} <- ${brought.label}`,
            ids: (isRightFirst ? [right, wrong] : [wrong, right]).map((one) => store(one, email)),
            brought: [incoming(brought, email)],
            expected: 2,
            touched: [isRightFirst ? 0 : 1],
          };
        }),
      );
    }, TIME_LIMIT);

    it.each([false, true])("both come at once, turned round: %s", async (isTurned) => {
      await check(
        build(({ one, other, isSame, stored, brought }, email) => {
          const forms = broughtForms(one, sends);
          const mine = forms.find((form) => form.label === stored.label) ?? forms[0]!;
          const people = [incoming(mine, email), incoming(brought, email)];
          return {
            label: `${mine.label} and ${brought.label} (${other.given})`,
            ids: [],
            brought: isTurned ? people.reverse() : people,
            expected: isSame ? 1 : 2,
            touched: [],
          };
        }),
      );
    }, TIME_LIMIT);

    it("Seo Yeon Choi, Văn and Vân, and usual family names in front", async () => {
      reset();
      const rows = OTHER_PAIRS.flatMap(({ isSame, pair: [a, b] }) => [[a, b], [b, a]].map(([stored, brought]) => ({ isSame, stored: stored!, brought: brought! })));
      // A file with only a first and a last name shows them as they are.
      const possible = rows.filter(({ brought }) => sends.shown || `${brought.given} ${brought.family}` === brought.name);
      await check(
        possible.map(({ isSame, stored, brought }, n) => {
          const email = `other@family-${n}.example`;
          const one = sends.parts ? brought : written(brought.name);
          const hasParts = [stored, one].map(({ given }) => given !== "");
          const isOne = isSame === "by its parts" ? hasParts.includes(true) : isSame === "two by their parts" ? hasParts.includes(false) : isSame;
          return { label: `${stored.label} <- ${one.label}`, email, ids: [store(stored, email)], brought: [incoming(one, email)], expected: isOne ? 1 : 2, touched: isOne ? [0] : [] };
        }),
        15,
      );
    }, TIME_LIMIT);

    it("two words count in both orders, as they always did", async () => {
      reset();
      const forms = [{ family: "Lee", given: ["Kim"] }, { family: "Kim", given: ["Lee"] }];
      const rows = forms.flatMap((one) => forms.flatMap((other) => formsOf(one).flatMap((stored) => broughtForms(other, sends).map((brought) => ({ stored, brought })))));
      await check(
        [...rows, ...rows, ...rows].map(({ stored, brought }, n) => {
          const email = `kim@family-${n}.example`;
          return { label: `${stored.label} <- ${brought.label}`, email, ids: [store(stored, email)], brought: [incoming(brought, email)], expected: 1, touched: [0] };
        }),
      );
    }, TIME_LIMIT);
  });
}
