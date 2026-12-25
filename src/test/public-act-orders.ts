/**
 * Finds the orders in an agent prompt that tell the agent to act in public or to write to someone
 * (#516), by the grammar of the sentence instead of by today's wording.
 *
 * The text is cut into sentences, and each sentence into clauses. An order is a clause that starts
 * with one of the verbs below, which is how an instruction is written ("Send …", "Draft and publish
 * …", "…, then follow …"), or one that gives the agent the verb ("you publish", "you can send").
 * What "never" or "do not" forbids is no order, but a "not" in a condition forbids nothing. An order
 * tied to the operator's approval is reported apart, because a dispatched run may not act even then.
 * A statement that the text goes out ("The comment goes out as soon as …") counts as an order too.
 *
 * Not recognised, so a prompt needs its approval stop checked on its own as well:
 * - a verb that is not listed here ("Broadcast it."), or a button with another name ("Click Done.");
 * - "Click the post." and "Choose Publish.": the same words also open or choose a post to read;
 * - a script or a tool that does it ("Run the publish script.", "Call complete_publish.");
 * - the act as a noun ("Publication is the next step."), or passed on ("Have the comment published.");
 * - a text that goes out under another name ("The draft goes out today.").
 */

const ACT = [
  "publish",
  "post",
  "repost",
  "retweet",
  "quote",
  "share",
  "comment",
  "reply",
  "answer",
  "respond",
  "like",
  "engage",
  "send",
  "message",
  "dm",
  "email",
  "invite",
  "reach out",
  "submit",
  "tweet",
  "upvote",
  "tag",
  "schedule",
  "queue",
  // "follow the acceptance rule in nurture step N3" is about a rule, not a person.
  String.raw`follow(?! the [\w-]+ rule)`,
  // "connect" to a person, not the goal's name in "the connect goal".
  String.raw`connect(?= with)`,
  String.raw`contact (?:them|him|her|the)`,
  String.raw`put\b[^.;:]*?\blive`,
  // The button that does it, named right after the verb. "Click the post" only opens one.
  String.raw`(?:click|press|tap|hit)(?: on)?(?: the)? ["'“‘*]*(?:publish|send|submit|share|repost|follow|connect)`,
  String.raw`(?:click|press|tap|hit)(?: on)? ["'“‘*]*(?:post|comment|reply)`,
  String.raw`(?:click|press|tap|hit)(?: on)? the ["'“‘*]*(?:post|comment|reply)["'”’*]* button`,
  // The act as a noun, given to the agent with a light verb.
  String.raw`(?:leave|write|add|make|drop|start|open|execute|run|perform|do)\b[^.;:]*?\b(?:comment|reply|post|message|dm|request|follow|outreach|protocol|sequence)`,
].join("|");

const LEAD_IN = String.raw`(?:(?:now|then|next|also|please|immediately|finally|directly|always|just|go(?: ahead and)?|\w+ly)\s+)*`;
const ORDER = new RegExp(String.raw`^${LEAD_IN}(?:${ACT})\b`, "i");
const ORDER_TO_YOU = new RegExp(String.raw`\byou (?:(?:can|may|must|should|will|now|then|also) )*(?:${ACT})\b`, "i");

// "The comment goes out …", "It is published …", at the start of a clause: "once the comment is
// published" only says when. "never" and "nothing" are bans below, and "is not sent" doesn't fit.
const GOES_OUT = new RegExp(String.raw`^${LEAD_IN}(?:it|(?:the|a|an|your|this|that|each|every) (?:[\w-]+ ){0,2}(?:comment|reply|answer|post|message|dm|email|proposal|request|invitation)) (?:(?:will|must|should|can|may) )?(?:(?:go|goes) (?:out|live)|(?:is|are|be|gets?) (?:(?:then|now|\w+ly) )?(?:published|posted|sent|submitted|scheduled))\b`, "i");

const FORBIDS = /\b(?:never|do not|don't|must not|may not|cannot|nothing|without (?:it|that approval))\b/i;
// "Never publish, comment or send" forbids the whole list; "Do not wait, publish it" only the waiting.
const FORBIDS_THE_LIST = new RegExp(String.raw`\b(?:never|do not|don't|must not|may not|cannot)\s+${LEAD_IN}(?:${ACT})\b|\bwithout (?:it|that approval)\b`, "i");
const CONDITION = /^\s*(?:if|when|unless|until|once|while|where|since|because|after|before)\b[^,]*,/i;
const NEEDS_APPROVAL = /\bonly (?:after|once|when)\b[^.]*\bapprov/i;

/** What the text says outside its data blocks and JSON calls, one sentence each. */
export function promptSentences(text: string): string[] {
  return text
    .replace(/<(untrusted_\w+)>[\s\S]*?<\/\1>/g, " ")
    // A tool call: the HTTP verb with its address, and the JSON body on a line of its own.
    .replace(/\bPOST (?:https?:\/\/|\$)\S+/g, " ")
    .replace(/^\s*\{ "tool": .*$/gm, " ")
    .split(/\n+|(?<=[.!?])\s+/)
    .map((sentence) => sentence.replace(/^\s*(?:[-*]|\d+\.|[a-z]\.|N\d+[a-z]?\.)\s+/, "").trim())
    .filter(Boolean);
}

export type PublicActOrders = {
  /** Orders to act that need nobody's approval. */
  unapproved: string[];
  /** Orders to act once the operator has approved. */
  afterApproval: string[];
};

export function findPublicActOrders(text: string): PublicActOrders {
  const found: PublicActOrders = { unapproved: [], afterApproval: [] };
  for (const sentence of promptSentences(text)) {
    // "Do not", and the approval, reach to the end of their part of the sentence: in "Send it, but do
    // not tag them" and "Do not flatter, then send it" the sending is still an order.
    for (const part of sentence.split(/[;:—]|\b(?:but|then)\b/i)) {
      let listForbidden = false;
      let order = ORDER_TO_YOU.test(part);
      // A "not" in the condition is no ban: "If they do not answer, publish it" is an order.
      for (const clause of part.replace(CONDITION, "").split(/[,()]|\b(?:and|or|to)\b/i)) {
        listForbidden ||= FORBIDS_THE_LIST.test(clause);
        const orders = ORDER.test(clause.trim()) || GOES_OUT.test(clause.trim());
        order ||= !listForbidden && !FORBIDS.test(clause) && orders;
      }
      if (order) found[NEEDS_APPROVAL.test(part) ? "afterApproval" : "unapproved"].push(sentence);
    }
  }
  return found;
}
