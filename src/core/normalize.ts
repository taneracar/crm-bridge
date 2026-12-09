// Normalisers decide when two values are "the same". They are used for
// comparison and for the stored baseline, never to rewrite what a person typed.

export function normEmail(v: string | null | undefined): string {
  return (v ?? "").trim().toLowerCase();
}

export function normName(v: string | null | undefined): string {
  return (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * US-centric phone normalisation to E.164. "(714) 555-0142", "714.555.0142",
 * "+1 714 555 0142" and "1-714-555-0142" all become "+17145550142".
 * Anything that is not a recognisable US number keeps its digits with a "?"
 * prefix, so it still compares by digits but is visibly unverified.
 */
export function normPhone(v: string | null | undefined): string {
  const raw = (v ?? "").trim();
  if (!raw) return "";
  // Drop a trailing extension ("x12", "ext. 12"): it is not part of the number.
  const withoutExt = raw.replace(/\s*(?:x|ext\.?)\s*\d+$/i, "");
  const digits = withoutExt.replace(/\D/g, "");
  if (digits.length === 10 && /^[2-9]/.test(digits)) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1") && /^1[2-9]/.test(digits)) return `+${digits}`;
  if (withoutExt.startsWith("+") && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return `?${digits}`;
}

export function isValidPhone(v: string): boolean {
  return normPhone(v).startsWith("+");
}

export function normDate(v: string | null | undefined): string {
  const s = (v ?? "").trim();
  if (!s) return "";
  // HubSpot date properties come back as midnight-UTC ISO strings or epoch ms.
  if (/^\d{13}$/.test(s)) return new Date(Number(s)).toISOString().slice(0, 10);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1]! : s;
}
