import { recordDetection } from '../../../../lib/detect';
import { parsePaypal, parseCashapp, parseVenmo, parseZelle } from '../../../../lib/paypal-email';

/**
 * Instant inbound-email webhook — the SINGLE detection path for PayPal / Cash App /
 * Venmo / Zelle.
 *
 * A Google Apps Script bound to the Gmail inbox fires every new payment email at
 * this endpoint within seconds; we parse + record + alert right then. This is the
 * ONE source of truth: the IMAP cron poll used to also record the same emails
 * (under a different id → duplicate alerts) and its slow connect timed the cron
 * out, so it's been retired. Idempotent: we dedupe on messageId.
 *
 * WHY WE MATCH BY CONTENT, NOT SENDER: these emails often arrive FORWARDED into the
 * inbox from another account (Venmo/Zelle live on different addresses). Forwarding
 * rewrites the `From`, so "from:paypal.com" stops matching — which is why PayPal
 * went quiet and Venmo/Zelle were never seen. The rail word ("Venmo", "Zelle",
 * "PayPal", "Cash App") survives forwarding in the subject/body, so we key off that.
 */
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const secret = process.env.EMAIL_WEBHOOK_SECRET;
  if (!secret) return new Response('email webhook not configured', { status: 503 });

  let body: any;
  try { body = await req.json(); } catch { return new Response('bad json', { status: 400 }); }

  const given = req.headers.get('x-webhook-secret') ?? body?.secret;
  if (given !== secret) return new Response('unauthorized', { status: 401 });

  const from = String(body.from ?? '').toLowerCase();
  // Strip forward/reply prefixes ("Fwd:", "FW:", "Re:") — these emails often arrive
  // forwarded, and the prefix would otherwise leak into the parsed sender name
  // ("Fwd: Ethan Katz" instead of "Ethan Katz").
  const subject = String(body.subject ?? '').replace(/^(?:\s*(?:fwd?|re)\s*:\s*)+/i, '').trim();
  const text = String(body.text ?? '');
  const messageId = String(body.messageId ?? '').trim();
  if (!messageId) return new Response('missing messageId', { status: 400 });

  // Which rail? Detect from the whole email (sender + subject + body) so a FORWARDED
  // notice — whose `From` is the forwarder, not the provider — is still recognised.
  // Order matters: Zelle & Venmo name themselves distinctively; check them before the
  // more generic Cash App / PayPal markers.
  const hay = `${from} ${subject} ${text}`.toLowerCase();
  // A bank sender + a money-received phrase = Zelle even when the plain-text body
  // never spells out "Zelle" (some banks put the word only in the HTML/logo). Gated
  // by the payment phrase so statements and "$200 bonus" promos don't false-trigger.
  const bankSender = /bank of america|bankofamerica|chase|wells\s?fargo|wellsfargo|citi|usbank|u\.s\. bank|capital ?one|pnc|td ?bank|ally|truist|regions|fifth ?third|huntington|key ?bank|citizens|navy ?federal/;
  const zellePhrase = /\bsent you\b|\bpaid you\b|received\s+(?:a\s+)?\$|received[^.\n]{0,40}\bfrom\b|you received\b|requested\b|is requesting/;
  const rail: 'paypal' | 'cashapp' | 'venmo' | 'zelle' | null =
      /zelle/.test(hay) ? 'zelle'
    : /venmo/.test(hay) ? 'venmo'
    : /paypal/.test(hay) ? 'paypal'
    : /cash\s?app|square\.com|cash\.app/.test(hay) ? 'cashapp'
    : (bankSender.test(hay) && zellePhrase.test(hay)) ? 'zelle'
    : null;
  if (!rail) return Response.json({ ok: true, detected: false, reason: 'not a known payment rail' });

  const parsed = rail === 'paypal' ? parsePaypal(subject, text)
    : rail === 'cashapp' ? parseCashapp(subject, text)
    : rail === 'venmo' ? parseVenmo(subject, text)
    : parseZelle(subject, text);
  if (!parsed) return Response.json({ ok: true, detected: false, reason: 'not a money-received email' });

  await recordDetection({
    source: rail,
    // Two inboxes run the forwarding script, and one payment email can land in both
    // (or be forwarded from one to the other) — each copy with its own Gmail id. Key
    // on the provider's transaction id when the email carries one, so it counts once.
    externalId: providerTxId(subject, text, rail) ?? messageId,
    methodCode: rail,
    amount: parsed.amount,
    currency: parsed.currency,
    // A push is always a fresh arrival — never mark it stale, always announce.
    raw: { subject, name: parsed.name, stale: false, kind: parsed.kind },
  });

  return Response.json({ ok: true, detected: true, rail, kind: parsed.kind, amount: parsed.amount, name: parsed.name });
}

/** The provider's own id for the payment — PayPal/Venmo "Transaction ID", Cash App
 *  "Identifier #…", a bank's Zelle "Confirmation number" — or null. Must contain a
 *  digit so a stray word after "Confirmation" is never taken for an id. */
function providerTxId(subject: string, text: string, rail: string): string | null {
  const m = `${subject}\n${text}`.match(
    /(?:transaction\s*(?:id|number|#)|confirmation\s*(?:number|code|#|id)?|identifier|reference\s*(?:number|#|id))\s*[:#]?\s*#?\s*([A-Z0-9-]*\d[A-Z0-9-]*)/i);
  const id = m?.[1]?.replace(/-/g, '');
  return id && id.length >= 6 ? `${rail}:tx:${id.toUpperCase()}` : null;
}
