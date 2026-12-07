/**
 * Searching by mobile number.
 *
 * The numbers in this database were typed by whoever was at the desk, and no
 * two desks agreed. The same UAE mobile appears as:
 *
 *   971 50 123 4567     +971501234567     0501234567     501234567
 *
 * So a plain `student_mobile LIKE '%501234567%'` finds roughly none of them:
 * the spaces alone defeat it, never mind the prefix. The office types the
 * number off a phone screen or a WhatsApp chat and expects the student.
 *
 * Both sides are therefore reduced to the same thing before they are compared:
 * digits only, with the country code and the trunk zero taken off, which
 * leaves the 9-digit national number (5X XXX XXXX) that is the part people
 * actually quote. Matching is a substring of that, so the last four digits
 * find somebody, which is how a parent usually remembers their own number.
 *
 * Normalising is done in SQL rather than in a stored column because these
 * tables are small (hundreds of students) and a second copy of every number
 * is a second thing to keep true. If the student list ever runs to tens of
 * thousands, add a generated column with an index and keep this expression as
 * its definition.
 */

/** Country code and trunk zero, in the shapes they are stored in. */
const PREFIX = /^(?:00971|971|0)+/;

/**
 * The part of a typed search that is a phone number, or null when there is not
 * enough of one to search with.
 *
 * Four digits is the floor: three would match most of the institute, and the
 * office would read a screen of everybody as a broken filter.
 */
export function phoneDigits(raw: string): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '').replace(PREFIX, '');
  return digits.length >= 4 ? digits : null;
}

/**
 * SQL that reduces a stored number column to the same 9-digit form, for use
 * as `${phoneExpr('s.student_mobile')} LIKE ?` with `%digits%`.
 */
export const phoneExpr = (col: string) =>
  `REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(${col}, ''), '[^0-9]', ''), '^(00971|971|0)+', '')`;

/**
 * Every number a student record can hold: their own, the one the fees are
 * billed against, each parent's and the spare. One of them is the number the
 * office has in hand, and which one it is is exactly what they do not know -
 * that is why they are searching.
 */
export const STUDENT_PHONE_COLUMNS = [
  'student_mobile',
  'parent_mobile',
  'father_mobile',
  'mother_mobile',
  'guardian_mobile',
  'extra_mobile',
];

/**
 * `(expr LIKE ? OR expr LIKE ? ...)` over those columns, with the parameters
 * to go with it. Returns null when the search is not number-like, so callers
 * can leave the clause out entirely.
 */
export function studentPhoneClause(
  search: string,
  prefix = ''
): { sql: string; params: string[] } | null {
  const digits = phoneDigits(search);
  if (!digits) return null;
  const like = `%${digits}%`;
  return {
    sql: `(${STUDENT_PHONE_COLUMNS.map((c) => `${phoneExpr(prefix + c)} LIKE ?`).join(' OR ')})`,
    params: STUDENT_PHONE_COLUMNS.map(() => like),
  };
}
