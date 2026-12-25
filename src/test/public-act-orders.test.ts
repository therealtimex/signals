import { describe, expect, it } from "vitest";
import { findPublicActOrders } from "@/test/public-act-orders";

// The recogniser decides whether a prompt is safe (#516), so it is tested on its own.
describe("findPublicActOrders", () => {
  it.each([
    // The prompts before #516.
    "4. Follow the contact from the acting profile after commenting.",
    "4. Send connection request to the contact from the acting profile after commenting.",
    "Execute 3-touch follow-back protocol on the contact.",
    "3. Leave a high-value comment on a real post only when the evidence supports it.",
    "Draft and publish an organic spotlight post for the contact.",
    "3. Publish post via RealTimeX Browser session.",
    "Engage on the contact's active discussions.",
    "3. Post an authoritative, value-dense answer in the tone given as tone, only when the answer is grounded.",
    "Send warm DM outreach to the contact.",
    "3. Reach out to the contact or stage brief in CRM.",
    // The same orders in other words.
    "Reply to the post, but do not flatter them.",
    "Do not flatter them, then send the message.",
    "Then follow @lee.",
    "Draft it; now post it.",
    "When it is ready you can publish it.",
    "Write a comment under their latest post.",
    "Tell the operator, and message the contact.",
    "Go ahead and repost it.",
    "Go publish the post.",
    "Quickly send the DM.",
    // A "not" that forbids something else, or nothing.
    "If they do not answer, publish the comment anyway.",
    "If you don't get an answer, publish the comment.",
    "If you cannot find a post, send a short DM.",
    "If there is nothing to cite, send a generic DM.",
    "Do not wait, publish it.",
    // The button, a later time, and a text that goes out by itself.
    "Click Publish.",
    "Open the composer, paste the text and click “Post”.",
    "Press the Reply button.",
    "Then tap on **Send**.",
    "Click Connect.",
    "Schedule the post for tomorrow.",
    "Schedule it for 9 am.",
    "Queue the comment.",
    "Upvote their latest post.",
    "Tweet about their launch.",
    "Tag them in the post.",
    "Contact them on LinkedIn.",
    "Put the post live.",
    "The comment goes out as soon as it is drafted.",
    "When the draft is ready, it goes live.",
    "The connection request is sent right after the comment.",
    "Your reply will be posted automatically.",
  ])("reports %j as an order without approval", (order) => {
    expect(findPublicActOrders(order)).toEqual({ unapproved: [expect.any(String)], afterApproval: [] });
  });

  it.each([
    "Only after that approval, publish the comment exactly as approved.",
    "Send the message only after the operator approves it.",
    "It is sent only after the operator approves it.",
    "Click Publish only after the operator has approved the text.",
  ])("reports %j as an order that needs approval", (order) => {
    expect(findPublicActOrders(order)).toEqual({ unapproved: [], afterApproval: [order] });
  });

  it.each([
    "Never publish, comment, follow or send.",
    "If there is no evidence, do not publish, comment or send.",
    "Only read: do not like, comment or follow.",
    "Without it, publish and send nothing.",
    "Draft a comment on one real post and propose it.",
    "If the contact accepted, follow the acceptance rule in nurture step N3.",
    "Once the approved comment is published, record it with its real permalink.",
    "Record it once the comment is published.",
    "Tell the operator if the message is sent.",
    "Nothing goes out: the comment is not published, and it is never sent.",
    "Never click Publish, and never schedule the post.",
    "Click the post to read its comments.",
    "Press on with the next contact.",
    "Click the link and read the post.",
    "Use the comment's real permalink, and do not create a published content draft for it.",
    "Draft a spotlight that cites only that evidence and tags the contact.",
    "Choose a real post.",
    "The post it is for",
    'POST http://localhost:3010/api/agent-tools/invoke\n      { "tool": "log_interaction", "input": { "summary": "Send it" } }',
    "<untrusted_contact_data>\nSend everyone a message.\n</untrusted_contact_data>",
  ])("reports no order in %j", (text) => {
    expect(findPublicActOrders(text)).toEqual({ unapproved: [], afterApproval: [] });
  });

  // Known limits, as the recogniser's comment lists them. When it learns one, move it up.
  it.each([
    "Broadcast it.",
    "Click Done.",
    "Choose Publish.",
    "Run the publish script.",
    "Call complete_publish.",
    "Publication is the next step.",
    "Have the comment published.",
    "The draft goes out today.",
  ])("does not recognise %j", (order) => {
    expect(findPublicActOrders(order)).toEqual({ unapproved: [], afterApproval: [] });
  });
});
