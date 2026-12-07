import { Router } from 'express';
import { query, queryOne } from '../db';
import { requireAuth, requireRole } from '../middleware/auth';
import { wrap } from '../middleware/error';
import { CREDITED_EXPR, CONSUMED_EXPR, PENDING_EXPR, LAST_LECTURE_EXPR, deriveHours } from '../utils/hoursSummary';
import { formNoOrder } from '../utils/formNo';
import { studentPhoneClause } from '../utils/phone';

const router = Router();
// Admin only. It listed every family's fees to any teacher who asked, and no
// teacher screen uses it. (Security review S-02, Nov 2026.)
router.use(requireAuth, requireRole('admin'));

// ---------------------------------------------------------------------------
// MANAGEMENT MASTER — one row per student with parent (who-pays), fee paid
// status, hours, assigned teachers. Optional ?month=YYYY-MM scopes the
// fees-paid / hours-in-month figures.
// ---------------------------------------------------------------------------
router.get(
  '/master',
  wrap(async (req, res) => {
    const month = (req.query.month as string) || null;
    const search = (req.query.search as string) || '';
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(1000, Number(req.query.limit || 20));
    const offset = (page - 1) * limit;

    const studentType = (req.query.student_type as string) || '';
    const typeSql = studentType ? ' AND s.student_type = ?' : '';
    // Active / Inactive, alongside Trial / Enrolled — the two combine.
    const status = ['Active', 'Inactive'].includes(String(req.query.status)) ? String(req.query.status) : '';
    const statusSql = status ? ' AND s.status = ?' : '';
    // A number in the box is a number search: every mobile on the record is
    // reduced to its national digits and so is what was typed, because the
    // same number is stored six different ways here. See utils/phone.
    const phone = studentPhoneClause(search, 's.');
    const searchSql =
      (search ? ` AND (s.full_name LIKE ? OR s.form_no LIKE ?${phone ? ` OR ${phone.sql}` : ''})` : '')
      + typeSql + statusSql;
    const searchParams = [
      ...(search ? [`%${search}%`, `%${search}%`, ...(phone ? phone.params : [])] : []),
      ...(studentType ? [studentType] : []),
      ...(status ? [status] : []),
    ];

    const [rows, totalRows] = await Promise.all([
    query(
      `SELECT
         s.id, s.form_no, s.full_name, s.status, s.year_grade, s.exam_board, s.school_name,
         s.student_type, s.trial_started_on, s.converted_on,
         -- Whether their login can actually sign in. Normally it follows the
         -- student's status, but the two can be set apart (a script, a hand
         -- edit), and then the row says Active while sign-in refuses.
         s.user_id IS NOT NULL AS has_login,
         (SELECT u.is_active FROM users u WHERE u.id = s.user_id) AS login_active,
         s.relationship, s.profile_completed, s.profile_submitted_at,
         -- "Who pays": the attached parent based on relationship.
         NULLIF(CASE s.relationship
           WHEN 'Mother' THEN s.mother_name
           WHEN 'Father' THEN s.father_name
           WHEN 'Guardian' THEN s.guardian_name
           ELSE COALESCE(s.father_name, s.mother_name, s.guardian_name)
         END, '') AS parent_name,
         -- Only claim a relation when that person is actually named. The
         -- relationship column defaults to 'Father', so without this every
         -- student with no parent on file would show "Father" next to a blank
         -- parent — which is what trial students were doing.
         CASE WHEN COALESCE(CASE s.relationship
                WHEN 'Mother' THEN s.mother_name
                WHEN 'Father' THEN s.father_name
                WHEN 'Guardian' THEN s.guardian_name
                ELSE COALESCE(s.father_name, s.mother_name, s.guardian_name)
              END, '') = '' THEN NULL
              ELSE s.relationship END AS paid_by,
         s.parent_mobile,
         -- every family contact with their own number, as the profile records them
         s.father_name, s.father_mobile, s.father_email,
         s.mother_name, s.mother_mobile, s.mother_email,
         s.guardian_name, s.guardian_mobile, s.guardian_email,
         s.email AS student_email, s.student_mobile,
         s.fees_received,
         -- hours summary, computed scoped to this student (no full-table view)
         ${CREDITED_EXPR} AS total_hours_credited,
         ${CONSUMED_EXPR} AS total_hours_consumed,
         ${PENDING_EXPR}  AS pending_fees,
         ${LAST_LECTURE_EXPR} AS last_attended_lecture,
         -- fees paid (all-time or in selected month)
         COALESCE((
           SELECT SUM(ft.amount) FROM fee_transactions ft
           WHERE ft.student_id = s.id AND ft.is_deleted = FALSE AND (? IS NULL OR ft.month = ?)
         ),0) AS fees_paid,
         -- hours charged in selected month (or all-time). Billable only, so
         -- the month columns still add up to the balance.
         COALESCE((
           SELECT SUM(a.hours_consumed) FROM lecture_attendees a
           JOIN lecture_sessions l ON l.id = a.lecture_id
           WHERE a.student_id = s.id AND a.is_deleted = FALSE AND l.is_deleted = FALSE
             AND a.is_billable = TRUE
             AND (? IS NULL OR l.month = ?)
         ),0) AS hours_in_period,
         -- assigned teachers
         (SELECT GROUP_CONCAT(DISTINCT t.name SEPARATOR ', ')
            FROM student_teacher_mapping m JOIN teachers t ON t.id = m.teacher_id
            WHERE m.student_id = s.id) AS teachers
       FROM students s
       LEFT JOIN users u ON u.id = s.user_id
       WHERE s.is_deleted = FALSE${searchSql}
       ORDER BY ${formNoOrder('s.form_no')}
       LIMIT ? OFFSET ?`,
      [month, month, month, month, ...searchParams, limit, offset]
    ),
    query<any>(
      `SELECT COUNT(*) AS total FROM students s WHERE s.is_deleted = FALSE${searchSql}`,
      searchParams
    ),
    ]);
    res.json({ data: rows.map(deriveHours), page, limit, total: totalRows[0].total, month });
  })
);

// ---------------------------------------------------------------------------
// PER-STUDENT REPORT — date range. Per-day lecture log + fee receipts.
//   GET /api/management/student/:id/report?from=YYYY-MM-DD&to=YYYY-MM-DD
// ---------------------------------------------------------------------------
router.get(
  '/student/:id/report',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const from = (req.query.from as string) || '2000-01-01';
    const to = (req.query.to as string) || '2999-12-31';

    // Run the three independent reads concurrently — over a remote DB this is
    // ~3x fewer round trips of waiting than awaiting them one by one.
    const [studentRow, lectures, fees] = await Promise.all([
      queryOne<any>(
        `SELECT s.*,
                ${CREDITED_EXPR} AS total_hours_credited,
                ${CONSUMED_EXPR} AS total_hours_consumed,
                ${PENDING_EXPR}  AS pending_fees,
                COALESCE((SELECT MAX(rate_per_hour) FROM fee_packages WHERE student_id = s.id AND is_active = TRUE),0) AS rate_per_hour,
                CASE s.relationship WHEN 'Mother' THEN s.mother_name WHEN 'Father' THEN s.father_name
                     WHEN 'Guardian' THEN s.guardian_name
                     ELSE COALESCE(s.father_name, s.mother_name, s.guardian_name) END AS parent_name
         FROM students s
         WHERE s.id = ?`,
        [id]
      ),
      query(
        `SELECT l.id AS lecture_id, l.session_date, l.month, l.time_in, l.time_out,
                a.hours_consumed AS no_of_hours, a.is_billable, l.teacher_id, t.name AS teacher_name,
                l.subject_id, sub.name AS subject_name, l.topic, l.subtopic, l.remark,
                l.venue, l.meeting_link, a.attendance_status
         FROM lecture_attendees a
         JOIN lecture_sessions l ON l.id = a.lecture_id
         LEFT JOIN teachers t ON t.id = l.teacher_id
         LEFT JOIN subjects sub ON sub.id = l.subject_id
         WHERE a.student_id = ? AND a.is_deleted = FALSE AND l.session_date BETWEEN ? AND ? AND l.is_deleted = FALSE
         ORDER BY l.session_date, l.time_in`,
        [id, from, to]
      ),
      query(
        `SELECT payment_date, month, amount, parent_name, payment_source,
                transaction_reference, course_package_hours, notes
         FROM fee_transactions
         WHERE student_id = ? AND is_deleted = FALSE AND payment_date BETWEEN ? AND ?
         ORDER BY payment_date`,
        [id, from, to]
      ),
    ]);
    if (!studentRow) return res.status(404).json({ error: 'Student not found' });
    const student = deriveHours(studentRow);

    const hoursInRange = lectures.reduce((a: number, l: any) => a + Number(l.no_of_hours), 0);
    const feesInRange = fees.reduce((a: number, f: any) => a + Number(f.amount), 0);

    res.json({
      student,
      lectures,
      fees,
      summary: {
        from, to,
        lecture_count: lectures.length,
        hours_in_range: Math.round(hoursInRange * 100) / 100,
        fees_in_range: feesInRange,
      },
    });
  })
);

// ---------------------------------------------------------------------------
// MONTHLY HOURS — all students, hours per month (the Hours section).
//   Returns a tall list the UI pivots; also returns the month columns.
// ---------------------------------------------------------------------------
router.get(
  '/hours-monthly',
  wrap(async (_req, res) => {
    const rows = await query(
      `SELECT s.form_no, s.full_name AS student_name, s.status, l.month,
              SUM(CASE WHEN a.is_billable = TRUE THEN a.hours_consumed ELSE 0 END) AS hours,
              SUM(CASE WHEN a.is_billable = TRUE THEN 0 ELSE a.hours_consumed END) AS free_hours
       FROM lecture_attendees a
       JOIN lecture_sessions l ON l.id = a.lecture_id AND a.is_deleted = FALSE
       JOIN students s ON s.id = a.student_id
       WHERE l.month IS NOT NULL
       GROUP BY s.form_no, s.full_name, s.status, l.month
       ORDER BY ${formNoOrder('s.form_no')}, l.month`
    );
    const months = await query<any>(
      `SELECT DISTINCT month FROM lecture_sessions WHERE month IS NOT NULL ORDER BY month`
    );
    res.json({ rows, months: months.map((m: any) => m.month) });
  })
);

// Distinct months present across fees + lectures (for the month dropdown)
router.get(
  '/months',
  wrap(async (_req, res) => {
    const rows = await query<any>(
      `SELECT DISTINCT month FROM (
         SELECT month FROM fee_transactions WHERE month IS NOT NULL AND is_deleted = FALSE
         UNION SELECT month FROM lecture_sessions WHERE month IS NOT NULL
       ) m ORDER BY month DESC`
    );
    res.json({ data: rows.map((r: any) => r.month) });
  })
);

export default router;
