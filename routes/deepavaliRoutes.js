const express = require('express');
const { getPool, sql } = require('../db/connection');
const { authenticate } = require('../middleware/auth');
const { checkPermission } = require('../middleware/rbac');

const FORM_MAP = {
  plans: 'DEEPAVALI_PLANS',
  members: 'DEEPAVALI_MEMBERS',
  collections: 'DEEPAVALI_COLLECTIONS',
  luckyDraw: 'DEEPAVALI_LUCKY_DRAW',
  settlement: 'DEEPAVALI_SETTLEMENT',
  reports: 'DEEPAVALI_REPORTS',
};
const ACT_MAP = { view: 'CanView', add: 'CanAdd', edit: 'CanEdit', delete: 'CanDelete', print: 'CanPrint' };
const requirePermission = (mod, act) => checkPermission(FORM_MAP[mod] || mod, ACT_MAP[act] || act);
const recordAuditLog = async () => {}; // Handled automatically by auditLogger middleware
const {
  buildPlanWeekCalendar,
  getCalendarMonthBreakdown,
  previewWaterfallAllocation,
  recomputeMemberSlots,
  evaluateMemberStatus,
  calculateSettlementEligibility,
  getCurrentYm,
  getLocalDateStr,
  isValidYearMonth,
} = require('../services/deepavaliService');
const { buildSchemeLedgerWorkbook } = require('../services/schemeLedgerExcelService');

const router = express.Router();
router.use(authenticate);

function formatDateOnly(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

async function loadEvaluatedMembers(pool, { planId = null, search = '', memberId = null } = {}) {
  const req = pool.request();
  const conditions = [];
  if (planId) {
    req.input('plan_id', sql.Int, Number(planId));
    conditions.push('m.plan_id = @plan_id');
  }
  if (memberId) {
    req.input('member_id', sql.Int, Number(memberId));
    conditions.push('m.id = @member_id');
  }
  if (search && search.trim()) {
    req.input('search', sql.NVarChar(150), `%${search.trim()}%`);
    conditions.push('(m.card_number LIKE @search OR m.customer_name LIKE @search OR m.mobile_number LIKE @search)');
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const membersRes = await req.query(`
    SELECT m.*,
           p.plan_name, p.plan_code, p.start_month, p.total_months, p.weeks_per_month,
           p.total_weeks, p.schedule_mode, p.collection_weekday,
           p.weekly_amount, p.monthly_amount, p.total_customer_deposit,
           p.completion_bonus, p.total_maturity_value, p.default_penalty_amount, p.max_lucky_prizes,
           p.status AS plan_status
    FROM dbo.deepavali_members m
    JOIN dbo.deepavali_plans p ON p.id = m.plan_id
    ${whereClause}
    ORDER BY m.id DESC
  `);

  const members = membersRes.recordset;
  if (members.length === 0) return [];

  const memberIds = members.map((m) => m.id);
  const slotsRes = await pool.request().query(`
    SELECT * FROM dbo.deepavali_week_slots
    WHERE member_id IN (${memberIds.join(',')})
    ORDER BY week_number ASC
  `);

  const slotsByMember = new Map();
  for (const s of slotsRes.recordset) {
    if (!slotsByMember.has(s.member_id)) slotsByMember.set(s.member_id, []);
    slotsByMember.get(s.member_id).push({
      ...s,
      due_amount: Number(s.due_amount),
      paid_amount: Number(s.paid_amount),
      due_date: formatDateOnly(s.due_date),
      paid_date: formatDateOnly(s.paid_date),
    });
  }

  const refYm = getCurrentYm();
  return members.map((m) => {
    const slots = slotsByMember.get(m.id) || [];
    const evalSummary = evaluateMemberStatus(m, slots, m.status, refYm);
    return {
      id: m.id,
      plan_id: m.plan_id,
      plan_name: m.plan_name,
      plan_code: m.plan_code,
      start_month: m.start_month,
      schedule_mode: m.schedule_mode || 'FIXED',
      collection_weekday: Number(m.collection_weekday ?? 0),
      weekly_amount: Number(m.weekly_amount),
      monthly_amount: Number(m.monthly_amount),
      total_maturity_value: Number(m.total_maturity_value),
      completion_bonus: Number(m.completion_bonus),
      default_penalty_amount: Number(m.default_penalty_amount),
      max_lucky_prizes: m.max_lucky_prizes,
      card_number: m.card_number,
      customer_name: m.customer_name,
      mobile_number: m.mobile_number,
      address: m.address,
      join_date: formatDateOnly(m.join_date),
      nominee_name: m.nominee_name,
      nominee_phone: m.nominee_phone,
      remarks: m.remarks,
      status: m.status,
      created_by_name: m.created_by_name,
      created_at: m.created_at,
      evaluation: evalSummary,
      slots,
    };
  });
}

router.get('/dashboard', checkPermission('DEEPAVALI_DASHBOARD', 'CanView'), async (req, res) => {
  const { planId = '', range = '30d' } = req.query;
  const parsedPlanId = planId ? Number(planId) : null;
  const pool = await getPool();

  const plansRes = await pool.request().query('SELECT * FROM dbo.deepavali_plans ORDER BY id DESC');
  const allPlans = plansRes.recordset.map((p) => ({
    ...p,
    weekly_amount: Number(p.weekly_amount),
    monthly_amount: Number(p.monthly_amount),
    total_customer_deposit: Number(p.total_customer_deposit),
    completion_bonus: Number(p.completion_bonus),
    total_maturity_value: Number(p.total_maturity_value),
    default_penalty_amount: Number(p.default_penalty_amount),
  }));

  const evaluatedMembers = await loadEvaluatedMembers(pool, parsedPlanId ? { planId: parsedPlanId } : {});
  const todayStr = getLocalDateStr();

  let fromDateStr = null;
  if (range === '7d' || range === '30d' || range === '90d') {
    const days = range === '7d' ? 6 : range === '30d' ? 29 : 89;
    const d = new Date();
    d.setDate(d.getDate() - days);
    fromDateStr = getLocalDateStr(d);
  }

  const colReq = pool.request();
  const colConds = ['c.is_deleted = 0'];
  if (parsedPlanId) {
    colReq.input('plan_id', sql.Int, parsedPlanId);
    colConds.push('c.plan_id = @plan_id');
  }
  const allColsDetailRes = await colReq.query(`
    SELECT c.*, m.card_number, m.customer_name, p.plan_code, p.plan_name
    FROM dbo.deepavali_collections c
    JOIN dbo.deepavali_members m ON m.id = c.member_id
    JOIN dbo.deepavali_plans p ON p.id = c.plan_id
    WHERE ${colConds.join(' AND ')}
    ORDER BY c.collection_date ASC, c.id ASC
  `);

  const luckyReq = pool.request();
  if (parsedPlanId) luckyReq.input('plan_id', sql.Int, parsedPlanId);
  const luckyRes = await luckyReq.query(`
    SELECT delivery_status, COUNT(*) AS cnt, ISNULL(SUM(estimated_value), 0) AS val
    FROM dbo.deepavali_lucky_draws
    ${parsedPlanId ? 'WHERE plan_id = @plan_id' : ''}
    GROUP BY delivery_status
  `);

  const todayModes = { CASH: 0, UPI: 0, BANK: 0, total: 0, count: 0 };
  const paymentModeSplit = { CASH: 0, UPI: 0, BANK: 0 };
  const dailyMap = new Map();
  const staffMap = new Map();
  let overallCollected = 0;
  let rangeCollected = 0;
  let totalReceipts = 0;

  const formattedCollections = allColsDetailRes.recordset.map((c) => {
    const dt = formatDateOnly(c.collection_date);
    const amt = Number(c.amount_received);
    const mode = c.payment_mode;
    overallCollected += amt;
    totalReceipts += 1;

    if (dt === todayStr) {
      todayModes[mode] = (todayModes[mode] || 0) + amt;
      todayModes.total += amt;
      todayModes.count += 1;
    }

    if (!fromDateStr || dt >= fromDateStr) {
      rangeCollected += amt;
      paymentModeSplit[mode] = (paymentModeSplit[mode] || 0) + amt;
      if (!dailyMap.has(dt)) {
        dailyMap.set(dt, { date: dt, CASH: 0, UPI: 0, BANK: 0, total: 0, count: 0 });
      }
      const bucket = dailyMap.get(dt);
      bucket[mode] = (bucket[mode] || 0) + amt;
      bucket.total += amt;
      bucket.count += 1;

      const staffKey = String(c.created_by_name || 'Staff').trim() || 'Staff';
      if (!staffMap.has(staffKey)) {
        staffMap.set(staffKey, { staffName: staffKey, CASH: 0, UPI: 0, BANK: 0, total: 0, receipts: 0 });
      }
      const sb = staffMap.get(staffKey);
      sb[mode] = (sb[mode] || 0) + amt;
      sb.total += amt;
      sb.receipts += 1;
    }

    return {
      ...c,
      collection_date: dt,
      amount_received: amt,
    };
  });

  const dailyTrend = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));
  const staffBreakdown = Array.from(staffMap.values()).sort((a, b) => b.total - a.total);

  let activeMembers = 0;
  let ongoingMembers = 0;
  let settledMembers = 0;
  let defaultedMembers = 0;
  let completed48Members = 0;
  let projectedMaturityLiability = 0;
  let projectedBonusTotal = 0;
  let expectedTotalDeposit = 0;
  let defaultAtRiskPaid = 0;

  const weekBuckets = [
    { label: '0-12 Wks', count: 0, color: '#94a3b8' },
    { label: '13-24 Wks', count: 0, color: '#38bdf8' },
    { label: '25-36 Wks', count: 0, color: '#818cf8' },
    { label: '37-47 Wks', count: 0, color: '#f59e0b' },
    { label: '48 Done', count: 0, color: '#10b981' },
  ];

  const planPerfMap = new Map();
  for (const p of allPlans) {
    if (parsedPlanId && p.id !== parsedPlanId) continue;
    planPerfMap.set(p.id, {
      id: p.id,
      plan_name: p.plan_name,
      plan_code: p.plan_code,
      status: p.status,
      members: 0,
      collected: 0,
      expected: 0,
      maturity: 0,
      defaults: 0,
    });
  }

  for (const m of evaluatedMembers) {
    expectedTotalDeposit += m.evaluation.totalDue;
    const pPerf = planPerfMap.get(m.plan_id);
    if (pPerf) {
      pPerf.members += 1;
      pPerf.collected += m.evaluation.totalPaid;
      pPerf.expected += m.evaluation.totalDue;
      pPerf.maturity += m.total_maturity_value;
      if (m.status !== 'SETTLED' && m.evaluation.isTwoMonthDefault) pPerf.defaults += 1;
    }

    const pw = m.evaluation.paidWeeks;
    if (pw >= m.evaluation.totalWeeks) weekBuckets[4].count += 1;
    else if (pw >= 37) weekBuckets[3].count += 1;
    else if (pw >= 25) weekBuckets[2].count += 1;
    else if (pw >= 13) weekBuckets[1].count += 1;
    else weekBuckets[0].count += 1;

    if (m.status === 'SETTLED') {
      settledMembers += 1;
    } else {
      activeMembers += 1;
      if (m.evaluation.isTwoMonthDefault) {
        defaultedMembers += 1;
        defaultAtRiskPaid += m.evaluation.totalPaid;
        projectedMaturityLiability += Math.max(0, m.evaluation.totalPaid - m.default_penalty_amount);
      } else if (m.evaluation.isFullyPaid) {
        completed48Members += 1;
        projectedBonusTotal += m.completion_bonus;
        projectedMaturityLiability += m.total_maturity_value;
      } else {
        ongoingMembers += 1;
        projectedBonusTotal += m.completion_bonus;
        projectedMaturityLiability += m.total_maturity_value;
      }
    }
  }

  const planPerformance = Array.from(planPerfMap.values()).map((pp) => ({
    ...pp,
    collected: Number(pp.collected.toFixed(2)),
    expected: Number(pp.expected.toFixed(2)),
    progressPct: pp.expected > 0 ? Math.min(100, Math.round((pp.collected / pp.expected) * 100)) : 0,
  }));

  let luckyDelivered = 0;
  let luckyPending = 0;
  let luckyValue = 0;
  for (const lr of luckyRes.recordset) {
    if (lr.delivery_status === 'DELIVERED') luckyDelivered += Number(lr.cnt || 0);
    else luckyPending += Number(lr.cnt || 0);
    luckyValue += Number(lr.val || 0);
  }

  const visiblePlans = parsedPlanId ? allPlans.filter((p) => p.id === parsedPlanId) : allPlans;

  res.json({
    plans: allPlans.map((p) => ({ id: p.id, plan_name: p.plan_name, plan_code: p.plan_code, status: p.status })),
    stats: {
      totalPlans: visiblePlans.length,
      activePlans: visiblePlans.filter((p) => p.status === 'ACTIVE').length,
      totalMembers: evaluatedMembers.length,
      activeMembers,
      ongoingMembers,
      settledMembers,
      defaultedMembers,
      completed48Members,
      defaultAtRiskPaid: Number(defaultAtRiskPaid.toFixed(2)),
      todayCollection: todayModes,
      overallCollected: Number(overallCollected.toFixed(2)),
      rangeCollected: Number(rangeCollected.toFixed(2)),
      expectedTotalDeposit: Number(expectedTotalDeposit.toFixed(2)),
      collectionProgressPct: expectedTotalDeposit > 0 ? Math.min(100, Math.round((overallCollected / expectedTotalDeposit) * 100)) : 0,
      totalReceipts,
      projectedMaturityLiability: Number(projectedMaturityLiability.toFixed(2)),
      projectedBonusTotal: Number(projectedBonusTotal.toFixed(2)),
      luckyDraws: { total: luckyDelivered + luckyPending, delivered: luckyDelivered, pending: luckyPending, value: luckyValue },
    },
    charts: {
      dailyTrend,
      paymentModeSplit,
      cardStatusSplit: [
        { label: 'Ongoing', value: ongoingMembers, color: '#0ea5e9' },
        { label: 'Completed (Full)', value: completed48Members, color: '#10b981' },
        { label: '2-Month Default', value: defaultedMembers, color: '#ef4444' },
        { label: 'Settled', value: settledMembers, color: '#8b5cf6' },
      ],
      planPerformance,
      weekBuckets,
      staffBreakdown,
    },
    defaultedList: evaluatedMembers.filter((m) => m.status !== 'SETTLED' && m.evaluation.isTwoMonthDefault).slice(0, 10),
    recentCollections: formattedCollections.slice(-8).reverse(),
  });
});

router.get('/plans', requirePermission('plans', 'view'), async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT p.*,
           (SELECT COUNT(*) FROM dbo.deepavali_members m WHERE m.plan_id = p.id) AS member_count
    FROM dbo.deepavali_plans p
    ORDER BY p.id DESC
  `);
  res.json(
    result.recordset.map((p) => ({
      ...p,
      schedule_mode: p.schedule_mode || 'FIXED',
      collection_weekday: Number(p.collection_weekday ?? 0),
      weekly_amount: Number(p.weekly_amount),
      monthly_amount: Number(p.monthly_amount),
      total_customer_deposit: Number(p.total_customer_deposit),
      completion_bonus: Number(p.completion_bonus),
      total_maturity_value: Number(p.total_maturity_value),
      default_penalty_amount: Number(p.default_penalty_amount),
    }))
  );
});

router.post('/plans', requirePermission('plans', 'add'), async (req, res) => {
  const {
    planName,
    planCode,
    startMonth,
    totalMonths = 12,
    weeksPerMonth = 4,
    totalWeeks,
    scheduleMode = 'FIXED',
    collectionWeekday = 0,
    weeklyAmount,
    completionBonus = 0,
    totalMaturityValue,
    defaultPenaltyAmount,
    maxLuckyPrizes = 10,
    status = 'ACTIVE',
  } = req.body || {};

  if (!planName || !startMonth || weeklyAmount === undefined || weeklyAmount === '') {
    return res.status(400).json({ error: 'Plan Name, Start Month, and Weekly Amount are required' });
  }
  const cleanStartMonth = String(startMonth).trim().slice(0, 7);
  if (!isValidYearMonth(cleanStartMonth)) {
    return res.status(400).json({ error: 'Start Month must be in valid YYYY-MM format (e.g. 2026-11)' });
  }

  const cleanScheduleMode = String(scheduleMode || 'FIXED').toUpperCase() === 'CALENDAR' ? 'CALENDAR' : 'FIXED';
  const weekdayNum = Math.max(0, Math.min(6, parseInt(collectionWeekday, 10) || 0));
  const monthsCount = parseInt(totalMonths, 10) || 12;
  const weeksPerM = cleanScheduleMode === 'CALENDAR' ? 4 : (parseInt(weeksPerMonth, 10) || 4);
  const computedTotalWeeks =
    cleanScheduleMode === 'CALENDAR'
      ? getCalendarMonthBreakdown(cleanStartMonth, monthsCount, weekdayNum).totalWeeks
      : (parseInt(totalWeeks, 10) || monthsCount * weeksPerM);
  const wkAmt = Number(weeklyAmount);
  const bonusAmt = Number(completionBonus || 0);
  const maxPrizes = parseInt(maxLuckyPrizes, 10) || 10;

  if (!Number.isFinite(wkAmt) || wkAmt <= 0) {
    return res.status(400).json({ error: 'Weekly Deposit Amount must be greater than 0' });
  }
  if (monthsCount < 1 || monthsCount > 36 || weeksPerM < 1 || weeksPerM > 5 || computedTotalWeeks < 1 || computedTotalWeeks > 200) {
    return res.status(400).json({ error: 'Duration must be between 1-36 months and 1-5 weeks/month' });
  }
  if (!Number.isFinite(bonusAmt) || bonusAmt < 0) {
    return res.status(400).json({ error: 'Completion Bonus cannot be negative' });
  }
  if (maxPrizes < 1 || maxPrizes > 100) {
    return res.status(400).json({ error: 'Max Lucky Draw Prizes must be between 1 and 100' });
  }

  const monthlyAmt = Number((wkAmt * weeksPerM).toFixed(2));
  const totalDeposit = Number((wkAmt * computedTotalWeeks).toFixed(2));
  const maturityVal =
    totalMaturityValue !== undefined && totalMaturityValue !== ''
      ? Number(totalMaturityValue)
      : Number((totalDeposit + bonusAmt).toFixed(2));
  const penaltyAmt =
    defaultPenaltyAmount !== undefined && defaultPenaltyAmount !== ''
      ? Number(defaultPenaltyAmount)
      : monthlyAmt;

  if (!Number.isFinite(maturityVal) || maturityVal <= 0 || !Number.isFinite(penaltyAmt) || penaltyAmt < 0) {
    return res.status(400).json({ error: 'Maturity Value must be positive and Penalty cannot be negative' });
  }

  const finalCode =
    (planCode && String(planCode).trim().toUpperCase()) ||
    `DL-${startMonth.slice(0, 4)}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;

  const pool = await getPool();
  const dup = await pool
    .request()
    .input('plan_code', sql.NVarChar(40), finalCode)
    .query('SELECT id FROM dbo.deepavali_plans WHERE plan_code = @plan_code');
  if (dup.recordset.length > 0) {
    return res.status(409).json({ error: `Plan code "${finalCode}" already exists` });
  }

  const inserted = await pool
    .request()
    .input('plan_name', sql.NVarChar(150), String(planName).trim())
    .input('plan_code', sql.NVarChar(40), finalCode)
    .input('start_month', sql.Char(7), String(startMonth).slice(0, 7))
    .input('total_months', sql.Int, monthsCount)
    .input('weeks_per_month', sql.Int, weeksPerM)
    .input('total_weeks', sql.Int, computedTotalWeeks)
    .input('schedule_mode', sql.NVarChar(20), cleanScheduleMode)
    .input('collection_weekday', sql.Int, weekdayNum)
    .input('weekly_amount', sql.Decimal(12, 2), wkAmt)
    .input('monthly_amount', sql.Decimal(12, 2), monthlyAmt)
    .input('total_customer_deposit', sql.Decimal(12, 2), totalDeposit)
    .input('completion_bonus', sql.Decimal(12, 2), bonusAmt)
    .input('total_maturity_value', sql.Decimal(12, 2), maturityVal)
    .input('default_penalty_amount', sql.Decimal(12, 2), penaltyAmt)
    .input('max_lucky_prizes', sql.Int, parseInt(maxLuckyPrizes, 10) || 10)
    .input('status', sql.NVarChar(20), status === 'CLOSED' ? 'CLOSED' : 'ACTIVE')
    .input('created_by_name', sql.NVarChar(120), req.user.fullName)
    .query(`
      INSERT INTO dbo.deepavali_plans (
        plan_name, plan_code, start_month, total_months, weeks_per_month, total_weeks,
        schedule_mode, collection_weekday,
        weekly_amount, monthly_amount, total_customer_deposit, completion_bonus,
        total_maturity_value, default_penalty_amount, max_lucky_prizes, status, created_by_name
      )
      OUTPUT INSERTED.*
      VALUES (
        @plan_name, @plan_code, @start_month, @total_months, @weeks_per_month, @total_weeks,
        @schedule_mode, @collection_weekday,
        @weekly_amount, @monthly_amount, @total_customer_deposit, @completion_bonus,
        @total_maturity_value, @default_penalty_amount, @max_lucky_prizes, @status, @created_by_name
      )
    `);

  await recordAuditLog({
    module: 'PLANS',
    action: 'CREATE_PLAN',
    entityType: 'PLAN',
    entityId: inserted.recordset[0].id,
    summary: `Created plan ${planName} (${finalCode})`,
    user: req.user,
  });

  res.status(201).json(inserted.recordset[0]);
});

router.put('/plans/:id', requirePermission('plans', 'edit'), async (req, res) => {
  const planId = parseInt(req.params.id, 10);
  const {
    planName,
    startMonth,
    totalMonths,
    weeksPerMonth,
    totalWeeks,
    scheduleMode,
    collectionWeekday,
    weeklyAmount,
    completionBonus,
    totalMaturityValue,
    defaultPenaltyAmount,
    maxLuckyPrizes,
    status,
  } = req.body || {};

  const pool = await getPool();
  const existingRes = await pool
    .request()
    .input('id', sql.Int, planId)
    .query('SELECT * FROM dbo.deepavali_plans WHERE id = @id');

  if (existingRes.recordset.length === 0) {
    return res.status(404).json({ error: 'Plan not found' });
  }
  const cur = existingRes.recordset[0];
  const memberCheck = await pool
    .request()
    .input('plan_id', sql.Int, planId)
    .query('SELECT COUNT(*) AS cnt FROM dbo.deepavali_members WHERE plan_id = @plan_id');
  const hasMembers = Number(memberCheck.recordset[0]?.cnt || 0) > 0;

  const wkAmt = weeklyAmount !== undefined ? Number(weeklyAmount) : Number(cur.weekly_amount);
  const nextScheduleMode = scheduleMode !== undefined
    ? (String(scheduleMode).toUpperCase() === 'CALENDAR' ? 'CALENDAR' : 'FIXED')
    : (cur.schedule_mode || 'FIXED');
  const nextWeekday = collectionWeekday !== undefined
    ? Math.max(0, Math.min(6, parseInt(collectionWeekday, 10) || 0))
    : Number(cur.collection_weekday ?? 0);
  const wkPerM = nextScheduleMode === 'CALENDAR' ? 4 : (weeksPerMonth !== undefined ? Number(weeksPerMonth) : cur.weeks_per_month);
  const mCount = totalMonths !== undefined ? Number(totalMonths) : cur.total_months;
  const nextStartMonth = startMonth ? String(startMonth).trim().slice(0, 7) : cur.start_month;
  const tWeeks = nextScheduleMode === 'CALENDAR'
    ? getCalendarMonthBreakdown(nextStartMonth, mCount, nextWeekday).totalWeeks
    : (totalWeeks !== undefined ? Number(totalWeeks) : cur.total_weeks);

  if (!isValidYearMonth(nextStartMonth)) {
    return res.status(400).json({ error: 'Start Month must be in valid YYYY-MM format' });
  }
  if (!Number.isFinite(wkAmt) || wkAmt <= 0 || mCount < 1 || wkPerM < 1 || tWeeks < 1) {
    return res.status(400).json({ error: 'Weekly Amount and duration values must be positive' });
  }

  if (
    hasMembers &&
    (wkAmt !== Number(cur.weekly_amount) ||
      nextScheduleMode !== String(cur.schedule_mode || 'FIXED').toUpperCase() ||
      (nextScheduleMode === 'CALENDAR' && nextWeekday !== Number(cur.collection_weekday ?? 0)) ||
      wkPerM !== Number(cur.weeks_per_month) ||
      mCount !== Number(cur.total_months) ||
      tWeeks !== Number(cur.total_weeks) ||
      nextStartMonth !== String(cur.start_month).trim())
  ) {
    return res.status(409).json({
      error: 'Safety Lock: Members already exist in this plan — weekly amount, duration, schedule mode, and start month cannot be modified.',
    });
  }

  const monthlyAmt = Number((wkAmt * wkPerM).toFixed(2));
  const totalDeposit = Number((wkAmt * tWeeks).toFixed(2));
  const bonusAmt = completionBonus !== undefined ? Number(completionBonus) : Number(cur.completion_bonus);
  const maturityVal =
    totalMaturityValue !== undefined ? Number(totalMaturityValue) : Number((totalDeposit + bonusAmt).toFixed(2));
  const penaltyAmt =
    defaultPenaltyAmount !== undefined ? Number(defaultPenaltyAmount) : Number(cur.default_penalty_amount);

  if (!Number.isFinite(bonusAmt) || bonusAmt < 0 || !Number.isFinite(penaltyAmt) || penaltyAmt < 0 || !Number.isFinite(maturityVal) || maturityVal <= 0) {
    return res.status(400).json({ error: 'Bonus/Penalty cannot be negative and Maturity Value must be positive' });
  }

  await pool
    .request()
    .input('id', sql.Int, planId)
    .input('plan_name', sql.NVarChar(150), planName ? String(planName).trim() : cur.plan_name)
    .input('start_month', sql.Char(7), startMonth ? String(startMonth).slice(0, 7) : cur.start_month)
    .input('total_months', sql.Int, mCount)
    .input('weeks_per_month', sql.Int, wkPerM)
    .input('total_weeks', sql.Int, tWeeks)
    .input('schedule_mode', sql.NVarChar(20), nextScheduleMode)
    .input('collection_weekday', sql.Int, nextWeekday)
    .input('weekly_amount', sql.Decimal(12, 2), wkAmt)
    .input('monthly_amount', sql.Decimal(12, 2), monthlyAmt)
    .input('total_customer_deposit', sql.Decimal(12, 2), totalDeposit)
    .input('completion_bonus', sql.Decimal(12, 2), bonusAmt)
    .input('total_maturity_value', sql.Decimal(12, 2), maturityVal)
    .input('default_penalty_amount', sql.Decimal(12, 2), penaltyAmt)
    .input('max_lucky_prizes', sql.Int, maxLuckyPrizes !== undefined ? Number(maxLuckyPrizes) : cur.max_lucky_prizes)
    .input('status', sql.NVarChar(20), status === 'CLOSED' ? 'CLOSED' : 'ACTIVE')
    .query(`
      UPDATE dbo.deepavali_plans
      SET plan_name = @plan_name,
          start_month = @start_month,
          total_months = @total_months,
          weeks_per_month = @weeks_per_month,
          total_weeks = @total_weeks,
          schedule_mode = @schedule_mode,
          collection_weekday = @collection_weekday,
          weekly_amount = @weekly_amount,
          monthly_amount = @monthly_amount,
          total_customer_deposit = @total_customer_deposit,
          completion_bonus = @completion_bonus,
          total_maturity_value = @total_maturity_value,
          default_penalty_amount = @default_penalty_amount,
          max_lucky_prizes = @max_lucky_prizes,
          status = @status,
          updated_at = SYSDATETIME()
      WHERE id = @id
    `);

  await recordAuditLog({
    module: 'PLANS',
    action: 'UPDATE_PLAN',
    entityType: 'PLAN',
    entityId: planId,
    summary: `Updated plan ${planName || cur.plan_name}`,
    user: req.user,
  });

  res.json({ success: true });
});

router.delete('/plans/:id', requirePermission('plans', 'delete'), async (req, res) => {
  const planId = parseInt(req.params.id, 10);
  const pool = await getPool();
  const memberCheck = await pool
    .request()
    .input('plan_id', sql.Int, planId)
    .query('SELECT COUNT(*) AS cnt FROM dbo.deepavali_members WHERE plan_id = @plan_id');

  if (memberCheck.recordset[0].cnt > 0) {
    return res.status(409).json({
      error: 'Safety Lock: Customers already joined this plan. Delete blocked!',
    });
  }

  await pool.request().input('id', sql.Int, planId).query('DELETE FROM dbo.deepavali_plans WHERE id = @id');
  await recordAuditLog({
    module: 'PLANS',
    action: 'DELETE_PLAN',
    entityType: 'PLAN',
    entityId: planId,
    summary: `Deleted plan #${planId}`,
    user: req.user,
  });

  res.json({ success: true });
});

router.get('/members', requirePermission('members', 'view'), async (req, res) => {
  const { planId, search } = req.query;
  const pool = await getPool();
  const list = await loadEvaluatedMembers(pool, { planId, search });
  res.json(list.map(({ slots, ...summary }) => ({ ...summary })));
});

router.get('/members/next-card/:planId', requirePermission('members', 'view'), async (req, res) => {
  const planId = parseInt(req.params.planId, 10);
  const pool = await getPool();
  const countRes = await pool
    .request()
    .input('plan_id', sql.Int, planId)
    .query('SELECT COUNT(*) AS cnt FROM dbo.deepavali_members WHERE plan_id = @plan_id');
  const nextNum = Number(countRes.recordset[0].cnt || 0) + 1;
  res.json({ suggestedCardNumber: `DJ-${String(nextNum).padStart(3, '0')}` });
});

router.get('/members/:id/card', requirePermission('members', 'view'), async (req, res) => {
  const memberId = parseInt(req.params.id, 10);
  const pool = await getPool();
  const list = await loadEvaluatedMembers(pool, { memberId });
  if (list.length === 0) {
    return res.status(404).json({ error: 'Member card not found' });
  }
  const member = list[0];

  const colsRes = await pool
    .request()
    .input('member_id', sql.Int, memberId)
    .query(`
      SELECT * FROM dbo.deepavali_collections
      WHERE member_id = @member_id AND is_deleted = 0
      ORDER BY collection_date DESC, id DESC
    `);

  res.json({
    ...member,
    collections: colsRes.recordset.map((c) => ({
      ...c,
      collection_date: formatDateOnly(c.collection_date),
      amount_received: Number(c.amount_received),
    })),
  });
});

router.post('/members', requirePermission('members', 'add'), async (req, res) => {
  const {
    planId,
    cardNumber,
    customerName,
    mobileNumber,
    address = '',
    joinDate,
    nomineeName = '',
    nomineePhone = '',
    remarks = '',
  } = req.body || {};

  if (!planId || !cardNumber || !customerName || !mobileNumber) {
    return res.status(400).json({ error: 'Plan, Card Number, Customer Name, and Mobile Number are required' });
  }

  const cleanMobile = String(mobileNumber).replace(/\D/g, '');
  if (cleanMobile.length !== 10) {
    return res.status(400).json({ error: 'Mobile Number must be exactly 10 digits' });
  }
  const cleanNomineePhone = String(nomineePhone || '').replace(/\D/g, '');
  if (nomineePhone && cleanNomineePhone.length !== 10) {
    return res.status(400).json({ error: 'Nominee Phone must be 10 digits if entered' });
  }

  const cleanCard = String(cardNumber).trim().toUpperCase();
  const finalJoinDate = joinDate || getLocalDateStr();
  if (finalJoinDate > getLocalDateStr()) {
    return res.status(400).json({ error: 'Join Date cannot be in the future' });
  }
  const pool = await getPool();

  const planRes = await pool
    .request()
    .input('id', sql.Int, Number(planId))
    .query('SELECT * FROM dbo.deepavali_plans WHERE id = @id');

  if (planRes.recordset.length === 0) {
    return res.status(404).json({ error: 'Selected plan not found' });
  }
  const plan = planRes.recordset[0];
  if (plan.status !== 'ACTIVE') {
    return res.status(409).json({ error: `Plan "${plan.plan_name}" is CLOSED. New members cannot be enrolled.` });
  }

  const dupCheck = await pool
    .request()
    .input('plan_id', sql.Int, Number(planId))
    .input('card_number', sql.NVarChar(40), cleanCard)
    .query('SELECT id FROM dbo.deepavali_members WHERE plan_id = @plan_id AND card_number = @card_number');

  if (dupCheck.recordset.length > 0) {
    return res.status(409).json({ error: `Card Number "${cleanCard}" already exists in this plan` });
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const memberIns = await new sql.Request(tx)
      .input('plan_id', sql.Int, Number(planId))
      .input('card_number', sql.NVarChar(40), cleanCard)
      .input('customer_name', sql.NVarChar(150), String(customerName).trim())
      .input('mobile_number', sql.NVarChar(15), cleanMobile)
      .input('address', sql.NVarChar(400), String(address || '').trim())
      .input('join_date', sql.Date, finalJoinDate)
      .input('nominee_name', sql.NVarChar(120), String(nomineeName || '').trim())
      .input('nominee_phone', sql.NVarChar(20), String(nomineePhone || '').trim())
      .input('remarks', sql.NVarChar(300), String(remarks || '').trim())
      .input('created_by_name', sql.NVarChar(120), req.user.fullName)
      .query(`
        INSERT INTO dbo.deepavali_members (
          plan_id, card_number, customer_name, mobile_number, address,
          join_date, nominee_name, nominee_phone, remarks, created_by_name
        )
        OUTPUT INSERTED.*
        VALUES (
          @plan_id, @card_number, @customer_name, @mobile_number, @address,
          @join_date, @nominee_name, @nominee_phone, @remarks, @created_by_name
        )
      `);

    const member = memberIns.recordset[0];
    const slots = buildPlanWeekCalendar(plan);

    if (slots.length > 0) {
      await new sql.Request(tx)
        .input('member_id', sql.Int, member.id)
        .input('plan_id', sql.Int, plan.id)
        .input('slotsJson', sql.NVarChar(sql.MAX), JSON.stringify(slots))
        .query(`
          INSERT INTO dbo.deepavali_week_slots (
            member_id, plan_id, week_number, month_number, week_in_month,
            due_month_label, due_month_ym, due_date, due_amount
          )
          SELECT
            @member_id, @plan_id, j.week_number, j.month_number, j.week_in_month,
            j.due_month_label, j.due_month_ym, j.due_date, j.due_amount
          FROM OPENJSON(@slotsJson) WITH (
            week_number INT '$.week_number',
            month_number INT '$.month_number',
            week_in_month INT '$.week_in_month',
            due_month_label NVARCHAR(20) '$.due_month_label',
            due_month_ym CHAR(7) '$.due_month_ym',
            due_date DATE '$.due_date',
            due_amount DECIMAL(12,2) '$.due_amount'
          ) j
        `);
    }

    await tx.commit();

    await recordAuditLog({
      module: 'MEMBERS',
      action: 'CREATE_MEMBER',
      entityType: 'MEMBER',
      entityId: member.id,
      summary: `Enrolled card ${cleanCard} - ${customerName} (${slots.length} week slots generated)`,
      user: req.user,
    });

    res.status(201).json({ ...member, generatedWeeks: slots.length });
  } catch (err) {
    await tx.rollback();
    throw err;
  }
});

router.put('/members/:id', requirePermission('members', 'edit'), async (req, res) => {
  const memberId = parseInt(req.params.id, 10);
  const { customerName, mobileNumber, address, nomineeName, nomineePhone, remarks } = req.body || {};

  if (mobileNumber !== undefined) {
    const cleanMobile = String(mobileNumber).replace(/\D/g, '');
    if (cleanMobile.length !== 10) {
      return res.status(400).json({ error: 'Mobile Number must be exactly 10 digits' });
    }
  }
  if (nomineePhone && String(nomineePhone).replace(/\D/g, '').length !== 10) {
    return res.status(400).json({ error: 'Nominee Phone must be 10 digits if entered' });
  }

  const pool = await getPool();
  const existRes = await pool.request().input('id', sql.Int, memberId).query('SELECT id FROM dbo.deepavali_members WHERE id = @id');
  if (existRes.recordset.length === 0) {
    return res.status(404).json({ error: 'Member card not found' });
  }

  await pool
    .request()
    .input('id', sql.Int, memberId)
    .input('customer_name', sql.NVarChar(150), customerName ? String(customerName).trim() : null)
    .input('mobile_number', sql.NVarChar(15), mobileNumber ? String(mobileNumber).replace(/\D/g, '') : null)
    .input('address', sql.NVarChar(400), address || '')
    .input('nominee_name', sql.NVarChar(120), nomineeName || '')
    .input('nominee_phone', sql.NVarChar(20), nomineePhone ? String(nomineePhone).replace(/\D/g, '') : '')
    .input('remarks', sql.NVarChar(300), remarks || '')
    .query(`
      UPDATE dbo.deepavali_members
      SET customer_name = COALESCE(@customer_name, customer_name),
          mobile_number = COALESCE(@mobile_number, mobile_number),
          address = @address,
          nominee_name = @nominee_name,
          nominee_phone = @nominee_phone,
          remarks = @remarks
      WHERE id = @id
    `);

  await recordAuditLog({
    module: 'MEMBERS',
    action: 'UPDATE_MEMBER',
    entityType: 'MEMBER',
    entityId: memberId,
    summary: `Updated member #${memberId}`,
    user: req.user,
  });

  res.json({ success: true });
});

router.delete('/members/:id', requirePermission('members', 'delete'), async (req, res) => {
  const memberId = parseInt(req.params.id, 10);
  const pool = await getPool();

  const memRes = await pool.request().input('id', sql.Int, memberId).query('SELECT id, card_number, status FROM dbo.deepavali_members WHERE id = @id');
  if (memRes.recordset.length === 0) {
    return res.status(404).json({ error: 'Member card not found' });
  }
  if (memRes.recordset[0].status === 'SETTLED') {
    return res.status(409).json({ error: 'Safety Lock: Settled cards cannot be deleted.' });
  }

  const colCheck = await pool
    .request()
    .input('member_id', sql.Int, memberId)
    .query('SELECT COUNT(*) AS cnt FROM dbo.deepavali_collections WHERE member_id = @member_id AND is_deleted = 0');
  if (Number(colCheck.recordset[0]?.cnt || 0) > 0) {
    return res.status(409).json({ error: 'Safety Lock: Receipts exist for this card. Delete receipts first before removing card.' });
  }

  const ldCheck = await pool
    .request()
    .input('member_id', sql.Int, memberId)
    .query('SELECT COUNT(*) AS cnt FROM dbo.deepavali_lucky_draws WHERE member_id = @member_id');
  if (Number(ldCheck.recordset[0]?.cnt || 0) > 0) {
    return res.status(409).json({ error: 'Safety Lock: Lucky Draw entry exists for this card.' });
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input('member_id', sql.Int, memberId)
      .query('DELETE FROM dbo.deepavali_collections WHERE member_id = @member_id AND is_deleted = 1');
    await new sql.Request(tx).input('id', sql.Int, memberId).query('DELETE FROM dbo.deepavali_members WHERE id = @id');
    await tx.commit();
  } catch (err) {
    await tx.rollback();
    throw err;
  }
  res.json({ success: true });
});

router.get('/collections', requirePermission('collections', 'view'), async (req, res) => {
  const { planId, memberId, fromDate, toDate, mode } = req.query;
  const pool = await getPool();
  const request = pool.request();
  const conds = ['c.is_deleted = 0'];

  if (planId) {
    request.input('plan_id', sql.Int, Number(planId));
    conds.push('c.plan_id = @plan_id');
  }
  if (memberId) {
    request.input('member_id', sql.Int, Number(memberId));
    conds.push('c.member_id = @member_id');
  }
  if (fromDate) {
    request.input('from_date', sql.Date, fromDate);
    conds.push('c.collection_date >= @from_date');
  }
  if (toDate) {
    request.input('to_date', sql.Date, toDate);
    conds.push('c.collection_date <= @to_date');
  }
  if (mode && ['CASH', 'UPI', 'BANK'].includes(mode)) {
    request.input('mode', sql.NVarChar(20), mode);
    conds.push('c.payment_mode = @mode');
  }

  const result = await request.query(`
    SELECT c.*, m.card_number, m.customer_name, m.mobile_number, p.plan_name, p.plan_code
    FROM dbo.deepavali_collections c
    JOIN dbo.deepavali_members m ON m.id = c.member_id
    JOIN dbo.deepavali_plans p ON p.id = c.plan_id
    WHERE ${conds.join(' AND ')}
    ORDER BY c.collection_date DESC, c.id DESC
  `);

  res.json(
    result.recordset.map((c) => ({
      ...c,
      collection_date: formatDateOnly(c.collection_date),
      amount_received: Number(c.amount_received),
    }))
  );
});

router.post('/collections/preview', requirePermission('collections', 'view'), async (req, res) => {
  const { memberId, amountReceived } = req.body || {};
  if (!memberId) return res.status(400).json({ error: 'memberId is required' });

  const pool = await getPool();
  const slotsRes = await pool
    .request()
    .input('member_id', sql.Int, Number(memberId))
    .query('SELECT * FROM dbo.deepavali_week_slots WHERE member_id = @member_id ORDER BY week_number ASC');

  const preview = previewWaterfallAllocation(slotsRes.recordset, Number(amountReceived || 0));
  res.json(preview);
});

router.post('/collections', requirePermission('collections', 'add'), async (req, res) => {
  const { memberId, collectionDate, amountReceived, paymentMode, referenceNo = '', remarks = '', allowDefaultedRecovery = false } = req.body || {};

  const amt = Number(amountReceived);
  if (!memberId || !Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ error: 'Member and valid positive Amount Received are required' });
  }

  const mode = ['CASH', 'UPI', 'BANK'].includes(paymentMode) ? paymentMode : null;
  if (!mode) {
    return res.status(400).json({ error: 'Payment Mode must be CASH, UPI, or BANK' });
  }
  const cleanRef = mode === 'CASH' ? null : (String(referenceNo || '').trim() || null);

  const todayStr = getLocalDateStr();
  const finalDate = collectionDate || todayStr;
  if (finalDate > todayStr) {
    return res.status(400).json({ error: 'Collection Date cannot be in the future' });
  }

  const pool = await getPool();
  if (cleanRef) {
    const dupRef = await pool
      .request()
      .input('mode', sql.NVarChar(20), mode)
      .input('ref', sql.NVarChar(120), cleanRef)
      .query('SELECT receipt_no FROM dbo.deepavali_collections WHERE payment_mode = @mode AND reference_no = @ref AND is_deleted = 0');
    if (dupRef.recordset.length > 0) {
      return res.status(409).json({
        error: `Duplicate ${mode} Reference "${cleanRef}" already recorded in receipt ${dupRef.recordset[0].receipt_no}`,
      });
    }
  }
  const evalList = await loadEvaluatedMembers(pool, { memberId: Number(memberId) });
  if (evalList.length === 0) {
    return res.status(404).json({ error: 'Member card not found' });
  }
  const member = evalList[0];
  if (member.status === 'SETTLED') {
    return res.status(409).json({ error: 'Card is already SETTLED. Further collections are blocked.' });
  }

  const slotsRes = await pool
    .request()
    .input('member_id', sql.Int, member.id)
    .query('SELECT * FROM dbo.deepavali_week_slots WHERE member_id = @member_id ORDER BY week_number ASC');

  const preview = previewWaterfallAllocation(slotsRes.recordset, amt);
  if (preview.allocations.length === 0) {
    return res.status(400).json({ error: 'All 48 weeks are already fully paid for this card.' });
  }
  if (preview.unallocatedExcess > 0) {
    return res.status(400).json({
      error: `Amount exceeds remaining balance by Rs.${preview.unallocatedExcess}. Maximum payable is Rs.${amt - preview.unallocatedExcess}.`,
    });
  }

  const year = finalDate.slice(0, 4);

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const seqRes = await new sql.Request(tx).query('SELECT ISNULL(MAX(id), 0) + 1 AS next_id FROM dbo.deepavali_collections WITH (UPDLOCK, HOLDLOCK)');
    const receiptNo = `DC-${year}-${String(seqRes.recordset[0].next_id).padStart(4, '0')}`;

    const ins = await new sql.Request(tx)
      .input('receipt_no', sql.NVarChar(40), receiptNo)
      .input('member_id', sql.Int, member.id)
      .input('plan_id', sql.Int, member.plan_id)
      .input('collection_date', sql.Date, finalDate)
      .input('amount_received', sql.Decimal(12, 2), amt)
      .input('payment_mode', sql.NVarChar(20), mode)
      .input('reference_no', sql.NVarChar(120), cleanRef)
      .input('remarks', sql.NVarChar(300), String(remarks || '').trim())
      .input('allocation_summary', sql.NVarChar(sql.MAX), preview.summaryText)
      .input('created_by_name', sql.NVarChar(120), req.user.fullName)
      .query(`
        INSERT INTO dbo.deepavali_collections (
          receipt_no, member_id, plan_id, collection_date, amount_received,
          payment_mode, reference_no, remarks, allocation_summary, created_by_name
        )
        OUTPUT INSERTED.*
        VALUES (
          @receipt_no, @member_id, @plan_id, @collection_date, @amount_received,
          @payment_mode, @reference_no, @remarks, @allocation_summary, @created_by_name
        )
      `);

    const updatedSlots = await recomputeMemberSlots(tx, member.id);
    await tx.commit();

    await recordAuditLog({
      module: 'COLLECTIONS',
      action: 'CREATE_RECEIPT',
      entityType: 'COLLECTION',
      entityId: ins.recordset[0].id,
      summary: `Receipt ${receiptNo}: Rs.${amt} (${mode}) for ${member.card_number} -> ${preview.summaryText}`,
      user: req.user,
    });

    res.status(201).json({
      receipt: {
        ...ins.recordset[0],
        collection_date: formatDateOnly(ins.recordset[0].collection_date),
        amount_received: Number(ins.recordset[0].amount_received),
      },
      slots: updatedSlots,
      allocation: preview,
    });
  } catch (err) {
    await tx.rollback();
    throw err;
  }
});

router.put('/collections/:id', requirePermission('collections', 'edit'), async (req, res) => {
  const receiptId = parseInt(req.params.id, 10);
  const { collectionDate, amountReceived, paymentMode, referenceNo = '', remarks = '' } = req.body || {};

  const pool = await getPool();
  const curRes = await pool
    .request()
    .input('id', sql.Int, receiptId)
    .query('SELECT * FROM dbo.deepavali_collections WHERE id = @id AND is_deleted = 0');

  if (curRes.recordset.length === 0) {
    return res.status(404).json({ error: 'Receipt not found' });
  }
  const cur = curRes.recordset[0];

  const memberCheck = await pool
    .request()
    .input('id', sql.Int, cur.member_id)
    .query('SELECT status, card_number FROM dbo.deepavali_members WHERE id = @id');
  if (memberCheck.recordset[0]?.status === 'SETTLED') {
    return res.status(409).json({ error: 'Cannot edit receipt of a SETTLED card' });
  }

  const amt = amountReceived !== undefined ? Number(amountReceived) : Number(cur.amount_received);
  if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Amount must be positive' });

  const mode = paymentMode || cur.payment_mode;
  if (!['CASH', 'UPI', 'BANK'].includes(mode)) {
    return res.status(400).json({ error: 'Payment Mode must be CASH, UPI, or BANK' });
  }
  const rawRef = referenceNo !== undefined ? referenceNo : (cur.reference_no || '');
  const cleanRef = mode === 'CASH' ? null : (String(rawRef || '').trim() || null);

  const todayStr = getLocalDateStr();
  const nextDate = collectionDate || formatDateOnly(cur.collection_date);
  if (nextDate > todayStr) {
    return res.status(400).json({ error: 'Collection Date cannot be in the future' });
  }

  if (cleanRef) {
    const dupRef = await pool
      .request()
      .input('id', sql.Int, receiptId)
      .input('mode', sql.NVarChar(20), mode)
      .input('ref', sql.NVarChar(120), cleanRef)
      .query('SELECT receipt_no FROM dbo.deepavali_collections WHERE payment_mode = @mode AND reference_no = @ref AND is_deleted = 0 AND id <> @id');
    if (dupRef.recordset.length > 0) {
      return res.status(409).json({
        error: `Duplicate ${mode} Reference "${cleanRef}" already recorded in receipt ${dupRef.recordset[0].receipt_no}`,
      });
    }
  }

  const dueCheckRes = await pool
    .request()
    .input('member_id', sql.Int, cur.member_id)
    .input('id', sql.Int, receiptId)
    .query(`
      SELECT
        ISNULL((SELECT SUM(due_amount) FROM dbo.deepavali_week_slots WHERE member_id = @member_id), 0) AS total_due,
        ISNULL((SELECT SUM(amount_received) FROM dbo.deepavali_collections WHERE member_id = @member_id AND is_deleted = 0 AND id <> @id), 0) AS other_paid
    `);
  const totalDue = Number(dueCheckRes.recordset[0]?.total_due || 0);
  const otherPaid = Number(dueCheckRes.recordset[0]?.other_paid || 0);
  const maxAllowed = Math.max(0, Number((totalDue - otherPaid).toFixed(2)));
  if (amt > maxAllowed) {
    return res.status(400).json({
      error: `Amount exceeds remaining card balance! Maximum allowed for this receipt is Rs.${maxAllowed}.`,
    });
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input('id', sql.Int, receiptId)
      .input('collection_date', sql.Date, nextDate)
      .input('amount_received', sql.Decimal(12, 2), amt)
      .input('payment_mode', sql.NVarChar(20), mode)
      .input('reference_no', sql.NVarChar(120), cleanRef)
      .input('remarks', sql.NVarChar(300), remarks !== undefined ? remarks : cur.remarks)
      .input('updated_by_name', sql.NVarChar(120), req.user.fullName)
      .query(`
        UPDATE dbo.deepavali_collections
        SET collection_date = @collection_date,
            amount_received = @amount_received,
            payment_mode = @payment_mode,
            reference_no = @reference_no,
            remarks = @remarks,
            updated_by_name = @updated_by_name,
            updated_at = SYSDATETIME()
        WHERE id = @id
      `);

    await recomputeMemberSlots(tx, cur.member_id);
    await tx.commit();

    await recordAuditLog({
      module: 'COLLECTIONS',
      action: 'UPDATE_RECEIPT',
      entityType: 'COLLECTION',
      entityId: receiptId,
      summary: `Edited receipt ${cur.receipt_no} (Rs.${cur.amount_received} -> Rs.${amt})`,
      user: req.user,
    });

    res.json({ success: true });
  } catch (err) {
    await tx.rollback();
    throw err;
  }
});

router.delete('/collections/:id', requirePermission('collections', 'delete'), async (req, res) => {
  const receiptId = parseInt(req.params.id, 10);
  const pool = await getPool();
  const curRes = await pool
    .request()
    .input('id', sql.Int, receiptId)
    .query('SELECT * FROM dbo.deepavali_collections WHERE id = @id AND is_deleted = 0');

  if (curRes.recordset.length === 0) {
    return res.status(404).json({ error: 'Receipt not found' });
  }
  const cur = curRes.recordset[0];

  const memberCheck = await pool
    .request()
    .input('id', sql.Int, cur.member_id)
    .query('SELECT status FROM dbo.deepavali_members WHERE id = @id');
  if (memberCheck.recordset[0]?.status === 'SETTLED') {
    return res.status(409).json({ error: 'Cannot delete receipt of a SETTLED card' });
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input('id', sql.Int, receiptId)
      .input('updated_by_name', sql.NVarChar(120), req.user.fullName)
      .query(`
        UPDATE dbo.deepavali_collections
        SET is_deleted = 1, updated_by_name = @updated_by_name, updated_at = SYSDATETIME()
        WHERE id = @id
      `);

    await recomputeMemberSlots(tx, cur.member_id);
    await tx.commit();

    await recordAuditLog({
      module: 'COLLECTIONS',
      action: 'DELETE_RECEIPT',
      entityType: 'COLLECTION',
      entityId: receiptId,
      summary: `Deleted receipt ${cur.receipt_no} (Rs.${cur.amount_received}) and rolled back weeks`,
      user: req.user,
    });

    res.json({ success: true });
  } catch (err) {
    await tx.rollback();
    throw err;
  }
});

router.get('/lucky-draws', requirePermission('luckyDraw', 'view'), async (req, res) => {
  const { planId } = req.query;
  const pool = await getPool();
  const request = pool.request();
  const where = planId ? 'WHERE ld.plan_id = @plan_id' : '';
  if (planId) request.input('plan_id', sql.Int, Number(planId));

  const result = await request.query(`
    SELECT ld.*, m.card_number, m.customer_name, m.mobile_number, p.plan_name, p.plan_code
    FROM dbo.deepavali_lucky_draws ld
    JOIN dbo.deepavali_members m ON m.id = ld.member_id
    JOIN dbo.deepavali_plans p ON p.id = ld.plan_id
    ${where}
    ORDER BY ld.draw_date DESC, ld.prize_rank ASC
  `);

  res.json(
    result.recordset.map((r) => ({
      ...r,
      draw_date: formatDateOnly(r.draw_date),
      delivered_date: formatDateOnly(r.delivered_date),
      estimated_value: Number(r.estimated_value),
    }))
  );
});

router.post('/lucky-draws', requirePermission('luckyDraw', 'add'), async (req, res) => {
  const {
    planId,
    drawRound,
    drawDate,
    prizeRank,
    memberId,
    giftItem,
    estimatedValue = 0,
    deliveryStatus = 'PENDING',
    deliveredDate = null,
    remarks = '',
    allowDuplicateRank = false,
  } = req.body || {};

  if (!planId || !drawRound || !prizeRank || !memberId) {
    return res.status(400).json({ error: 'Plan, Draw Round, Prize Rank, and Winner Card are required' });
  }
  const finalGiftItem = String(giftItem || '').trim() || 'Gift Pending';
  const rankNum = parseInt(prizeRank, 10);
  const estVal = Number(estimatedValue || 0);
  if (!Number.isFinite(rankNum) || rankNum < 1 || !Number.isFinite(estVal) || estVal < 0) {
    return res.status(400).json({ error: 'Prize Rank must be >= 1 and Estimated Value cannot be negative' });
  }

  const pool = await getPool();
  const memberCheck = await pool
    .request()
    .input('member_id', sql.Int, Number(memberId))
    .query(`
      SELECT m.id, m.plan_id, m.status
      FROM dbo.deepavali_members m
      WHERE m.id = @member_id
    `);
  if (memberCheck.recordset.length === 0) {
    return res.status(404).json({ error: 'Selected Winner Card not found' });
  }
  const winMember = memberCheck.recordset[0];
  if (Number(winMember.plan_id) !== Number(planId)) {
    return res.status(400).json({ error: 'Selected Winner Card does not belong to the chosen Plan' });
  }
  if (winMember.status === 'SETTLED') {
    return res.status(409).json({ error: 'Settled cards cannot be assigned a new Lucky Draw prize' });
  }

  const dupWinner = await pool
    .request()
    .input('plan_id', sql.Int, Number(planId))
    .input('draw_round', sql.NVarChar(120), String(drawRound).trim())
    .input('member_id', sql.Int, Number(memberId))
    .query(`
      SELECT id FROM dbo.deepavali_lucky_draws
      WHERE plan_id = @plan_id AND draw_round = @draw_round AND member_id = @member_id
    `);
  if (dupWinner.recordset.length > 0) {
    return res.status(409).json({ error: `This member card already won a prize in "${drawRound}"` });
  }

  const dupRank = await pool
    .request()
    .input('plan_id', sql.Int, Number(planId))
    .input('draw_round', sql.NVarChar(120), String(drawRound).trim())
    .input('prize_rank', sql.Int, rankNum)
    .query(`
      SELECT id FROM dbo.deepavali_lucky_draws
      WHERE plan_id = @plan_id AND draw_round = @draw_round AND prize_rank = @prize_rank
    `);

  if (dupRank.recordset.length > 0 && !allowDuplicateRank) {
    return res.status(409).json({
      code: 'DUPLICATE_RANK',
      error: `Prize Rank #${rankNum} is already assigned in "${drawRound}". Confirm if you want to allow duplicate rank.`,
    });
  }

  const finalDrawDate = drawDate || getLocalDateStr();
  const status = deliveryStatus === 'DELIVERED' ? 'DELIVERED' : 'PENDING';
  const finalDeliveredDate = status === 'DELIVERED' ? deliveredDate || finalDrawDate : null;

  const ins = await pool
    .request()
    .input('plan_id', sql.Int, Number(planId))
    .input('draw_round', sql.NVarChar(120), String(drawRound).trim())
    .input('draw_date', sql.Date, finalDrawDate)
    .input('prize_rank', sql.Int, Number(prizeRank))
    .input('member_id', sql.Int, Number(memberId))
    .input('gift_item', sql.NVarChar(180), finalGiftItem)
    .input('estimated_value', sql.Decimal(12, 2), Number(estimatedValue || 0))
    .input('delivery_status', sql.NVarChar(20), status)
    .input('delivered_date', sql.Date, finalDeliveredDate)
    .input('remarks', sql.NVarChar(300), String(remarks || '').trim())
    .input('created_by_name', sql.NVarChar(120), req.user.fullName)
    .query(`
      INSERT INTO dbo.deepavali_lucky_draws (
        plan_id, draw_round, draw_date, prize_rank, member_id, gift_item,
        estimated_value, delivery_status, delivered_date, remarks, created_by_name
      )
      OUTPUT INSERTED.*
      VALUES (
        @plan_id, @draw_round, @draw_date, @prize_rank, @member_id, @gift_item,
        @estimated_value, @delivery_status, @delivered_date, @remarks, @created_by_name
      )
    `);

  await recordAuditLog({
    module: 'LUCKY_DRAW',
    action: 'CREATE_WINNER',
    entityType: 'LUCKY_DRAW',
    entityId: ins.recordset[0].id,
    summary: `Rank #${prizeRank} winner (${finalGiftItem}) in ${drawRound}`,
    user: req.user,
  });

  res.status(201).json(ins.recordset[0]);
});

router.patch('/lucky-draws/:id/delivery', requirePermission('luckyDraw', 'edit'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { deliveryStatus, deliveredDate } = req.body || {};
  const status = deliveryStatus === 'DELIVERED' ? 'DELIVERED' : 'PENDING';
  const finalDate = status === 'DELIVERED' ? deliveredDate || getLocalDateStr() : null;

  const pool = await getPool();
  await pool
    .request()
    .input('id', sql.Int, id)
    .input('delivery_status', sql.NVarChar(20), status)
    .input('delivered_date', sql.Date, finalDate)
    .query(`
      UPDATE dbo.deepavali_lucky_draws
      SET delivery_status = @delivery_status, delivered_date = @delivered_date
      WHERE id = @id
    `);

  await recordAuditLog({
    module: 'LUCKY_DRAW',
    action: 'UPDATE_DELIVERY',
    entityType: 'LUCKY_DRAW',
    entityId: id,
    summary: `Lucky draw #${id} marked ${status}`,
    user: req.user,
  });

  res.json({ success: true });
});

router.put('/lucky-draws/:id', requirePermission('luckyDraw', 'edit'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { drawRound, drawDate, prizeRank, giftItem, estimatedValue = 0, deliveryStatus = 'PENDING', deliveredDate = null, remarks = '' } = req.body || {};

  if (!drawRound || !prizeRank) {
    return res.status(400).json({ error: 'Draw Round and Prize Rank are required' });
  }
  const finalGiftItem = String(giftItem || '').trim() || 'Gift Pending';
  const rankNum = parseInt(prizeRank, 10);
  const estVal = Number(estimatedValue || 0);
  if (!Number.isFinite(rankNum) || rankNum < 1 || !Number.isFinite(estVal) || estVal < 0) {
    return res.status(400).json({ error: 'Prize Rank must be >= 1 and Estimated Value cannot be negative' });
  }

  const pool = await getPool();
  const exist = await pool.request().input('id', sql.Int, id).query('SELECT * FROM dbo.deepavali_lucky_draws WHERE id = @id');
  if (exist.recordset.length === 0) {
    return res.status(404).json({ error: 'Lucky Draw entry not found' });
  }

  const status = deliveryStatus === 'DELIVERED' ? 'DELIVERED' : 'PENDING';
  const finalDrawDate = drawDate || formatDateOnly(exist.recordset[0].draw_date);
  const finalDeliveredDate = status === 'DELIVERED' ? deliveredDate || finalDrawDate : null;

  await pool
    .request()
    .input('id', sql.Int, id)
    .input('draw_round', sql.NVarChar(120), String(drawRound).trim())
    .input('draw_date', sql.Date, finalDrawDate)
    .input('prize_rank', sql.Int, rankNum)
    .input('gift_item', sql.NVarChar(180), finalGiftItem)
    .input('estimated_value', sql.Decimal(12, 2), estVal)
    .input('delivery_status', sql.NVarChar(20), status)
    .input('delivered_date', sql.Date, finalDeliveredDate)
    .input('remarks', sql.NVarChar(300), String(remarks || '').trim())
    .query(`
      UPDATE dbo.deepavali_lucky_draws
      SET draw_round = @draw_round,
          draw_date = @draw_date,
          prize_rank = @prize_rank,
          gift_item = @gift_item,
          estimated_value = @estimated_value,
          delivery_status = @delivery_status,
          delivered_date = @delivered_date,
          remarks = @remarks
      WHERE id = @id
    `);

  res.json({ success: true });
});

router.delete('/lucky-draws/:id', requirePermission('luckyDraw', 'delete'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const pool = await getPool();
  await pool.request().input('id', sql.Int, id).query('DELETE FROM dbo.deepavali_lucky_draws WHERE id = @id');
  await recordAuditLog({
    module: 'LUCKY_DRAW',
    action: 'DELETE_WINNER',
    entityType: 'LUCKY_DRAW',
    entityId: id,
    summary: `Deleted lucky draw entry #${id}`,
    user: req.user,
  });
  res.json({ success: true });
});

router.get('/settlements', requirePermission('settlement', 'view'), async (req, res) => {
  const { planId } = req.query;
  const pool = await getPool();
  const request = pool.request();
  const where = planId ? 'WHERE s.plan_id = @plan_id' : '';
  if (planId) request.input('plan_id', sql.Int, Number(planId));

  const result = await request.query(`
    SELECT s.*, m.card_number, m.customer_name, m.mobile_number, p.plan_name, p.plan_code
    FROM dbo.deepavali_settlements s
    JOIN dbo.deepavali_members m ON m.id = s.member_id
    JOIN dbo.deepavali_plans p ON p.id = s.plan_id
    ${where}
    ORDER BY s.settlement_date DESC, s.id DESC
  `);

  res.json(
    result.recordset.map((s) => ({
      ...s,
      settlement_date: formatDateOnly(s.settlement_date),
      total_paid: Number(s.total_paid),
      bonus_amount: Number(s.bonus_amount),
      penalty_deduction: Number(s.penalty_deduction),
      net_payable: Number(s.net_payable),
    }))
  );
});

router.get('/settlements/eligibility/:memberId', requirePermission('settlement', 'view'), async (req, res) => {
  const memberId = parseInt(req.params.memberId, 10);
  const pool = await getPool();
  const list = await loadEvaluatedMembers(pool, { memberId });
  if (list.length === 0) return res.status(404).json({ error: 'Member card not found' });

  const member = list[0];
  const calc = calculateSettlementEligibility(member, member.evaluation);
  res.json({
    member: {
      id: member.id,
      card_number: member.card_number,
      customer_name: member.customer_name,
      mobile_number: member.mobile_number,
      plan_name: member.plan_name,
      plan_code: member.plan_code,
      status: member.status,
      evaluation: member.evaluation,
    },
    calculation: calc,
  });
});

router.post('/settlements', requirePermission('settlement', 'add'), async (req, res) => {
  const {
    memberId,
    settlementDate,
    settlementMode,
    textileInvoiceNo = '',
    bonusAmount,
    penaltyDeduction,
    giftIssued = false,
    giftItemNote = '',
    isMidTermOverride = false,
    overrideReason = '',
    remarks = '',
  } = req.body || {};

  if (!memberId || !settlementMode) {
    return res.status(400).json({ error: 'Member Card and Settlement Mode are required' });
  }
  const validModes = ['TEXTILE PURCHASE', 'CASH', 'UPI', 'BANK'];
  if (!validModes.includes(settlementMode)) {
    return res.status(400).json({ error: 'Invalid Settlement Mode' });
  }

  const pool = await getPool();
  const list = await loadEvaluatedMembers(pool, { memberId });
  if (list.length === 0) return res.status(404).json({ error: 'Member card not found' });

  const member = list[0];
  if (member.status === 'SETTLED') {
    return res.status(409).json({ error: 'Card is already SETTLED. Double payout blocked!' });
  }

  const calc = calculateSettlementEligibility(member, member.evaluation);
  const finalBonus = bonusAmount !== undefined && bonusAmount !== '' ? Number(bonusAmount) : calc.bonusAmount;
  const finalPenalty = penaltyDeduction !== undefined && penaltyDeduction !== '' ? Number(penaltyDeduction) : calc.penaltyDeduction;
  if (!Number.isFinite(finalBonus) || finalBonus < 0 || !Number.isFinite(finalPenalty) || finalPenalty < 0) {
    return res.status(400).json({ error: 'Bonus and Penalty amounts cannot be negative' });
  }
  const finalNetPayable = Math.max(0, Number((calc.totalPaid + finalBonus - finalPenalty).toFixed(2)));
  const finalIsMidTerm = Boolean(isMidTermOverride || calc.isMidTerm);

  const todayStr = getLocalDateStr();
  const finalDate = settlementDate || todayStr;
  if (finalDate > todayStr) {
    return res.status(400).json({ error: 'Settlement Date cannot be in the future' });
  }
  const year = finalDate.slice(0, 4);

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const seqRes = await new sql.Request(tx).query('SELECT ISNULL(MAX(id), 0) + 1 AS next_id FROM dbo.deepavali_settlements WITH (UPDLOCK, HOLDLOCK)');
    const voucherNo = `DS-${year}-${String(seqRes.recordset[0].next_id).padStart(4, '0')}`;

    const ins = await new sql.Request(tx)
      .input('voucher_no', sql.NVarChar(40), voucherNo)
      .input('plan_id', sql.Int, member.plan_id)
      .input('member_id', sql.Int, member.id)
      .input('settlement_date', sql.Date, finalDate)
      .input('total_paid', sql.Decimal(12, 2), calc.totalPaid)
      .input('bonus_amount', sql.Decimal(12, 2), finalBonus)
      .input('penalty_deduction', sql.Decimal(12, 2), finalPenalty)
      .input('net_payable', sql.Decimal(12, 2), finalNetPayable)
      .input('eligibility_type', sql.NVarChar(30), calc.eligibilityType)
      .input('is_mid_term_override', sql.Bit, finalIsMidTerm)
      .input('override_reason', sql.NVarChar(300), String(overrideReason || '').trim() || null)
      .input('settlement_mode', sql.NVarChar(30), settlementMode)
      .input('textile_invoice_no', sql.NVarChar(80), settlementMode === 'TEXTILE PURCHASE' ? String(textileInvoiceNo || '').trim() : null)
      .input('gift_issued', sql.Bit, Boolean(giftIssued))
      .input('gift_item_note', sql.NVarChar(200), giftIssued ? String(giftItemNote || '').trim() : null)
      .input('remarks', sql.NVarChar(300), String(remarks || '').trim())
      .input('created_by_name', sql.NVarChar(120), req.user.fullName)
      .query(`
        INSERT INTO dbo.deepavali_settlements (
          voucher_no, plan_id, member_id, settlement_date, total_paid, bonus_amount,
          penalty_deduction, net_payable, eligibility_type, is_mid_term_override,
          override_reason, settlement_mode, textile_invoice_no, gift_issued,
          gift_item_note, remarks, created_by_name
        )
        OUTPUT INSERTED.*
        VALUES (
          @voucher_no, @plan_id, @member_id, @settlement_date, @total_paid, @bonus_amount,
          @penalty_deduction, @net_payable, @eligibility_type, @is_mid_term_override,
          @override_reason, @settlement_mode, @textile_invoice_no, @gift_issued,
          @gift_item_note, @remarks, @created_by_name
        )
      `);

    await new sql.Request(tx)
      .input('id', sql.Int, member.id)
      .query("UPDATE dbo.deepavali_members SET status = 'SETTLED' WHERE id = @id");

    await tx.commit();

    await recordAuditLog({
      module: 'SETTLEMENT',
      action: 'CREATE_SETTLEMENT',
      entityType: 'SETTLEMENT',
      entityId: ins.recordset[0].id,
      summary: `Settled card ${member.card_number} (${voucherNo}): Net Rs.${finalNetPayable} (Bonus Rs.${finalBonus}, Penalty Rs.${finalPenalty}) via ${settlementMode}`,
      user: req.user,
    });

    res.status(201).json({
      ...ins.recordset[0],
      settlement_date: formatDateOnly(ins.recordset[0].settlement_date),
      total_paid: Number(ins.recordset[0].total_paid),
      bonus_amount: Number(ins.recordset[0].bonus_amount),
      penalty_deduction: Number(ins.recordset[0].penalty_deduction),
      net_payable: Number(ins.recordset[0].net_payable),
      card_number: member.card_number,
      customer_name: member.customer_name,
      mobile_number: member.mobile_number,
      plan_name: member.plan_name,
      plan_code: member.plan_code,
    });
  } catch (err) {
    await tx.rollback();
    throw err;
  }
});

router.delete('/settlements/:id', requirePermission('settlement', 'delete'), async (req, res) => {
  const settlementId = parseInt(req.params.id, 10);
  const pool = await getPool();

  const curRes = await pool
    .request()
    .input('id', sql.Int, settlementId)
    .query(`
      SELECT s.*, m.card_number
      FROM dbo.deepavali_settlements s
      JOIN dbo.deepavali_members m ON m.id = s.member_id
      WHERE s.id = @id
    `);

  if (curRes.recordset.length === 0) {
    return res.status(404).json({ error: 'Settlement voucher not found' });
  }
  const cur = curRes.recordset[0];

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input('id', sql.Int, settlementId)
      .query('DELETE FROM dbo.deepavali_settlements WHERE id = @id');

    await new sql.Request(tx)
      .input('member_id', sql.Int, cur.member_id)
      .query("UPDATE dbo.deepavali_members SET status = 'ACTIVE' WHERE id = @member_id");

    await tx.commit();

    await recordAuditLog({
      module: 'SETTLEMENT',
      action: 'CANCEL_SETTLEMENT',
      entityType: 'SETTLEMENT',
      entityId: settlementId,
      summary: `Cancelled settlement ${cur.voucher_no} for card ${cur.card_number} and reopened card to ACTIVE`,
      user: req.user,
    });

    res.json({ success: true });
  } catch (err) {
    await tx.rollback();
    throw err;
  }
});

router.get('/reports/daily-collection', requirePermission('reports', 'view'), async (req, res) => {
  const { fromDate, toDate, planId, allDates } = req.query;
  const pool = await getPool();
  const request = pool.request();
  const conds = ['c.is_deleted = 0'];
  const isAllDates = allDates === '1' || allDates === 'true';
  const fDate = isAllDates ? null : (fromDate || getLocalDateStr());
  const tDate = isAllDates ? null : (toDate || fDate);

  if (!isAllDates) {
    request.input('from_date', sql.Date, fDate);
    request.input('to_date', sql.Date, tDate);
    conds.push('c.collection_date >= @from_date AND c.collection_date <= @to_date');
  }

  if (planId) {
    request.input('plan_id', sql.Int, Number(planId));
    conds.push('c.plan_id = @plan_id');
  }

  const rowsRes = await request.query(`
    SELECT c.*, m.card_number, m.customer_name, p.plan_name, p.plan_code
    FROM dbo.deepavali_collections c
    JOIN dbo.deepavali_members m ON m.id = c.member_id
    JOIN dbo.deepavali_plans p ON p.id = c.plan_id
    WHERE ${conds.join(' AND ')}
    ORDER BY c.collection_date DESC, c.id DESC
  `);

  const totals = { CASH: 0, UPI: 0, BANK: 0, grandTotal: 0 };
  const rows = rowsRes.recordset.map((r) => {
    const amt = Number(r.amount_received);
    totals[r.payment_mode] = (totals[r.payment_mode] || 0) + amt;
    totals.grandTotal += amt;
    return {
      ...r,
      collection_date: formatDateOnly(r.collection_date),
      amount_received: amt,
    };
  });

  res.json({ fromDate: fDate || 'ALL', toDate: tDate || 'ALL', totals, rows });
});

router.get('/reports/card-progress', requirePermission('reports', 'view'), async (req, res) => {
  const { planId, filter = 'ALL' } = req.query;
  const pool = await getPool();
  const list = await loadEvaluatedMembers(pool, { planId });

  const filtered = list.filter((m) => {
    if (filter === 'COMPLETED') return m.status !== 'SETTLED' && m.evaluation.isFullyPaid;
    if (filter === 'ONGOING') return m.status !== 'SETTLED' && !m.evaluation.isFullyPaid && !m.evaluation.isTwoMonthDefault;
    if (filter === 'DEFAULTED') return m.status !== 'SETTLED' && m.evaluation.isTwoMonthDefault;
    if (filter === 'SETTLED') return m.status === 'SETTLED';
    return true;
  });

  res.json(filtered.map(({ slots, ...rest }) => rest));
});

router.get('/reports/defaulters', requirePermission('reports', 'view'), async (req, res) => {
  const { planId } = req.query;
  const pool = await getPool();
  const list = await loadEvaluatedMembers(pool, { planId });
  const defaulters = list
    .filter((m) => m.evaluation.isTwoMonthDefault)
    .map(({ slots, ...m }) => {
      const penalty = Math.min(m.evaluation.totalPaid, m.default_penalty_amount);
      return {
        ...m,
        penaltyDeduction: penalty,
        refundableBalance: Math.max(0, m.evaluation.totalPaid - penalty),
      };
    });

  const summary = defaulters.reduce(
    (acc, d) => {
      acc.totalPaid += d.evaluation.totalPaid;
      acc.totalPenaltyProfit += d.penaltyDeduction;
      acc.totalRefundBalance += d.refundableBalance;
      return acc;
    },
    { count: defaulters.length, totalPaid: 0, totalPenaltyProfit: 0, totalRefundBalance: 0 }
  );

  res.json({ summary, rows: defaulters });
});

router.get('/reports/maturity-projection', requirePermission('reports', 'view'), async (req, res) => {
  const { planId } = req.query;
  const pool = await getPool();
  const list = await loadEvaluatedMembers(pool, { planId });

  const activeCards = list.filter((m) => m.status !== 'SETTLED');
  const rows = activeCards.map(({ slots, ...m }) => {
    const isDefault = m.evaluation.isTwoMonthDefault;
    const expectedBonus = isDefault ? 0 : m.completion_bonus;
    const expectedMaturity = isDefault
      ? Math.max(0, m.evaluation.totalPaid - m.default_penalty_amount)
      : m.total_maturity_value;
    return {
      ...m,
      expectedBonus,
      expectedMaturity,
    };
  });

  const summary = rows.reduce(
    (acc, r) => {
      acc.collectedSoFar += r.evaluation.totalPaid;
      acc.pendingCustomerDeposits += r.evaluation.isTwoMonthDefault ? 0 : r.evaluation.remainingAmount;
      acc.totalBonusRequired += r.expectedBonus;
      acc.totalPayoutRequired += r.expectedMaturity;
      return acc;
    },
    {
      activeCards: rows.length,
      collectedSoFar: 0,
      pendingCustomerDeposits: 0,
      totalBonusRequired: 0,
      totalPayoutRequired: 0,
    }
  );

  res.json({ summary, rows });
});

router.get('/reports/lucky-draw-gifts', requirePermission('reports', 'view'), async (req, res) => {
  const { planId } = req.query;
  const pool = await getPool();
  const req1 = pool.request();
  const req2 = pool.request();
  if (planId) {
    req1.input('plan_id', sql.Int, Number(planId));
    req2.input('plan_id', sql.Int, Number(planId));
  }

  const luckyRes = await req1.query(`
    SELECT ld.*, m.card_number, m.customer_name, m.mobile_number, p.plan_name, p.plan_code
    FROM dbo.deepavali_lucky_draws ld
    JOIN dbo.deepavali_members m ON m.id = ld.member_id
    JOIN dbo.deepavali_plans p ON p.id = ld.plan_id
    ${planId ? 'WHERE ld.plan_id = @plan_id' : ''}
    ORDER BY ld.draw_date DESC, ld.prize_rank ASC
  `);

  const settlementGiftsRes = await req2.query(`
    SELECT s.voucher_no, s.settlement_date, s.gift_issued, s.gift_item_note, s.settlement_mode,
           m.card_number, m.customer_name, m.mobile_number, p.plan_name
    FROM dbo.deepavali_settlements s
    JOIN dbo.deepavali_members m ON m.id = s.member_id
    JOIN dbo.deepavali_plans p ON p.id = s.plan_id
    ${planId ? 'WHERE s.plan_id = @plan_id' : ''}
    ORDER BY s.settlement_date DESC
  `);

  res.json({
    luckyDrawWinners: luckyRes.recordset.map((r) => ({
      ...r,
      draw_date: formatDateOnly(r.draw_date),
      delivered_date: formatDateOnly(r.delivered_date),
      estimated_value: Number(r.estimated_value),
    })),
    settlementGifts: settlementGiftsRes.recordset.map((s) => ({
      ...s,
      settlement_date: formatDateOnly(s.settlement_date),
    })),
  });
});

router.get('/reports/scheme-ledger-excel', requirePermission('reports', 'view'), async (req, res) => {
  const { planId } = req.query;
  const parsedPlanId = planId ? Number(planId) : null;
  const pool = await getPool();

  const planReq = pool.request();
  if (parsedPlanId) {
    planReq.input('plan_id', sql.Int, parsedPlanId);
  }
  const plansRes = await planReq.query(`
    SELECT *
    FROM dbo.deepavali_plans
    ${parsedPlanId ? 'WHERE id = @plan_id' : ''}
    ORDER BY weekly_amount ASC, id ASC
  `);

  const members = await loadEvaluatedMembers(pool, parsedPlanId ? { planId: parsedPlanId } : {});

  const colReq = pool.request();
  const colConds = ['c.is_deleted = 0'];
  if (parsedPlanId) {
    colReq.input('plan_id', sql.Int, parsedPlanId);
    colConds.push('c.plan_id = @plan_id');
  }
  const colsRes = await colReq.query(`
    SELECT c.id, c.plan_id, c.member_id, c.receipt_no, c.collection_date,
           c.amount_received, c.payment_mode, c.payment_ref_no, c.remarks
    FROM dbo.deepavali_collections c
    WHERE ${colConds.join(' AND ')}
    ORDER BY c.collection_date ASC, c.id ASC
  `);

  const collections = colsRes.recordset.map((c) => ({
    ...c,
    collection_date: formatDateOnly(c.collection_date),
    amount_received: Number(c.amount_received),
  }));

  const plans = plansRes.recordset.map((p) => ({
    ...p,
    weekly_amount: Number(p.weekly_amount),
    monthly_amount: Number(p.monthly_amount),
    total_customer_deposit: Number(p.total_customer_deposit),
    completion_bonus: Number(p.completion_bonus),
    total_maturity_value: Number(p.total_maturity_value),
    default_penalty_amount: Number(p.default_penalty_amount),
  }));

  const workbook = await buildSchemeLedgerWorkbook({ plans, members, collections });
  const dateTag = getLocalDateStr();
  const planSlug = parsedPlanId && plans[0]?.plan_code
    ? String(plans[0].plan_code).replace(/[^a-zA-Z0-9_-]/g, '_')
    : 'ALL_SCHEMES';
  const fileName = `DEEPAVALI_SCHEME_LEDGER_${planSlug}_${dateTag}.xlsx`;

  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

  await workbook.xlsx.write(res);
  res.end();
});

module.exports = router;
