const { sql } = require('../db/connection');

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function addMonths(startYm, offset) {
  const [yStr, mStr] = String(startYm).split('-');
  const baseYear = parseInt(yStr, 10);
  const baseMonthIndex = parseInt(mStr, 10) - 1;
  const totalMonths = baseYear * 12 + baseMonthIndex + offset;
  const year = Math.floor(totalMonths / 12);
  const monthIdx = totalMonths % 12;
  const ym = `${year}-${String(monthIdx + 1).padStart(2, '0')}`;
  const label = `${MONTH_SHORT[monthIdx]} ${year}`;
  return { ym, label };
}

function getCurrentYm() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function getLocalDateStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isValidYearMonth(ym) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(ym || '').trim());
}

function getCalendarDatesForMonth(ym, targetWeekday = 0) {
  if (!isValidYearMonth(ym)) return [];
  const [yStr, mStr] = String(ym).split('-');
  const year = parseInt(yStr, 10);
  const monthIdx = parseInt(mStr, 10) - 1;
  const weekday = Math.max(0, Math.min(6, parseInt(targetWeekday, 10) || 0));
  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  const dates = [];

  for (let day = 1; day <= daysInMonth; day++) {
    const dt = new Date(Date.UTC(year, monthIdx, day));
    if (dt.getUTCDay() === weekday) {
      dates.push(`${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
    }
  }
  return dates;
}

function getCalendarMonthBreakdown(startYm, totalMonths = 12, collectionWeekday = 0) {
  const count = Math.max(1, parseInt(totalMonths, 10) || 12);
  const weekday = Math.max(0, Math.min(6, parseInt(collectionWeekday, 10) || 0));
  const months = [];
  let totalWeeks = 0;

  for (let mIdx = 0; mIdx < count; mIdx++) {
    const { ym, label } = addMonths(startYm, mIdx);
    const dates = getCalendarDatesForMonth(ym, weekday);
    totalWeeks += dates.length;
    months.push({
      month_number: mIdx + 1,
      ym,
      label,
      weekCount: dates.length,
      dates,
    });
  }

  return { totalWeeks, weekday, weekdayName: WEEKDAY_NAMES[weekday], months };
}

function buildPlanWeekCalendar(plan) {
  const scheduleMode = String(plan.schedule_mode || 'FIXED').toUpperCase();
  if (scheduleMode === 'CALENDAR') {
    const breakdown = getCalendarMonthBreakdown(
      plan.start_month,
      Number(plan.total_months) || 12,
      plan.collection_weekday ?? 0
    );
    const slots = [];
    let seq = 0;
    for (const m of breakdown.months) {
      for (let wIdx = 0; wIdx < m.dates.length; wIdx++) {
        seq += 1;
        slots.push({
          week_number: seq,
          month_number: m.month_number,
          week_in_month: wIdx + 1,
          due_month_label: m.label,
          due_month_ym: m.ym,
          due_date: m.dates[wIdx],
          due_amount: Number(plan.weekly_amount),
        });
      }
    }
    return slots;
  }

  const totalWeeks = Number(plan.total_weeks);
  const weeksPerMonth = Number(plan.weeks_per_month) || 4;
  const totalMonths = Number(plan.total_months) || Math.ceil(totalWeeks / weeksPerMonth);
  const slots = [];

  for (let weekIdx = 0; weekIdx < totalWeeks; weekIdx++) {
    const monthNumber = Math.min(Math.floor(weekIdx / weeksPerMonth) + 1, totalMonths);
    const weekInMonth = (weekIdx % weeksPerMonth) + 1;
    const { ym, label } = addMonths(plan.start_month, monthNumber - 1);
    slots.push({
      week_number: weekIdx + 1,
      month_number: monthNumber,
      week_in_month: weekInMonth,
      due_month_label: label,
      due_month_ym: ym,
      due_date: null,
      due_amount: Number(plan.weekly_amount),
    });
  }
  return slots;
}

function formatAllocationLabels(labels) {
  if (!labels || labels.length === 0) return 'No unpaid weeks left';
  if (labels.length <= 6) return labels.join(', ');
  return `${labels[0]} to ${labels[labels.length - 1]} (${labels.length} Weeks)`;
}

function previewWaterfallAllocation(slots, incomingAmount) {
  let remaining = Number(incomingAmount) || 0;
  const allocations = [];

  for (const slot of slots) {
    if (remaining <= 0) break;
    const due = Number(slot.due_amount);
    const alreadyPaid = Number(slot.paid_amount);
    const needed = Math.max(0, due - alreadyPaid);
    if (needed <= 0) continue;

    const applied = Math.min(remaining, needed);
    const newPaid = alreadyPaid + applied;
    const nextStatus = newPaid >= due ? 'PAID' : 'PARTIAL';

    allocations.push({
      week_number: slot.week_number,
      month_number: slot.month_number,
      week_in_month: slot.week_in_month,
      due_month_label: slot.due_month_label,
      applied_amount: applied,
      resulting_paid: newPaid,
      resulting_status: nextStatus,
    });
    remaining -= applied;
  }

  const labels = allocations.map(
    (a) => `W${a.week_number} (M${a.month_number}W${a.week_in_month}${a.resulting_status === 'PARTIAL' ? ' Partial' : ''})`
  );

  return {
    allocations,
    unallocatedExcess: remaining,
    summaryText: formatAllocationLabels(labels),
  };
}

async function recomputeMemberSlots(tx, memberId) {
  const slotsRes = await new sql.Request(tx)
    .input('member_id', sql.Int, memberId)
    .query(`
      SELECT id, week_number, month_number, week_in_month, due_month_label, due_amount
      FROM dbo.deepavali_week_slots
      WHERE member_id = @member_id
      ORDER BY week_number ASC
    `);

  const collectionsRes = await new sql.Request(tx)
    .input('member_id', sql.Int, memberId)
    .query(`
      SELECT id, collection_date, amount_received, created_by_name
      FROM dbo.deepavali_collections
      WHERE member_id = @member_id AND is_deleted = 0
      ORDER BY collection_date ASC, id ASC
    `);

  const slots = slotsRes.recordset.map((s) => ({
    ...s,
    due_amount: Number(s.due_amount),
    paid_amount: 0,
    status: 'PENDING',
    paid_date: null,
    last_staff_name: null,
  }));

  for (const col of collectionsRes.recordset) {
    let remaining = Number(col.amount_received);
    const colDate = col.collection_date instanceof Date ? col.collection_date.toISOString().slice(0, 10) : String(col.collection_date).slice(0, 10);
    const staffName = col.created_by_name;
    const appliedLabels = [];

    for (const slot of slots) {
      if (remaining <= 0) break;
      const needed = slot.due_amount - slot.paid_amount;
      if (needed <= 0) continue;

      const applied = Math.min(remaining, needed);
      slot.paid_amount = Number((slot.paid_amount + applied).toFixed(2));
      slot.status = slot.paid_amount >= slot.due_amount ? 'PAID' : 'PARTIAL';
      slot.paid_date = colDate;
      slot.last_staff_name = staffName;
      remaining = Number((remaining - applied).toFixed(2));
      appliedLabels.push(
        `W${slot.week_number} (M${slot.month_number}W${slot.week_in_month}${slot.status === 'PARTIAL' ? ' Partial' : ''})`
      );
    }

    await new sql.Request(tx)
      .input('col_id', sql.Int, col.id)
      .input('summary', sql.NVarChar(sql.MAX), formatAllocationLabels(appliedLabels))
      .query('UPDATE dbo.deepavali_collections SET allocation_summary = @summary WHERE id = @col_id');
  }

  if (slots.length > 0) {
    const slotsPayload = slots.map((s) => ({
      id: s.id,
      paid_amount: s.paid_amount,
      status: s.status,
      paid_date: s.paid_date || null,
      last_staff_name: s.last_staff_name || null,
    }));
    await new sql.Request(tx)
      .input('slotsJson', sql.NVarChar(sql.MAX), JSON.stringify(slotsPayload))
      .query(`
        UPDATE s
        SET s.paid_amount = j.paid_amount,
            s.status = j.status,
            s.paid_date = j.paid_date,
            s.last_staff_name = j.last_staff_name
        FROM dbo.deepavali_week_slots s
        INNER JOIN OPENJSON(@slotsJson) WITH (
          id INT '$.id',
          paid_amount DECIMAL(12,2) '$.paid_amount',
          status NVARCHAR(20) '$.status',
          paid_date DATE '$.paid_date',
          last_staff_name NVARCHAR(120) '$.last_staff_name'
        ) j ON s.id = j.id
      `);
  }

  return slots;
}

function evaluateMemberStatus(plan, slots, memberStatus, referenceYm = getCurrentYm()) {
  const totalWeeks = slots.length || Number(plan.total_weeks);
  let paidWeeks = 0;
  let partialWeeks = 0;
  let totalPaid = 0;
  const monthBuckets = new Map();

  for (const s of slots) {
    const paid = Number(s.paid_amount);
    totalPaid += paid;
    if (s.status === 'PAID') paidWeeks += 1;
    else if (s.status === 'PARTIAL') partialWeeks += 1;

    if (!monthBuckets.has(s.month_number)) {
      monthBuckets.set(s.month_number, {
        month_number: s.month_number,
        due_month_ym: s.due_month_ym,
        due_month_label: s.due_month_label,
        total_paid: 0,
      });
    }
    monthBuckets.get(s.month_number).total_paid += paid;
  }

  const orderedMonths = Array.from(monthBuckets.values()).sort((a, b) => a.month_number - b.month_number);
  const completedMonths = orderedMonths.filter((m) => m.due_month_ym < referenceYm);

  let isTwoMonthDefault = false;
  let defaultMonthsLabel = null;
  for (let i = 0; i < completedMonths.length - 1; i++) {
    if (completedMonths[i].total_paid === 0 && completedMonths[i + 1].total_paid === 0) {
      isTwoMonthDefault = true;
      defaultMonthsLabel = `${completedMonths[i].due_month_label} & ${completedMonths[i + 1].due_month_label}`;
      break;
    }
  }

  const totalDue = Number(plan.total_customer_deposit);
  const remainingAmount = Math.max(0, Number((totalDue - totalPaid).toFixed(2)));
  const lastPlanYm = orderedMonths.length > 0 ? orderedMonths[orderedMonths.length - 1].due_month_ym : plan.start_month;
  const isSchemeCompleted = referenceYm > lastPlanYm || paidWeeks >= totalWeeks;

  return {
    totalWeeks,
    paidWeeks,
    partialWeeks,
    pendingWeeks: Math.max(0, totalWeeks - paidWeeks - partialWeeks),
    totalPaid: Number(totalPaid.toFixed(2)),
    totalDue: Number(totalDue.toFixed(2)),
    remainingAmount,
    isTwoMonthDefault,
    defaultMonthsLabel,
    isSchemeCompleted,
    isFullyPaid: paidWeeks >= totalWeeks && !isTwoMonthDefault,
    computedBadge:
      memberStatus === 'SETTLED'
        ? 'SETTLED'
        : isTwoMonthDefault
          ? '2-MONTH DEFAULT'
          : paidWeeks >= totalWeeks
            ? `COMPLETED ${totalWeeks}/${totalWeeks}`
            : 'ONGOING',
  };
}

function calculateSettlementEligibility(plan, evalSummary, referenceYm = getCurrentYm()) {
  const totalPaid = evalSummary.totalPaid;
  const bonusAmount = Number(plan.completion_bonus);
  const penaltyAmount = Number(plan.default_penalty_amount);

  if (evalSummary.isTwoMonthDefault || !evalSummary.isFullyPaid) {
    const deduction = evalSummary.isTwoMonthDefault ? Math.min(totalPaid, penaltyAmount) : 0;
    const netRefundable = Math.max(0, Number((totalPaid - deduction).toFixed(2)));
    const isMidTerm = !evalSummary.isSchemeCompleted;

    return {
      eligibilityType: 'DEFAULT_PENALTY',
      statusLabel: evalSummary.isTwoMonthDefault
        ? '2-MONTH DEFAULT (PENALTY ADJUSTABLE)'
        : 'INCOMPLETE CARD (BONUS & PENALTY ADJUSTABLE)',
      totalPaid,
      bonusAmount: 0,
      penaltyDeduction: Number(deduction.toFixed(2)),
      netPayable: netRefundable,
      isMidTerm,
      requiresMidTermOverride: false,
      referenceYm,
    };
  }

  return {
    eligibilityType: 'FULL_MATURITY',
    statusLabel: 'ELIGIBLE FOR FULL MATURITY + BONUS',
    totalPaid,
    bonusAmount: Number(bonusAmount.toFixed(2)),
    penaltyDeduction: 0,
    netPayable: Number((totalPaid + bonusAmount).toFixed(2)),
    isMidTerm: false,
    requiresMidTermOverride: false,
    referenceYm,
  };
}

module.exports = {
  WEEKDAY_NAMES,
  addMonths,
  getCurrentYm,
  getLocalDateStr,
  isValidYearMonth,
  getCalendarDatesForMonth,
  getCalendarMonthBreakdown,
  buildPlanWeekCalendar,
  previewWaterfallAllocation,
  recomputeMemberSlots,
  evaluateMemberStatus,
  calculateSettlementEligibility,
};
