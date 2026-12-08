# LedgerGuard AI

**Offline-first FinTech Invoice, GST & Cash-Leakage Audit Dashboard** built for Indian shops, traders, and MSMEs.

### 🚀 Live Demo

**[Open Live Demo — LedgerGuard AI](https://ledgerguard-ai-n0t8.onrender.com)**

> **Note:** Hosted on a free Render instance — it may take **~40–50 seconds** to wake up on the first load.

> **Core Architecture Rule:**
> `Rules check GST Math + 15-digit GSTIN Format 100% accurate. AI is used only for Reasoning, NOT for Math.`

---

## Features

- **100% Deterministic Rule Engine (`server.js`)**:
  - **15-Digit Indian GSTIN Validation**: Validates state code (`01`–`38`, `97`, `99`), PAN structure, entity digit, `Z`, and checksum.
  - **CGST + SGST Split Check**: Verifies non-negative tax values and equal intra-state CGST/SGST split.
  - **Subtotal + GST = Grand Total Check**: Catches overbilling or arithmetic discrepancies to the paisa.
  - **Duplicate Invoice Detection**: Flags any invoice number already present in `bills.json`.
  - **>25% Price Hike Detection**: Compares `Current Subtotal` against `Previous Price` to catch sudden supplier rate jumps.
- **Rule-Grounded AI Audit Reasoning & Auto Dispute Email**:
  - Generates plain-English audit explanations and estimated ₹ leakage/ITC exposure.
  - Automatically drafts a ready-to-send **Supplier Dispute / Clarification Email** with one-click copy for `FLAGGED` and `HOLD` invoices.
- **Local JSON Database (`bills.json`)**:
  - Auto-initializes with realistic baseline KPIs (`342` total audited) and 8 Indian trade invoices on first startup.
- **Interactive Dark FinTech Glassmorphic UI (`public/index.html`)**:
  - Live KPI cards with subtle 3D hover tilt.
  - Interactive Chart.js Doughnut (Audit Status Breakdown) & Bar Chart (Approved Spend vs Leakage Saved vs ITC at Risk).
  - Drag & drop Invoice PDF/Image OCR simulator, 4 one-click demo presets, manual invoice entry, live search/status filtering, per-row delete, and RFC-4180 CSV export.

---

## Prerequisites

- **Node.js** (v18+ recommended) and **npm** installed on your machine.

---

## Step-by-Step Setup & Run Instructions

1. **Open a terminal in the project folder** (`LedgerGuard`):

   ```bash
   cd LedgerGuard
   ```

2. **Initialize npm (if `package.json` is not present) and install dependencies**:

   ```bash
   npm init -y
   npm install express cors
   ```

3. **Start the server**:

   ```bash
   node server.js
   ```

4. **Open the dashboard in your browser**:

   - **Local URL:** Visit [http://localhost:3000](http://localhost:3000) *(available only locally after starting the server with `node server.js`)*
   - **Live Deployment URL:** [https://ledgerguard-ai-n0t8.onrender.com](https://ledgerguard-ai-n0t8.onrender.com) *(free Render instance; allow ~40–50 seconds for initial cold start)*

   The dashboard opens directly with zero login required, and `bills.json` is automatically created if missing.

---

## API Routes

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/bills` | Returns all ledger bills and live computed KPIs |
| `POST` | `/api/bills/audit` | Audits an invoice deterministically, saves to `bills.json`, returns result + updated KPIs |
| `DELETE` | `/api/bills/:id` | Deletes a bill by ID from `bills.json` and returns updated bills & KPIs |
| `GET` | `/api/bills/export-csv` | Downloads a properly escaped `.csv` audit report |
