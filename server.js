// server.js (memory-only)
require('dotenv').config();
const express = require('express');
const SFTPClient = require('ssh2-sftp-client');
const { parse } = require('csv-parse');
const cors = require('cors');
const bodyParser = require('body-parser');
const { Readable } = require('stream');
const fs = require('fs');

const app = express();

app.use(express.json());
app.use(cors({
  origin: '*', // ✅ allow any origin
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(bodyParser.json());
// app.use(express.static('public')); // optional; safe to remove on GAE

// ====== CONFIG ======
const {
  SFTP_HOST = 'brain.starmarkfin.com',
  SFTP_PORT = '9222',
  SFTP_USER,
  SFTP_PASS,
  SFTP_REMOTE_PATH = '/InsaitNightly.csv',
  PORT = 3000,
  LOCAL_MODE = false, // 👈 set to true for local CSV read
  LOCAL_CSV_PATH = './data/InsaitNightly.csv' // 👈 your file
} = process.env;

let rows = [];     // in-memory cache of CSV rows
let columns = [];  // header list

// ====== Normalizers ======
const normPhone = (p) => (p || '')
  .toString()
  .replace(/\D+/g, '')
  .replace(/^1/, '');  // drop leading US 1 if present

const normZip = (z) => (z || '').toString().trim();
const normMonth = (m) => {
  if (m == null) return '';
  const n = String(m).trim();
  if (!n) return '';
  const asInt = parseInt(n, 10);
  return Number.isFinite(asInt) ? String(asInt) : n;
};

// ====== Row helpers ======
const getPhoneCandidates = (row) => [
  normPhone(row.Phone1),
  normPhone(row.Phone2),
  normPhone(row.Phone3),
].filter(Boolean);

const getBirthMonth = (row) => normMonth(row.BirthMonth);
const getZip = (row) => normZip(row.Zip_Code);

// ====== CSV parsing (Buffer -> memory) ======
function parseCsvFromBuffer(buffer) {
  return new Promise((resolve, reject) => {
    const out = [];
    let headers = [];
    const parser = parse({ columns: true, skip_empty_lines: true });

    parser.on('headers', (hdrs) => { headers = hdrs; });
    parser.on('data', (rec) => out.push(rec));
    parser.on('end', () => resolve({ headers, out }));
    parser.on('error', reject);

    Readable.from(buffer).pipe(parser);
  });
}

// ====== SFTP fetch (Buffer only) ======
async function fetchCsvBufferFromSftp() {
  const sftp = new SFTPClient();
  await sftp.connect({
    host: SFTP_HOST,
    port: Number(SFTP_PORT),
    username: SFTP_USER,
    password: SFTP_PASS,
    readyTimeout: 20000,
  });
  // When called with only remote path, .get returns a Buffer
  const buf = await sftp.get(SFTP_REMOTE_PATH);
  await sftp.end();
  return buf;
}

// ====== Load into memory ======
async function loadCacheFromSftp() {
  let buf;

  if (LOCAL_MODE === 'true' || LOCAL_MODE === true) {
    console.log(`📂 Local mode active — reading from ${LOCAL_CSV_PATH}`);
    buf = fs.readFileSync(LOCAL_CSV_PATH);
  } else {
    console.log('🌐 Fetching CSV from SFTP server...');
    buf = await fetchCsvBufferFromSftp();
  }

  const { headers, out } = await parseCsvFromBuffer(buf);

  // 🧹 Normalize missing fields
  const normalized = out.map((r, i) => {
   // If State is missing or empty → set to "None"
    if (!r.State || !r.State.toString().trim()) {
      r.State = 'None';
    }

    // If CurrOffer_Percent missing or not numeric → set to 0
    if (!r.CurrOffer_Percent || isNaN(parseFloat(r.CurrOffer_Percent))) {
      r.CurrOffer_Percent = 80;
      r.CurrOffer_NumPays = 9;
    } else {
      r.CurrOffer_Percent = parseFloat(r.CurrOffer_Percent);
    }

    // If PrevOffer_Percent missing or not numeric → set to 0
    if (!r.PrevOffer_Percent || isNaN(parseFloat(r.PrevOffer_Percent))) {
      r.PrevOffer_Percent = 80;
      r.PrevOffer_NumPays = 9;
    } else {
      r.PrevOffer_Percent = parseFloat(r.PrevOffer_Percent);
    }

    return r;
  });

  columns = headers;
  rows = normalized;
  columns = headers;
  rows = out;
  console.log(`✅ Loaded ${rows.length} rows. Columns: ${columns.join(', ')}`);
}

// ====== Bootstrap ======
async function bootstrap() {
  console.log('Fetching CSV from SFTP to memory…');
  await loadCacheFromSftp();
}

// ====== ROUTES ======
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    rowsCached: rows.length,
    columns,
    source: 'SFTP CSV (memory)',
  });
});

/**
 * POST /lookup
 * Body accepts any subset of:
 *   { "phone": "...", "birthMonth": "3", "zipCode": "32058" }
 * AND match on provided fields. Returns the first full row (as in your working code).
 */
app.post('/lookup', (req, res) => {
  try {
    const { Phone1, SSNlast4, BirthMonth, Zip_Code, starmarkID } = req.body || {};

    console.log('🔹 Incoming lookup request:', { Phone1, SSNlast4, BirthMonth, Zip_Code, starmarkID });

    const p = Phone1 ? normPhone(Phone1) : null;
    const s = SSNlast4 ? SSNlast4.toString().trim() : null;
    const bm = BirthMonth ? normMonth(BirthMonth) : null;
    const z = Zip_Code ? normZip(Zip_Code) : null;
    const sid = starmarkID ? starmarkID.toString().trim() : null;

    console.log('🔹 Normalized values:', { p, s, bm, z, sid });

    // 🟢 If only StarmarkID provided → direct lookup
    if (sid && !p && !s && !bm && !z) {
      console.log('🔹 Direct StarmarkID lookup triggered...');
      const matches = rows.filter((r, i) => (r.StarmarkID || '').toString().trim() === sid);
      console.log(`🔹 Lookup complete by StarmarkID. Found ${matches.length} match(es).`);
      if (matches.length === 0) {
        console.warn(`❌ No matches found for StarmarkID: ${sid}`);
        return res.status(500).json({ error: 'not_found', message: 'No matching record found' });
      }

      return res.json({ count: matches.length, data: matches[0] || null });
    }

    // 🟢 If only StarmarkID provided → direct lookup
    if (p && !sid && !s && !bm && !z) {
      console.log('🔹 Direct Phone lookup triggered...');
      const matches = rows.filter((r, i) => {
        const phones = getPhoneCandidates(r);
        const phoneMatch = p && phones.includes(p);
        return phoneMatch;
      });
      console.log(`🔹 Lookup complete by Phone. Found ${matches.length} match(es).`);
      if (matches.length === 0) {
        console.warn(`❌ No matches found for Phone: ${p}`);
        return res.status(500).json({ error: 'not_found', message: 'No matching record found' });
      }

      return res.json({ count: matches.length, data: matches[0] || null });
    }

    // --- determine which valid combo is present ---
    // combos can use either Phone or StarmarkID
    const hasCombo1 = (p || sid) && s && bm && !z;
    const hasCombo2 = (p || sid) && s && z && !bm;
    const hasCombo3 = (p || sid) && bm && z && !s;

    console.log('🔹 Combo flags:', { hasCombo1, hasCombo2, hasCombo3 });

    // ❌ invalid mix
    if (!(hasCombo1 || hasCombo2 || hasCombo3)) {
      console.warn('⚠️ Invalid field combination received.');
      return res.status(400).json({
        error: 'invalid_fields',
        message:
          'Request must include exactly one valid combination: ' +
          '(Phone1|StarmarkID + SSNlast4 + BirthMonth) OR ' +
          '(Phone1|StarmarkID + SSNlast4 + Zip_Code) OR ' +
          '(Phone1|StarmarkID + BirthMonth + Zip_Code)'
      });
    }

    // --- filter matches ---
    const matches = rows.filter((r, i) => {
      const phones = getPhoneCandidates(r);
      const starmarkMatch = sid && (r.StarmarkID || '').toString().trim() === sid;
      const phoneMatch = p && phones.includes(p);

      if (!(phoneMatch || starmarkMatch)) return false;

      let comboMatch = false;
      if (hasCombo1) {
        comboMatch = getBirthMonth(r) === bm && (r.SSNlast4 || '').trim() === s;
      } else if (hasCombo2) {
        comboMatch = getZip(r) === z && (r.SSNlast4 || '').trim() === s;
      } else if (hasCombo3) {
        comboMatch = getBirthMonth(r) === bm && getZip(r) === z;
      }

      if (comboMatch) console.log(`✅ Match found at row index ${i}`);
      return comboMatch;
    });

    console.log(`🔹 Lookup complete. Found ${matches.length} match(es).`);
     // ❌ No matches found → fail
     if (matches.length === 0) {
      console.warn('❌ No matches found for provided criteria.');
      return res.status(500).json({ error: 'not_found', message: 'No matching record found' });
    }

    res.json({ count: matches.length, data: matches[0] || null });

  } catch (err) {
    console.error('❌ Error during lookup:', err);
    res.status(500).json({ error: 'lookup_failed', details: String(err) });
  }
});

// Force re-fetch from SFTP and reload cache (memory-only)
app.get('/reload', async (req, res) => {
  try {
    loadCacheFromSftp();
    res.json({ ok: true, rows: rows.length, columns });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'reload_failed', details: String(err) });
  }
});

// ====== CHARGE API (dummy setup for one-time payments) ======
app.post('/charge', (req, res) => {
  try {
    const authHeader = req.headers['authorization'] || '';
    const bearerToken = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : authHeader;

    console.log('💳 Incoming charge request');
    console.log('🔐 Bearer token:', bearerToken || '(none)');
    console.log('📦 Request body:', req.body);

    // Dummy success response
    const response = {
      reference_number: 'REF-' + Math.floor(Math.random() * 1000000),
      status: 'success',
      message: 'Dummy payment processed successfully (simulation mode)',
      timestamp: new Date().toISOString(),
    };

    res.status(200).json(response);
  } catch (err) {
    console.error('❌ Error in /charge route:', err);
    res.status(500).json({ error: 'charge_failed', message: String(err) });
  }
});

app.post('/lookup2', (req, res) => {
  if(req.body.verMethod) {
    req.body[req.body.verMethod] = req.body.verValue;
  }
  try {
    const {
      Phone1,
      starmarkID,
      dob,
      ssn_last4,
      zip,
      email,
      street_address
    } = req.body || {};

    console.log('🔹 Incoming verification request:', req.body);

    // Normalize identifier fields
    const p = Phone1 ? normPhone(Phone1) : null;
    const sid = starmarkID ? starmarkID.toString().trim() : null;

    // Normalize extra fields
    const s = ssn_last4 ? ssn_last4.toString().trim() : null;
    const z = zip ? normZip(zip) : null;
    const em = email ? email.toString().trim().toLowerCase() : null;
    const addr = street_address ? street_address.toString().trim().toLowerCase() : null;

    // DOB: expected "MM-DD"
    let dobMonth = null;
    let dobDay = null;
    if (dob) {
      const parts = dob.split('-');
      if (parts.length === 2) {
        dobMonth = parts[0];
        dobDay = parts[1];
        dobMonth = (dobMonth || '').toString().padStart(2, '0');
        dobDay = (dobDay || '').toString().padStart(2, '0');
      }
    }

    console.log('🔹 Normalized values:', {
      p, sid, dobMonth, dobDay, s, z, em, addr
    });

    // Check if extras exist
    const hasExtras = !!(dob || s || z || em || addr);

    // -------------------------------
    // 1️⃣ MUST have identifier
    // -------------------------------
    if (!p && !sid) {
      return res.status(400).json({
        error: 'missing_identifier',
        message: 'Either Phone1 or StarmarkID must be provided'
      });
    }

    // -------------------------------
    // 2️⃣ NO extras → direct matching
    // -------------------------------
    if (!hasExtras) {
      // StarmarkID-only lookup
      if (sid) {
        const matches = rows.filter(r => (r.StarmarkID || '').toString().trim() === sid);
        if (matches.length === 0)
          return res.status(500).json({ error: 'not_found', message: 'No matching record found' });

        return res.json({ verified: true, data: matches[0] });
      }

      // Phone-only lookup
      if (p) {
        const matches = rows.filter(r => getPhoneCandidates(r).includes(p));
        if (matches.length === 0)
          return res.status(500).json({ error: 'not_found', message: 'No matching record found' });

        return res.json({ verified: true, data: matches[0] });
      }
    }

    // -------------------------------
    // 3️⃣ Extras provided → must match identifier + extra fields
    // -------------------------------
    console.log('🔍 Matching with identifier + verification fields…');

    const matches = rows.filter((r, i) => {
      // IDENTIFIER MATCH
      const phoneMatch = p && getPhoneCandidates(r).includes(p);
      const starmarkMatch = sid && (r.StarmarkID || '').toString().trim() === sid;

      if (!(phoneMatch || starmarkMatch)) return false;

      // EXTRA FIELD MATCHING:

      // DOB check (BirthMonth + BirthDay)
      if (dob) {
        const rowMonth = (r.BirthMonth || '').toString().padStart(2, '0');
        const rowDay = (r.BirthDay || '').toString().padStart(2, '0');
        if (rowMonth !== dobMonth || rowDay !== dobDay) return false;
      }

      // SSN last 4
      if (s && (r.SSNlast4 || '').toString().trim() !== s) return false;

      // ZIP
      if (z && normZip(r.Zip_Code) !== z) return false;

      // Email
      if (em && (r.Email || '').toString().trim().toLowerCase() !== em) return false;

      // Street address
      if (addr && (r.Address1 || '').toString().trim().toLowerCase() !== addr) return false;

      console.log(`✅ Match found at row ${i}`);
      return true;
    });

    if (matches.length === 0) {
      console.warn('❌ No matching record found.');
      return res.status(500).json({ error: 'not_found', message: 'No matching record found' });
    }

    return res.json({ verified: true, count: matches.length, data: matches[0] });

  } catch (err) {
    console.error('❌ Error in lookup:', err);
    res.status(500).json({ error: 'lookup_failed', message: err.message });
  }
});

// ====== START ======
bootstrap()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server listening on http://localhost:${PORT}`);
    });
  })
  .catch((e) => {
    console.error('Bootstrap failed:', e);
    process.exit(1);
  });
