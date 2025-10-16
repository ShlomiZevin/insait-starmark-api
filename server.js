// server.js (memory-only)
require('dotenv').config();
const express = require('express');
const SFTPClient = require('ssh2-sftp-client');
const { parse } = require('csv-parse');
const cors = require('cors');
const bodyParser = require('body-parser');
const { Readable } = require('stream');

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
  const buf = await fetchCsvBufferFromSftp();
  const { headers, out } = await parseCsvFromBuffer(buf);
  columns = headers;
  rows = out;
  console.log(`Loaded ${rows.length} rows. Columns: ${columns.join(', ')}`);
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
    const { Phone1, SSNlast4, BirthMonth, Zip_Code } = req.body || {};

    const p = Phone1 ? normPhone(Phone1) : null;
    const s = SSNlast4 ? SSNlast4.toString().trim() : null;
    const bm = BirthMonth ? normMonth(BirthMonth) : null;
    const z = Zip_Code ? normZip(Zip_Code) : null;

    // --- determine which valid combo is present ---
    const hasCombo1 = p && s && bm && !z; // Phone + SSN + BirthMonth
    const hasCombo2 = p && s && z && !bm; // Phone + SSN + Zip
    const hasCombo3 = p && bm && z && !s; // Phone + BirthMonth + Zip

    // if none or invalid mix — reject
    if (!(hasCombo1 || hasCombo2 || hasCombo3)) {
      return res.status(400).json({
        error: 'invalid_fields',
        message:
          'Request must include exactly one valid combination: (Phone1+SSNlast4+BirthMonth) OR (Phone1+SSNlast4+Zip_Code) OR (Phone1+BirthMonth+Zip_Code)'
      });
    }

    // --- filter matches ---
    const matches = rows.filter((r) => {
      const phones = getPhoneCandidates(r);
      if (!phones.includes(p)) return false;

      if (hasCombo1) {
        return (
          getBirthMonth(r) === bm &&
          (r.SSNlast4 || '').trim() === s
        );
      }

      if (hasCombo2) {
        return (
          getZip(r) === z &&
          (r.SSNlast4 || '').trim() === s
        );
      }

      if (hasCombo3) {
        return (
          getBirthMonth(r) === bm &&
          getZip(r) === z
        );
      }

      return false;
    });

    res.json({
      count: matches.length,
      data: matches[0] || null
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'lookup_failed', details: String(err) });
  }
});

// Force re-fetch from SFTP and reload cache (memory-only)
app.post('/reload', async (req, res) => {
  try {
    await loadCacheFromSftp();
    res.json({ ok: true, rows: rows.length, columns });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'reload_failed', details: String(err) });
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
