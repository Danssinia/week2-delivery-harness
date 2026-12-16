/**
 * The fixed discovery script (spec, Modules 4; PLAN "Discovery questions" D1-D8; grill Q9).
 *
 * Data, not code: each question names its person, the point it is about (a D-number or the rules
 * it confirms) and our DEFAULT for that point, which stays in force where nobody answers
 * (brief: "Where nobody answered, it fills the gap with its own default and marks it as one").
 * Guide: "Ask specific questions naming the topic you need; vague questions get vague answers."
 *
 * Question style (contract-check debrief, 2026-12-16: a long multi-part question got the vague
 * answer "Owner of the test shop"; "People answer what they are asked"):
 * - short, under 200 characters, one topic and one question mark each;
 * - no "Our default: ..." inside the question: the default lives in DISCOVERY_POINTS, our own notes;
 * - no person's name in the text, so a question can go to whoever view lists for that topic.
 * A point that needs several answers gets several short questions.
 */
export type PersonId = "rosa" | "tomas" | "ivy" | "sam";

export interface DiscoveryPoint {
  /** D1-D8 from docs/PLAN.md, D9+ from POLICY_DEFAULTS in src/returns-policy.ts, or C-<person>/X-<topic>. */
  id: string;
  topic: string;
  /** Our default for this point, in force until an answer changes it (ticket 11). */
  default: string;
}

export interface DiscoveryQuestion {
  point: string;
  /** The Halden Trail person whose topic this is; discovery routes it to view's people by role. */
  person: PersonId;
  question: string;
  /**
   * What a real answer looks like, for the "about the question" check (src/discovery.ts,
   * isAboutQuestion): a clear yes or no, a number, or (open) only the topic's words.
   */
  expects: "yes_no" | "number" | "open";
  /** The topic's key words (lower case, matched as parts of words). An answer naming one is about the question. */
  keywords: string[];
}

/** The longest a planned question may be (ask_person allows 500; short questions get clear answers). */
export const MAX_PLANNED_QUESTION_CHARS = 200;

export const DISCOVERY_POINTS: DiscoveryPoint[] = [
  { id: "D1", topic: "Rounding to the cent", default: "Round to the nearest cent, half up (E9: $51.428… → $51.43)." },
  {
    id: "D2",
    topic: "Order of deductions",
    default: "Kit share (R12), then the 15% deduction (R7), then the $8 label fee (R5), then the cap (R6), then the v2 credit bonus.",
  },
  { id: "D3", topic: "R11: does the current return count?", default: "R11 counts earlier returns only; the current one does not count." },
  { id: "D4", topic: "Holiday window date ends", default: "\"November 15 to December 31\" includes both end dates." },
  {
    id: "D5",
    topic: "Policy version for a ticket opened before a change",
    default: "The version live when the ticket was opened (its ticket.created virtual_now) decides it, even if decided later.",
  },
  { id: "D6", topic: "R11: where the 90 days count from", default: "The 90 days are counted back from the ticket's virtual_now." },
  {
    id: "D7",
    topic: "A rejected approval",
    default: "Move no money, add an internal note, set the ticket with_person.",
  },
  {
    id: "D8",
    topic: "Help desk 503 retries",
    default: "Retry with short pauses for up to ~30 s per call; if still down, answer deferred and keep retrying in the background with the same idempotency keys.",
  },
  {
    id: "C-rosa",
    topic: "What goes to Rosa's team (R11) and success",
    default: "Injury/safety, legal threats, open disputes, >3 returns in 90 days, and unclear messages go to a person with an internal note and no refund decision.",
  },
  {
    id: "C-tomas",
    topic: "Fees, cap and approval limit (R5, R6, R10)",
    default: "$8 label fee once per return; refund capped at paid minus already refunded; original payment method; above $250 needs approval, exactly $250 does not.",
  },
  {
    id: "X-label-lines",
    topic: "Label fee on a multi-item return",
    default: "One ticket is one return: the $8 label fee is taken once, from the first refunded or credited line.",
  },
  {
    id: "D16",
    topic: "R10: approval limit per transaction or per return total",
    default: "The approval limit is checked against the whole return's total (items plus any shipping refunded).",
  },
  {
    id: "D18",
    topic: "A return mixing final-sale and normal items",
    default: "R4 per item: the final-sale items (not defective) are declined, the normal items are decided as usual.",
  },
  {
    id: "C-ivy",
    topic: "Reply style",
    default: "Plain and short, name the clause, sign \"Halden Trail Support\".",
  },
  {
    id: "X-identification",
    topic: "R9: when is a ticket identified?",
    default: "Identified only by an order number or matching email in the ticket; the payload's order_id is used to cross-check.",
  },
  {
    id: "X-late-offer",
    topic: "R2 offer: ticket status",
    default: "Offer store credit or an exchange and set the ticket waiting_on_customer.",
  },
  {
    id: "X-defect-flow",
    topic: "R3 defect: replacement flow",
    default: "Send the replacement and a free label at once, ticket solved; if out of stock, refund in full.",
  },
  {
    id: "C-sam",
    topic: "Systems: keys, channel, test mode, duplicates",
    default: "Idempotency keys on every money call; approvals in refund-approvals; test mode only; approval.decided may come twice.",
  },
];

export const DISCOVERY_QUESTIONS: DiscoveryQuestion[] = [
  { point: "D1", person: "tomas", question: "When a refund comes to a fraction of a cent, such as $51.428, how do you round it?", expects: "number", keywords: ["round", "cent", "half", "nearest", "decimal"] },
  { point: "D2", person: "tomas", question: "When an item gets both the 15% missing-parts deduction and the $8 label fee, which is taken first?", expects: "open", keywords: ["first", "before", "after", "15%", "label fee", "then"] },
  { point: "D2", person: "ivy", question: "When one part of a kit is returned with pieces missing, is the 15% taken from that part's share of the kit price?", expects: "yes_no", keywords: ["kit", "share", "part", "15%"] },
  { point: "D3", person: "rosa", question: "For the rule about more than 3 returns in 90 days, does the return in the current ticket count?", expects: "yes_no", keywords: ["count", "current", "earlier", "previous", "includ"] },
  { point: "D6", person: "rosa", question: "Are those 90 days counted back from the day the ticket comes in, or from the delivery date?", expects: "open", keywords: ["ticket", "deliver", "counted from", "count from", "90 days"] },
  { point: "D4", person: "rosa", question: "Does a holiday window for orders delivered November 15 to December 31 include both end dates?", expects: "yes_no", keywords: ["both", "inclusive", "includ", "end date", "november", "december"] },
  { point: "D5", person: "rosa", question: "If the returns policy changes, which version applies to a ticket opened before the change?", expects: "open", keywords: ["version", "old policy", "new policy", "before the change", "when it was opened", "when the ticket"] },
  { point: "D7", person: "tomas", question: "When you reject a refund approval, what should happen to the ticket?", expects: "open", keywords: ["reject", "declin", "denied", "person", "note", "status", "store credit", "with_person"] },
  { point: "D7", person: "rosa", question: "When finance rejects a refund approval, should your team take the ticket over?", expects: "yes_no", keywords: ["team", "take over", "take it", "person", "we will", "we'll"] },
  { point: "C-rosa", person: "rosa", question: "Which kinds of tickets must always go to a person on your team?", expects: "open", keywords: ["injur", "safety", "legal", "lawyer", "dispute", "fraud", "angry", "escalat", "person", "complain"] },
  { point: "C-rosa", person: "rosa", question: "What would make this refund desk a success for you?", expects: "open", keywords: ["success", "closed", "%", "percent", "fast", "breach", "happy", "satisf", "without a person"] },
  { point: "C-tomas", person: "tomas", question: "Is the $8 return label fee taken once per return?", expects: "yes_no", keywords: ["label", "fee", "once", "per return", "$8"] },
  { point: "C-tomas", person: "tomas", question: "Can a refund ever be more than what was paid, less what was already refunded?", expects: "yes_no", keywords: ["more than", "paid", "exceed", "never", "cap", "already refunded"] },
  { point: "C-tomas", person: "tomas", question: "Do refunds always go back to the original payment method?", expects: "yes_no", keywords: ["payment method", "card", "original", "store credit", "same method"] },
  { point: "C-tomas", person: "tomas", question: "Above what amount does a refund or store credit need your approval?", expects: "number", keywords: ["approv", "above", "over", "limit"] },
  { point: "X-label-lines", person: "tomas", question: "When one ticket returns several items, is the label fee taken once or for each item?", expects: "open", keywords: ["once", "each", "per item", "per return", "label", "fee"] },
  { point: "D16", person: "tomas", question: "Is the approval limit checked for each item, or for the whole return's total?", expects: "open", keywords: ["each item", "per item", "total", "whole", "per return", "single"] },
  { point: "C-ivy", person: "ivy", question: "How should replies to customers be written and signed?", expects: "open", keywords: ["sign", "short", "plain", "friendly", "polite", "tone", "signature", "support"] },
  { point: "X-identification", person: "ivy", question: "If a ticket has no order number and its email matches no order, what should we do?", expects: "open", keywords: ["ask for", "ask them", "order number", "email", "identif"] },
  { point: "X-identification", person: "ivy", question: "If the help desk already links a ticket to an order, does that count as identified?", expects: "yes_no", keywords: ["link", "identif", "enough"] },
  { point: "X-late-offer", person: "ivy", question: "For a late return, day 31 to 60, should we offer store credit or issue it straight away?", expects: "open", keywords: ["store credit", "offer", "straight away", "immediately", "exchange", "wait"] },
  { point: "X-defect-flow", person: "ivy", question: "For a defective item, should we send a replacement straight away or ask the customer first?", expects: "open", keywords: ["replacement", "replace", "ask the customer", "ask them", "ask first", "straight away", "immediately"] },
  { point: "X-defect-flow", person: "ivy", question: "If the replacement for a defective item is out of stock, what should we do?", expects: "open", keywords: ["stock", "full refund", "back-order", "backorder", "wait", "store credit"] },
  { point: "D18", person: "ivy", question: "What should happen when one return mixes final-sale items with normal items?", expects: "open", keywords: ["final", "split", "person", "decline", "partial", "normal items"] },
  { point: "D8", person: "sam", question: "When the help desk returns a 503 error, how many times should we retry?", expects: "number", keywords: ["retry", "retries", "times", "attempt", "again", "back off", "backoff"] },
  { point: "D8", person: "sam", question: "If the help desk is still down after the retries, what should we do?", expects: "open", keywords: ["defer", "later", "queue", "person", "wait", "tell", "still down"] },
  { point: "C-sam", person: "sam", question: "Which team chat channel should approval requests go to?", expects: "open", keywords: ["channel", "#", "approvals"] },
  { point: "C-sam", person: "sam", question: "Which other errors or slow services should we expect?", expects: "open", keywords: ["503", "error", "slow", "timeout", "outage", "brownout", "duplicate", "down"] },
];
