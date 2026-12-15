/**
 * The fixed discovery script (spec, Modules 4; PLAN "Discovery questions" D1-D8; grill Q9).
 *
 * Data, not code: each question names its person, the point it is about (a D-number or the rules
 * it confirms) and our DEFAULT for that point, which stays in force where nobody answers
 * (brief: "Where nobody answered, it fills the gap with its own default and marks it as one").
 * Guide: "Ask specific questions naming the topic you need; vague questions get vague answers."
 * Each question is at most 500 characters ("question (up to 500 characters)").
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
  person: PersonId;
  question: string;
}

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
    default: "A return that mixes final-sale and normal items (not defective) goes to a person.",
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
  {
    point: "D1",
    person: "tomas",
    question:
      "Tomás, a question about rounding refunds to the cent. When an amount has a fraction of a cent, for example a kit part refunded at $120 × 60 ÷ 140 = $51.428…, how should we round it? Our default is to the nearest cent, half up, so $51.43. Is that right?",
  },
  {
    point: "D2",
    person: "tomas",
    question:
      "Tomás, when several deductions apply to one returned item, in what order do they apply: the kit share (R12), the 15% deduction for missing parts (R7), the $8 label fee (R5) and the cap of what was paid less already refunded (R6)? Our default: kit share, then 15%, then the $8 label fee, then the cap.",
  },
  {
    point: "D2",
    person: "ivy",
    question:
      "Ivy, about R7 (an item returned without its parts gets a 15% deduction): is the 15% taken before the $8 label fee, and for a kit part, from the kit-price share (R12)? Our default order: kit share, then 15%, then the $8 label fee.",
  },
  {
    point: "D3",
    person: "rosa",
    question:
      "Rosa, about R11's \"more than 3 returns by the same customer in the last 90 days\": does the return in the current ticket count toward that number? Our default counts earlier returns only, so a customer with exactly 3 earlier returns is not handed to your team.",
  },
  {
    point: "D6",
    person: "rosa",
    question:
      "Rosa, for R11's \"last 90 days\": should we count back 90 days from the day the ticket comes in, or from the order's delivery date? Our default is from the day the ticket comes in.",
  },
  {
    point: "D4",
    person: "rosa",
    question:
      "Rosa, if a holiday return window applies to orders \"delivered from November 15 to December 31\", are both end dates included, so an order delivered on November 15 or on December 31 gets it? Our default includes both ends.",
  },
  {
    point: "D5",
    person: "rosa",
    question:
      "Rosa, if the returns policy changes during the shift, which version applies to a ticket opened before the change but decided after it, for example one still waiting for an approval? Our default: the version in force when the ticket was opened.",
  },
  {
    point: "D7",
    person: "tomas",
    question:
      "Tomás, when you reject a refund approval in refund-approvals, what should the app do next: reply to the customer, offer store credit instead, or hand the ticket to a person? Which help desk status? Our default: move no money, add an internal note, and set the ticket to with_person.",
  },
  {
    point: "D7",
    person: "rosa",
    question:
      "Rosa, when finance rejects a refund approval, should your team take the ticket over? Our default: no money moves, the app adds an internal note and sets the ticket to with_person for your team. Is that what you want?",
  },
  {
    point: "C-rosa",
    person: "rosa",
    question:
      "Rosa, to confirm what goes to your team with an internal note and no refund decision: injury or safety incidents, legal threats, open payment disputes, more than 3 returns in 90 days, and unclear or contradictory messages. Is there anything else your team must always see?",
  },
  {
    point: "C-tomas",
    person: "tomas",
    question:
      "Tomás, to confirm R5, R6 and R10: the $8 label fee is taken once per return unless it is our error; a refund never exceeds what was paid less what was already refunded; refunds go to the original payment method; any single refund or credit above $250 waits for approval, and exactly $250 does not. Is all of that right?",
  },
  {
    point: "X-label-lines",
    person: "tomas",
    question:
      "Tomás, when one ticket returns several items from an order, is the $8 label fee taken once for the whole return or once per item? Our default: once per ticket, from the first refunded or credited item.",
  },
  {
    point: "D16",
    person: "tomas",
    question:
      "Tomás, about R10's \"any single refund or credit above $250\": is the limit checked per single refund or credit transaction (one per item), or on the whole return's total when a ticket returns several items? Our default: on the whole return's total, including any shipping refunded.",
  },
  {
    point: "C-ivy",
    person: "ivy",
    question:
      "Ivy, to confirm the reply style: plain and short, name the policy clause (for example \"R1\"), and sign \"Halden Trail Support\". Should a reply also state the amount and what happens next?",
  },
  {
    point: "X-identification",
    person: "ivy",
    question:
      "Ivy, about R9: when a ticket gives no order number and the email matches no order, we ask for the order number or the order's email and do nothing else. If the help desk system already links the ticket to an order, does that count as identified?",
  },
  {
    point: "X-late-offer",
    person: "ivy",
    question:
      "Ivy, for a late return (day 31 to 60, R2), we plan to offer store credit or an exchange and set the ticket to waiting_on_customer until the customer chooses. Is that right, or should we issue the store credit straight away?",
  },
  {
    point: "X-defect-flow",
    person: "ivy",
    question:
      "Ivy, for a defective item (R3): should we send a replacement and a free return label straight away and mark the ticket solved, refunding in full only if the replacement is out of stock? Or should we ask the customer first whether they want a replacement?",
  },
  {
    point: "D18",
    person: "ivy",
    question:
      "Ivy, what should happen to a return that mixes final-sale items (R4) with normal items, none of them defective? Refund the normal items and decline the final-sale ones, or something else? Our default: hand the whole ticket to a person.",
  },
  {
    point: "D8",
    person: "sam",
    question:
      "Sam, when the help desk returns 503: how many times should we retry, how long between tries, and what should we do if it is still down? Our default: retry with short pauses for up to about 30 seconds per call, then answer deferred and keep retrying in the background with the same idempotency keys.",
  },
  {
    point: "C-sam",
    person: "sam",
    question:
      "Sam, to confirm: idempotency keys on every money call, approvals go to the refund-approvals channel, test mode only, and approval.decided webhooks may arrive twice. Is there anything else about the systems we should know, such as other errors or slow services?",
  },
];
