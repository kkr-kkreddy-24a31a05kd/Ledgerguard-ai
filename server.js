const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_PATH = path.join(__dirname, 'bills.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(PUBLIC_DIR));

// Official 15-character Indian GSTIN format:
// 2 digits state code + 5 uppercase letters + 4 digits + 1 uppercase letter + 1 entity code (1-9/A-Z) + 'Z' + 1 checksum (0-9/A-Z)
const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const VALID_STATE_CODES = new Set([
  '01', '02', '03', '04', '05', '06', '07', '08', '09', '10',
  '11', '12', '13', '14', '15', '16', '17', '18', '19', '20',
  '21', '22', '23', '24', '25', '26', '27', '28', '29', '30',
  '31', '32', '33', '34', '35', '36', '37', '38', '97', '99'
]);

function round2(num) {
  return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
}

function formatINR(amount) {
  const val = round2(amount || 0);
  return '₹' + val.toLocaleString('en-IN', {
    minimumFractionDigits: val % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2
  });
}

function validateGstin(rawGstin) {
  const gstin = String(rawGstin || '').trim().toUpperCase();
  if (!gstin) {
    return {
      status: 'MISSING',
      passed: false,
      gstin: '',
      detail: 'GSTIN is blank/missing. Input Tax Credit (ITC) cannot be claimed in GSTR-2B without a valid 15-digit GSTIN.'
    };
  }
  if (gstin.length !== 15) {
    return {
      status: 'INVALID',
      passed: false,
      gstin,
      detail: `GSTIN "${gstin}" has ${gstin.length} characters instead of the mandatory 15-digit format.`
    };
  }
  if (!GSTIN_REGEX.test(gstin) || !VALID_STATE_CODES.has(gstin.slice(0, 2))) {
    return {
      status: 'INVALID',
      passed: false,
      gstin,
      detail: `GSTIN "${gstin}" fails Indian 15-character structure (2-digit State + 10-char PAN + Entity + Z + Checksum).`
    };
  }
  return {
    status: 'VALID',
    passed: true,
    gstin,
    detail: `Valid 15-digit GSTIN (${gstin}) verified for state code ${gstin.slice(0, 2)}.`
  };
}

function generateAuditReasoning(bill, rules, status, metrics) {
  const reasons = [];

  if (status === 'APPROVED') {
    reasons.push(
      `All deterministic GST and cash-leakage rules passed for ${bill.vendorName} (${bill.invoiceNumber}).`,
      `CGST (${formatINR(bill.cgst)}) + SGST (${formatINR(bill.sgst)}) = ${formatINR(metrics.totalGst)} (${metrics.effectiveGstRate}% slab) matches Subtotal ${formatINR(bill.currentSubtotal)} + GST = Grand Total ${formatINR(bill.grandTotal)}.`
    );
    if (bill.previousPrice > 0) {
      reasons.push(
        `Unit/batch price change of ${metrics.priceChangePct >= 0 ? '+' : ''}${metrics.priceChangePct}% vs prior ${formatINR(bill.previousPrice)} is within the 25% tolerance.`
      );
    } else {
      reasons.push('No prior price spike detected and invoice number is unique in the ledger.');
    }
    reasons.push('Recommendation: Clear for immediate payout and claim eligible ITC in GSTR-2B.');
    return reasons.join(' ');
  }

  if (status === 'FLAGGED') {
    if (!rules.duplicateCheck.passed) {
      reasons.push(`CRITICAL DUPLICATE: ${rules.duplicateCheck.detail}`);
    }
    if (!rules.cgstSgstCheck.passed) {
      reasons.push(`GST SPLIT ERROR: ${rules.cgstSgstCheck.detail}`);
    }
    if (!rules.grandTotalCheck.passed) {
      reasons.push(`TOTAL MATH MISMATCH: ${rules.grandTotalCheck.detail}`);
    }
    if (!rules.priceHikeCheck.passed) {
      reasons.push(`PRICE HIKE ALERT: ${rules.priceHikeCheck.detail}`);
    }
    if (!rules.gstinCheck.passed) {
      reasons.push(`COMPLIANCE RISK: ${rules.gstinCheck.detail}`);
    }
    reasons.push(
      `Estimated cash leakage / exposure prevented by holding payout: ${formatINR(metrics.exposureAmount)}. Do NOT release payment until supplier issues a corrected tax invoice.`
    );
    return reasons.join(' ');
  }

  // HOLD
  reasons.push(
    `HOLD FOR HUMAN CHECK: Invoice ${bill.invoiceNumber} from ${bill.vendorName} passed core arithmetic (${formatINR(bill.grandTotal)}),`,
    `however ${rules.gstinCheck.detail}`,
    `Potential Input Tax Credit (ITC) at risk: ${formatINR(metrics.itcAtRisk)}. Verify supplier registration on the GST portal or obtain a revised GST tax invoice before payment.`
  );
  return reasons.join(' ');
}

function buildDisputeEmail(bill, rules, status, metrics) {
  if (status === 'APPROVED') return '';

  const issues = [];
  if (!rules.duplicateCheck.passed) {
    issues.push(`- Duplicate Invoice Alert: ${rules.duplicateCheck.detail}`);
  }
  if (!rules.cgstSgstCheck.passed) {
    issues.push(`- CGST/SGST Calculation Issue: ${rules.cgstSgstCheck.detail}`);
  }
  if (!rules.grandTotalCheck.passed) {
    issues.push(`- Grand Total Mismatch: ${rules.grandTotalCheck.detail}`);
  }
  if (!rules.priceHikeCheck.passed) {
    issues.push(`- Unexplained Price Increase (>25%): ${rules.priceHikeCheck.detail}`);
  }
  if (!rules.gstinCheck.passed) {
    issues.push(`- GSTIN Verification Required: ${rules.gstinCheck.detail}`);
  }

  const subjectPrefix = status === 'FLAGGED' ? 'URGENT DISPUTE — Payment On Hold' : 'CLARIFICATION NEEDED — GSTIN Verification';
  const actionLine = status === 'FLAGGED'
    ? `We have placed payout of ${formatINR(bill.grandTotal)} on hold (estimated discrepancy/exposure: ${formatINR(metrics.exposureAmount)}). Please issue a revised credit note / corrected tax invoice at the earliest.`
    : `We have temporarily held payout of ${formatINR(bill.grandTotal)} to protect our GSTR-2B Input Tax Credit (${formatINR(metrics.itcAtRisk)}). Please share your valid 15-digit GSTIN and an updated tax invoice.`;

  return [
    `Subject: ${subjectPrefix} | Invoice ${bill.invoiceNumber} (${bill.itemName})`,
    '',
    `Dear ${bill.vendorName} Accounts Team,`,
    '',
    `During our automated pre-payment GST & ledger audit for Invoice ${bill.invoiceNumber} (Item: ${bill.itemName}, Billed Total: ${formatINR(bill.grandTotal)}), the following audit exception(s) were detected:`,
    '',
    ...issues,
    '',
    actionLine,
    '',
    'Regards,',
    'Accounts & Compliance Desk',
    '(Verified via LedgerGuard AI)'
  ].join('\n');
}

function runDeterministicAudit(input, existingBills = []) {
  const vendorName = String(input.vendorName || '').trim() || 'Unknown Vendor';
  const invoiceNumber = String(input.invoiceNumber || '').trim().toUpperCase();
  const itemName = String(input.itemName || '').trim() || 'General Trade Goods';
  let previousPrice = round2(Math.max(0, Number(input.previousPrice) || 0));
  let matchedPriorBill = null;
  if (previousPrice <= 0 && existingBills.length > 0) {
    const normVendor = vendorName.toLowerCase();
    const normItem = itemName.toLowerCase();
    matchedPriorBill = existingBills.find(
      (b) =>
        String(b.vendorName || '').trim().toLowerCase() === normVendor &&
        String(b.itemName || '').trim().toLowerCase() === normItem &&
        Number(b.currentSubtotal) > 0
    );
    if (matchedPriorBill) {
      previousPrice = round2(Number(matchedPriorBill.currentSubtotal));
    }
  }
  const currentSubtotal = round2(Math.max(0, Number(input.currentSubtotal) || 0));
  const cgst = round2(Number(input.cgst) || 0);
  const sgst = round2(Number(input.sgst) || 0);
  const grandTotal = round2(Number(input.grandTotal) || 0);

  // 1. GSTIN check
  const gstinCheck = validateGstin(input.gstin);

  // 2. CGST + SGST = Total GST check (also checks non-negative & intra-state CGST == SGST symmetry)
  const cgstPlusSgst = round2(cgst + sgst);
  const suppliedTotalGst = input.totalGst !== undefined && input.totalGst !== null && input.totalGst !== ''
    ? round2(Number(input.totalGst))
    : cgstPlusSgst;
  const totalGst = suppliedTotalGst;
  const effectiveGstRate = currentSubtotal > 0 ? round2((totalGst / currentSubtotal) * 100) : 0;
  const cgstSgstEqual = Math.abs(cgst - sgst) <= 0.05;
  const nonNegativeTax = cgst >= 0 && sgst >= 0 && suppliedTotalGst >= 0;
  const totalGstMatchesSum = Math.abs(cgstPlusSgst - suppliedTotalGst) <= 0.05;

  let cgstSgstPassed = nonNegativeTax && cgstSgstEqual && totalGstMatchesSum;
  let cgstSgstDetail = '';
  if (!nonNegativeTax) {
    cgstSgstDetail = `Negative tax detected (CGST ${formatINR(cgst)}, SGST ${formatINR(sgst)}).`;
  } else if (!totalGstMatchesSum) {
    cgstSgstDetail = `CGST (${formatINR(cgst)}) + SGST (${formatINR(sgst)}) = ${formatINR(cgstPlusSgst)}, which does not equal stated Total GST ${formatINR(suppliedTotalGst)}.`;
  } else if (!cgstSgstEqual) {
    cgstSgstDetail = `CGST (${formatINR(cgst)}) ≠ SGST (${formatINR(sgst)}). Intra-state GST requires equal CGST & SGST split (Sum = ${formatINR(cgstPlusSgst)}).`;
  } else {
    cgstSgstDetail = `CGST (${formatINR(cgst)}) + SGST (${formatINR(sgst)}) = ${formatINR(totalGst)} (${effectiveGstRate}% effective GST).`;
  }

  // 3. Subtotal + Total GST = Grand Total check
  const expectedGrandTotal = round2(currentSubtotal + totalGst);
  const grandTotalDiff = round2(grandTotal - expectedGrandTotal);
  const grandTotalPassed = currentSubtotal > 0 && grandTotal >= 0 && Math.abs(grandTotalDiff) <= 0.05;
  let grandTotalDetail = '';
  if (currentSubtotal <= 0) {
    grandTotalDetail = `Current Subtotal must be greater than ₹0 (received ${formatINR(currentSubtotal)}).`;
  } else if (!grandTotalPassed) {
    const dir = grandTotalDiff > 0 ? 'overbilled' : 'underbilled';
    grandTotalDetail = `Subtotal (${formatINR(currentSubtotal)}) + GST (${formatINR(totalGst)}) = ${formatINR(expectedGrandTotal)}, but invoice states ${formatINR(grandTotal)} (${dir} by ${formatINR(Math.abs(grandTotalDiff))}).`;
  } else {
    grandTotalDetail = `Subtotal (${formatINR(currentSubtotal)}) + Total GST (${formatINR(totalGst)}) = ${formatINR(expectedGrandTotal)} matches Grand Total ${formatINR(grandTotal)}.`;
  }

  // 4. Duplicate Invoice Check
  const duplicateMatch = existingBills.find(
    (b) => String(b.invoiceNumber || '').trim().toUpperCase() === invoiceNumber && invoiceNumber.length > 0
  );
  const duplicatePassed = !duplicateMatch;
  const duplicateDetail = duplicateMatch
    ? `Invoice ${invoiceNumber} already exists in ledger (recorded on ${duplicateMatch.createdAt.slice(0, 10)} from ${duplicateMatch.vendorName} for ${formatINR(duplicateMatch.grandTotal)}).`
    : `Invoice number ${invoiceNumber || 'N/A'} is unique — no duplicate found in ${existingBills.length} ledger records.`;

  // 5. >25% Price Hike Check
  let priceChangePct = 0;
  let priceHikePassed = true;
  let priceHikeDetail = 'No prior baseline price provided — treated as first-time procurement rate.';
  let priceHikeExcess = 0;

  if (previousPrice > 0) {
    const baselineSource = matchedPriorBill ? `prior bill ${matchedPriorBill.invoiceNumber}` : 'previous price';
    priceChangePct = round2(((currentSubtotal - previousPrice) / previousPrice) * 100);
    if (priceChangePct > 25) {
      priceHikePassed = false;
      priceHikeExcess = round2(currentSubtotal - previousPrice);
      priceHikeDetail = `Subtotal ${formatINR(currentSubtotal)} is +${priceChangePct}% higher than ${baselineSource} ${formatINR(previousPrice)} (exceeds 25% cap by ${formatINR(round2(currentSubtotal - previousPrice * 1.25))}).`;
    } else {
      priceHikeDetail = `Price change of ${priceChangePct >= 0 ? '+' : ''}${priceChangePct}% vs ${baselineSource} ${formatINR(previousPrice)} is within the 25% threshold.`;
    }
  }

  const rules = {
    gstinCheck: { label: '15-Digit GSTIN Format', passed: gstinCheck.passed, status: gstinCheck.status, detail: gstinCheck.detail },
    cgstSgstCheck: { label: 'CGST + SGST = Total GST', passed: cgstSgstPassed, detail: cgstSgstDetail },
    grandTotalCheck: { label: 'Subtotal + GST = Grand Total', passed: grandTotalPassed, detail: grandTotalDetail },
    duplicateCheck: { label: 'Duplicate Invoice Check', passed: duplicatePassed, detail: duplicateDetail },
    priceHikeCheck: { label: '>25% Price Hike Check', passed: priceHikePassed, detail: priceHikeDetail }
  };

  // Determine overall status
  const hasCriticalRedFlag = !duplicatePassed || !cgstSgstPassed || !grandTotalPassed || !priceHikePassed;
  let status = 'APPROVED';
  let statusHeadline = 'Bill is clean, Safe to Pay';

  if (hasCriticalRedFlag) {
    status = 'FLAGGED';
    statusHeadline = 'Duplicate / Wrong GST Math / Price Hike - Do Not Pay';
  } else if (!gstinCheck.passed) {
    status = 'HOLD';
    statusHeadline = 'GSTIN Missing / Doubt - Need Human Check';
  }

  // Deterministic savings / exposure calculation
  let exposureAmount = 0;
  if (status === 'FLAGGED') {
    if (!duplicatePassed) {
      exposureAmount = round2(grandTotal);
    } else {
      if (!grandTotalPassed) exposureAmount += Math.abs(grandTotalDiff);
      if (!cgstSgstPassed && !cgstSgstEqual) exposureAmount += Math.abs(round2(cgst - sgst));
      if (!priceHikePassed) exposureAmount += priceHikeExcess;
      if (exposureAmount === 0) exposureAmount = round2(totalGst);
      exposureAmount = round2(exposureAmount);
    }
  }

  const itcAtRisk = !gstinCheck.passed ? round2(totalGst) : 0;

  const billRecord = {
    id: `BILL-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
    vendorName,
    gstin: gstinCheck.gstin,
    invoiceNumber,
    itemName,
    previousPrice,
    currentSubtotal,
    cgst,
    sgst,
    totalGst,
    grandTotal,
    expectedGrandTotal,
    effectiveGstRate,
    priceChangePct,
    status,
    statusHeadline,
    exposureAmount,
    itcAtRisk,
    rules,
    reasoning: '',
    disputeEmail: '',
    createdAt: new Date().toISOString()
  };

  const metrics = { totalGst, expectedGrandTotal, effectiveGstRate, priceChangePct, exposureAmount, itcAtRisk };
  billRecord.reasoning = generateAuditReasoning(billRecord, rules, status, metrics);
  billRecord.disputeEmail = buildDisputeEmail(billRecord, rules, status, metrics);

  return billRecord;
}

function createInitialDatabase() {
  // 334 archived historical bills + 8 active recent bills = 342 Total Bills Scanned (280 Approved, 42 Flagged, 20 Hold)
  const baselineStats = {
    totalAudited: 334,
    approved: 275,
    flagged: 40,
    hold: 19,
    historicalSavedAmount: 268450
  };

  const seedInputs = [
    {
      vendorName: 'Mahalaxmi Agro Traders',
      gstin: '27AABCM4821K1Z5',
      invoiceNumber: 'INV-2026-1042',
      itemName: 'Basmati Rice Premium (50kg x 20 Bags)',
      previousPrice: 44000,
      currentSubtotal: 45000,
      cgst: 1125,
      sgst: 1125,
      grandTotal: 47250,
      createdAt: '2026-12-01T09:15:00.000Z'
    },
    {
      vendorName: 'Shree Ganesh Electricals',
      gstin: '27AAACS8291E1Z2',
      invoiceNumber: 'SGE-9914',
      itemName: 'Polycab Copper Wire 2.5mm Coils (40 Units)',
      previousPrice: 28000,
      currentSubtotal: 30000,
      cgst: 2700,
      sgst: 2700,
      grandTotal: 35400,
      createdAt: '2026-12-01T11:40:00.000Z'
    },
    {
      vendorName: 'Kaveri Packaging & Cartons',
      gstin: '29AABCK7742M1Z8',
      invoiceNumber: 'KPC-2026-508',
      itemName: '5-Ply Corrugated Master Cartons (1200 pcs)',
      previousPrice: 18000,
      currentSubtotal: 24500,
      cgst: 2940,
      sgst: 2205,
      grandTotal: 30600,
      createdAt: '2026-12-01T14:20:00.000Z'
    },
    {
      vendorName: 'Balaji Wholesale Kirana',
      gstin: '',
      invoiceNumber: 'BWK-412',
      itemName: 'Refined Sunflower Oil 15L Tins (18 Tins)',
      previousPrice: 31500,
      currentSubtotal: 32400,
      cgst: 810,
      sgst: 810,
      grandTotal: 34020,
      createdAt: '2026-12-02T10:05:00.000Z'
    },
    {
      vendorName: 'Navrang Hardware & Fasteners',
      gstin: '24AABCN3190P1Z4',
      invoiceNumber: 'NHF-7720',
      itemName: 'SS304 Industrial Bolts & Nuts Assortment',
      previousPrice: 14500,
      currentSubtotal: 15000,
      cgst: 1350,
      sgst: 1350,
      grandTotal: 17700,
      createdAt: '2026-12-02T13:10:00.000Z'
    },
    {
      vendorName: 'Surya Textile Mills Surat',
      gstin: '24AAECS6411D1Z9',
      invoiceNumber: 'STM-2026-331',
      itemName: 'Cotton Poplin Shirting Rolls (500m)',
      previousPrice: 38000,
      currentSubtotal: 40000,
      cgst: 1000,
      sgst: 1000,
      grandTotal: 42000,
      createdAt: '2026-12-02T16:45:00.000Z'
    },
    {
      vendorName: 'Om Sai Logistics & Supply',
      gstin: '07AAACO1982H1Z1',
      invoiceNumber: 'OSL-883',
      itemName: 'Thermal Barcode Labels & Ribbon Pack',
      previousPrice: 8000,
      currentSubtotal: 11200,
      cgst: 1008,
      sgst: 1008,
      grandTotal: 13216,
      createdAt: '2026-12-03T08:30:00.000Z'
    },
    {
      vendorName: 'Deccan Spices & Dryfruits',
      gstin: '36AABCD5510L1Z7',
      invoiceNumber: 'DSD-119',
      itemName: 'W320 Cashew Bulk Tins (10kg x 4)',
      previousPrice: 27000,
      currentSubtotal: 28000,
      cgst: 700,
      sgst: 700,
      grandTotal: 29400,
      createdAt: '2026-12-03T09:50:00.000Z'
    }
  ];

  const bills = [];
  // Build sequentially (oldest first) then reverse so newest is at index 0
  for (const seed of seedInputs) {
    const audited = runDeterministicAudit(seed, bills);
    audited.createdAt = seed.createdAt;
    audited.id = `SEED-${seed.invoiceNumber}`;
    bills.push(audited);
  }
  bills.reverse();

  const db = { baselineStats, bills };
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), 'utf8');
  return db;
}

function readDb() {
  if (!fs.existsSync(DB_PATH)) {
    return createInitialDatabase();
  }
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.bills) || !parsed.baselineStats) {
      return createInitialDatabase();
    }
    return parsed;
  } catch (err) {
    console.error('Failed to read bills.json, re-initializing:', err.message);
    return createInitialDatabase();
  }
}

function writeDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), 'utf8');
}

function computeKpis(db) {
  const base = db.baselineStats;
  const bills = db.bills;

  let ledgerApproved = 0;
  let ledgerFlagged = 0;
  let ledgerHold = 0;
  let ledgerSavedAmount = 0;
  let ledgerApprovedVolume = 0;
  let ledgerHoldItcRisk = 0;

  for (const bill of bills) {
    if (bill.status === 'APPROVED') {
      ledgerApproved += 1;
      ledgerApprovedVolume += Number(bill.grandTotal) || 0;
    } else if (bill.status === 'FLAGGED') {
      ledgerFlagged += 1;
      ledgerSavedAmount += Number(bill.exposureAmount) || 0;
    } else if (bill.status === 'HOLD') {
      ledgerHold += 1;
      ledgerHoldItcRisk += Number(bill.itcAtRisk) || 0;
    }
  }

  return {
    totalBillsAudited: base.totalAudited + bills.length,
    autoApproved: base.approved + ledgerApproved,
    flaggedIssues: base.flagged + ledgerFlagged,
    holdForReview: base.hold + ledgerHold,
    ledgerCount: bills.length,
    totalLeakageSaved: round2(base.historicalSavedAmount + ledgerSavedAmount),
    moneyAndItcSaved: round2(base.historicalSavedAmount + ledgerSavedAmount + ledgerHoldItcRisk),
    ledgerSavedAmount: round2(ledgerSavedAmount),
    ledgerApprovedVolume: round2(ledgerApprovedVolume),
    ledgerHoldItcRisk: round2(ledgerHoldItcRisk)
  };
}

function csvEscape(value) {
  let str = value === null || value === undefined ? '' : String(value);
  // Neutralize CSV spreadsheet formula injection while preserving plain text
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// GET /api/bills — returns all bills + live computed KPI counts
app.get('/api/bills', (req, res) => {
  try {
    const db = readDb();
    res.json({
      bills: db.bills,
      kpis: computeKpis(db)
    });
  } catch (err) {
    console.error('GET /api/bills error:', err);
    res.status(500).json({ error: 'Failed to load bills database.' });
  }
});

// POST /api/bills/audit — runs deterministic rules + reasoning, saves to bills.json
app.post('/api/bills/audit', (req, res) => {
  try {
    const payload = req.body || {};
    if (!payload.vendorName || !payload.invoiceNumber || !payload.itemName) {
      return res.status(400).json({
        error: 'Vendor Name, Invoice Number, and Item Name are required.'
      });
    }
    if (Number(payload.currentSubtotal) <= 0 || Number.isNaN(Number(payload.currentSubtotal))) {
      return res.status(400).json({
        error: 'Current Subtotal must be a valid positive amount.'
      });
    }

    const db = readDb();
    const auditResult = runDeterministicAudit(payload, db.bills);
    db.bills.unshift(auditResult);
    writeDb(db);

    res.status(201).json({
      bill: auditResult,
      bills: db.bills,
      kpis: computeKpis(db)
    });
  } catch (err) {
    console.error('POST /api/bills/audit error:', err);
    res.status(500).json({ error: 'Audit engine encountered an internal error.' });
  }
});

// GET /api/bills/export-csv — downloads a properly escaped .csv audit report
app.get('/api/bills/export-csv', (req, res) => {
  try {
    const db = readDb();
    const headers = [
      'Bill ID',
      'Audit Timestamp',
      'Vendor Name',
      'GSTIN',
      'Invoice Number',
      'Item Name',
      'Previous Price (INR)',
      'Current Subtotal (INR)',
      'CGST (INR)',
      'SGST (INR)',
      'Total GST (INR)',
      'Grand Total (INR)',
      'Status',
      'Status Headline',
      'GSTIN Check',
      'CGST+SGST Check',
      'Subtotal+GST=Total Check',
      'Duplicate Check',
      '>25% Price Hike Check',
      'Exposure / Saved (INR)',
      'ITC At Risk (INR)',
      'Audit Reasoning'
    ];

    const rows = db.bills.map((b) => [
      b.id,
      b.createdAt,
      b.vendorName,
      b.gstin || 'MISSING',
      b.invoiceNumber,
      b.itemName,
      b.previousPrice,
      b.currentSubtotal,
      b.cgst,
      b.sgst,
      b.totalGst,
      b.grandTotal,
      b.status,
      b.statusHeadline,
      b.rules?.gstinCheck?.passed ? 'PASS' : 'FAIL',
      b.rules?.cgstSgstCheck?.passed ? 'PASS' : 'FAIL',
      b.rules?.grandTotalCheck?.passed ? 'PASS' : 'FAIL',
      b.rules?.duplicateCheck?.passed ? 'PASS' : 'FAIL',
      b.rules?.priceHikeCheck?.passed ? 'PASS' : 'FAIL',
      b.exposureAmount,
      b.itcAtRisk,
      b.reasoning
    ]);

    const csvContent = '\uFEFF' + [headers, ...rows]
      .map((row) => row.map(csvEscape).join(','))
      .join('\r\n');

    const dateStamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ledgerguard-audit-report-${dateStamp}.csv"`);
    res.send(csvContent);
  } catch (err) {
    console.error('GET /api/bills/export-csv error:', err);
    res.status(500).json({ error: 'Failed to export CSV report.' });
  }
});

// DELETE /api/bills/:id — deletes bill by id from bills.json, returns updated list & KPIs
app.delete('/api/bills/:id', (req, res) => {
  try {
    const { id } = req.params;
    const db = readDb();
    const idx = db.bills.findIndex((b) => b.id === id);
    if (idx === -1) {
      return res.status(404).json({ error: `Bill with id "${id}" not found.` });
    }
    const [removed] = db.bills.splice(idx, 1);
    writeDb(db);

    res.json({
      deletedId: removed.id,
      bills: db.bills,
      kpis: computeKpis(db)
    });
  } catch (err) {
    console.error('DELETE /api/bills/:id error:', err);
    res.status(500).json({ error: 'Failed to delete bill.' });
  }
});

// Fallback to index.html for root
app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Initialize bills.json on startup if missing
readDb();

app.listen(PORT, () => {
  console.log(`LedgerGuard AI running at http://localhost:${PORT}`);
});
