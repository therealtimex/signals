import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractLinkedInProfileDomObservation } from "@/lib/workflows/snowball-identity-evidence";

function renderLinkedInProfile(url: string, markup: string): Window {
  const browserWindow = new Window({ url });
  browserWindow.document.body.innerHTML = markup;
  vi.stubGlobal("window", browserWindow);
  vi.stubGlobal("document", browserWindow.document);
  return browserWindow;
}

describe("LinkedIn Snowball profile DOM extraction", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("extracts the current obfuscated top-card DOM by canonical profile URL", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <div>
            <a href="https://www.linkedin.com/in/sidebar-person/"
               componentkey="ProfileVerificationTriggerRef-sidebar-person">
              <h2>Sidebar Person</h2>
            </a>
          </div>
          <div class="obfuscated-card-shell">
            <div class="obfuscated-top-card">
              <div>
                <div>
                  <a href="https://www.linkedin.com/in/jane-doe/"
                     componentkey="ProfileVerificationTriggerRef-jane-doe">
                    <div><h2>Jane Doe</h2></div>
                  </a>
                  <p>· 2nd</p>
                </div>
              </div>
              <p>Founder &amp; CEO at Acme, Inc.</p>
              <p>Acme, Inc. · Example University</p>
              <div>San Francisco Bay Area · Contact info</div>
            </div>
          </div>
          <section>
            <a href="https://www.linkedin.com/in/jane-doe/"><strong>Jane Doe</strong></a>
            reposted this
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toEqual({
      visibleName: "Jane Doe",
      headline: "Founder & CEO at Acme, Inc.",
      topCardText:
        "Jane Doe · 2nd Founder & CEO at Acme, Inc. Acme, Inc. · Example University San Francisco Bay Area · Contact info",
      affiliationLine: "Acme, Inc. · Example University",
      experiencePreview: null,
      unavailable: false,
      avatarUrl: null,
      sessionViewerAvatarUrl: null,
    });

    browserWindow.close();
  });

  it("retains the legacy LinkedIn top-card selectors as a fallback", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <h1 class="text-heading-xlarge">Jane Doe</h1>
            <div class="text-body-medium break-words">Founder at Acme</div>
            <p>Jane Doe Founder at Acme London</p>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toEqual({
      visibleName: "Jane Doe",
      headline: "Founder at Acme",
      topCardText: "Jane Doe Founder at Acme Jane Doe Founder at Acme London",
      affiliationLine: "",
      experiencePreview: null,
      unavailable: false,
      avatarUrl: null,
      sessionViewerAvatarUrl: null,
    });

    browserWindow.close();
  });

  it("binds the top-card photo and ignores the authenticated nav Me thumbnail", () => {
    const viewerThumb =
      "https://media.licdn.com/dms/image/v2/C5103AQHThgCA9BePxw/profile-displayphoto-shrink_100_100/0/1";
    const contactPhoto =
      "https://media.licdn.com/dms/image/v2/D4E03AQOtherAsset99/profile-displayphoto-shrink_400_400/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <nav class="global-nav">
          <div class="global-nav__me">
            <img src="${viewerThumb}" alt="viewer">
          </div>
        </nav>
        <main>
          <div class="obfuscated-top-card">
            <a href="https://www.linkedin.com/in/jane-doe/"
               componentkey="ProfileVerificationTriggerRef-jane-doe">
              <div><h2>Jane Doe</h2></div>
            </a>
            <p>Founder &amp; CEO at Acme, Inc.</p>
            <p>Acme, Inc. · Example University</p>
            <img class="pv-top-card-profile-picture__image"
                 src="${contactPhoto}"
                 srcset="https://media.licdn.com/dms/image/v2/D4E03AQOtherAsset99/profile-displayphoto-shrink_100_100/0/1 1x, ${contactPhoto} 2x"
                 alt="Jane Doe">
          </div>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      avatarUrl: contactPhoto,
      sessionViewerAvatarUrl: viewerThumb,
    });

    browserWindow.close();
  });

  it("does not take an unrelated main-content profile photo when no top-card container is proven", () => {
    const unrelatedPhoto =
      "https://media.licdn.com/dms/image/v2/D4E03AQPeopleAlso99/profile-displayphoto-shrink_400_400/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <h1 class="text-heading-xlarge">Jane Doe</h1>
            <div class="text-body-medium break-words">Founder at Acme</div>
            <p>Jane Doe Founder at Acme London</p>
          </section>
          <section>
            <h2>People also viewed</h2>
            <img src="${unrelatedPhoto}" alt="Other Person">
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Founder at Acme",
      avatarUrl: null,
    });

    browserWindow.close();
  });

  it("binds an SDUI top-card photo under topcard-logo-image-referencekey", () => {
    const viewerThumb =
      "https://media.licdn.com/dms/image/v2/C5103AQHThgCA9BePxw/profile-displayphoto-shrink_100_100/0/1";
    const contactPhoto =
      "https://media.licdn.com/dms/image/v2/D5603AQGqTD9aT-xIdA/profile-displayphoto-shrink_800_800/0/1";
    const facepileScale =
      "https://media.licdn.com/dms/image/v2/D5603AQHRxdPA1E3azQ/profile-displayphoto-scale_100_100/0/1";
    const facepileShrink =
      "https://media.licdn.com/dms/image/v2/C5603AQGCA0jXW9wIGQ/profile-displayphoto-shrink_100_100/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <nav class="global-nav">
          <img src="${viewerThumb}" alt="viewer">
        </nav>
        <main>
          <section>
            <div>
              <div>
                <a componentkey="topcard-logo-image-referencekey" href="https://www.linkedin.com/in/jane-doe/">
                  <div componentkey="topcard-logo-image-referencekey">
                    <figure>
                      <img src="${contactPhoto}" width="152" height="152" alt="Jane Doe">
                    </figure>
                  </div>
                </a>
              </div>
              <div>
                <a href="https://www.linkedin.com/in/jane-doe/"
                   componentkey="ProfileVerificationTriggerRef-jane-doe">
                  <div><h2>Jane Doe</h2></div>
                </a>
                <p>Founder &amp; CEO at Acme, Inc.</p>
                <p>Acme, Inc. · Example University</p>
              </div>
              <div>
                <a>
                  <ul>
                    <li><img src="${facepileScale}" width="24" height="24" alt="Mutual"></li>
                    <li><img src="${facepileShrink}" width="24" height="24" alt="Other"></li>
                  </ul>
                </a>
              </div>
            </div>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Founder & CEO at Acme, Inc.",
      avatarUrl: contactPhoto,
      sessionViewerAvatarUrl: viewerThumb,
    });

    browserWindow.close();
  });

  it("does not treat the truncated componentkey=topcard value as a photo root", () => {
    const contactPhoto =
      "https://media.licdn.com/dms/image/v2/D5603AQGqTD9aT-xIdA/profile-displayphoto-shrink_800_800/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a componentkey="topcard" href="https://www.linkedin.com/in/jane-doe/">
              <img src="${contactPhoto}" alt="Jane Doe">
            </a>
            <div>
              <a href="https://www.linkedin.com/in/jane-doe/"
                 componentkey="ProfileVerificationTriggerRef-jane-doe">
                <h2>Jane Doe</h2>
              </a>
              <p>Founder &amp; CEO at Acme, Inc.</p>
              <p>Acme, Inc. · Example University</p>
            </div>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      avatarUrl: null,
    });

    browserWindow.close();
  });

  it("does not scan the outer SDUI Topcard card that holds facepile chips", () => {
    const facepileScale =
      "https://media.licdn.com/dms/image/v2/D5603AQHRxdPA1E3azQ/profile-displayphoto-scale_100_100/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <div componentkey="com.linkedin.sdui.profile.card.refACoAACQJHDsTopcard">
            <div>
              <a href="https://www.linkedin.com/in/jane-doe/"
                 componentkey="ProfileVerificationTriggerRef-jane-doe">
                <h2>Jane Doe</h2>
              </a>
              <p>Founder &amp; CEO at Acme, Inc.</p>
              <p>Acme, Inc. · Example University</p>
            </div>
            <ul>
              <li><img src="${facepileScale}" width="24" height="24" alt="Mutual"></li>
            </ul>
          </div>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      avatarUrl: null,
    });

    browserWindow.close();
  });

  it("does not bind an unassociated cousin photo when the SDUI card has no componentkey=topcard", () => {
    const cousinPhoto =
      "https://media.licdn.com/dms/image/v2/D5603AQAlexHeathTop/profile-displayphoto-shrink_400_400/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <nav><img src="https://media.licdn.com/dms/image/v2/C5103AQHThgCA9BePxw/profile-displayphoto-shrink_100_100/0/1" alt="viewer"></nav>
        <main>
          <section>
            <div class="obf-photo">
              <img src="${cousinPhoto}" alt="Jane Doe">
            </div>
            <div>
              <a href="https://www.linkedin.com/in/jane-doe/"
                 componentkey="ProfileVerificationTriggerRef-jane-doe">
                <h2>Jane Doe</h2>
              </a>
              <p>Founder &amp; CEO at Acme, Inc.</p>
              <p>Acme, Inc. · Example University</p>
            </div>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      avatarUrl: null,
    });

    browserWindow.close();
  });

  it("does not bind a sibling photo enclosed by a different /in/ profile", () => {
    const otherPhoto =
      "https://media.licdn.com/dms/image/v2/D4E03AQOtherPerson99/profile-displayphoto-shrink_400_400/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a href="https://www.linkedin.com/in/other-person/">
              <img src="${otherPhoto}" alt="Other Person">
            </a>
            <div>
              <a href="https://www.linkedin.com/in/jane-doe/"
                 componentkey="ProfileVerificationTriggerRef-jane-doe">
                <h2>Jane Doe</h2>
              </a>
              <p>Founder &amp; CEO at Acme, Inc.</p>
              <p>Acme, Inc. · Example University</p>
            </div>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      avatarUrl: null,
    });

    browserWindow.close();
  });

  it("skips a different profile's topcard-logo-image-referencekey and binds the current profile's keyed photo", () => {
    const otherPhoto =
      "https://media.licdn.com/dms/image/v2/D4E03AQOtherPerson99/profile-displayphoto-shrink_400_400/0/1";
    const janePhoto =
      "https://media.licdn.com/dms/image/v2/D5603AQGqTD9aT-xIdA/profile-displayphoto-shrink_800_800/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a componentkey="topcard-logo-image-referencekey" href="https://www.linkedin.com/in/other-person/">
              <img src="${otherPhoto}" alt="Other Person">
            </a>
            <div>
              <a href="https://www.linkedin.com/in/jane-doe/"
                 componentkey="ProfileVerificationTriggerRef-jane-doe">
                <h2>Jane Doe</h2>
              </a>
              <p>Founder &amp; CEO at Acme, Inc.</p>
              <p>Acme, Inc. · Example University</p>
            </div>
            <a componentkey="topcard-logo-image-referencekey" href="https://www.linkedin.com/in/jane-doe/">
              <img src="${janePhoto}" alt="Jane Doe">
            </a>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      avatarUrl: janePhoto,
    });

    browserWindow.close();
  });

  it("does not bind a mutual-connections facepile when the profile has no top-card photo", () => {
    const facepileScale =
      "https://media.licdn.com/dms/image/v2/D5603AQHRxdPA1E3azQ/profile-displayphoto-scale_100_100/0/1";
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <div>
              <div>
                <a href="https://www.linkedin.com/in/jane-doe/"
                   componentkey="ProfileVerificationTriggerRef-jane-doe">
                  <h2>Jane Doe</h2>
                </a>
                <p>Founder &amp; CEO at Acme, Inc.</p>
                <p>Acme, Inc. · Example University</p>
              </div>
              <div>
                <ul>
                  <li><img src="${facepileScale}" width="24" height="24" alt="Mutual"></li>
                </ul>
              </div>
            </div>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      avatarUrl: null,
    });

    browserWindow.close();
  });

  it("reads the name when the heading wraps the current /in/ link", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <h1>
              <a href="https://www.linkedin.com/in/jane-doe/">
                <span aria-hidden="true">Jane Doe</span>
              </a>
            </h1>
            <p>Founder &amp; CEO at Acme, Inc.</p>
            <p>Acme, Inc. · Example University</p>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Founder & CEO at Acme, Inc.",
      unavailable: false,
    });

    browserWindow.close();
  });

  it("reads a span name from the verification trigger when no heading is present", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/surendranath-eruvuru/",
      `
        <main>
          <div>
            <a href="https://www.linkedin.com/in/surendranath-eruvuru/"
               componentkey="ProfileVerificationTriggerRef-surendranath">
              <span>Surendranath Eruvuru</span>
            </a>
            <p>Director at Micron Technology</p>
            <p>Micron Technology</p>
          </div>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Surendranath Eruvuru",
      headline: "Director at Micron Technology",
    });

    browserWindow.close();
  });

  it("reads a role=heading name associated with the current profile", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <div data-view-name="profile-card">
            <a href="/in/jane-doe/">
              <div role="heading" aria-level="1">Jane Doe</div>
            </a>
            <p>Founder at Acme</p>
            <p>Acme</p>
          </div>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Founder at Acme",
    });

    browserWindow.close();
  });

  it("719 action before name", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `<main><section><a role="button" href="/in/jane-doe/">Book an appointment</a><a href="/in/jane-doe/"><h2>Jane Doe</h2></a><p>Engineer</p><p>Acme</p></section></main>`,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Engineer",
    });

    browserWindow.close();
  });

  it("does not treat Contact info or activity chrome as the profile name", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a href="https://www.linkedin.com/in/jane-doe/overlay/contact-info/">Contact info</a>
            <a href="https://www.linkedin.com/in/jane-doe/">Jane Doe reposted this</a>
            <h2>Activity</h2>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "",
      unavailable: false,
    });

    browserWindow.close();
  });

  it.each([
    {
      label: "Get advice from me",
      href: "https://www.linkedin.com/in/jane-doe/",
    },
    {
      label: "Show all",
      href: "https://www.linkedin.com/in/jane-doe/details/experience/",
    },
    {
      label: "Citi + 12 more",
      href: "https://www.linkedin.com/in/jane-doe/details/experience/",
    },
  ])("does not treat LinkedIn UI text as the profile name: $label", ({ label, href }) => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section data-view-name="profile-card">
            <a href="${href}"><span>${label}</span></a>
            <h1 class="text-heading-xlarge">Jane Doe</h1>
            <div class="text-body-medium break-words">Managing Director, Citi Ventures</div>
            <p>Citi Ventures · Stanford University</p>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Managing Director, Citi Ventures",
    });

    browserWindow.close();
  });

  it("does not read a leaf name from activity chrome", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a href="https://www.linkedin.com/in/jane-doe/">
              <strong>Jane Doe</strong> reposted this
            </a>
            <h2>Activity</h2>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "",
      unavailable: false,
    });

    browserWindow.close();
  });

  it("reads the leaf profile name when CTA copy shares the current-profile link", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a href="https://www.linkedin.com/in/jane-doe/">
              <span>Get advice from me</span>
              <span>Jane Doe</span>
            </a>
            <p>Founder &amp; CEO at Acme, Inc.</p>
            <p>Acme, Inc. · Example University</p>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Founder & CEO at Acme, Inc.",
    });

    browserWindow.close();
  });

  it.each(["He/Him", "She/Her", "They/Them", "they/them/theirs"])(
    "does not treat pronouns as the headline: %s",
    (pronouns) => {
      const browserWindow = renderLinkedInProfile(
        "https://www.linkedin.com/in/jane-doe/",
        `
          <main>
            <section>
              <a href="https://www.linkedin.com/in/jane-doe/"
                 componentkey="ProfileVerificationTriggerRef-jane-doe">
                <h2>Jane Doe</h2>
              </a>
              <p>${pronouns}</p>
              <p>Founder &amp; CEO at Acme, Inc.</p>
              <p>Acme, Inc. · Example University</p>
            </section>
          </main>
        `,
      );

      expect(extractLinkedInProfileDomObservation()).toMatchObject({
        visibleName: "Jane Doe",
        headline: "Founder & CEO at Acme, Inc.",
        affiliationLine: "Acme, Inc. · Example University",
      });

      browserWindow.close();
    },
  );

  it("719 profile name heading outranks a plain current-profile link", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `<main><section><a href="/in/jane-doe/">Open profile</a><h1>Jane Doe</h1><div class="text-body-medium break-words">Engineer</div><p>Acme</p></section></main>`,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Engineer",
    });

    browserWindow.close();
  });

  it("719 pronoun variant She/They does not become the headline", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `<main><section><a href="/in/jane-doe/"><h2>Jane Doe</h2></a><p>She/They</p><p>Engineer</p><p>Acme</p></section></main>`,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Engineer",
      affiliationLine: "Acme",
    });

    browserWindow.close();
  });

  it("719 r2 extracts the Matt-like SDUI top card when the verification anchor opens a dialog", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/mattshumer/",
      `
        <main>
          <section componentkey="com.linkedin.sdui.profile.card.refACoAACQJHDsTopcard">
            <div>
              <div>
                <a href="https://www.linkedin.com/in/mattshumer/"
                   componentkey="ProfileVerificationTriggerRef-mattshumer"
                   aria-haspopup="dialog">
                  <div><h2>Matt Shumer</h2></div>
                </a>
                <p>· 1st</p>
                <p>· 2nd</p>
                <p>GP at Shumer Capital, Previously CEO and Co-Founder of OthersideAI</p>
                <p>HyperWrite (OthersideAI) + 1 more</p>
                <p>New York, United States</p>
              </div>
              <div>
                <a href="https://www.linkedin.com/in/mattshumer/">
                  <span>Michael A. and 1 more of your connections</span>
                </a>
                <a href="https://www.linkedin.com/in/mattshumer/">
                  <span>View all paths</span>
                </a>
              </div>
            </div>
          </section>
          <section>
            <h2>Activity</h2>
            <a href="https://www.linkedin.com/in/mattshumer/"><strong>Matt Shumer</strong></a>
          </section>
          <section id="experience">
            <h2>Experience</h2>
            <ul>
              <li class="pvs-list__paged-list-item">
                <div data-view-name="profile-component-entity">
                  GP · Shumer Capital
                  Full-time · 2024 – Present
                </div>
              </li>
            </ul>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Matt Shumer",
      headline: "GP at Shumer Capital, Previously CEO and Co-Founder of OthersideAI",
      affiliationLine: "HyperWrite (OthersideAI) + 1 more",
      experiencePreview: {
        roleTitle: "GP",
        roleCompany: "Shumer Capital",
        snippet: expect.stringContaining("Shumer Capital"),
      },
    });

    browserWindow.close();
  });

  it("719 r2 extracts the Chris-like SDUI top card instead of the activity-author anchor", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/drxcliu/",
      `
        <main>
          <section>
            <div>
              <a href="https://www.linkedin.com/in/drxcliu/"
                 componentkey="ProfileVerificationTriggerRef-drxcliu"
                 aria-haspopup="dialog">
                <div><h2>Chris (Xiaochen) Liu</h2></div>
              </a>
              <p>· 1st</p>
              <p>· 2nd</p>
              <p>Co-founder of DeepReach AI (YC S26); Ex-Meta</p>
              <p>DeepReach AI · University of Southern California</p>
              <p>San Francisco Bay Area</p>
            </div>
          </section>
          <section>
            <h2>Activity</h2>
            <a href="https://www.linkedin.com/in/drxcliu/"><strong>Chris Liu</strong></a>
            <a href="https://www.linkedin.com/in/drxcliu/"><div>Chris Liu • 2nd</div></a>
          </section>
        </main>
      `,
    );

    const extracted = extractLinkedInProfileDomObservation();
    expect(extracted).toMatchObject({
      visibleName: "Chris (Xiaochen) Liu",
      headline: "Co-founder of DeepReach AI (YC S26); Ex-Meta",
      affiliationLine: "DeepReach AI · University of Southern California",
    });
    expect(extracted.topCardText).toContain("DeepReach AI");

    browserWindow.close();
  });

  it.each(["View all paths", "View all"])(
    "719 r2 does not treat the generic control as a profile name: %s",
    (label) => {
      const browserWindow = renderLinkedInProfile(
        "https://www.linkedin.com/in/mattshumer/",
        `
          <main>
            <section>
              <a href="https://www.linkedin.com/in/mattshumer/"><span>${label}</span></a>
            </section>
          </main>
        `,
      );

      expect(extractLinkedInProfileDomObservation()).toMatchObject({
        visibleName: "",
        headline: "",
      });

      browserWindow.close();
    },
  );

  it("719 r2 reads the name from the verification dialog anchor when action-control anchors come first", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/mattshumer/",
      `
        <main>
          <section>
            <a role="button" href="https://www.linkedin.com/in/mattshumer/"><h2>Action Person</h2></a>
            <a aria-haspopup="menu" href="https://www.linkedin.com/in/mattshumer/"><h2>Popup Person</h2></a>
            <a href="https://www.linkedin.com/in/mattshumer/"><button><h2>Nested Button Person</h2></button></a>
          </section>
          <section>
            <div>
              <a href="https://www.linkedin.com/in/mattshumer/"
                 componentkey="ProfileVerificationTriggerRef-mattshumer"
                 aria-haspopup="dialog">
                <div><h2>Matt Shumer</h2></div>
              </a>
              <p>GP at Shumer Capital, Previously CEO and Co-Founder of OthersideAI</p>
              <p>HyperWrite (OthersideAI) + 1 more</p>
            </div>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Matt Shumer",
      headline: "GP at Shumer Capital, Previously CEO and Co-Founder of OthersideAI",
    });

    browserWindow.close();
  });

  it("719 r3 weak trigger evidence does not override a real profile heading", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <h1>Jane Doe</h1>
            <p>Founder at Acme</p>
            <p>Acme, Inc. · Example University</p>
          </section>
          <section>
            <a href="https://www.linkedin.com/in/jane-doe/"
               componentkey="ProfileVerificationTriggerRef-jane-doe">
              <span>View all</span> <span>Trigger Label</span>
            </a>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Jane Doe",
      headline: "Founder at Acme",
      affiliationLine: "Acme, Inc. · Example University",
    });

    browserWindow.close();
  });

  const weakInlineTriggerAnchor = `
    <a href="https://www.linkedin.com/in/jane-doe/"
       componentkey="ProfileVerificationTriggerRef-jane-doe">
      <span>View all</span> <span>Trigger Label</span>
    </a>
  `;
  const ordinaryDirectHeadingAnchor = `
    <a href="https://www.linkedin.com/in/jane-doe/"><h2>Ordinary Heading</h2></a>
  `;

  it.each([
    ["trigger first", [weakInlineTriggerAnchor, ordinaryDirectHeadingAnchor]],
    ["ordinary first", [ordinaryDirectHeadingAnchor, weakInlineTriggerAnchor]],
  ])("719 r3 weak trigger evidence does not beat an ordinary direct-heading anchor: %s", (_order, fragments) => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `<main><section>${fragments.join("")}</section></main>`,
    );

    expect(extractLinkedInProfileDomObservation().visibleName).toBe("Ordinary Heading");

    browserWindow.close();
  });

  const headingLevelTriggerMarkup = (kind: "direct" | "enclosing"): string =>
    kind === "direct"
      ? `
        <a href="https://www.linkedin.com/in/jane-doe/"
           componentkey="ProfileVerificationTriggerRef-jane-doe">
          <h2>Canonical Person</h2>
        </a>
      `
      : `
        <h2><a href="https://www.linkedin.com/in/jane-doe/"
           componentkey="ProfileVerificationTriggerRef-jane-doe">Canonical Person</a></h2>
      `;
  const ordinaryHeadingAnchor = `
    <section>
      <a href="https://www.linkedin.com/in/jane-doe/"><h2>Ordinary Heading</h2></a>
    </section>
  `;

  for (const kind of ["direct", "enclosing"] as const) {
    for (const triggerFirst of [true, false]) {
      it(`719 r3 ${kind} heading-level trigger wins when ${triggerFirst ? "trigger" : "ordinary anchor"} is first`, () => {
        const triggerTopCard = `
          <section>
            <div>
              ${headingLevelTriggerMarkup(kind)}
              <p>Canonical Headline</p>
              <p>Canonical Affiliation</p>
            </div>
          </section>
        `;
        const fragments = triggerFirst ? [triggerTopCard, ordinaryHeadingAnchor] : [ordinaryHeadingAnchor, triggerTopCard];
        const browserWindow = renderLinkedInProfile(
          "https://www.linkedin.com/in/jane-doe/",
          `<main>${fragments.join("")}</main>`,
        );

        expect(extractLinkedInProfileDomObservation()).toMatchObject({
          visibleName: "Canonical Person",
          headline: "Canonical Headline",
          affiliationLine: "Canonical Affiliation",
        });

        browserWindow.close();
      });
    }
  }

  const weakWholeTriggerAnchor = `
    <a href="https://www.linkedin.com/in/jane-doe/"
       componentkey="ProfileVerificationTriggerRef-jane-doe">Trigger Label</a>
  `;
  const weakWholeOrdinaryAnchor = `
    <a href="https://www.linkedin.com/in/jane-doe/">Ordinary Label</a>
  `;

  it.each([
    ["trigger first", [weakWholeTriggerAnchor, weakWholeOrdinaryAnchor]],
    ["ordinary first", [weakWholeOrdinaryAnchor, weakWholeTriggerAnchor]],
  ])("719 r3 equal weak evidence prefers the trigger: %s", (_order, fragments) => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `<main><section>${fragments.join("")}</section></main>`,
    );

    expect(extractLinkedInProfileDomObservation().visibleName).toBe("Trigger Label");

    browserWindow.close();
  });

  it("719 r3 accepts a verification trigger with role=button when ordinary action controls come first", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a role="button" href="https://www.linkedin.com/in/jane-doe/"><h2>Ordinary Role Action</h2></a>
            <a aria-haspopup="menu" href="https://www.linkedin.com/in/jane-doe/"><h2>Ordinary Popup Action</h2></a>
            <a href="https://www.linkedin.com/in/jane-doe/"><button><h2>Ordinary Nested Action</h2></button></a>
          </section>
          <section>
            <div>
              <a role="button"
                 href="https://www.linkedin.com/in/jane-doe/"
                 componentkey="ProfileVerificationTriggerRef-jane-doe">
                <h2>Canonical Person</h2>
              </a>
              <p>Canonical Headline</p>
              <p>Canonical Affiliation</p>
            </div>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Canonical Person",
      headline: "Canonical Headline",
      affiliationLine: "Canonical Affiliation",
    });

    browserWindow.close();
  });

  it("719 r3 accepts a verification trigger with a nested button when ordinary action controls come first", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a role="button" href="https://www.linkedin.com/in/jane-doe/"><h2>Ordinary Role Action</h2></a>
            <a aria-haspopup="menu" href="https://www.linkedin.com/in/jane-doe/"><h2>Ordinary Popup Action</h2></a>
            <a href="https://www.linkedin.com/in/jane-doe/"><button><h2>Ordinary Nested Action</h2></button></a>
          </section>
          <section>
            <div>
              <a href="https://www.linkedin.com/in/jane-doe/"
                 componentkey="ProfileVerificationTriggerRef-jane-doe">
                <button><h2>Canonical Person</h2></button>
              </a>
              <p>Canonical Headline</p>
              <p>Canonical Affiliation</p>
            </div>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      visibleName: "Canonical Person",
      headline: "Canonical Headline",
      affiliationLine: "Canonical Affiliation",
    });

    browserWindow.close();
  });

  // No verification trigger and no other name source here: a trigger would win the
  // tie-break and hide whether the ordinary anchor was rejected.
  const renderOnlyNameAnchor = (anchor: string): Window =>
    renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `<main><section>${anchor}</section></main>`,
    );

  it("719 r4 reads the name from a plain profile link when it is the only name source", () => {
    const browserWindow = renderOnlyNameAnchor(
      `<a href="https://www.linkedin.com/in/jane-doe/"><h2>Jane Doe</h2></a>`,
    );

    expect(extractLinkedInProfileDomObservation().visibleName).toBe("Jane Doe");

    browserWindow.close();
  });

  it.each([
    [
      "role=button",
      `<a role="button" href="https://www.linkedin.com/in/jane-doe/"><h2>Jane Doe</h2></a>`,
    ],
    [
      "aria-haspopup=menu",
      `<a aria-haspopup="menu" href="https://www.linkedin.com/in/jane-doe/"><h2>Jane Doe</h2></a>`,
    ],
    [
      "nested button",
      `<a href="https://www.linkedin.com/in/jane-doe/"><button><h2>Jane Doe</h2></button></a>`,
    ],
  ])("719 r4 rejects an ordinary action-control link as the only name source: %s", (_form, anchor) => {
    const browserWindow = renderOnlyNameAnchor(anchor);

    expect(extractLinkedInProfileDomObservation().visibleName).toBe("");

    browserWindow.close();
  });

  it("extracts the first visible Experience entry when the section is on the loaded profile", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section>
            <a href="https://www.linkedin.com/in/jane-doe/"
               componentkey="ProfileVerificationTriggerRef-jane-doe">
              <h2>Jane Doe</h2>
            </a>
            <p>Independent consultant</p>
            <p>Remote</p>
          </section>
          <section id="experience">
            <h2>Experience</h2>
            <ul>
              <li class="pvs-list__paged-list-item">
                <div data-view-name="profile-component-entity">
                  Senior Engineer · Vybe
                  Full-time · 2022 – Present
                </div>
              </li>
              <li class="pvs-list__paged-list-item">
                <div data-view-name="profile-component-entity">
                  Intern · OtherCo
                </div>
              </li>
            </ul>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      headline: "Independent consultant",
      affiliationLine: "Remote",
      experiencePreview: {
        roleTitle: "Senior Engineer",
        roleCompany: "Vybe",
        snippet: expect.stringContaining("Vybe"),
      },
    });

    browserWindow.close();
  });

  it("parses stacked Experience title and company lines without inline separators", () => {
    const browserWindow = renderLinkedInProfile(
      "https://www.linkedin.com/in/jane-doe/",
      `
        <main>
          <section id="experience">
            <h2>Experience</h2>
            <ul>
              <li class="pvs-list__paged-list-item">
                <div data-view-name="profile-component-entity">
                  Senior Engineer
                  Vybe
                  Full-time · Jan 2022 – Present · San Francisco
                </div>
              </li>
            </ul>
          </section>
        </main>
      `,
    );

    expect(extractLinkedInProfileDomObservation()).toMatchObject({
      experiencePreview: {
        roleTitle: "Senior Engineer",
        roleCompany: "Vybe",
        snippet: expect.stringContaining("San Francisco"),
      },
    });

    browserWindow.close();
  });
});
