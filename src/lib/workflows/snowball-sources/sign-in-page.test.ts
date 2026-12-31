import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { DELETE } from "@/app/api/content/[id]/route";
import { db } from "@/lib/db/client";
import { contentItems } from "@/lib/db/schema";
import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { formatWorkflowError } from "@/lib/workflows/format-error";
import { readEventTraversalPolicy } from "@/lib/workflows/event-sources/policy";
import type { PublicSourceTransport } from "@/lib/workflows/snowball-sources/public-fetch";
import { upsertPublicSnowballSource } from "@/lib/workflows/snowball-sources/repository";
import { prepareNetworkSnowballSource, previewSnowballSource } from "@/lib/workflows/snowball-sources/service";
import { resetCoreTables } from "@/test/db";
import { EMPTY_X_PAGE, htmlResponse } from "@/test/x-post-pages";
import { redirectTransport } from "@/test/x-post-redirect";

const SENTENCE = "Signals reads sources without signing in, and this link led to a sign-in page.";
const page = (title: string, more = "") =>
  `<html><head><title>${title}</title>${more}</head><body><h1>Welcome</h1></body></html>`;

async function prepare(seedUrl: string, transport: PublicSourceTransport) {
  const run = createWorkflowRun({ workflowType: "search", status: "running", trigger: "template" });
  const result = await prepareNetworkSnowballSource({
    runId: run.id,
    ownerWorkspace: "signals",
    seedUrl,
    traversal: readEventTraversalPolicy({}),
    participantAccess: { enabled: false, browserSessionName: "" },
    transport,
  });
  return { result, stored: JSON.parse(getWorkflowRun(run.id)!.result!) };
}
const stored = () => db.select().from(contentItems).all();
/** Answers the asked address itself, without a redirect. */
const answer = (body: string): PublicSourceTransport => async (url) => htmlResponse(url, body);

describe("#921 a source that ends at a sign-in page", () => {
  beforeEach(() => resetCoreTables());

  it.each([
    ["https://www.linkedin.com/company/example", "https://www.linkedin.com/login"],
    ["https://www.linkedin.com/posts/example_launch-activity-921", "https://www.linkedin.com/uas/login?fromSignIn=true"],
    ["https://www.linkedin.com/in/ada-example", "https://www.linkedin.com/authwall?trk=x&sessionRedirect=y"],
    ["https://www.linkedin.com/in/ada-example", "https://vn.linkedin.com/authwall"],
    ["https://www.linkedin.com/in/ada-example", "https://www.linkedin.com/checkpoint/lg/login-submit"],
    ["https://www.linkedin.com/in/ada-example", "https://www.linkedin.com/signup/cold-join"],
    ["https://x.com/example", "https://x.com/i/flow/login?redirect_after_login=%2Fexample"],
    ["https://x.com/example", "https://twitter.com/login"],
    ["https://x.com/example", "https://x.com/i/flow/signup"],
    ["https://www.facebook.com/example", "https://www.facebook.com/login/?next=x"],
    ["https://www.facebook.com/example", "https://www.facebook.com/login.php?next=x"],
    ["https://www.facebook.com/example/posts/921", "https://m.facebook.com/checkpoint/"],
    ["https://short.example/921", "https://www.linkedin.com/login"],
    ["https://www.linkedin.com/company/recaptcha-example", "https://www.linkedin.com/authwall?returnTo=%2Fcompany%2Frecaptcha-example"],
    ["https://www.linkedin.com/in/ada-example", "https://www.linkedin.com/reg/join"],
    ["https://x.com/example", "https://x.com/account/access"],
    ["https://www.linkedin.com/company/example", "https://www.linkedin.com/start/join"],
    ["https://www.linkedin.com/company/example", "https://www.linkedin.com/learning-login/"],
    ["https://www.linkedin.com/company/example", "https://www.linkedin.com/sales/login"],
    ["https://www.facebook.com/example", "https://www.facebook.com/signup"],
    ["https://www.facebook.com/example", "https://www.facebook.com/reg/"],
    ["https://www.facebook.com/example", "https://www.facebook.com/r.php"],
    ["https://docs.example/plan", "https://accounts.google.com/v3/signin/identifier"],
  ])("isn't stored when %s leads to %s", async (seedUrl, to) => {
    const { result, stored: runResult } = await prepare(seedUrl, redirectTransport(to, 200, page("Any title")));

    expect(stored()).toEqual([]);
    expect(result).toMatchObject({ publicSource: null, contentItemIds: [], partial: true, errors: [SENTENCE] });
    // The run keeps the link that was given, and an agent may still work on it.
    expect(result!.resolvedSource.canonicalUrl).toBe(seedUrl.replace("://www.", "://"));
    expect(result).not.toHaveProperty("unreadable");
    expect(runResult.source).toMatchObject({ publicSource: null, errors: [SENTENCE] });
  });

  it("isn't stored when the given link is the sign-in page itself", async () => {
    await prepare("https://www.linkedin.com/login", answer(page("LinkedIn Login, Sign in | LinkedIn")));
    expect(stored()).toEqual([]);
  });

  it.each([
    ["https://www.linkedin.com/company/example", "Sign Up | LinkedIn"],
    ["https://www.linkedin.com/company/example", "LinkedIn: Log In or Sign Up"],
    ["https://www.linkedin.com/company/example", "Join LinkedIn"],
    ["https://x.com/example", "Log in to X / X"],
    ["https://www.facebook.com/example", "Log into Facebook"],
    ["https://www.facebook.com/example", "Facebook – log in or sign up"],
    ["https://vi-vn.facebook.com/example", "Đăng nhập Facebook"],
    ["https://web.facebook.com/example", "Log into Facebook"],
    ["https://mbasic.facebook.com/example", "Log into Facebook"],
    ["https://www.linkedin.com/company/example", "Đăng nhập hoặc đăng ký | LinkedIn".normalize("NFD")],
  ])("is recognised by its title where the address says nothing: %s, %s", async (seedUrl, title) => {
    const { result } = await prepare(seedUrl, answer(page(title)));
    expect(stored()).toEqual([]);
    expect(result).toMatchObject({ publicSource: null, errors: [SENTENCE] });
  });

  it.each([
    ["a company of just that name", "https://www.linkedin.com/company/login", "Login | LinkedIn", ""],
    ["a company whose name has the words apart", "https://www.linkedin.com/company/sign-in-example", "Sign In | LinkedIn", ""],
    ["an article with an author the reader doesn't find", "https://www.linkedin.com/pulse/how-sign-in-linkedin-ada-example", "Sign in to LinkedIn", '<meta name="author" content="Ada Example">'],
  ])("can't be told from %s, which isn't stored either", async (_name, seedUrl, title, more) => {
    await prepare(seedUrl, answer(page(title, more)));
    expect(stored()).toEqual([]);
  });

  it.each([
    ["an article about it on another site", "https://news.example/login", "Log in to LinkedIn", ""],
    ["a site with the word in its address", "https://news.example/why-recaptcha-fails", "Sign in", ""],
    ["a host that only ends alike", "https://notlinkedin.com/login", "Sign in | LinkedIn", ""],
    ["an address that is a platform's only in its path", "https://news.example/linkedin.com/login", "Sign in", ""],
    ["a post about it", "https://www.linkedin.com/posts/example_login-tips-activity-921", "Sign in to LinkedIn with a passkey | Ada Example", ""],
    ["an article of a person with just that title", "https://www.linkedin.com/pulse/sign-in-linkedin-ada-example", "Sign in to LinkedIn",
      '<script type="application/ld+json">{"@type":"Article","author":{"name":"Ada Example"}}</script>'],
    ["a company with such a name", "https://www.linkedin.com/company/loginworks", "Login Works | LinkedIn", ""],
    ["a person whose handle begins so", "https://x.com/loginworks", "Ada Example (@loginworks) / X", ""],
    ["such a title on another site", "https://example.com/921", "Log in to LinkedIn", ""],
    ["such a title on a host that only ends alike", "https://notlinkedin.com/921", "Sign in | LinkedIn", ""],
    ["a platform's address in the path of another one", "https://www.facebook.com/notes/x.com/signup", "Example", ""],
    ["a post about it without the word in its address", "https://www.linkedin.com/posts/example_activity-921", "Sign in to LinkedIn with a passkey", ""],
    ["an article of a person without the word in its address", "https://www.linkedin.com/pulse/921-ada-example", "Sign in to LinkedIn",
      '<script type="application/ld+json">{"@type":"Article","author":{"name":"Ada Example"}}</script>'],
    ["a person whose name begins so", "https://www.linkedin.com/in/ivan-loginov", "Ivan Loginov | LinkedIn", ""],
    ["a company called Join", "https://www.linkedin.com/company/join", "Join | LinkedIn", ""],
    ["a handle with a digit behind the word", "https://x.com/login2", "Login (@login2) / X", ""],
    ["a company that writes it in one word", "https://www.linkedin.com/company/921", "SignUp | LinkedIn", ""],
    ["a handle that is such a word", "https://x.com/example", "Login (@login_) / X", ""],
    ["a page with only such a name", "https://www.facebook.com/example", "Sign Up", ""],
    ["the documentation of a product", "https://developers.facebook.com/docs/example", "Facebook Login", ""],
    ["a page titled only after the platform that has a text", "https://www.facebook.com/example", "Facebook", ""],
    ["a page titled after another platform", "https://www.facebook.com/events/921", "Join X", ""],
    ["a company with another platform's name in its own", "https://www.linkedin.com/company/921", "Login X | LinkedIn", ""],
  ])("still stores %s", async (_name, seedUrl, title, more) => {
    const { result } = await prepare(seedUrl, answer(page(title, more)));
    expect(result).toMatchObject({ partial: false, errors: [] });
    expect(stored()).toEqual([expect.objectContaining({ title })]);
  });

  const empty = (title: string) => `<html><head><title>${title}</title></head><body><a href="/help">Help</a></body></html>`;

  it.each([
    ["https://x.com/example", EMPTY_X_PAGE],
    ["https://www.facebook.com/example", empty("Facebook")],
    ["https://www.linkedin.com/company/example", empty("LinkedIn")],
  ])("isn't stored either when the page has only the platform's name: %s", async (seedUrl, body) => {
    await prepare(seedUrl, answer(page("Example Works")));
    const before = stored();
    const { result } = await prepare(seedUrl, answer(body));
    const sentence = "Signals reads sources without signing in, and found only the name of the site at this link.";
    expect(result).toMatchObject({ publicSource: null, contentItemIds: [], partial: true, errors: [sentence] });
    expect(stored()).toEqual(before);
    expect(await previewSnowballSource({ seedUrl, transport: answer(body) })).toMatchObject({
      publicSource: null, errors: [`${sentence} Signals tries again at launch.`],
    });
    expect(formatWorkflowError(sentence)).toEqual({ title: sentence, category: "unknown" });
  });

  it.each([
    ["the name of another platform", "https://www.facebook.com/example", "X"],
    ["another title", "https://x.com/example", "Example"],
    ["such a title on another site", "https://news.example/921", "X"],
  ])("still stores a page without a text that has %s", async (_name, seedUrl, title) => {
    await prepare(seedUrl, answer(empty(title)));
    expect(stored()).toEqual([expect.objectContaining({ title })]);
  });

  it.each([
    ["linkedin.com/company/example", "Sign Up | LinkedIn"],
    ["linkedin.com/company/design-institute", "Sign Up | LinkedIn"],
    ["linkedin.com/in/ivan-loginov", "Sign Up | LinkedIn"],
    ["linkedin.com/in/dang-ky", "Đăng ký | LinkedIn"],
    ["linkedin.com/in/login-smith", "LinkedIn Login, Sign in | LinkedIn"],
    ["linkedin.com/posts/example_join-our-team-activity-921", "Join LinkedIn"],
    ["x.com/loginov", "Log in to X / X"],
    ["x.com/join_us", "Log in to X / X"],
  ])("keeps what was read well before for %s", async (address, title) => {
    const seedUrl = `https://${address}`;
    await prepare(seedUrl, answer(page("Example Works", '<meta name="description" content="We build rockets.">')));
    const before = stored();
    expect(before).toEqual([expect.objectContaining({ title: "Example Works" })]);

    await prepare(seedUrl, redirectTransport("https://www.linkedin.com/authwall", 200, page(title)));
    await prepare(seedUrl, answer(page(title)));
    expect(stored()).toEqual(before);
  });

  it("leaves a sign-in page stored earlier alone, until a person deletes it", async () => {
    const seedUrl = "https://www.linkedin.com/company/example";
    // What a run stored before: the page's address after the redirect, and its title.
    const id = upsertPublicSnowballSource({
      version: 1, provider: "linkedin", kind: "page", canonicalUrl: "https://linkedin.com/login", title: "LinkedIn Login",
      observedAt: 1_800_000_000, extractor: "public-html", scope: "public", facts: [], links: [],
    });
    const before = stored();
    const readAgain = () => prepare(seedUrl, redirectTransport("https://www.linkedin.com/login", 200, page("LinkedIn Login")));
    await readAgain();
    expect(stored()).toEqual(before);

    const response = await DELETE(new NextRequest(`http://localhost/api/content/${id}`, { method: "DELETE" }), {
      params: Promise.resolve({ id }),
    });
    expect(response.status).toBe(200);
    expect(stored()).toEqual([]);
    await readAgain();
    expect(stored()).toEqual([]);
  });

  it("is named in the preview too", async () => {
    const seedUrl = "https://www.linkedin.com/company/example";
    expect(await previewSnowballSource({
      seedUrl, transport: redirectTransport("https://www.linkedin.com/login", 200, page("Sign in")),
    })).toMatchObject({
      resolvedSource: { provider: "linkedin", kind: "organization" },
      publicSource: null,
      errors: [`${SENTENCE} Signals tries again at launch.`],
    });
  });

  it("has a sentence that the run page shows whole", () => {
    expect(formatWorkflowError(SENTENCE)).toEqual({ title: SENTENCE, category: "unknown" });
  });
});
