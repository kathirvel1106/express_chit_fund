const ExcelJS = require('exceljs');
const { addMonths } = require('./deepavaliService');

const FILL_YELLOW = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
const FILL_GREEN = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7CEB99' } };
const FILL_CYAN = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF00B0F0' } };
const FILL_RED = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } };
const FILL_SETTLED = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
const FILL_HEADER_GRAY = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };

const THIN_BORDER = {
  top: { style: 'thin', color: { argb: 'FF000000' } },
  left: { style: 'thin', color: { argb: 'FF000000' } },
  bottom: { style: 'thin', color: { argb: 'FF000000' } },
  right: { style: 'thin', color: { argb: 'FF000000' } },
};

const MEDIUM_BORDER = {
  top: { style: 'medium', color: { argb: 'FF000000' } },
  left: { style: 'medium', color: { argb: 'FF000000' } },
  bottom: { style: 'medium', color: { argb: 'FF000000' } },
  right: { style: 'medium', color: { argb: 'FF000000' } },
};

function colNumberToLetter(colNum) {
  let num = colNum;
  let str = '';
  while (num > 0) {
    const rem = (num - 1) % 26;
    str = String.fromCharCode(65 + rem) + str;
    num = Math.floor((num - 1) / 26);
  }
  return str;
}

function parseYmToUtcDate(ym) {
  const [yStr, mStr] = String(ym).split('-');
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10) - 1;
  if (Number.isNaN(y) || Number.isNaN(m)) return ym;
  return new Date(Date.UTC(y, m, 1));
}

function parseYmdToUtcDate(ymd) {
  const clean = String(ymd || '').slice(0, 10);
  const parts = clean.split('-');
  if (parts.length !== 3) return clean;
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10) - 1;
  const d = parseInt(parts[2], 10);
  if (Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d)) return clean;
  return new Date(Date.UTC(y, m, d));
}

function sanitizeSheetName(rawName, usedNames) {
  const cleaned = String(rawName || 'SCHEME')
    .replace(/[[\]:*?/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'SCHEME';

  let base = cleaned.slice(0, 31).trim();
  let candidate = base;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    const suffix = ` (${counter})`;
    candidate = `${base.slice(0, 31 - suffix.length).trim()}${suffix}`;
    counter += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function naturalCardCompare(a, b) {
  return String(a.card_number || '').localeCompare(String(b.card_number || ''), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function buildPlanMonthColumns(plan, planCollections) {
  const totalMonths = Math.max(1, Number(plan.total_months) || 12);
  const monthMap = new Map();

  if (plan.start_month && /^\d{4}-\d{2}$/.test(String(plan.start_month))) {
    for (let i = 0; i < totalMonths; i += 1) {
      const { ym, label } = addMonths(plan.start_month, i);
      monthMap.set(ym, { ym, label });
    }
  }

  for (const col of planCollections) {
    const ym = String(col.collection_date || '').slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(ym) && !monthMap.has(ym)) {
      const { label } = addMonths(ym, 0);
      monthMap.set(ym, { ym, label });
    }
  }

  return Array.from(monthMap.values()).sort((a, b) => a.ym.localeCompare(b.ym));
}

function styleRangeBorder(ws, r1, c1, r2, c2, border = THIN_BORDER) {
  for (let r = r1; r <= r2; r += 1) {
    for (let c = c1; c <= c2; c += 1) {
      ws.getCell(r, c).border = border;
    }
  }
}

function resolveCardStatusLabel(member) {
  if (member.status === 'SETTLED') return 'SETTLED';
  if (member.evaluation?.isTwoMonthDefault) return '2M DEFAULT';
  if (member.evaluation?.isFullyPaid) return 'COMPLETED';
  return 'ACTIVE';
}

function formatReceiptRemarks(receipt) {
  const mode = receipt.payment_mode || '';
  const ref = receipt.payment_ref_no ? ` #${receipt.payment_ref_no}` : '';
  const note = receipt.remarks ? String(receipt.remarks).trim() : '';
  if (note && mode) return `${note} (${mode}${ref})`;
  if (note) return note;
  return `${mode}${ref}`.trim();
}

/**
 * Generates an ExcelJS Workbook formatted after CUSTOMER_DIWALI_FUND_DETAILS.xlsx,
 * creating one worksheet per chit scheme/plan with monthly 4-column collection blocks.
 */
async function buildSchemeLedgerWorkbook({ plans, members, collections }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Deepavali Chit Fund';
  workbook.created = new Date();

  if (!plans.length) {
    const emptyWs = workbook.addWorksheet('No Schemes');
    emptyWs.getCell('A1').value = 'No Deepavali Chit schemes found for the selected filter.';
    emptyWs.getCell('A1').font = { name: 'Calibri', size: 12, bold: true };
    emptyWs.getColumn(1).width = 50;
    return workbook;
  }

  const membersByPlan = new Map();
  for (const m of members) {
    if (!membersByPlan.has(m.plan_id)) membersByPlan.set(m.plan_id, []);
    membersByPlan.get(m.plan_id).push(m);
  }

  const collectionsByPlan = new Map();
  const collectionsByMemberMonth = new Map();
  for (const c of collections) {
    if (!collectionsByPlan.has(c.plan_id)) collectionsByPlan.set(c.plan_id, []);
    collectionsByPlan.get(c.plan_id).push(c);

    const ym = String(c.collection_date || '').slice(0, 7);
    if (!collectionsByMemberMonth.has(c.member_id)) {
      collectionsByMemberMonth.set(c.member_id, new Map());
    }
    const mMap = collectionsByMemberMonth.get(c.member_id);
    if (!mMap.has(ym)) mMap.set(ym, []);
    mMap.get(ym).push(c);
  }

  const usedSheetNames = new Set();

  for (const plan of plans) {
    const sheetName = sanitizeSheetName(plan.plan_name || plan.plan_code, usedSheetNames);
    const ws = workbook.addWorksheet(sheetName, {
      views: [{ state: 'frozen', xSplit: 3, ySplit: 6 }],
    });

    const planMembers = (membersByPlan.get(plan.id) || []).slice().sort(naturalCardCompare);
    const planCollections = collectionsByPlan.get(plan.id) || [];
    const months = buildPlanMonthColumns(plan, planCollections);

    const totalCols = 3 + months.length * 4 + 2;
    const lastColLetter = colNumberToLetter(totalCols);
    const summaryPaidColIdx = 3 + months.length * 4 + 1;
    const summaryStatusColIdx = summaryPaidColIdx + 1;

    // Column widths
    ws.getColumn(1).width = 7;
    ws.getColumn(2).width = 27;
    ws.getColumn(3).width = 11;
    for (let mIdx = 0; mIdx < months.length; mIdx += 1) {
      const baseCol = 4 + mIdx * 4;
      ws.getColumn(baseCol).width = 12;
      ws.getColumn(baseCol + 1).width = 10;
      ws.getColumn(baseCol + 2).width = 11;
      ws.getColumn(baseCol + 3).width = 16;
    }
    ws.getColumn(summaryPaidColIdx).width = 14;
    ws.getColumn(summaryStatusColIdx).width = 14;

    // Season title (Rows 1-3)
    const startYear = months[0]?.ym?.slice(0, 4) || String(plan.start_month || '').slice(0, 4) || new Date().getFullYear();
    const endYear = months[months.length - 1]?.ym?.slice(0, 4) || startYear;
    const seasonTitle = startYear === endYear ? `DIWALI FUND ${startYear}` : `DIWALI FUND ${startYear} - ${endYear}`;

    ws.mergeCells(`A1:${lastColLetter}3`);
    const titleCell = ws.getCell('A1');
    titleCell.value = seasonTitle;
    titleCell.font = { name: 'Calibri', size: 18, bold: true, color: { argb: 'FF000000' } };
    titleCell.alignment = {
      vertical: 'middle',
      horizontal: totalCols > 15 ? 'left' : 'center',
      indent: totalCols > 15 ? 3 : 0,
    };
    titleCell.fill = FILL_YELLOW;
    styleRangeBorder(ws, 1, 1, 3, totalCols, MEDIUM_BORDER);

    // Plan banner (Rows 4-5)
    const firstCard = planMembers[0]?.card_number;
    const lastCard = planMembers[planMembers.length - 1]?.card_number;
    const cardRangeText = firstCard && lastCard ? ` ( ${firstCard} - ${lastCard} )` : '';
    const subBanner = `${String(plan.plan_name || '').toUpperCase()}${cardRangeText}  |  WEEKLY ₹${Number(plan.weekly_amount)}  |  BONUS ₹${Number(plan.completion_bonus)}  |  MATURITY ₹${Number(plan.total_maturity_value)}`;

    ws.mergeCells(`A4:${lastColLetter}5`);
    const bannerCell = ws.getCell('A4');
    bannerCell.value = subBanner;
    bannerCell.font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FF000000' } };
    bannerCell.alignment = {
      vertical: 'middle',
      horizontal: totalCols > 15 ? 'left' : 'center',
      indent: totalCols > 15 ? 2 : 0,
    };
    styleRangeBorder(ws, 4, 1, 5, totalCols, MEDIUM_BORDER);

    // Row 6: Main column headers
    const headerRow = ws.getRow(6);
    headerRow.height = 22;
    const staticHeaders = [
      { col: 1, text: 'S.NO' },
      { col: 2, text: 'CUSTOMER DETAILS' },
      { col: 3, text: 'CARD NO' },
    ];
    for (const h of staticHeaders) {
      const cell = ws.getCell(6, h.col);
      cell.value = h.text;
      cell.font = { name: 'Calibri', size: 11, bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.fill = FILL_HEADER_GRAY;
      cell.border = THIN_BORDER;
    }

    for (let mIdx = 0; mIdx < months.length; mIdx += 1) {
      const baseCol = 4 + mIdx * 4;
      const cStart = colNumberToLetter(baseCol);
      const cEnd = colNumberToLetter(baseCol + 3);
      ws.mergeCells(`${cStart}6:${cEnd}6`);
      const mCell = ws.getCell(6, baseCol);
      mCell.value = parseYmToUtcDate(months[mIdx].ym);
      mCell.numFmt = 'mmm-yy';
      mCell.font = { name: 'Calibri', size: 11, bold: true };
      mCell.alignment = { vertical: 'middle', horizontal: 'center' };
      for (let c = baseCol; c <= baseCol + 3; c += 1) {
        ws.getCell(6, c).fill = FILL_GREEN;
        ws.getCell(6, c).border = THIN_BORDER;
      }
    }

    ws.mergeCells(`${colNumberToLetter(summaryPaidColIdx)}6:${colNumberToLetter(summaryStatusColIdx)}6`);
    const sumHeaderCell = ws.getCell(6, summaryPaidColIdx);
    sumHeaderCell.value = 'OVERALL SUMMARY';
    sumHeaderCell.font = { name: 'Calibri', size: 11, bold: true };
    sumHeaderCell.alignment = { vertical: 'middle', horizontal: 'center' };
    ws.getCell(6, summaryPaidColIdx).fill = FILL_GREEN;
    ws.getCell(6, summaryStatusColIdx).fill = FILL_GREEN;
    ws.getCell(6, summaryPaidColIdx).border = THIN_BORDER;
    ws.getCell(6, summaryStatusColIdx).border = THIN_BORDER;

    if (planMembers.length === 0) {
      ws.mergeCells(`A7:${lastColLetter}7`);
      const noMemCell = ws.getCell('A7');
      noMemCell.value = 'No members enrolled in this scheme yet.';
      noMemCell.font = { name: 'Calibri', size: 11, italic: true };
      noMemCell.alignment = { vertical: 'middle', horizontal: 'center' };
      styleRangeBorder(ws, 7, 1, 7, totalCols, THIN_BORDER);
      continue;
    }

    let currRow = 7;
    const monthGrandTotals = new Array(months.length).fill(0);

    for (let idx = 0; idx < planMembers.length; idx += 1) {
      const member = planMembers[idx];
      const memberMonthsMap = collectionsByMemberMonth.get(member.id) || new Map();

      let maxReceipts = 0;
      for (const m of months) {
        const list = memberMonthsMap.get(m.ym);
        if (list && list.length > maxReceipts) maxReceipts = list.length;
      }
      const detailCount = Math.max(4, maxReceipts);
      const rSub = currRow;
      const rDetailStart = rSub + 1;
      const rDetailEnd = rDetailStart + detailCount - 1;
      const rTotal = rDetailEnd + 1;

      // Sub-header row
      ws.getRow(rSub).height = 20;
      const snoCell = ws.getCell(rSub, 1);
      snoCell.value = idx + 1;
      snoCell.font = { name: 'Calibri', size: 11, bold: true };
      snoCell.alignment = { vertical: 'middle', horizontal: 'center' };

      const descCell = ws.getCell(rSub, 2);
      descCell.value = 'Description';
      descCell.font = { name: 'Calibri', size: 11, bold: true };
      descCell.alignment = { vertical: 'middle', horizontal: 'center' };
      descCell.fill = FILL_CYAN;

      for (let mIdx = 0; mIdx < months.length; mIdx += 1) {
        const baseCol = 4 + mIdx * 4;
        const labels = ['Date', 'Amount', 'Total', 'REMARKS'];
        for (let k = 0; k < 4; k += 1) {
          const c = ws.getCell(rSub, baseCol + k);
          c.value = labels[k];
          c.font = { name: 'Calibri', size: 10, bold: true };
          c.alignment = { vertical: 'middle', horizontal: 'center' };
          c.fill = FILL_GREEN;
        }
      }

      const paidSubCell = ws.getCell(rSub, summaryPaidColIdx);
      paidSubCell.value = 'Total Paid';
      paidSubCell.font = { name: 'Calibri', size: 10, bold: true };
      paidSubCell.alignment = { vertical: 'middle', horizontal: 'center' };
      paidSubCell.fill = FILL_GREEN;

      const statusSubCell = ws.getCell(rSub, summaryStatusColIdx);
      statusSubCell.value = 'Card Status';
      statusSubCell.font = { name: 'Calibri', size: 10, bold: true };
      statusSubCell.alignment = { vertical: 'middle', horizontal: 'center' };
      statusSubCell.fill = FILL_GREEN;

      // Merge S.NO detail rows & CARD NO full vertical block
      ws.mergeCells(`A${rDetailStart}:A${rTotal}`);
      ws.mergeCells(`C${rSub}:C${rTotal}`);

      const cardCell = ws.getCell(rSub, 3);
      cardCell.value = /^\d+$/.test(String(member.card_number))
        ? Number(member.card_number)
        : member.card_number;
      cardCell.alignment = { vertical: 'middle', horizontal: 'center' };

      const isDefault = Boolean(member.evaluation?.isTwoMonthDefault && member.status !== 'SETTLED');
      const isSettled = member.status === 'SETTLED';
      if (isDefault) {
        cardCell.fill = FILL_RED;
        cardCell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
      } else if (isSettled) {
        cardCell.fill = FILL_SETTLED;
        cardCell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF065F46' } };
      } else {
        cardCell.fill = FILL_YELLOW;
        cardCell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
      }

      // Col B: 4-line Customer Details
      const detailLines = [
        member.customer_name || '',
        member.nominee_name || '',
        member.address || '',
        member.mobile_number || '',
      ];
      for (let d = 0; d < detailLines.length; d += 1) {
        const bCell = ws.getCell(rDetailStart + d, 2);
        bCell.value = detailLines[d];
        bCell.font = { name: 'Calibri', size: 10, bold: d === 0 };
        bCell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: d === 2 };
      }

      // Fill monthly receipts & Totals
      const memberMonthTotalRefs = [];
      let memberGrandPaid = 0;

      for (let mIdx = 0; mIdx < months.length; mIdx += 1) {
        const baseCol = 4 + mIdx * 4;
        const dateColL = colNumberToLetter(baseCol);
        const amtColL = colNumberToLetter(baseCol + 1);
        const totColL = colNumberToLetter(baseCol + 2);

        const receipts = memberMonthsMap.get(months[mIdx].ym) || [];
        let runningSum = 0;

        for (let rIdx = 0; rIdx < receipts.length; rIdx += 1) {
          const receipt = receipts[rIdx];
          const rowNum = rDetailStart + rIdx;
          const amt = Number(receipt.amount_received) || 0;
          runningSum += amt;

          const dCell = ws.getCell(rowNum, baseCol);
          dCell.value = parseYmdToUtcDate(receipt.collection_date);
          dCell.numFmt = 'm/d/yyyy';
          dCell.font = { name: 'Calibri', size: 10 };
          dCell.alignment = { vertical: 'middle', horizontal: 'center' };

          const aCell = ws.getCell(rowNum, baseCol + 1);
          aCell.value = amt;
          aCell.numFmt = '#,##0';
          aCell.font = { name: 'Calibri', size: 10 };
          aCell.alignment = { vertical: 'middle', horizontal: 'right' };

          const tCell = ws.getCell(rowNum, baseCol + 2);
          tCell.value = {
            formula: rIdx === 0 ? `${amtColL}${rowNum}` : `${totColL}${rowNum - 1}+${amtColL}${rowNum}`,
            result: runningSum,
          };
          tCell.numFmt = '#,##0';
          tCell.font = { name: 'Calibri', size: 10 };
          tCell.alignment = { vertical: 'middle', horizontal: 'right' };

          const rCell = ws.getCell(rowNum, baseCol + 3);
          rCell.value = formatReceiptRemarks(receipt);
          rCell.font = { name: 'Calibri', size: 9, color: { argb: 'FF334155' } };
          rCell.alignment = { vertical: 'middle', horizontal: 'left' };
        }

        monthGrandTotals[mIdx] += runningSum;
        memberGrandPaid += runningSum;

        // Month Total row
        ws.mergeCells(`${dateColL}${rTotal}:${amtColL}${rTotal}`);
        const totalLabelCell = ws.getCell(rTotal, baseCol);
        totalLabelCell.value = 'Total';
        totalLabelCell.font = { name: 'Calibri', size: 10, bold: true };
        totalLabelCell.alignment = { vertical: 'middle', horizontal: 'center' };

        const totalValCell = ws.getCell(rTotal, baseCol + 2);
        totalValCell.value = {
          formula: `SUM(${amtColL}${rDetailStart}:${amtColL}${rDetailEnd})`,
          result: runningSum,
        };
        totalValCell.numFmt = '#,##0';
        totalValCell.font = { name: 'Calibri', size: 10, bold: true };
        totalValCell.alignment = { vertical: 'middle', horizontal: 'right' };

        if (runningSum > 0) {
          ws.getCell(rTotal, baseCol).fill = FILL_YELLOW;
          ws.getCell(rTotal, baseCol + 1).fill = FILL_YELLOW;
          totalValCell.fill = FILL_YELLOW;
        }

        memberMonthTotalRefs.push(`${totColL}${rTotal}`);
      }

      // Overall Summary columns (vertically merged across detail + total rows)
      const sumPaidL = colNumberToLetter(summaryPaidColIdx);
      const sumStatusL = colNumberToLetter(summaryStatusColIdx);
      ws.mergeCells(`${sumPaidL}${rDetailStart}:${sumPaidL}${rTotal}`);
      ws.mergeCells(`${sumStatusL}${rDetailStart}:${sumStatusL}${rTotal}`);

      const sumPaidCell = ws.getCell(rDetailStart, summaryPaidColIdx);
      sumPaidCell.value = {
        formula: memberMonthTotalRefs.length ? `SUM(${memberMonthTotalRefs.join(',')})` : '0',
        result: memberGrandPaid,
      };
      sumPaidCell.numFmt = '#,##0';
      sumPaidCell.font = { name: 'Calibri', size: 11, bold: true };
      sumPaidCell.alignment = { vertical: 'middle', horizontal: 'right' };
      if (memberGrandPaid > 0) {
        sumPaidCell.fill = FILL_YELLOW;
      }

      const statusLabel = resolveCardStatusLabel(member);
      const sumStatusCell = ws.getCell(rDetailStart, summaryStatusColIdx);
      sumStatusCell.value = statusLabel;
      sumStatusCell.alignment = { vertical: 'middle', horizontal: 'center' };
      if (statusLabel === '2M DEFAULT') {
        sumStatusCell.fill = FILL_RED;
        sumStatusCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      } else if (statusLabel === 'SETTLED' || statusLabel === 'COMPLETED') {
        sumStatusCell.fill = FILL_SETTLED;
        sumStatusCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF065F46' } };
      } else {
        sumStatusCell.font = { name: 'Calibri', size: 10, bold: true };
      }

      // Thin grid border around the entire customer block
      styleRangeBorder(ws, rSub, 1, rTotal, totalCols, THIN_BORDER);

      currRow = rTotal + 1;
    }

    // Bottom Scheme Grand Total Row
    const rGrand = currRow;
    ws.getRow(rGrand).height = 24;
    ws.mergeCells(`A${rGrand}:C${rGrand}`);
    const grandTitleCell = ws.getCell(rGrand, 1);
    grandTitleCell.value = 'SCHEME GRAND TOTAL';
    grandTitleCell.font = { name: 'Calibri', size: 11, bold: true };
    grandTitleCell.alignment = { vertical: 'middle', horizontal: 'center' };
    for (let c = 1; c <= 3; c += 1) ws.getCell(rGrand, c).fill = FILL_GREEN;

    const firstMemberDetailRow = 8;
    const lastMemberRow = rGrand - 1;
    let planTotalCollected = 0;

    for (let mIdx = 0; mIdx < months.length; mIdx += 1) {
      const baseCol = 4 + mIdx * 4;
      const dateColL = colNumberToLetter(baseCol);
      const amtColL = colNumberToLetter(baseCol + 1);
      const mTotal = monthGrandTotals[mIdx];
      planTotalCollected += mTotal;

      ws.mergeCells(`${dateColL}${rGrand}:${amtColL}${rGrand}`);
      const mLabelCell = ws.getCell(rGrand, baseCol);
      mLabelCell.value = 'Grand Total';
      mLabelCell.font = { name: 'Calibri', size: 10, bold: true };
      mLabelCell.alignment = { vertical: 'middle', horizontal: 'center' };
      ws.getCell(rGrand, baseCol).fill = FILL_GREEN;
      ws.getCell(rGrand, baseCol + 1).fill = FILL_GREEN;

      const mValCell = ws.getCell(rGrand, baseCol + 2);
      mValCell.value = {
        formula: `SUM(${amtColL}${firstMemberDetailRow}:${amtColL}${lastMemberRow})`,
        result: mTotal,
      };
      mValCell.numFmt = '#,##0';
      mValCell.font = { name: 'Calibri', size: 10, bold: true };
      mValCell.alignment = { vertical: 'middle', horizontal: 'right' };
      mValCell.fill = FILL_YELLOW;

      ws.getCell(rGrand, baseCol + 3).fill = FILL_GREEN;
    }

    const sumPaidLGrand = colNumberToLetter(summaryPaidColIdx);
    const overallGrandCell = ws.getCell(rGrand, summaryPaidColIdx);
    overallGrandCell.value = {
      formula: `SUM(${sumPaidLGrand}${firstMemberDetailRow}:${sumPaidLGrand}${lastMemberRow})`,
      result: planTotalCollected,
    };
    overallGrandCell.numFmt = '#,##0';
    overallGrandCell.font = { name: 'Calibri', size: 11, bold: true };
    overallGrandCell.alignment = { vertical: 'middle', horizontal: 'right' };
    overallGrandCell.fill = FILL_YELLOW;

    const totalCardsCell = ws.getCell(rGrand, summaryStatusColIdx);
    totalCardsCell.value = `${planMembers.length} Cards`;
    totalCardsCell.font = { name: 'Calibri', size: 10, bold: true };
    totalCardsCell.alignment = { vertical: 'middle', horizontal: 'center' };
    totalCardsCell.fill = FILL_GREEN;

    styleRangeBorder(ws, rGrand, 1, rGrand, totalCols, MEDIUM_BORDER);
  }

  return workbook;
}

module.exports = {
  buildSchemeLedgerWorkbook,
};
