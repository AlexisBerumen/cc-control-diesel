const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const port = Number(process.env.PORT) || 3000;
const publicDirectory = __dirname;
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
let databaseReady = false;
const motiveSyncIntervalMinutes = Math.max(15, Number(process.env.MOTIVE_SYNC_INTERVAL_MINUTES || 60));
const maxGallonsPerLoad = 300;
const maxOdometerJump = 10_000;
const odometerWarningJump = 2_000;
const recordsPageSize = 20;
const maxRecordsPageSize = 100;
const maxRecordsExport = 10_000;
const businessTimeZone = process.env.BUSINESS_TIME_ZONE || 'America/Mexico_City';
let motiveSyncPromise = null;
const loginAttempts = new Map();
const loginMaxAttempts = 5;
const loginAttemptWindowMs = 15 * 60_000;
const motiveSyncAdvisoryLock = 74_411_926;
const appRoles = ['admin', 'driver', 'corral_arena', 'dispatcher', 'supervisor', 'inventory', 'reconciliation'];
const rolePermissions = {
  admin: ['*'],
  driver: ['fuel.create.vehicle', 'records.read.own', 'evidence.upload'],
  corral_arena: ['fuel.create.corral_arena', 'records.read.own', 'evidence.upload'],
  dispatcher: ['units.read', 'drivers.read', 'assignments.read', 'assignments.write'],
  supervisor: ['units.read', 'drivers.read', 'personnel.read.own', 'personnel.create'],
  inventory: ['inventory.read', 'purchases.read', 'purchases.create', 'inventory.movements.read', 'evidence.upload'],
  reconciliation: ['records.read.all', 'reconciliation.read']
};
// Motive's authorization screen accepts the specific scope enabled for the app.
// It reads locations/users and can update only the permanent driver of a vehicle.
const motiveScope = 'locations.vehicle_locations_list users.read vehicles.manage';
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), geolocation=(), microphone=()',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://res.cloudinary.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  };
}
function sendJson(response, status, data) {
  response.writeHead(status, { ...securityHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}
function xmlEscape(value) { return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;'); }
function spreadsheetColumn(index) { let output = ''; for (let number = index + 1; number; number = Math.floor((number - 1) / 26)) output = String.fromCharCode(65 + (number - 1) % 26) + output; return output; }
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function xlsxArchive(files) {
  const parts = [], central = [], offsets = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = Buffer.from(name), contentBytes = Buffer.from(content), checksum = crc32(contentBytes);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(checksum, 14); local.writeUInt32LE(contentBytes.length, 18); local.writeUInt32LE(contentBytes.length, 22); local.writeUInt16LE(nameBytes.length, 26); nameBytes.copy(local, 30);
    parts.push(local, contentBytes); offsets.push(offset); offset += local.length + contentBytes.length;
    const header = Buffer.alloc(46 + nameBytes.length);
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6); header.writeUInt32LE(checksum, 16); header.writeUInt32LE(contentBytes.length, 20); header.writeUInt32LE(contentBytes.length, 24); header.writeUInt16LE(nameBytes.length, 28); header.writeUInt32LE(offsets.at(-1), 42); nameBytes.copy(header, 46); central.push(header);
  }
  const centralSize = central.reduce((total, item) => total + item.length, 0), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}
function xlsxCell(cellReference, value) {
  const text = /^[=+\-@]/.test(String(value ?? '')) ? `'${value}` : String(value ?? '');
  return `<c r="${cellReference}" t="inlineStr"><is><t>${xmlEscape(text)}</t></is></c>`;
}
function createSimpleWorkbook(sheetName, rows) {
  const lastColumn = spreadsheetColumn(Math.max(0, ...rows.map((row) => row.length - 1)));
  const sheetRows = rows.map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((value, columnIndex) => xlsxCell(`${spreadsheetColumn(columnIndex)}${rowIndex + 1}`, value)).join('')}</row>`).join('');
  const widths = rows[0].map((heading, index) => `<col min="${index + 1}" max="${index + 1}" width="${Math.max(20, String(heading).length + 8)}" customWidth="1"/>`).join('');
  return xlsxArchive([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths}</cols><sheetData>${sheetRows}</sheetData><autoFilter ref="A1:${lastColumn}${rows.length}"/></worksheet>`]
  ]);
}
function sendExcel(response, filename, sheetName, rows) {
  response.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store'
  });
  response.end(createSimpleWorkbook(sheetName, rows));
}
function unitId(number) {
  return `unit-${number.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}
function loadSeedUnits() {
  const source = fs.readFileSync(path.join(__dirname, 'units.js'), 'utf8');
  const catalog = source.match(/CC_UNIT_DATA\s*=\s*`([\s\S]*?)`\.trim/);
  if (!catalog) throw new Error('No se encontró el catálogo de unidades.');
  return catalog[1].trim().split(/\r?\n/).map((line) => {
    const [number, serial, description] = line.split('|');
    return { id: unitId(number), number, identifier: serial ? `S/N: ${serial}` : 'Sin identificador', description };
  });
}
async function initializeDatabase() {
  if (!pool) { console.log('Base de datos no configurada: se usará el modo local.'); return; }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS units (id TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, identifier TEXT NOT NULL, description TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS fuel_records (
      record_id BIGSERIAL PRIMARY KEY, id TEXT NOT NULL UNIQUE, folio TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      unit_id TEXT NOT NULL REFERENCES units(id), unit_number TEXT NOT NULL, identifier TEXT NOT NULL,
      odometer INTEGER NOT NULL CHECK (odometer > 0), gallons NUMERIC(12,2) NOT NULL CHECK (gallons > 0 AND gallons <= 300), amount NUMERIC(12,2) CHECK (amount IS NULL OR amount > 0),
      driver_name TEXT NOT NULL, station TEXT NOT NULL, ticket_file TEXT NOT NULL, odometer_file TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS drivers (
      id TEXT PRIMARY KEY, motive_driver_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, email TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE, motive_updated_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS fuel_tanks (
      location TEXT PRIMARY KEY CHECK (location IN ('Hobbs', 'Orla')),
      balance_gallons NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (balance_gallons >= 0),
      minimum_gallons NUMERIC(12,2) NOT NULL DEFAULT 500 CHECK (minimum_gallons >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS fuel_purchases (
      purchase_id BIGSERIAL PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      tank_location TEXT NOT NULL REFERENCES fuel_tanks(location),
      gallons NUMERIC(12,2) NOT NULL CHECK (gallons > 0),
      invoice_file TEXT NOT NULL,
      invoice_url TEXT NOT NULL,
      recorded_by_role TEXT,
      recorded_by_email TEXT
    );
    CREATE TABLE IF NOT EXISTS fuel_inventory_movements (
      movement_id BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      tank_location TEXT NOT NULL REFERENCES fuel_tanks(location),
      movement_type TEXT NOT NULL CHECK (movement_type IN ('purchase', 'fuel_load', 'adjustment_in', 'adjustment_out')),
      gallons NUMERIC(12,2) NOT NULL CHECK (gallons <> 0),
      balance_after NUMERIC(12,2) NOT NULL CHECK (balance_after >= 0),
      reference_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fuel_inventory_adjustments (
      adjustment_id BIGSERIAL PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      tank_location TEXT NOT NULL REFERENCES fuel_tanks(location),
      direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
      gallons NUMERIC(12,2) NOT NULL CHECK (gallons > 0),
      reason TEXT NOT NULL,
      recorded_by_role TEXT,
      recorded_by_email TEXT
    );
    CREATE TABLE IF NOT EXISTS driver_assignment_log (
      log_id BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      unit_id TEXT NOT NULL REFERENCES units(id),
      unit_number TEXT NOT NULL,
      previous_driver_motive_id TEXT,
      previous_driver_name TEXT,
      new_driver_id TEXT REFERENCES drivers(id),
      new_driver_name TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      actor_email TEXT,
      status TEXT NOT NULL,
      message TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS personnel_control_reports (
      report_id BIGSERIAL PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      batch_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      effective_date DATE NOT NULL,
      movement_type TEXT NOT NULL CHECK (movement_type IN ('onboarding', 'offboarding', 'temporary_assignment', 'permanent_assignment', 'time_off', 'unreported_change', 'weekly_review')),
      driver_id TEXT REFERENCES drivers(id),
      driver_name TEXT NOT NULL,
      unit_id TEXT REFERENCES units(id),
      unit_number TEXT,
      assignment_type TEXT NOT NULL DEFAULT 'not_applicable' CHECK (assignment_type IN ('temporary', 'permanent', 'not_applicable')),
      reason TEXT NOT NULL,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed', 'approved')),
      reported_by_role TEXT,
      reported_by_email TEXT,
      status_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status_updated_by_email TEXT
    );
    ALTER TABLE units ADD COLUMN IF NOT EXISTS motive_vehicle_id TEXT UNIQUE;
    ALTER TABLE units ADD COLUMN IF NOT EXISTS motive_odometer NUMERIC(12,2);
    ALTER TABLE units ADD COLUMN IF NOT EXISTS motive_odometer_unit TEXT;
    ALTER TABLE units ADD COLUMN IF NOT EXISTS motive_odometer_updated_at TIMESTAMPTZ;
    ALTER TABLE units ADD COLUMN IF NOT EXISTS motive_permanent_driver_id TEXT;
    CREATE TABLE IF NOT EXISTS motive_odometer_readings (
      reading_id BIGSERIAL PRIMARY KEY,
      unit_id TEXT NOT NULL REFERENCES units(id) ON DELETE CASCADE,
      odometer NUMERIC(12,2) NOT NULL CHECK (odometer > 0),
      odometer_unit TEXT NOT NULL DEFAULT 'mi',
      observed_at TIMESTAMPTZ NOT NULL,
      captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (unit_id, observed_at)
    );
    ALTER TABLE fuel_records ALTER COLUMN amount DROP NOT NULL;
    ALTER TABLE fuel_records DROP CONSTRAINT IF EXISTS fuel_records_amount_check;
    ALTER TABLE fuel_records ADD CONSTRAINT fuel_records_amount_check CHECK (amount IS NULL OR amount > 0);
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fuel_records' AND column_name = 'liters')
         AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fuel_records' AND column_name = 'gallons') THEN
        ALTER TABLE fuel_records RENAME COLUMN liters TO gallons;
      END IF;
    END $$;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS driver_name TEXT;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS driver_id TEXT REFERENCES drivers(id);
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS ticket_url TEXT;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS odometer_url TEXT;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS motive_assignment_status TEXT;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS motive_assignment_message TEXT;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS motive_assignment_updated_at TIMESTAMPTZ;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS odometer_corrected_from INTEGER;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS odometer_corrected_at TIMESTAMPTZ;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS odometer_correction_reason TEXT;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS odometer_warning BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS odometer_reference INTEGER;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS odometer_difference INTEGER;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS fuel_source TEXT;
    ALTER TABLE fuel_records DROP CONSTRAINT IF EXISTS fuel_records_fuel_source_check;
    ALTER TABLE fuel_records ADD CONSTRAINT fuel_records_fuel_source_check CHECK (fuel_source IS NULL OR fuel_source IN ('hobbs', 'orla', 'pilot'));
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS record_type TEXT NOT NULL DEFAULT 'vehicle';
    ALTER TABLE fuel_records DROP CONSTRAINT IF EXISTS fuel_records_record_type_check;
    ALTER TABLE fuel_records ADD CONSTRAINT fuel_records_record_type_check CHECK (record_type IN ('vehicle', 'corral_arena'));
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS corral_arena_code TEXT;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS comments TEXT;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS recorded_by_email TEXT;
    ALTER TABLE fuel_records ALTER COLUMN unit_id DROP NOT NULL;
    ALTER TABLE fuel_records ALTER COLUMN odometer DROP NOT NULL;
    ALTER TABLE fuel_records ALTER COLUMN odometer_file DROP NOT NULL;
    ALTER TABLE fuel_tanks ADD COLUMN IF NOT EXISTS minimum_gallons NUMERIC(12,2) NOT NULL DEFAULT 500 CHECK (minimum_gallons >= 0);
    ALTER TABLE fuel_inventory_movements DROP CONSTRAINT IF EXISTS fuel_inventory_movements_movement_type_check;
    ALTER TABLE fuel_inventory_movements ADD CONSTRAINT fuel_inventory_movements_movement_type_check CHECK (movement_type IN ('purchase', 'fuel_load', 'adjustment_in', 'adjustment_out'));
    UPDATE fuel_records SET driver_name = 'No registrado' WHERE driver_name IS NULL;
    ALTER TABLE fuel_records ALTER COLUMN driver_name SET NOT NULL;
    ALTER TABLE fuel_records DROP CONSTRAINT IF EXISTS fuel_records_gallons_check;
    ALTER TABLE fuel_records ADD CONSTRAINT fuel_records_gallons_check CHECK (gallons > 0 AND gallons <= 300);
    CREATE INDEX IF NOT EXISTS fuel_records_created_at_idx ON fuel_records (created_at DESC, record_id DESC);
    CREATE INDEX IF NOT EXISTS fuel_records_unit_odometer_idx ON fuel_records (unit_id, odometer DESC);
    CREATE INDEX IF NOT EXISTS fuel_records_recorded_by_email_idx ON fuel_records (recorded_by_email, created_at DESC);
    CREATE INDEX IF NOT EXISTS fuel_purchases_created_at_idx ON fuel_purchases (created_at DESC, purchase_id DESC);
    CREATE INDEX IF NOT EXISTS fuel_inventory_movements_tank_created_at_idx ON fuel_inventory_movements (tank_location, created_at DESC, movement_id DESC);
    CREATE INDEX IF NOT EXISTS fuel_inventory_adjustments_created_at_idx ON fuel_inventory_adjustments (created_at DESC, adjustment_id DESC);
    CREATE INDEX IF NOT EXISTS motive_odometer_readings_unit_observed_at_idx ON motive_odometer_readings (unit_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS driver_assignment_log_created_at_idx ON driver_assignment_log (created_at DESC, log_id DESC);
    CREATE INDEX IF NOT EXISTS personnel_control_reports_created_at_idx ON personnel_control_reports (created_at DESC, report_id DESC);
    CREATE INDEX IF NOT EXISTS personnel_control_reports_status_idx ON personnel_control_reports (status, effective_date DESC);
    CREATE TABLE IF NOT EXISTS motive_connection (
      id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id), encrypted_access_token TEXT NOT NULL,
      encrypted_refresh_token TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_synced_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS motive_oauth_states (
      state TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'admin', email TEXT, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS app_users (
      id UUID PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      username TEXT UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'driver', 'corral_arena', 'dispatcher', 'supervisor', 'inventory', 'reconciliation')),
      linked_driver_id TEXT REFERENCES drivers(id),
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE admin_sessions ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'admin';
    ALTER TABLE admin_sessions ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS username TEXT;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE fuel_records ADD COLUMN IF NOT EXISTS recorded_by_name TEXT;
    ALTER TABLE fuel_purchases ADD COLUMN IF NOT EXISTS recorded_by_name TEXT;
    ALTER TABLE fuel_inventory_adjustments ADD COLUMN IF NOT EXISTS recorded_by_name TEXT;
    ALTER TABLE driver_assignment_log ADD COLUMN IF NOT EXISTS actor_name TEXT;
    ALTER TABLE personnel_control_reports ADD COLUMN IF NOT EXISTS reported_by_name TEXT;
    ALTER TABLE personnel_control_reports ADD COLUMN IF NOT EXISTS status_updated_by_name TEXT;
    ALTER TABLE driver_assignment_log ADD COLUMN IF NOT EXISTS actor_email TEXT;`);
  await pool.query('ALTER TABLE personnel_control_reports ADD COLUMN IF NOT EXISTS batch_id TEXT');
  await pool.query('ALTER TABLE personnel_control_reports DROP CONSTRAINT IF EXISTS personnel_control_reports_movement_type_check');
  await pool.query("ALTER TABLE personnel_control_reports ADD CONSTRAINT personnel_control_reports_movement_type_check CHECK (movement_type IN ('onboarding', 'offboarding', 'temporary_assignment', 'permanent_assignment', 'time_off', 'unreported_change', 'weekly_review'))");
  await pool.query('CREATE INDEX IF NOT EXISTS personnel_control_reports_batch_idx ON personnel_control_reports (batch_id, report_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS app_users_role_active_idx ON app_users (role, active)');
  await pool.query(`UPDATE app_users
    SET username = LOWER(REGEXP_REPLACE(SPLIT_PART(email, '@', 1), '[^a-z0-9]+', '.', 'g'))
    WHERE username IS NULL OR BTRIM(username) = ''`);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS app_users_username_unique_idx ON app_users (LOWER(username))');
  await pool.query(`UPDATE fuel_records f SET recorded_by_name = u.full_name FROM app_users u
    WHERE f.recorded_by_name IS NULL AND LOWER(f.recorded_by_email) = LOWER(u.email)`);
  await pool.query(`UPDATE fuel_purchases p SET recorded_by_name = u.full_name FROM app_users u
    WHERE p.recorded_by_name IS NULL AND LOWER(p.recorded_by_email) = LOWER(u.email)`);
  await pool.query(`UPDATE fuel_inventory_adjustments a SET recorded_by_name = u.full_name FROM app_users u
    WHERE a.recorded_by_name IS NULL AND LOWER(a.recorded_by_email) = LOWER(u.email)`);
  await pool.query(`UPDATE driver_assignment_log l SET actor_name = u.full_name FROM app_users u
    WHERE l.actor_name IS NULL AND LOWER(l.actor_email) = LOWER(u.email)`);
  await pool.query(`UPDATE personnel_control_reports r SET reported_by_name = u.full_name FROM app_users u
    WHERE r.reported_by_name IS NULL AND LOWER(r.reported_by_email) = LOWER(u.email)`);
  for (const unit of loadSeedUnits()) await pool.query('INSERT INTO units (id, number, identifier, description) VALUES ($1, $2, $3, $4) ON CONFLICT (number) DO NOTHING', [unit.id, unit.number, unit.identifier, unit.description]);
  await pool.query("INSERT INTO fuel_tanks (location, balance_gallons) VALUES ('Hobbs', 0), ('Orla', 0) ON CONFLICT (location) DO NOTHING");
  await pool.query(`INSERT INTO motive_odometer_readings (unit_id, odometer, odometer_unit, observed_at)
    SELECT id, motive_odometer, COALESCE(motive_odometer_unit, 'mi'), COALESCE(motive_odometer_updated_at, NOW())
    FROM units WHERE motive_odometer IS NOT NULL AND motive_odometer > 0
    ON CONFLICT (unit_id, observed_at) DO NOTHING`);
  await ensureEnvironmentAdminUser();
  databaseReady = true;
  console.log('PostgreSQL conectado y catálogo de unidades preparado.');
}
function readJson(request, maxBytes = 100_000) {
  return new Promise((resolve, reject) => {
    let body = '', tooLarge = false;
    request.on('data', (chunk) => { if (tooLarge) return; body += chunk; if (Buffer.byteLength(body) > maxBytes) { tooLarge = true; reject(new Error('La solicitud es demasiado grande.')); } });
    request.on('end', () => { if (tooLarge) return; try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('JSON inválido.')); } });
    request.on('error', reject);
  });
}
function cleanText(value, maxLength) { return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''; }
function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function recordsDateFilter(url) {
  const from = url.searchParams.get('from') || '';
  const to = url.searchParams.get('to') || '';
  if ((from && !isIsoDate(from)) || (to && !isIsoDate(to)) || (from && to && from > to)) throw new Error('El rango de fechas no es válido.');
  const values = [], conditions = [];
  if (from) {
    values.push(from, businessTimeZone);
    conditions.push(`created_at >= ($${values.length - 1}::date::timestamp AT TIME ZONE $${values.length})`);
  }
  if (to) {
    values.push(to, businessTimeZone);
    conditions.push(`created_at < ((($${values.length - 1}::date + 1)::timestamp) AT TIME ZONE $${values.length})`);
  }
  return { from, to, values, where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '' };
}
function reconciliationDateFilter(url) {
  const from = url.searchParams.get('from') || '';
  const to = url.searchParams.get('to') || '';
  const unitId = cleanText(url.searchParams.get('unitId') || '', 80);
  if (!from || !to || !isIsoDate(from) || !isIsoDate(to) || from > to) throw new Error('Selecciona un rango de fechas válido para la conciliación.');
  return { from, to, unitId };
}
function parseCookies(request) { return Object.fromEntries((request.headers.cookie || '').split(';').map((part) => { const index = part.indexOf('='); return index < 0 ? [] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1))]; }).filter((part) => part.length)); }
function sessionHash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function secureEquals(left, right) { const leftBuffer = Buffer.from(left || ''), rightBuffer = Buffer.from(right || ''); return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer); }
function normalizeEmail(value) { return cleanText(value, 160).toLowerCase(); }
function normalizeUsername(value) { return cleanText(value, 60).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '.').replace(/^[._-]+|[._-]+$/g, '').slice(0, 40); }
function requestIp(request) { return cleanText(String(request.headers['x-forwarded-for'] || '').split(',')[0] || request.socket?.remoteAddress || 'unknown', 100); }
function loginAttemptKey(request, username) { return `${requestIp(request)}:${username || 'unknown'}`; }
function loginBlockRemaining(key) {
  const entry = loginAttempts.get(key);
  if (!entry) return 0;
  if (entry.firstAt + loginAttemptWindowMs <= Date.now()) { loginAttempts.delete(key); return 0; }
  return entry.blockedUntil && entry.blockedUntil > Date.now() ? Math.ceil((entry.blockedUntil - Date.now()) / 1000) : 0;
}
function registerFailedLogin(key) {
  const now = Date.now(), existing = loginAttempts.get(key);
  const entry = !existing || existing.firstAt + loginAttemptWindowMs <= now ? { firstAt: now, count: 0, blockedUntil: 0 } : existing;
  entry.count += 1;
  if (entry.count >= loginMaxAttempts) entry.blockedUntil = now + loginAttemptWindowMs;
  loginAttempts.set(key, entry);
  return entry.blockedUntil ? Math.ceil((entry.blockedUntil - now) / 1000) : 0;
}
function clearFailedLogins(key) { loginAttempts.delete(key); }
function internalUserEmail(username) { return `${username}@users.cc-diesel.local`; }
function validRole(value) { return appRoles.includes(value); }
function hasPermission(session, permission) { return Boolean(session && ((rolePermissions[session.role] || []).includes('*') || (rolePermissions[session.role] || []).includes(permission))); }
function passwordHash(password) {
  const salt = crypto.randomBytes(16).toString('base64url');
  const hash = crypto.scryptSync(password, salt, 64).toString('base64url');
  return `scrypt$${salt}$${hash}`;
}
function passwordMatches(password, stored) {
  const [algorithm, salt, expected] = String(stored || '').split('$');
  if (algorithm !== 'scrypt' || !salt || !expected) return false;
  return secureEquals(crypto.scryptSync(password, salt, 64).toString('base64url'), expected);
}
async function ensureEnvironmentAdminUser() {
  const configuredEmail = normalizeEmail(process.env.ADMIN_EMAIL || '');
  const username = normalizeUsername(process.env.ADMIN_USERNAME || configuredEmail.split('@')[0] || 'admin');
  const email = configuredEmail || internalUserEmail(username);
  const password = process.env.ADMIN_PASSWORD || '';
  if (!username || !password) return;
  const existing = await pool.query('SELECT id FROM app_users WHERE LOWER(email) = $1', [email]);
  if (!existing.rowCount) await pool.query(`INSERT INTO app_users (id, email, username, full_name, password_hash, role, active)
    VALUES ($1, $2, $3, 'Administradora C&C', $4, 'admin', TRUE)`, [crypto.randomUUID(), email, username, passwordHash(password)]);
  else await pool.query("UPDATE app_users SET username = $1, role = 'admin', active = TRUE, updated_at = NOW() WHERE LOWER(email) = $2", [username, email]);
}
async function getSession(request) {
  const token = parseCookies(request).admin_session;
  if (!token || !pool) return null;
  const result = await pool.query(`SELECT u.id AS "userId", u.email, u.username, u.full_name AS "fullName", u.role, u.linked_driver_id AS "linkedDriverId", u.must_change_password AS "mustChangePassword"
    FROM admin_sessions s JOIN app_users u ON LOWER(u.email) = LOWER(s.email)
    WHERE s.token_hash = $1 AND s.expires_at > NOW() AND u.active = TRUE`, [sessionHash(token)]);
  return result.rows[0] || null;
}
async function isAdmin(request) { return (await getSession(request))?.role === 'admin'; }
async function requireStaff(request, response) {
  const session = await getSession(request);
  if (session?.mustChangePassword) { sendJson(response, 403, { error: 'Debes cambiar tu contraseña temporal antes de continuar.', code: 'PASSWORD_CHANGE_REQUIRED' }); return null; }
  if (session) return session;
  sendJson(response, 401, { error: 'Inicia sesión para acceder a los registros.' });
  return null;
}
async function requireAdmin(request, response) {
  const session = await getSession(request);
  if (session?.mustChangePassword) {
    sendJson(response, 403, { error: 'Debes cambiar tu contraseña temporal antes de continuar.', code: 'PASSWORD_CHANGE_REQUIRED' });
    return false;
  }
  if (session?.role === 'admin') return true;
  sendJson(response, 403, { error: 'Esta acción requiere acceso de administradora.' });
  return false;
}
function requirePermission(session, response, permission) {
  if (hasPermission(session, permission)) return true;
  sendJson(response, 403, { error: 'Tu usuario no tiene permiso para realizar esta acción.' });
  return false;
}
function databaseUnavailable(response) { sendJson(response, 503, { error: 'La base de datos aún no está disponible.' }); }
function sendHtml(response, status, html) { response.writeHead(status, { ...securityHeaders(), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(html); }
function motiveConfigured() { return Boolean(process.env.MOTIVE_CLIENT_ID && process.env.MOTIVE_CLIENT_SECRET && process.env.MOTIVE_REDIRECT_URI && process.env.MOTIVE_TOKEN_ENCRYPTION_KEY); }
function cloudinaryConfigured() { return Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET); }
function isCloudinaryEvidenceUrl(value) { return typeof value === 'string' && value.startsWith(`https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/`); }
async function uploadEvidenceToCloudinary(dataUrl, kind) {
  if (!cloudinaryConfigured()) throw new Error('Falta configurar Cloudinary en Railway.');
  if (!['ticket', 'odometer', 'purchase-invoice'].includes(kind) || typeof dataUrl !== 'string' || !/^data:image\/(jpeg|jpg|png|heic|webp);base64,/i.test(dataUrl)) throw new Error('La evidencia debe ser una imagen válida.');
  const encoded = dataUrl.slice(dataUrl.indexOf(',') + 1);
  if (Buffer.byteLength(encoded, 'base64') > 8 * 1024 * 1024) throw new Error('Cada foto debe pesar máximo 8 MB.');
  const form = new URLSearchParams({ file: dataUrl, folder: 'cc-control-diesel/evidencias', public_id: `${kind}-${crypto.randomUUID()}`, tags: `cc-control-diesel,evidencia,${kind}`, context: `source=cc-diesel-app|kind=${kind}` });
  const credentials = Buffer.from(`${process.env.CLOUDINARY_API_KEY}:${process.env.CLOUDINARY_API_SECRET}`).toString('base64');
  const result = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(process.env.CLOUDINARY_CLOUD_NAME)}/image/upload`, { method: 'POST', headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
  const data = await result.json();
  if (!result.ok || !data.secure_url) throw new Error(data.error?.message || 'No fue posible subir la evidencia.');
  return { url: data.secure_url, thumbnailUrl: data.secure_url.replace('/upload/', '/upload/w_480,c_limit,q_auto,f_auto/'), publicId: data.public_id };
}
function motiveEncryptionKey() {
  const key = Buffer.from(process.env.MOTIVE_TOKEN_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) throw new Error('MOTIVE_TOKEN_ENCRYPTION_KEY debe ser una clave Base64 de 32 bytes.');
  return key;
}
function encryptSecret(value) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', motiveEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}
function decryptSecret(value) {
  const [iv, tag, encrypted] = value.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', motiveEncryptionKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}
async function requestMotiveToken(params) {
  // Motive's public OAuth documentation keeps the token endpoint on its
  // original KeepTruckin domain. The gomotive.com host serves HTML here.
  const response = await fetch('https://keeptruckin.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...params, client_id: process.env.MOTIVE_CLIENT_ID, client_secret: process.env.MOTIVE_CLIENT_SECRET, redirect_uri: process.env.MOTIVE_REDIRECT_URI }) });
  const responseText = await response.text();
  let data;
  try { data = JSON.parse(responseText); } catch { throw new Error(`Motive devolvió una respuesta inválida al generar el token (HTTP ${response.status}).`); }
  if (!response.ok || !data.access_token) throw new Error(data.error_description || data.error || 'Motive rechazó la autorización.');
  return data;
}
async function saveMotiveTokens(tokens) {
  const expiresAt = new Date(Date.now() + Number(tokens.expires_in || 7200) * 1000);
  await pool.query(`INSERT INTO motive_connection (id, encrypted_access_token, encrypted_refresh_token, expires_at, connected_at) VALUES (TRUE, $1, $2, $3, NOW()) ON CONFLICT (id) DO UPDATE SET encrypted_access_token = EXCLUDED.encrypted_access_token, encrypted_refresh_token = EXCLUDED.encrypted_refresh_token, expires_at = EXCLUDED.expires_at, connected_at = NOW()`, [encryptSecret(tokens.access_token), encryptSecret(tokens.refresh_token), expiresAt]);
}
async function getMotiveAccessToken() {
  const result = await pool.query('SELECT encrypted_access_token, encrypted_refresh_token, expires_at FROM motive_connection WHERE id = TRUE');
  if (!result.rowCount) throw new Error('Motive aún no está conectado.');
  const connection = result.rows[0];
  if (new Date(connection.expires_at).getTime() > Date.now() + 300_000) return decryptSecret(connection.encrypted_access_token);
  const tokens = await requestMotiveToken({ grant_type: 'refresh_token', refresh_token: decryptSecret(connection.encrypted_refresh_token) });
  await saveMotiveTokens(tokens);
  return tokens.access_token;
}
async function readMotiveResponse(response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : {}; }
  catch { return { message: `Motive returned an invalid response (HTTP ${response.status}).` }; }
}
function motiveErrorMessage(data, fallback) {
  const error = data?.error;
  return data?.error_description || data?.message || (typeof error === 'string' ? error : error?.message) || fallback;
}
function permanentDriverIdFromVehicle(data) {
  const vehicle = data?.vehicle || data?.data?.vehicle || data?.data || data || {};
  const driver = vehicle.permanent_driver || vehicle.permanentDriver || vehicle.driver;
  const id = vehicle.permanent_driver_id ?? vehicle.permanentDriverId ?? driver?.id ?? driver?.driver_id ?? driver?.driverId;
  return id === undefined || id === null || id === '' ? null : String(id);
}
async function synchronizeMotivePermanentDriver(unit, driver) {
  let previousMotiveDriverId = unit.motive_permanent_driver_id || null;
  if (!unit.motive_vehicle_id) return { status: 'pending', message: 'La unidad aun no esta vinculada con Motive. Se actualizara al sincronizarla.', previousMotiveDriverId };
  if (!driver.motive_driver_id) return { status: 'pending', message: 'El chofer no tiene identificador de Motive.', previousMotiveDriverId };
  try {
    const accessToken = await getMotiveAccessToken();
    const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
    const vehicleUrl = `https://api.gomotive.com/v1/vehicles/${encodeURIComponent(unit.motive_vehicle_id)}`;
    const currentResponse = await fetch(vehicleUrl, { headers });
    const currentData = await readMotiveResponse(currentResponse);
    if (!currentResponse.ok) throw new Error(motiveErrorMessage(currentData, 'No fue posible consultar la unidad en Motive.'));
    const currentDriverId = permanentDriverIdFromVehicle(currentData);
    previousMotiveDriverId = currentDriverId;
    if (currentDriverId === String(driver.motive_driver_id)) {
      await pool.query('UPDATE units SET motive_permanent_driver_id = $1 WHERE id = $2', [currentDriverId, unit.id]);
      return { status: 'already_assigned', message: 'El chofer ya estaba asignado en Motive.', previousMotiveDriverId };
    }
    const updateResponse = await fetch(vehicleUrl, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permanent_driver_id: Number(driver.motive_driver_id) })
    });
    const updateData = await readMotiveResponse(updateResponse);
    if (!updateResponse.ok) throw new Error(motiveErrorMessage(updateData, 'No fue posible actualizar el chofer en Motive.'));
    await pool.query('UPDATE units SET motive_permanent_driver_id = $1 WHERE id = $2', [String(driver.motive_driver_id), unit.id]);
    return { status: 'updated', message: 'Chofer permanente actualizado en Motive.', previousMotiveDriverId };
  } catch (error) {
    console.error(`No fue posible sincronizar el chofer de la unidad ${unit.number} con Motive:`, error.message);
    return { status: 'pending', message: `Pendiente de Motive: ${cleanText(error.message, 180) || 'error de conexion.'}`, previousMotiveDriverId };
  }
}
async function syncMotiveVehicles() {
  if (motiveSyncPromise) return motiveSyncPromise;
  motiveSyncPromise = (async () => {
    const lockClient = await pool.connect();
    try {
      const lock = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [motiveSyncAdvisoryLock]);
      if (!lock.rows[0]?.locked) return { skipped: true, reason: 'Otra instancia ya está sincronizando Motive.' };
      try { return await syncMotiveVehiclesInternal(); }
      finally { await lockClient.query('SELECT pg_advisory_unlock($1)', [motiveSyncAdvisoryLock]); }
    } finally { lockClient.release(); }
  })();
  try { return await motiveSyncPromise; }
  finally { motiveSyncPromise = null; }
}
function motiveList(data, keys) {
  if (Array.isArray(data)) return data;
  for (const key of keys) {
    const value = data?.[key] ?? data?.data?.[key];
    if (Array.isArray(value)) return value;
  }
  return Array.isArray(data?.data) ? data.data : [];
}
function motiveTotal(data, entries) {
  const value = Number(data?.total ?? data?.pagination?.total ?? data?.data?.total);
  return Number.isSafeInteger(value) && value >= 0 ? value : entries.length;
}
async function fetchMotiveList(pathname, keys, query = {}) {
  const accessToken = await getMotiveAccessToken();
  let page = 1, total = Infinity;
  const all = [];
  while ((page - 1) * 100 < total && page <= 100) {
    const search = new URLSearchParams({ ...query, per_page: '100', page_no: String(page) });
    const response = await fetch(`https://api.gomotive.com${pathname}?${search}`, { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'X-Time-Zone': businessTimeZone } });
    const data = await readMotiveResponse(response);
    if (!response.ok) throw new Error(motiveErrorMessage(data, `Motive no permitió consultar ${pathname}.`));
    const entries = motiveList(data, keys);
    all.push(...entries);
    total = motiveTotal(data, entries);
    if (!entries.length || entries.length < 100) break;
    page += 1;
  }
  return all;
}
function motiveVehicleNumber(entry) {
  const vehicle = entry?.vehicle && typeof entry.vehicle === 'object' ? entry.vehicle : entry;
  return cleanText(vehicle?.number || vehicle?.vehicle_number || vehicle?.vehicleNumber || '', 80);
}
function motiveVehicleIsActive(entry) {
  const vehicle = entry?.vehicle && typeof entry.vehicle === 'object' ? entry.vehicle : entry;
  const sourceStatus = vehicle?.status ?? vehicle?.availability ?? vehicle?.availability_status;
  const status = typeof sourceStatus === 'object' && sourceStatus ? sourceStatus.name || sourceStatus.value || sourceStatus.status : sourceStatus;
  return ['active', 'in_service', 'in service'].includes(String(status || '').trim().toLowerCase());
}
function motiveGpsSerial(entry) {
  const vehicle = entry?.vehicle && typeof entry.vehicle === 'object' ? entry.vehicle : entry;
  const gateway = vehicle?.eld_device || vehicle?.eldDevice || vehicle?.vehicle_gateway || vehicle?.vehicleGateway || {};
  return cleanText(gateway.identifier || gateway.serial_number || gateway.serialNumber || '', 120);
}
function motiveVehicleDescription(entry) {
  const vehicle = entry?.vehicle && typeof entry.vehicle === 'object' ? entry.vehicle : entry;
  const details = vehicle?.vehicle_details || vehicle?.vehicleDetails || vehicle?.details || vehicle;
  const make = cleanText(details?.make || vehicle?.make || '', 60);
  const model = cleanText(details?.model || vehicle?.model || '', 60);
  const year = cleanText(details?.year || vehicle?.year || '', 10);
  return [make, model, year].filter(Boolean).join(' ') || 'Unidad importada desde Motive';
}
async function findOrCreateMotiveUnit(number, vehicle) {
  const existing = await pool.query('SELECT id FROM units WHERE LOWER(number) = LOWER($1)', [number]);
  if (existing.rowCount) return { id: existing.rows[0].id, imported: false };
  const identifier = motiveGpsSerial(vehicle) ? `GPS: ${motiveGpsSerial(vehicle)}` : 'Sin GPS asignado';
  try {
    await pool.query('INSERT INTO units (id, number, identifier, description) VALUES ($1, $2, $3, $4) ON CONFLICT (number) DO NOTHING', [unitId(number), number, identifier, motiveVehicleDescription(vehicle)]);
  } catch (error) {
    if (error.code !== '23505') throw error;
  }
  const created = await pool.query('SELECT id FROM units WHERE LOWER(number) = LOWER($1)', [number]);
  if (!created.rowCount) throw new Error(`No fue posible crear la unidad ${number} desde Motive.`);
  return { id: created.rows[0].id, imported: true };
}
async function gpsInventoryReport() {
  const vehicles = await fetchMotiveList('/v1/vehicles', ['vehicles']);
  return vehicles.filter(motiveVehicleIsActive).map((entry) => {
    const number = motiveVehicleNumber(entry);
    return number ? [number, motiveGpsSerial(entry) || 'No tiene GPS'] : null;
  }).filter(Boolean).sort((left, right) => left[0].localeCompare(right[0], 'es-MX', { numeric: true }));
}
async function syncMotiveVehiclesInternal() {
  const accessToken = await getMotiveAccessToken();
  let page = 1, total = Infinity, matched = 0, imported = 0, received = 0, vehiclesFound = 0, missingNumber = 0, missingOdometer = 0, odometerReadingsSaved = 0, responseShape = [], motiveEndpoint = 'v2';
  while ((page - 1) * 100 < total) {
    let response = await fetch(`https://api.gomotive.com/v2/vehicle_locations?per_page=100&page_no=${page}`, { headers: { Authorization: `Bearer ${accessToken}`, 'X-Metric-Units': 'false', 'X-Time-Zone': 'America/Mexico_City' } });
    let data = await response.json();
    if (!response.ok) throw new Error(data.error || data.message || 'No fue posible consultar los vehículos de Motive.');
    // Motive has returned both direct and data-wrapped lists across API versions.
    let vehicles = Array.isArray(data) ? data : data.vehicles || data.vehicle_locations || data.data?.vehicles || data.data?.vehicle_locations || data.data?.items || data.data || [];
    if (!Array.isArray(vehicles)) throw new Error(`Motive no devolvio una lista de vehiculos. Campos recibidos: ${Object.keys(data).join(', ') || 'ninguno'}.`);
    if (!vehicles.length && page === 1) {
      response = await fetch(`https://api.gomotive.com/v1/vehicle_locations?per_page=100&page_no=${page}`, { headers: { Authorization: `Bearer ${accessToken}`, 'X-Metric-Units': 'false', 'X-Time-Zone': 'America/Mexico_City' } });
      data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || 'Motive no permitio consultar las ubicaciones v1.');
      vehicles = Array.isArray(data) ? data : data.vehicles || data.vehicle_locations || data.data?.vehicles || data.data?.vehicle_locations || data.data?.items || data.data || [];
      if (!Array.isArray(vehicles)) throw new Error(`Motive no devolvio una lista v1. Campos recibidos: ${Object.keys(data).join(', ') || 'ninguno'}.`);
      motiveEndpoint = 'v1';
    }
    responseShape = Array.isArray(data) ? ['array'] : Object.keys(data);
    total = Number(data.total || data.pagination?.total || data.data?.total || vehicles.length);
    vehiclesFound += vehicles.length;
    for (const vehicle of vehicles) {
      const vehicleDetails = vehicle.vehicle || vehicle;
      const location = vehicle.current_location || vehicle.location || vehicleDetails.current_location || vehicleDetails.location || vehicle;
      const number = vehicleDetails.number || vehicle.number || vehicleDetails.vehicle_number || vehicle.vehicle_number;
      const reading = location.true_odometer ?? location.odometer ?? vehicleDetails.true_odometer ?? vehicleDetails.odometer;
      if (!number) { missingNumber += 1; continue; }
      const localUnit = await findOrCreateMotiveUnit(number, vehicle);
      if (localUnit.imported) imported += 1;
      if (!Number.isFinite(Number(reading)) || Number(reading) <= 0) {
        const motiveVehicleId = vehicleDetails.id || vehicle.id;
        if (motiveVehicleId) await pool.query('UPDATE units SET motive_vehicle_id = $1 WHERE id = $2', [String(motiveVehicleId), localUnit.id]);
        missingOdometer += 1; continue;
      }
      const motiveTimestamp = new Date(location.located_at || location.updated_at || vehicleDetails.updated_at || Date.now());
      const observedAt = Number.isFinite(motiveTimestamp.getTime()) ? motiveTimestamp.toISOString() : new Date().toISOString();
      const updated = await pool.query('UPDATE units SET motive_vehicle_id = $1, motive_odometer = $2, motive_odometer_unit = $3, motive_odometer_updated_at = $4 WHERE id = $5 RETURNING id', [String(vehicleDetails.id || vehicle.id), Number(reading), 'mi', observedAt, localUnit.id]);
      if (updated.rowCount) {
        matched += 1;
        const history = await pool.query(`INSERT INTO motive_odometer_readings (unit_id, odometer, odometer_unit, observed_at)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (unit_id, observed_at) DO UPDATE SET odometer = EXCLUDED.odometer, odometer_unit = EXCLUDED.odometer_unit, captured_at = NOW()
          RETURNING reading_id`, [updated.rows[0].id, Number(reading), 'mi', observedAt]);
        if (history.rowCount) odometerReadingsSaved += 1;
      }
      received += 1;
    }
    if (!vehicles.length) break;
    page += 1;
  }
  let driverSync;
  try { driverSync = await syncMotiveDrivers(accessToken); }
  catch (error) { driverSync = { driversReceived: 0, driversSynced: 0, driverSyncError: error.message }; }
  await pool.query('UPDATE motive_connection SET last_synced_at = NOW() WHERE id = TRUE');
  return { vehiclesReceived: vehiclesFound, vehiclesWithOdometer: received, unitsMatched: matched, unitsImported: imported, unitsWithoutMatch: Math.max(received - matched, 0), missingNumber, missingOdometer, odometerReadingsSaved, motiveEndpoint, motiveResponseFields: responseShape, ...driverSync };
}

async function syncMotiveDrivers(accessToken) {
  let page = 1, total = Infinity, received = 0, synced = 0, skippedByRole = 0, missingName = 0, missingId = 0;
  const motiveDriverIds = [];
  const responseFields = new Set(), rolesFound = new Set();
  while ((page - 1) * 100 < total) {
    const response = await fetch(`https://api.gomotive.com/v1/users?per_page=100&page_no=${page}`, { headers: { Authorization: `Bearer ${accessToken}`, 'X-Time-Zone': 'America/Mexico_City' } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || data.message || 'Motive no permitio consultar los choferes. Verifica el permiso Drivers and Fleet Managers.');
    const users = Array.isArray(data) ? data : data.users || data.data?.users || data.data || [];
    if (!Array.isArray(users)) throw new Error('Motive no devolvio una lista de usuarios.');
    users.slice(0, 3).forEach((entry) => Object.keys((entry && entry.user) || entry || {}).forEach((key) => responseFields.add(key)));
    total = Number(data.total || data.pagination?.total || data.data?.total || users.length);
    received += users.length;
    for (const entry of users) {
      const user = entry && entry.user && typeof entry.user === 'object' ? entry.user : entry;
      const roleCandidates = [user.role, user.user_role, user.userRole, ...(Array.isArray(user.roles) ? user.roles : [])];
      const roles = roleCandidates.flatMap((role) => typeof role === 'object' && role ? [role.name, role.key, role.type, role.role] : [role]).filter(Boolean).map((role) => String(role).toLowerCase());
      roles.forEach((role) => rolesFound.add(role));
      if (roles.length && !roles.some((role) => role.includes('driver'))) { skippedByRole += 1; continue; }
      const person = user.driver && typeof user.driver === 'object' ? user.driver : user;
      const name = [person.first_name || person.firstName || user.first_name || user.firstName, person.last_name || person.lastName || user.last_name || user.lastName].filter(Boolean).join(' ').trim() || person.name || person.full_name || person.fullName || user.name || user.full_name || user.fullName || user.username || user.email || user.email_address || user.emailAddress;
      const sourceId = user.id || user.user_id || user.userId || person.id;
      if (!sourceId) { missingId += 1; continue; }
      if (!name) { missingName += 1; continue; }
      const motiveId = String(sourceId);
      motiveDriverIds.push(motiveId);
      const status = typeof user.status === 'object' && user.status ? user.status.name || user.status.value : user.status;
      const active = !['inactive', 'deactivated', 'deleted'].includes(String(status || '').toLowerCase());
      await pool.query(`INSERT INTO drivers (id, motive_driver_id, name, email, active, motive_updated_at)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (motive_driver_id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email, active = EXCLUDED.active, motive_updated_at = EXCLUDED.motive_updated_at`, [
        `motive-driver-${motiveId}`, motiveId, cleanText(name, 120), cleanText(user.email || user.email_address || user.emailAddress || '', 160) || null, active, user.updated_at || user.updatedAt || new Date().toISOString()
      ]);
      synced += 1;
    }
    if (!users.length) break;
    page += 1;
  }
  if (motiveDriverIds.length) await pool.query('UPDATE drivers SET active = FALSE WHERE motive_driver_id <> ALL($1::text[])', [motiveDriverIds]);
  return { driversReceived: received, driversSynced: synced, driversSkippedByRole: skippedByRole, driversMissingName: missingName, driversMissingId: missingId, driverResponseFields: [...responseFields].sort(), driverRolesFound: [...rolesFound].sort() };
}

async function handleApi(request, response, url) {
  if (url.pathname === '/api/health' && request.method === 'GET') { sendJson(response, databaseReady ? 200 : 503, { database: databaseReady }); return true; }
  if (!databaseReady) { databaseUnavailable(response); return true; }
  if (url.pathname === '/api/auth/status' && request.method === 'GET') {
    const session = await getSession(request);
    sendJson(response, 200, { authenticated: Boolean(session), role: session?.role || null, fullName: session?.fullName || null, username: session?.username || null, mustChangePassword: Boolean(session?.mustChangePassword) });
    return true;
  }
  if (url.pathname === '/api/auth/login' && request.method === 'POST') {
    const body = await readJson(request), username = normalizeUsername(body.username), password = typeof body.password === 'string' ? body.password : '';
    const attemptKey = loginAttemptKey(request, username);
    const blockedSeconds = loginBlockRemaining(attemptKey);
    if (blockedSeconds) { sendJson(response, 429, { error: `Por seguridad, espera ${Math.ceil(blockedSeconds / 60)} minuto(s) antes de volver a intentar.` }); return true; }
    const userResult = await pool.query('SELECT id, email, username, full_name AS "fullName", password_hash AS "passwordHash", role, linked_driver_id AS "linkedDriverId", must_change_password AS "mustChangePassword" FROM app_users WHERE LOWER(username) = $1 AND active = TRUE', [username]);
    const user = userResult.rows[0];
    const credentialsValid = Boolean(user && passwordMatches(password, user.passwordHash));
    if (!credentialsValid) {
      registerFailedLogin(attemptKey);
      sendJson(response, 401, { error: 'Usuario o contraseña incorrectos.' });
      return true;
    }
    clearFailedLogins(attemptKey);
    const role = user.role;
    const token = crypto.randomBytes(32).toString('base64url');
    await pool.query('DELETE FROM admin_sessions WHERE expires_at < NOW()');
    await pool.query('INSERT INTO admin_sessions (token_hash, role, email, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL \'12 hours\')', [sessionHash(token), role, user.email]);
    response.writeHead(200, { ...securityHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': `admin_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200` });
    response.end(JSON.stringify({ authenticated: true, role, fullName: user.fullName, username: user.username, mustChangePassword: Boolean(user.mustChangePassword) })); return true;
  }
  if (url.pathname === '/api/auth/change-password' && request.method === 'POST') {
    const session = await getSession(request);
    if (!session) { sendJson(response, 401, { error: 'Inicia sesión para cambiar tu contraseña.' }); return true; }
    const body = await readJson(request), currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '', newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (newPassword.length < 8) { sendJson(response, 400, { error: 'La nueva contraseña debe tener al menos 8 caracteres.' }); return true; }
    const currentUser = await pool.query('SELECT password_hash AS "passwordHash" FROM app_users WHERE id = $1 AND active = TRUE', [session.userId]);
    if (!currentUser.rowCount || !passwordMatches(currentPassword, currentUser.rows[0].passwordHash)) { sendJson(response, 401, { error: 'La contraseña actual no es correcta.' }); return true; }
    await pool.query('UPDATE app_users SET password_hash = $1, must_change_password = FALSE, updated_at = NOW() WHERE id = $2', [passwordHash(newPassword), session.userId]);
    sendJson(response, 200, { changed: true }); return true;
  }
  if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
    const token = parseCookies(request).admin_session;
    if (token) await pool.query('DELETE FROM admin_sessions WHERE token_hash = $1', [sessionHash(token)]);
    response.writeHead(204, { ...securityHeaders(), 'Set-Cookie': 'admin_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' }); response.end(); return true;
  }
  if (!await requireStaff(request, response)) return true;
  if (url.pathname === '/api/users' && request.method === 'GET') {
    const session = await getSession(request);
    if (!requirePermission(session, response, 'users.manage')) return true;
    const users = await pool.query(`SELECT u.id, u.username, u.full_name AS "fullName", u.role, u.linked_driver_id AS "linkedDriverId", d.name AS "linkedDriverName", d.active AS "linkedDriverActive", u.active, u.must_change_password AS "mustChangePassword", u.created_at AS "createdAt"
      FROM app_users u LEFT JOIN drivers d ON d.id = u.linked_driver_id ORDER BY u.active DESC, u.full_name ASC`);
    sendJson(response, 200, users.rows); return true;
  }
  if (url.pathname === '/api/users' && request.method === 'POST') {
    const session = await getSession(request);
    if (!requirePermission(session, response, 'users.manage')) return true;
    const body = await readJson(request);
    const username = normalizeUsername(body.username), fullName = cleanText(body.fullName, 120), password = typeof body.password === 'string' ? body.password : '';
    const role = cleanText(body.role, 30), linkedDriverId = cleanText(body.linkedDriverId, 100) || null;
    if (username.length < 3 || !fullName || !validRole(role) || password.length < 8) { sendJson(response, 400, { error: 'Indica nombre, un usuario de al menos 3 caracteres, rol y una contraseña de al menos 8 caracteres.' }); return true; }
    if (role === 'driver' && !linkedDriverId) { sendJson(response, 400, { error: 'Relaciona el usuario chofer con su registro de Motive.' }); return true; }
    if (linkedDriverId) {
      const driver = await pool.query('SELECT id FROM drivers WHERE id = $1 AND active = TRUE', [linkedDriverId]);
      if (!driver.rowCount) { sendJson(response, 400, { error: 'El chofer relacionado no existe o está inactivo.' }); return true; }
    }
    try {
      const created = await pool.query(`INSERT INTO app_users (id, email, username, full_name, password_hash, role, linked_driver_id, must_change_password)
        VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE) RETURNING id, username, full_name AS "fullName", role, linked_driver_id AS "linkedDriverId", active, must_change_password AS "mustChangePassword"`, [crypto.randomUUID(), internalUserEmail(username), username, fullName, passwordHash(password), role, linkedDriverId]);
      sendJson(response, 201, created.rows[0]);
    } catch (error) { if (error.code === '23505') sendJson(response, 409, { error: 'Ese usuario ya existe.' }); else throw error; }
    return true;
  }
  const userMatch = url.pathname.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch && request.method === 'PATCH') {
    const session = await getSession(request);
    if (!requirePermission(session, response, 'users.manage')) return true;
    const userId = decodeURIComponent(userMatch[1]), body = await readJson(request);
    const fullName = cleanText(body.fullName, 120), role = cleanText(body.role, 30), linkedDriverId = cleanText(body.linkedDriverId, 100) || null;
    const active = typeof body.active === 'boolean' ? body.active : null, password = typeof body.password === 'string' ? body.password : '';
    if (!fullName || !validRole(role) || (role === 'driver' && !linkedDriverId) || (password && password.length < 8)) { sendJson(response, 400, { error: 'Verifica nombre, rol, chofer relacionado y contraseña.' }); return true; }
    if (linkedDriverId) {
      const driver = await pool.query('SELECT id FROM drivers WHERE id = $1 AND active = TRUE', [linkedDriverId]);
      if (!driver.rowCount) { sendJson(response, 400, { error: 'El chofer relacionado no existe o está inactivo.' }); return true; }
    }
    if (session.userId === userId && (role !== 'admin' || active === false)) { sendJson(response, 400, { error: 'No puedes quitar ni desactivar tu propio acceso de administradora.' }); return true; }
    const result = await pool.query(`UPDATE app_users SET full_name = $1, role = $2, linked_driver_id = $3, active = COALESCE($4, active),
      password_hash = CASE WHEN $5 <> '' THEN $6 ELSE password_hash END, must_change_password = CASE WHEN $5 <> '' THEN TRUE ELSE must_change_password END, updated_at = NOW()
      WHERE id = $7 RETURNING id, username, full_name AS "fullName", role, linked_driver_id AS "linkedDriverId", active, must_change_password AS "mustChangePassword"`, [fullName, role, linkedDriverId, active, password, password ? passwordHash(password) : '', userId]);
    if (!result.rowCount) { sendJson(response, 404, { error: 'No se encontró el usuario.' }); return true; }
    if (active === false) await pool.query('DELETE FROM admin_sessions WHERE LOWER(email) = LOWER((SELECT email FROM app_users WHERE id = $1))', [userId]);
    sendJson(response, 200, result.rows[0]); return true;
  }
  if (url.pathname === '/api/admin/dashboard' && request.method === 'GET') {
    if (!await requireAdmin(request, response)) return true;
    const [tanks, motive, warningLoads, accountsToReview, todayLoads] = await Promise.all([
      pool.query('SELECT location, balance_gallons AS "balanceGallons", minimum_gallons AS "minimumGallons", updated_at AS "updatedAt" FROM fuel_tanks ORDER BY location'),
      pool.query('SELECT connected_at AS "connectedAt", last_synced_at AS "lastSyncedAt" FROM motive_connection WHERE id = TRUE'),
      pool.query(`SELECT folio, unit_number AS "unitNumber", driver_name AS "driverName", odometer_difference AS "odometerDifference", created_at AS "createdAt"
        FROM fuel_records WHERE odometer_warning = TRUE ORDER BY created_at DESC LIMIT 5`),
      pool.query(`SELECT u.id, u.username, u.full_name AS "fullName", d.name AS "driverName", d.active AS "driverActive"
        FROM app_users u LEFT JOIN drivers d ON d.id = u.linked_driver_id
        WHERE u.active = TRUE AND u.linked_driver_id IS NOT NULL AND (d.id IS NULL OR d.active = FALSE)
        ORDER BY u.full_name`),
      pool.query(`SELECT COUNT(*)::integer AS loads, COALESCE(SUM(gallons), 0) AS gallons
        FROM fuel_records WHERE created_at >= (CURRENT_DATE::timestamp AT TIME ZONE $1)`, [businessTimeZone])
    ]);
    sendJson(response, 200, { tanks: tanks.rows, motive: motive.rows[0] || null, warningLoads: warningLoads.rows, accountsToReview: accountsToReview.rows, today: todayLoads.rows[0] }); return true;
  }
  if (url.pathname === '/api/admin/backup.json' && request.method === 'GET') {
    if (!await requireAdmin(request, response)) return true;
    const tables = {
      units: 'SELECT * FROM units ORDER BY number',
      drivers: 'SELECT * FROM drivers ORDER BY name',
      fuelTanks: 'SELECT * FROM fuel_tanks ORDER BY location',
      fuelRecords: 'SELECT * FROM fuel_records ORDER BY record_id',
      fuelPurchases: 'SELECT * FROM fuel_purchases ORDER BY purchase_id',
      fuelInventoryMovements: 'SELECT * FROM fuel_inventory_movements ORDER BY movement_id',
      fuelInventoryAdjustments: 'SELECT * FROM fuel_inventory_adjustments ORDER BY adjustment_id',
      motiveOdometerReadings: 'SELECT * FROM motive_odometer_readings ORDER BY reading_id',
      driverAssignmentLog: 'SELECT * FROM driver_assignment_log ORDER BY log_id',
      personnelControlReports: 'SELECT * FROM personnel_control_reports ORDER BY report_id'
    };
    const entries = await Promise.all(Object.entries(tables).map(async ([name, query]) => [name, (await pool.query(query)).rows]));
    const backup = { application: 'C&C Diesel App', exportedAt: new Date().toISOString(), timeZone: businessTimeZone, note: 'Respaldo operativo. No contiene contraseñas, sesiones ni tokens de Motive.', data: Object.fromEntries(entries) };
    response.writeHead(200, { ...securityHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="respaldo-cc-diesel-${new Date().toISOString().slice(0, 10)}.json"`, 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(backup, null, 2)); return true;
  }
  if (url.pathname === '/api/motive/status' && request.method === 'GET') {
    if (!await requireAdmin(request, response)) return true;
    const connection = await pool.query('SELECT connected_at AS "connectedAt", last_synced_at AS "lastSyncedAt" FROM motive_connection WHERE id = TRUE');
    sendJson(response, 200, { configured: motiveConfigured(), connected: Boolean(connection.rowCount), ...(connection.rows[0] || {}) });
    return true;
  }
  if (url.pathname === '/api/motive/connect' && request.method === 'GET') {
    if (!await requireAdmin(request, response)) return true;
    if (!motiveConfigured()) { sendHtml(response, 503, '<h1>Falta configurar Motive</h1><p>Agrega MOTIVE_CLIENT_ID, MOTIVE_CLIENT_SECRET, MOTIVE_REDIRECT_URI y MOTIVE_TOKEN_ENCRYPTION_KEY en Railway.</p>'); return true; }
    const state = crypto.randomUUID();
    await pool.query('DELETE FROM motive_oauth_states WHERE expires_at < NOW()');
    await pool.query('INSERT INTO motive_oauth_states (state, expires_at) VALUES ($1, NOW() + INTERVAL \'10 minutes\')', [state]);
    const authorizationUrl = new URL('https://gomotive.com/oauth/authorize');
    authorizationUrl.search = new URLSearchParams({ client_id: process.env.MOTIVE_CLIENT_ID, redirect_uri: process.env.MOTIVE_REDIRECT_URI, response_type: 'code', scope: motiveScope, state }).toString();
    response.writeHead(302, { Location: authorizationUrl.toString(), 'Cache-Control': 'no-store' }); response.end(); return true;
  }
  if (url.pathname === '/api/motive/callback' && request.method === 'GET') {
    if (!await requireAdmin(request, response)) return true;
    const code = url.searchParams.get('code'), state = url.searchParams.get('state');
    if (!motiveConfigured() || !code || !state) { sendHtml(response, 400, '<h1>No se pudo conectar Motive</h1><p>Falta un código de autorización o la configuración de Motive.</p>'); return true; }
    const stateResult = await pool.query('DELETE FROM motive_oauth_states WHERE state = $1 AND expires_at > NOW() RETURNING state', [state]);
    if (!stateResult.rowCount) { sendHtml(response, 400, '<h1>Autorización expirada</h1><p>Vuelve a iniciar la conexión desde el sistema.</p>'); return true; }
    const tokens = await requestMotiveToken({ grant_type: 'authorization_code', code });
    await saveMotiveTokens(tokens);
    sendHtml(response, 200, '<h1>Motive conectado</h1><p>La autorización se guardó de forma segura. Ahora abre <code>/api/motive/sync</code> para importar las unidades, odómetros y choferes.</p>'); return true;
  }
  if (url.pathname === '/api/motive/sync' && request.method === 'GET') {
    if (!await requireAdmin(request, response)) return true;
    if (!motiveConfigured()) { sendJson(response, 503, { error: 'Falta configurar Motive en Railway.' }); return true; }
    sendJson(response, 200, await syncMotiveVehicles()); return true;
  }
  if (url.pathname === '/api/motive/gps-inventory.xlsx' && request.method === 'GET') {
    if (!await requireAdmin(request, response)) return true;
    if (!motiveConfigured()) { sendJson(response, 503, { error: 'Falta configurar Motive en Railway.' }); return true; }
    const rows = await gpsInventoryReport();
    sendExcel(response, `inventario-gps-motive-${new Date().toISOString().slice(0, 10)}.xlsx`, 'Inventario GPS', [['Número de unidad', 'Número de serie de GPS'], ...rows]);
    return true;
  }
  if (url.pathname === '/api/fuel-inventory' && request.method === 'GET') {
    const session = await getSession(request);
    if (!hasPermission(session, 'inventory.read') && !hasPermission(session, 'fuel.create.vehicle') && !hasPermission(session, 'fuel.create.corral_arena')) { sendJson(response, 403, { error: 'Tu usuario no tiene permiso para consultar disponibilidad de diésel.' }); return true; }
    const tanks = await pool.query('SELECT location, balance_gallons AS "balanceGallons", minimum_gallons AS "minimumGallons", updated_at AS "updatedAt" FROM fuel_tanks ORDER BY location');
    sendJson(response, 200, { tanks: tanks.rows }); return true;
  }
  if (url.pathname === '/api/fuel-inventory/minimums' && request.method === 'PUT') {
    if (!await requireAdmin(request, response)) return true;
    const body = await readJson(request);
    const hobbsMinimum = Number(body.hobbsMinimum), orlaMinimum = Number(body.orlaMinimum);
    if (![hobbsMinimum, orlaMinimum].every((value) => Number.isFinite(value) && value >= 0 && value <= 100_000)) { sendJson(response, 400, { error: 'Indica mínimos válidos entre 0 y 100,000 galones.' }); return true; }
    const result = await pool.query(`UPDATE fuel_tanks SET minimum_gallons = CASE location WHEN 'Hobbs' THEN $1 WHEN 'Orla' THEN $2 END, updated_at = NOW()
      WHERE location IN ('Hobbs', 'Orla') RETURNING location, balance_gallons AS "balanceGallons", minimum_gallons AS "minimumGallons", updated_at AS "updatedAt"`, [hobbsMinimum, orlaMinimum]);
    sendJson(response, 200, { tanks: result.rows }); return true;
  }
  if (url.pathname === '/api/fuel-inventory/movements' && request.method === 'GET') {
    const session = await getSession(request);
    if (!requirePermission(session, response, 'inventory.movements.read')) return true;
    const movements = await pool.query(`SELECT m.movement_id AS id, m.created_at AS "createdAt", m.tank_location AS "tankLocation", m.movement_type AS "movementType", m.gallons, m.balance_after AS "balanceAfter",
      COALESCE(p.recorded_by_name, a.recorded_by_name, f.recorded_by_name, f.driver_name, 'Sistema') AS "recordedBy",
      CASE
        WHEN m.movement_type = 'purchase' THEN 'Compra de diésel'
        WHEN m.movement_type = 'fuel_load' THEN CONCAT('Carga ', COALESCE(f.folio, 'registrada'), ' · ', CASE WHEN f.record_type = 'corral_arena' THEN CONCAT('Bidón Corral Arena · Código: ', COALESCE(f.corral_arena_code, 'No indicado')) ELSE CONCAT('Unidad ', COALESCE(f.unit_number, '')) END, CASE WHEN COALESCE(f.comments, '') <> '' THEN CONCAT(' · ', f.comments) ELSE '' END)
        WHEN m.movement_type = 'adjustment_in' THEN CONCAT('Ajuste de entrada: ', COALESCE(a.reason, 'Sin motivo'))
        ELSE CONCAT('Ajuste de salida: ', COALESCE(a.reason, 'Sin motivo'))
      END AS detail,
      p.invoice_url AS "invoiceUrl"
      FROM fuel_inventory_movements m
      LEFT JOIN fuel_purchases p ON p.id = m.reference_id AND m.movement_type = 'purchase'
      LEFT JOIN fuel_inventory_adjustments a ON a.id = m.reference_id AND m.movement_type IN ('adjustment_in', 'adjustment_out')
      LEFT JOIN fuel_records f ON f.id = m.reference_id AND m.movement_type = 'fuel_load'
      ORDER BY m.created_at DESC, m.movement_id DESC LIMIT 100`);
    sendJson(response, 200, movements.rows); return true;
  }
  if (url.pathname === '/api/fuel-inventory/adjustments' && request.method === 'POST') {
    const session = await requireStaff(request, response);
    if (!session) return true;
    if (session.role !== 'admin') { sendJson(response, 403, { error: 'Los ajustes de inventario requieren acceso de administradora.' }); return true; }
    const body = await readJson(request);
    const location = cleanText(body.tankLocation, 20), direction = cleanText(body.direction, 10), gallons = Number(body.gallons), reason = cleanText(body.reason, 240);
    if (!['Hobbs', 'Orla'].includes(location) || !['in', 'out'].includes(direction) || !Number.isFinite(gallons) || gallons <= 0 || gallons > 100_000 || !reason) { sendJson(response, 400, { error: 'Completa bomba, tipo de ajuste, galones y motivo.' }); return true; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tank = await client.query('SELECT balance_gallons AS "balanceGallons" FROM fuel_tanks WHERE location = $1 FOR UPDATE', [location]);
      const currentBalance = Number(tank.rows[0]?.balanceGallons || 0);
      if (!tank.rowCount || (direction === 'out' && currentBalance < gallons)) { const error = new Error(`${location} no tiene diésel suficiente para descontar ${gallons} galones.`); error.code = 'INSUFFICIENT_TANK_FUEL'; throw error; }
      const signedGallons = direction === 'in' ? gallons : -gallons;
      const updated = await client.query('UPDATE fuel_tanks SET balance_gallons = balance_gallons + $1, updated_at = NOW() WHERE location = $2 RETURNING balance_gallons AS "balanceGallons"', [signedGallons, location]);
      const adjustment = await client.query(`INSERT INTO fuel_inventory_adjustments (id, tank_location, direction, gallons, reason, recorded_by_role, recorded_by_email, recorded_by_name)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, created_at AS "createdAt"`, [crypto.randomUUID(), location, direction, gallons, reason, session.role, session.email || null, session.fullName || null]);
      await client.query('INSERT INTO fuel_inventory_movements (tank_location, movement_type, gallons, balance_after, reference_id) VALUES ($1, $2, $3, $4, $5)', [location, direction === 'in' ? 'adjustment_in' : 'adjustment_out', signedGallons, updated.rows[0].balanceGallons, adjustment.rows[0].id]);
      await client.query('COMMIT');
      sendJson(response, 201, { balanceGallons: updated.rows[0].balanceGallons });
    } catch (error) { await client.query('ROLLBACK'); if (error.code === 'INSUFFICIENT_TANK_FUEL') sendJson(response, 422, { error: error.message }); else throw error; }
    finally { client.release(); }
    return true;
  }
  if (url.pathname === '/api/fuel-purchases' && request.method === 'GET') {
    const session = await getSession(request);
    if (!requirePermission(session, response, 'purchases.read')) return true;
    const purchases = await pool.query(`SELECT id, created_at AS "createdAt", tank_location AS "tankLocation", gallons, invoice_file AS "invoiceFile", invoice_url AS "invoiceUrl", COALESCE(recorded_by_name, recorded_by_email) AS "recordedBy"
      FROM fuel_purchases ORDER BY created_at DESC, purchase_id DESC LIMIT 30`);
    sendJson(response, 200, purchases.rows); return true;
  }
  if (url.pathname === '/api/fuel-purchases' && request.method === 'POST') {
    const session = await requireStaff(request, response);
    if (!session) return true;
    if (!requirePermission(session, response, 'purchases.create')) return true;
    const body = await readJson(request);
    const location = cleanText(body.tankLocation, 20), gallons = Number(body.gallons), invoiceFile = cleanText(body.invoiceFile, 180), invoiceUrl = cleanText(body.invoiceUrl, 1_000);
    if (!['Hobbs', 'Orla'].includes(location) || !Number.isFinite(gallons) || gallons <= 0 || gallons > 100_000 || !invoiceFile || !isCloudinaryEvidenceUrl(invoiceUrl)) { sendJson(response, 400, { error: 'Completa la bomba, los galones y la factura válida de la compra.' }); return true; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updatedTank = await client.query('UPDATE fuel_tanks SET balance_gallons = balance_gallons + $1, updated_at = NOW() WHERE location = $2 RETURNING balance_gallons AS "balanceGallons"', [gallons, location]);
      if (!updatedTank.rowCount) throw new Error('No se encontró la bomba seleccionada.');
      const inserted = await client.query(`INSERT INTO fuel_purchases (id, tank_location, gallons, invoice_file, invoice_url, recorded_by_role, recorded_by_email, recorded_by_name)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, created_at AS "createdAt", tank_location AS "tankLocation", gallons, invoice_file AS "invoiceFile", invoice_url AS "invoiceUrl"`, [crypto.randomUUID(), location, gallons, invoiceFile, invoiceUrl, session.role || 'staff', session.email || null, session.fullName || null]);
      await client.query('INSERT INTO fuel_inventory_movements (tank_location, movement_type, gallons, balance_after, reference_id) VALUES ($1, $2, $3, $4, $5)', [location, 'purchase', gallons, updatedTank.rows[0].balanceGallons, inserted.rows[0].id]);
      await client.query('COMMIT');
      sendJson(response, 201, { purchase: inserted.rows[0], balanceGallons: updatedTank.rows[0].balanceGallons });
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    return true;
  }
  if (url.pathname === '/api/units' && request.method === 'GET') {
    const session = await getSession(request);
    if (!hasPermission(session, 'units.read') && !hasPermission(session, 'fuel.create.vehicle')) { sendJson(response, 403, { error: 'Tu usuario no tiene permiso para consultar unidades.' }); return true; }
    const result = await pool.query('SELECT id, number, identifier AS plates, description, motive_odometer AS "motiveOdometer", motive_odometer_unit AS "motiveOdometerUnit", motive_odometer_updated_at AS "motiveOdometerUpdatedAt" FROM units ORDER BY number');
    sendJson(response, 200, result.rows); return true;
  }
  if (url.pathname === '/api/units' && request.method === 'POST') {
    if (!await requireAdmin(request, response)) return true;
    const body = await readJson(request);
    const number = cleanText(body.number, 40).toUpperCase(), plates = cleanText(body.plates, 80), description = cleanText(body.description, 120);
    if (!number || !plates || !description) { sendJson(response, 400, { error: 'Completa los datos de la unidad.' }); return true; }
    const unit = { id: unitId(number), number, plates, description };
    try { await pool.query('INSERT INTO units (id, number, identifier, description) VALUES ($1, $2, $3, $4)', [unit.id, unit.number, unit.plates, unit.description]); sendJson(response, 201, unit); }
    catch (error) { if (error.code === '23505') sendJson(response, 409, { error: 'Ese número de unidad ya está registrado.' }); else throw error; }
    return true;
  }
  if (url.pathname === '/api/drivers' && request.method === 'GET') {
    const session = await getSession(request);
    if (!hasPermission(session, 'drivers.read') && !hasPermission(session, 'fuel.create.vehicle')) { sendJson(response, 403, { error: 'Tu usuario no tiene permiso para consultar choferes.' }); return true; }
    const result = session.role === 'driver'
      ? await pool.query('SELECT id, motive_driver_id AS "motiveDriverId", name FROM drivers WHERE id = $1 AND active = TRUE', [session.linkedDriverId])
      : await pool.query('SELECT id, motive_driver_id AS "motiveDriverId", name FROM drivers WHERE active = TRUE ORDER BY name');
    sendJson(response, 200, result.rows); return true;
  }
  if (url.pathname === '/api/driver-assignments' && request.method === 'GET') {
    const session = await getSession(request);
    if (!requirePermission(session, response, 'assignments.read')) return true;
    const result = await pool.query(`SELECT log_id AS id, created_at AS "createdAt", unit_number AS "unitNumber", previous_driver_name AS "previousDriverName", new_driver_name AS "newDriverName", actor_role AS "actorRole", actor_email AS "actorEmail", COALESCE(actor_name, actor_email) AS "actorName", status, message
      FROM driver_assignment_log ORDER BY created_at DESC, log_id DESC LIMIT 50`);
    sendJson(response, 200, result.rows); return true;
  }
  if (url.pathname === '/api/driver-assignments' && request.method === 'POST') {
    const session = await requireStaff(request, response);
    if (!session) return true;
    if (!requirePermission(session, response, 'assignments.write')) return true;
    const body = await readJson(request);
    const unitId = cleanText(body.unitId, 80), driverId = cleanText(body.driverId, 100);
    if (!unitId || !driverId) { sendJson(response, 400, { error: 'Selecciona una unidad y un chofer válidos.' }); return true; }
    const unitResult = await pool.query('SELECT id, number, motive_vehicle_id, motive_permanent_driver_id FROM units WHERE id = $1', [unitId]);
    const driverResult = await pool.query('SELECT id, name, motive_driver_id FROM drivers WHERE id = $1 AND active = TRUE', [driverId]);
    if (!unitResult.rowCount) { sendJson(response, 404, { error: 'La unidad seleccionada no existe.' }); return true; }
    if (!driverResult.rowCount) { sendJson(response, 404, { error: 'El chofer seleccionado no existe o está inactivo.' }); return true; }
    const unit = unitResult.rows[0], driver = driverResult.rows[0];
    const assignment = await synchronizeMotivePermanentDriver(unit, driver);
    const previousDriverResult = assignment.previousMotiveDriverId
      ? await pool.query('SELECT name FROM drivers WHERE motive_driver_id = $1', [assignment.previousMotiveDriverId])
      : { rows: [] };
    const previousDriverName = previousDriverResult.rows[0]?.name || null;
    await pool.query(`INSERT INTO driver_assignment_log (unit_id, unit_number, previous_driver_motive_id, previous_driver_name, new_driver_id, new_driver_name, actor_role, actor_email, actor_name, status, message)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [unit.id, unit.number, assignment.previousMotiveDriverId, previousDriverName, driver.id, driver.name, session.role || 'staff', session.email || null, session.fullName || null, assignment.status, assignment.message]);
    const { previousMotiveDriverId, ...assignmentResponse } = assignment;
    sendJson(response, 200, { unitNumber: unit.number, driverName: driver.name, ...assignmentResponse }); return true;
  }
  if (url.pathname === '/api/personnel-control' && request.method === 'GET') {
    const session = await getSession(request);
    if (!hasPermission(session, 'personnel.read.own') && !hasPermission(session, 'personnel.read.all')) { sendJson(response, 403, { error: 'Tu usuario no tiene permiso para consultar reportes de personal.' }); return true; }
    const status = cleanText(url.searchParams.get('status') || '', 20);
    const movementType = cleanText(url.searchParams.get('movementType') || '', 40);
    const validStatuses = ['pending', 'reviewed', 'approved'];
    const validMovementTypes = ['onboarding', 'offboarding', 'temporary_assignment', 'permanent_assignment', 'time_off', 'unreported_change', 'weekly_review'];
    const values = [], conditions = [];
    if (status) {
      if (!validStatuses.includes(status)) { sendJson(response, 400, { error: 'El estado seleccionado no es válido.' }); return true; }
      values.push(status); conditions.push(`status = $${values.length}`);
    }
    if (movementType) {
      if (!validMovementTypes.includes(movementType)) { sendJson(response, 400, { error: 'El tipo de movimiento no es válido.' }); return true; }
      values.push(movementType); conditions.push(`movement_type = $${values.length}`);
    }
    if (!hasPermission(session, 'personnel.read.all')) { values.push(session.email); conditions.push(`LOWER(reported_by_email) = LOWER($${values.length})`); }
    const reports = await pool.query(`SELECT id, batch_id AS "batchId", created_at AS "createdAt", effective_date AS "effectiveDate", movement_type AS "movementType", driver_id AS "driverId", driver_name AS "driverName", unit_id AS "unitId", unit_number AS "unitNumber", reason, notes, status, reported_by_email AS "reportedByEmail", COALESCE(reported_by_name, reported_by_email) AS "reportedBy", status_updated_at AS "statusUpdatedAt", COALESCE(status_updated_by_name, status_updated_by_email) AS "statusUpdatedBy"
      FROM personnel_control_reports ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY effective_date DESC, created_at DESC, report_id DESC LIMIT 200`, values);
    sendJson(response, 200, reports.rows); return true;
  }
  if (url.pathname === '/api/personnel-control' && request.method === 'POST') {
    const session = await requireStaff(request, response);
    if (!session) return true;
    if (!requirePermission(session, response, 'personnel.create')) return true;
    const body = await readJson(request);
    const validMovementTypes = ['onboarding', 'offboarding', 'temporary_assignment', 'permanent_assignment', 'time_off', 'unreported_change', 'weekly_review'];
    const items = Array.isArray(body.items) ? body.items : [body];
    if (!items.length || items.length > 100) { sendJson(response, 400, { error: 'Agrega entre 1 y 100 movimientos al reporte semanal.' }); return true; }
    const batchId = crypto.randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const saved = [];
      for (const item of items) {
        const movementType = cleanText(item.movementType, 40);
        const effectiveDate = cleanText(item.effectiveDate, 10);
        const requestedDriverId = cleanText(item.driverId, 100);
        const requestedUnitId = cleanText(item.unitId, 80);
        const assignmentType = movementType === 'temporary_assignment' ? 'temporary' : movementType === 'permanent_assignment' ? 'permanent' : 'not_applicable';
        const reason = cleanText(item.reason, 240);
        const notes = cleanText(item.notes, 1_000) || null;
        if (!validMovementTypes.includes(movementType) || !isIsoDate(effectiveDate) || !reason) throw new Error('Cada movimiento debe incluir tipo, fecha efectiva y motivo válidos.');
        let driverId = null;
        let driverName = cleanText(item.driverName, 160);
        if (requestedDriverId) {
          const driver = await client.query('SELECT id, name FROM drivers WHERE id = $1', [requestedDriverId]);
          if (!driver.rowCount) throw new Error('Uno de los choferes seleccionados ya no está disponible. Actualiza la página e inténtalo de nuevo.');
          driverId = driver.rows[0].id;
          driverName = driver.rows[0].name;
        }
        if (!driverName) throw new Error('Cada movimiento debe indicar el nombre del chofer.');
        let unitId = null;
        let unitNumber = cleanText(item.unitNumber, 40).toUpperCase() || null;
        if (requestedUnitId) {
          const unit = await client.query('SELECT id, number FROM units WHERE id = $1', [requestedUnitId]);
          if (!unit.rowCount) throw new Error('Una de las unidades seleccionadas ya no está disponible. Actualiza la página e inténtalo de nuevo.');
          unitId = unit.rows[0].id;
          unitNumber = unit.rows[0].number;
        }
        const inserted = await client.query(`INSERT INTO personnel_control_reports (id, batch_id, effective_date, movement_type, driver_id, driver_name, unit_id, unit_number, assignment_type, reason, notes, status, reported_by_role, reported_by_email, reported_by_name, status_updated_by_email, status_updated_by_name)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', $12, $13, $14, $13, $14)
          RETURNING id, created_at AS "createdAt", effective_date AS "effectiveDate", movement_type AS "movementType", driver_id AS "driverId", driver_name AS "driverName", unit_id AS "unitId", unit_number AS "unitNumber", reason, notes, status, COALESCE(reported_by_name, reported_by_email) AS "reportedBy", status_updated_at AS "statusUpdatedAt", COALESCE(status_updated_by_name, status_updated_by_email) AS "statusUpdatedBy"`, [crypto.randomUUID(), batchId, effectiveDate, movementType, driverId, driverName, unitId, unitNumber, assignmentType, reason, notes, session.role || 'staff', session.email || null, session.fullName || null]);
        saved.push(inserted.rows[0]);
      }
      await client.query('COMMIT');
      sendJson(response, 201, { batchId, savedCount: saved.length, reports: saved }); return true;
    } catch (error) {
      await client.query('ROLLBACK');
      sendJson(response, 400, { error: error.message || 'No fue posible guardar el reporte semanal.' }); return true;
    } finally { client.release(); }
  }
  const personnelBatchStatusMatch = url.pathname.match(/^\/api\/personnel-control\/batches\/([^/]+)\/status$/);
  if (personnelBatchStatusMatch && request.method === 'PATCH') {
    const session = await requireStaff(request, response);
    if (!session) return true;
    if (!hasPermission(session, 'personnel.review')) { sendJson(response, 403, { error: 'Solo administración puede cambiar el estado de un reporte.' }); return true; }
    const body = await readJson(request);
    const status = cleanText(body.status, 20);
    if (!['pending', 'reviewed', 'approved'].includes(status)) { sendJson(response, 400, { error: 'Selecciona un estado válido.' }); return true; }
    const batchId = decodeURIComponent(personnelBatchStatusMatch[1]);
    const updated = await pool.query(`UPDATE personnel_control_reports SET status = $1, status_updated_at = NOW(), status_updated_by_email = $2, status_updated_by_name = $3
      WHERE batch_id = $4 OR (batch_id IS NULL AND id = $4)
      RETURNING id`, [status, session.email || null, session.fullName || null, batchId]);
    if (!updated.rowCount) { sendJson(response, 404, { error: 'No se encontró el reporte semanal solicitado.' }); return true; }
    sendJson(response, 200, { batchId, status, updatedCount: updated.rowCount }); return true;
  }
  const personnelStatusMatch = url.pathname.match(/^\/api\/personnel-control\/([^/]+)\/status$/);
  if (personnelStatusMatch && request.method === 'PATCH') {
    const session = await requireStaff(request, response);
    if (!session) return true;
    if (!hasPermission(session, 'personnel.review')) { sendJson(response, 403, { error: 'Solo administración puede cambiar el estado de un reporte.' }); return true; }
    const body = await readJson(request);
    const status = cleanText(body.status, 20);
    if (!['pending', 'reviewed', 'approved'].includes(status)) { sendJson(response, 400, { error: 'Selecciona un estado válido.' }); return true; }
    const updated = await pool.query(`UPDATE personnel_control_reports SET status = $1, status_updated_at = NOW(), status_updated_by_email = $2, status_updated_by_name = $3
      WHERE id = $4 RETURNING id, status, status_updated_at AS "statusUpdatedAt", COALESCE(status_updated_by_name, status_updated_by_email) AS "statusUpdatedBy"`, [status, session.email || null, session.fullName || null, decodeURIComponent(personnelStatusMatch[1])]);
    if (!updated.rowCount) { sendJson(response, 404, { error: 'No se encontró el reporte solicitado.' }); return true; }
    sendJson(response, 200, updated.rows[0]); return true;
  }
  if (url.pathname === '/api/evidence' && request.method === 'POST') {
    const session = await getSession(request);
    if (!requirePermission(session, response, 'evidence.upload')) return true;
    const body = await readJson(request, 12_000_000);
    sendJson(response, 201, await uploadEvidenceToCloudinary(body.imageData, body.kind)); return true;
  }
  const resetOdometerMatch = url.pathname.match(/^\/api\/records\/([^/]+)\/reset-odometer-from-motive$/);
  if (resetOdometerMatch && request.method === 'POST') {
    if (!await requireAdmin(request, response)) return true;
    await syncMotiveVehicles();
    const recordId = decodeURIComponent(resetOdometerMatch[1]);
    const recordResult = await pool.query('SELECT fuel_records.id, fuel_records.odometer, units.motive_odometer FROM fuel_records JOIN units ON units.id = fuel_records.unit_id WHERE fuel_records.id = $1', [recordId]);
    if (!recordResult.rowCount) { sendJson(response, 404, { error: 'No se encontró la carga solicitada.' }); return true; }
    const record = recordResult.rows[0], motiveOdometer = Math.floor(Number(record.motive_odometer));
    if (!Number.isFinite(motiveOdometer) || motiveOdometer <= 0) { sendJson(response, 422, { error: 'Motive no tiene una lectura de odómetro disponible para esta unidad.' }); return true; }
    const corrected = await pool.query("UPDATE fuel_records SET odometer_corrected_from = COALESCE(odometer_corrected_from, odometer), odometer = $1, odometer_warning = FALSE, odometer_reference = $1, odometer_difference = 0, odometer_corrected_at = NOW(), odometer_correction_reason = 'Restablecido desde la lectura actual de Motive por administradora.' WHERE id = $2 RETURNING id, odometer, odometer_corrected_from AS \"odometerCorrectedFrom\"", [motiveOdometer, record.id]);
    sendJson(response, 200, corrected.rows[0]); return true;
  }
  if (url.pathname === '/api/records' && request.method === 'GET') {
    const session = await requireStaff(request, response);
    if (!session) return true;
    if (!hasPermission(session, 'records.read.all') && !hasPermission(session, 'records.read.own')) { sendJson(response, 403, { error: 'Tu usuario no tiene permiso para consultar registros.' }); return true; }
    let filter;
    try { filter = recordsDateFilter(url); }
    catch (error) { sendJson(response, 400, { error: error.message }); return true; }
    const exportAll = url.searchParams.get('export') === '1';
    const requestedPage = Number.parseInt(url.searchParams.get('page') || '1', 10);
    const requestedLimit = Number.parseInt(url.searchParams.get('limit') || String(recordsPageSize), 10);
    const limit = exportAll ? maxRecordsExport : Math.min(maxRecordsPageSize, Math.max(1, Number.isSafeInteger(requestedLimit) ? requestedLimit : recordsPageSize));
    const requestedSafePage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    if (hasPermission(session, 'records.read.own')) {
      if (session.role === 'driver' && !session.linkedDriverId) { sendJson(response, 403, { error: 'Tu usuario chofer aún no está relacionado con tu ficha de Motive.' }); return true; }
      filter.values.push(session.role === 'driver' ? session.linkedDriverId : session.email);
      const ownCondition = session.role === 'driver' ? `driver_id = $${filter.values.length}` : `LOWER(recorded_by_email) = LOWER($${filter.values.length})`;
      filter.where = filter.where ? `${filter.where} AND ${ownCondition}` : `WHERE ${ownCondition}`;
    }
    const columns = 'id, folio, created_at AS "createdAt", unit_id AS "unitId", unit_number AS "unitNumber", identifier AS plates, driver_name AS "driverName", odometer, gallons, amount, station, fuel_source AS "fuelSource", record_type AS "recordType", corral_arena_code AS "corralArenaCode", comments, ticket_file AS "ticketFile", odometer_file AS "odometerFile", ticket_url AS "ticketUrl", odometer_url AS "odometerUrl", odometer_warning AS "odometerWarning", odometer_reference AS "odometerReference", odometer_difference AS "odometerDifference"';
    const motiveColumns = session.role === 'admin' ? ', motive_assignment_status AS "motiveAssignmentStatus", motive_assignment_message AS "motiveAssignmentMessage", motive_assignment_updated_at AS "motiveAssignmentUpdatedAt"' : '';
    const countResult = await pool.query(`SELECT COUNT(*)::integer AS total FROM fuel_records ${filter.where}`, filter.values);
    const total = countResult.rows[0].total;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = exportAll ? 1 : Math.min(requestedSafePage, totalPages);
    const values = [...filter.values, limit, (page - 1) * limit];
    const result = await pool.query(`SELECT ${columns}${motiveColumns} FROM fuel_records ${filter.where} ORDER BY created_at DESC, record_id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
    sendJson(response, 200, {
      records: result.rows,
      pagination: { page, limit, total, totalPages, from: filter.from || null, to: filter.to || null, exportTruncated: exportAll && total > maxRecordsExport }
    }); return true;
  }
  if (url.pathname === '/api/reconciliation' && request.method === 'GET') {
    const session = await getSession(request);
    if (!requirePermission(session, response, 'reconciliation.read')) return true;
    let filter;
    try { filter = reconciliationDateFilter(url); }
    catch (error) { sendJson(response, 400, { error: error.message }); return true; }
    const values = [filter.from, businessTimeZone, filter.to, businessTimeZone];
    const unitWhere = filter.unitId ? `WHERE u.id = $${values.push(filter.unitId)}` : '';
    const result = await pool.query(`
      WITH period_bounds AS (
        SELECT ($1::date::timestamp AT TIME ZONE $2) AS starts_at,
               ((($3::date + 1)::timestamp) AT TIME ZONE $4) AS ends_at
      ), motive_readings AS (
        SELECT r.unit_id,
               COUNT(*)::integer AS reading_count,
               (array_agg(r.odometer ORDER BY r.observed_at ASC))[1] AS odometer_start,
               (array_agg(r.observed_at ORDER BY r.observed_at ASC))[1] AS odometer_start_at,
               (array_agg(r.odometer ORDER BY r.observed_at DESC))[1] AS odometer_end,
               (array_agg(r.observed_at ORDER BY r.observed_at DESC))[1] AS odometer_end_at
        FROM motive_odometer_readings r
        CROSS JOIN period_bounds b
        WHERE r.observed_at >= b.starts_at AND r.observed_at < b.ends_at
        GROUP BY r.unit_id
      ), fuel_totals AS (
        SELECT f.unit_id, COUNT(*)::integer AS fuel_load_count, COALESCE(SUM(f.gallons), 0) AS gallons
        FROM fuel_records f
        CROSS JOIN period_bounds b
        WHERE f.created_at >= b.starts_at AND f.created_at < b.ends_at
        GROUP BY f.unit_id
      )
      SELECT u.id AS "unitId", u.number AS "unitNumber", u.description,
             COALESCE(r.reading_count, 0) AS "readingCount", r.odometer_start AS "odometerStart",
             r.odometer_start_at AS "odometerStartAt", r.odometer_end AS "odometerEnd",
             r.odometer_end_at AS "odometerEndAt", COALESCE(f.gallons, 0) AS gallons,
             COALESCE(f.fuel_load_count, 0) AS "fuelLoadCount"
      FROM units u
      LEFT JOIN motive_readings r ON r.unit_id = u.id
      LEFT JOIN fuel_totals f ON f.unit_id = u.id
      ${unitWhere}
      ORDER BY u.number`, values);
    const rows = result.rows.map((row) => {
      const readingCount = Number(row.readingCount || 0);
      const odometerStart = row.odometerStart === null ? null : Number(row.odometerStart);
      const odometerEnd = row.odometerEnd === null ? null : Number(row.odometerEnd);
      const gallons = Number(row.gallons || 0);
      const miles = readingCount >= 2 && Number.isFinite(odometerStart) && Number.isFinite(odometerEnd) ? odometerEnd - odometerStart : null;
      const mpg = miles !== null && miles >= 0 && gallons > 0 ? miles / gallons : null;
      const status = miles === null ? 'insufficient_readings' : miles < 0 ? 'inconsistent_readings' : gallons <= 0 ? 'no_fuel_records' : 'ready';
      return { ...row, readingCount, odometerStart, odometerEnd, gallons, miles, mpg, status };
    });
    sendJson(response, 200, {
      from: filter.from,
      to: filter.to,
      rows,
      summary: {
        totalUnits: rows.length,
        ready: rows.filter((row) => row.status === 'ready').length,
        insufficientReadings: rows.filter((row) => row.status === 'insufficient_readings').length,
        noFuelRecords: rows.filter((row) => row.status === 'no_fuel_records').length
      }
    }); return true;
  }
  if (url.pathname === '/api/records' && request.method === 'POST') {
    const body = await readJson(request);
    const session = await getSession(request);
    if (!session) { sendJson(response, 401, { error: 'Inicia sesión para registrar una carga.' }); return true; }
    const id = cleanText(body.id, 80) || crypto.randomUUID(), recordType = cleanText(body.recordType, 30) === 'corral_arena' ? 'corral_arena' : 'vehicle', gallons = Number(body.gallons), amount = body.amount === null || body.amount === '' || body.amount === undefined ? null : Number(body.amount);
    const isCorralArena = recordType === 'corral_arena', odometer = isCorralArena ? null : Number(body.odometer), corralArenaCode = cleanText(body.corralArenaCode, 60), comments = cleanText(body.comments, 500);
    const driverId = cleanText(body.driverId, 100), corralArenaResponsible = cleanText(body.driverName, 120), fuelSource = cleanText(body.fuelSource, 20).toLowerCase(), pilotLocation = cleanText(body.station, 120), ticketFile = cleanText(body.ticketFile, 180), odometerFile = cleanText(body.odometerFile, 180), ticketUrl = cleanText(body.ticketUrl, 1_000), odometerUrl = cleanText(body.odometerUrl, 1_000);
    const tankLocation = fuelSource === 'hobbs' ? 'Hobbs' : fuelSource === 'orla' ? 'Orla' : null;
    const station = fuelSource === 'pilot' ? pilotLocation : tankLocation;
    if (isCorralArena && !requirePermission(session, response, 'fuel.create.corral_arena')) return true;
    if (!isCorralArena && !requirePermission(session, response, 'fuel.create.vehicle')) return true;
    if ((!isCorralArena && (!cleanText(body.unitId, 80) || !Number.isInteger(odometer) || odometer <= 0 || !driverId || !odometerFile || !isCloudinaryEvidenceUrl(odometerUrl))) || (isCorralArena && (!corralArenaCode || !corralArenaResponsible || !tankLocation)) || !Number.isFinite(gallons) || gallons <= 0 || gallons > maxGallonsPerLoad || !['hobbs', 'orla', 'pilot'].includes(fuelSource) || !station || (amount !== null && (!Number.isFinite(amount) || amount <= 0)) || (fuelSource === 'pilot' && amount === null) || !ticketFile || !isCloudinaryEvidenceUrl(ticketUrl)) { sendJson(response, 400, { error: `Datos de carga incompletos o no válidos. Pilot requiere ubicación e importe; Bidón Corral Arena requiere código, responsable y Hobbs u Orla. Máximo: ${maxGallonsPerLoad} galones.` }); return true; }
    let unit = null, driver = null, odometerReference = 0, odometerDifference = 0, odometerWarning = false;
    if (!isCorralArena) {
      const unitResult = await pool.query('SELECT id, number, identifier, motive_vehicle_id, motive_odometer FROM units WHERE id = $1', [body.unitId]);
      if (!unitResult.rowCount) { sendJson(response, 400, { error: 'La unidad seleccionada no existe.' }); return true; }
      unit = unitResult.rows[0];
      const previousResult = await pool.query('SELECT MAX(odometer) AS odometer FROM fuel_records WHERE unit_id = $1', [unit.id]);
      odometerReference = Math.floor(Math.max(Number(unit.motive_odometer || 0), Number(previousResult.rows[0].odometer || 0)));
      if (odometerReference && odometer > odometerReference + maxOdometerJump) { sendJson(response, 400, { error: `El odómetro excede por más de ${maxOdometerJump.toLocaleString('en-US')} millas la referencia de ${odometerReference.toLocaleString('en-US')} millas. Verifica que no haya un cero de más.` }); return true; }
      odometerDifference = odometerReference ? odometer - odometerReference : 0;
      odometerWarning = odometerDifference > odometerWarningJump;
      const driverResult = await pool.query('SELECT id, name, motive_driver_id FROM drivers WHERE id = $1 AND active = TRUE', [driverId]);
      if (!driverResult.rowCount) { sendJson(response, 400, { error: 'Selecciona un chofer válido de la lista.' }); return true; }
      driver = driverResult.rows[0];
      if (session.role === 'driver' && driver.id !== session.linkedDriverId) { sendJson(response, 403, { error: 'Solo puedes registrar cargas a tu propio nombre.' }); return true; }
    } else driver = { id: null, name: corralArenaResponsible };
    const client = await pool.connect();
    let savedRecord;
    try {
      await client.query('BEGIN');
      let balanceAfter = null;
      if (tankLocation) {
        const tank = await client.query('SELECT balance_gallons AS "balanceGallons" FROM fuel_tanks WHERE location = $1 FOR UPDATE', [tankLocation]);
        const available = Number(tank.rows[0]?.balanceGallons || 0);
        if (!tank.rowCount || available < gallons) {
          const error = new Error(`${tankLocation} no tiene diésel suficiente. Disponible: ${available.toFixed(2)} galones.`);
          error.code = 'INSUFFICIENT_TANK_FUEL';
          throw error;
        }
        const deducted = await client.query('UPDATE fuel_tanks SET balance_gallons = balance_gallons - $1, updated_at = NOW() WHERE location = $2 RETURNING balance_gallons AS "balanceGallons"', [gallons, tankLocation]);
        balanceAfter = deducted.rows[0].balanceGallons;
      }
      const inserted = await client.query('INSERT INTO fuel_records (id, folio, unit_id, unit_number, identifier, driver_id, driver_name, odometer, gallons, amount, station, fuel_source, record_type, corral_arena_code, comments, recorded_by_email, recorded_by_name, ticket_file, odometer_file, ticket_url, odometer_url, motive_assignment_status, motive_assignment_message, odometer_warning, odometer_reference, odometer_difference) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26) RETURNING record_id, created_at', [id, `PENDING-${id}`, unit?.id || null, isCorralArena ? 'BIDÓN CORRAL ARENA' : unit.number, isCorralArena ? `Código: ${corralArenaCode}` : unit.identifier, driver.id, driver.name, odometer, gallons, amount, station, fuelSource, recordType, corralArenaCode || null, comments || null, session.email, session.fullName || null, ticketFile, odometerFile || null, ticketUrl, odometerUrl || null, isCorralArena ? 'not_applicable' : 'processing', isCorralArena ? 'Carga de bidón: no aplica asignación de Motive.' : 'Validando asignacion con Motive...', odometerWarning, odometerReference || null, odometerDifference || null]);
      const row = inserted.rows[0], folio = `DC-${new Date(row.created_at).getFullYear()}-${String(row.record_id).padStart(5, '0')}`;
      if (tankLocation) await client.query('INSERT INTO fuel_inventory_movements (tank_location, movement_type, gallons, balance_after, reference_id) VALUES ($1, $2, $3, $4, $5)', [tankLocation, 'fuel_load', -gallons, balanceAfter, id]);
      const saved = await client.query('UPDATE fuel_records SET folio = $1 WHERE record_id = $2 RETURNING id, folio, created_at AS "createdAt", unit_id AS "unitId", unit_number AS "unitNumber", identifier AS plates, driver_name AS "driverName", odometer, gallons, amount, station, fuel_source AS "fuelSource", record_type AS "recordType", corral_arena_code AS "corralArenaCode", comments, ticket_file AS "ticketFile", odometer_file AS "odometerFile", ticket_url AS "ticketUrl", odometer_url AS "odometerUrl", odometer_warning AS "odometerWarning", odometer_reference AS "odometerReference", odometer_difference AS "odometerDifference"', [folio, row.record_id]);
      await client.query('COMMIT'); savedRecord = saved.rows[0];
    } catch (error) { await client.query('ROLLBACK'); if (error.code === '23505') sendJson(response, 409, { error: 'Esta carga ya fue registrada.' }); else if (error.code === 'INSUFFICIENT_TANK_FUEL') sendJson(response, 422, { error: error.message }); else throw error; }
    finally { client.release(); }
    if (!savedRecord) return true;
    const assignment = isCorralArena ? { status: 'not_applicable', message: 'Carga de bidón: no aplica asignación de Motive.' } : await synchronizeMotivePermanentDriver(unit, driver);
    const assignmentResult = await pool.query('UPDATE fuel_records SET motive_assignment_status = $1, motive_assignment_message = $2, motive_assignment_updated_at = NOW() WHERE id = $3 RETURNING motive_assignment_status AS "motiveAssignmentStatus", motive_assignment_message AS "motiveAssignmentMessage", motive_assignment_updated_at AS "motiveAssignmentUpdatedAt"', [assignment.status, assignment.message, savedRecord.id]);
    const isOwner = await isAdmin(request);
    sendJson(response, 201, isOwner ? { ...savedRecord, ...assignmentResult.rows[0] } : savedRecord);
    return true;
  }
  return false;
}
function serveStatic(request, response, url) {
  if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405); response.end(); return; }
  const requestedPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.resolve(publicDirectory, `.${decodeURIComponent(requestedPath)}`);
  const allowed = filePath === path.join(publicDirectory, 'index.html') || filePath === path.join(publicDirectory, 'app.js') || filePath === path.join(publicDirectory, 'styles.css') || filePath === path.join(publicDirectory, 'brand.css') || filePath.startsWith(path.join(publicDirectory, 'assets') + path.sep);
  if (!allowed) { response.writeHead(404); response.end('Página no encontrada.'); return; }
  fs.readFile(filePath, (error, content) => {
    if (error) { response.writeHead(error.code === 'ENOENT' ? 404 : 500); response.end(error.code === 'ENOENT' ? 'Página no encontrada.' : 'Error del servidor.'); return; }
    response.writeHead(200, { ...securityHeaders(), 'Content-Type': contentTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
    response.end(request.method === 'HEAD' ? undefined : content);
  });
}
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) { if (await handleApi(request, response, url)) return; sendJson(response, 404, { error: 'Ruta no encontrada.' }); return; }
    serveStatic(request, response, url);
  } catch (error) { console.error(error); if (!response.headersSent) sendJson(response, 500, { error: 'Ocurrió un error inesperado.' }); }
});
function startMotiveSyncSchedule() {
  if (!databaseReady || !motiveConfigured()) {
    console.log('Sincronización automática de Motive desactivada: falta base de datos o configuración.');
    return;
  }
  const run = async () => {
    try {
      const result = await syncMotiveVehicles();
      console.log(`Sincronización automática de Motive completada: ${result.unitsMatched} unidades actualizadas y ${result.unitsImported || 0} agregadas.`);
    } catch (error) {
      console.error('Falló la sincronización automática de Motive:', error.message);
    }
  };
  console.log(`Sincronización automática de Motive programada cada ${motiveSyncIntervalMinutes} minutos.`);
  setTimeout(run, 30_000);
  setInterval(run, motiveSyncIntervalMinutes * 60_000);
}
async function start() {
  try { await initializeDatabase(); } catch (error) { console.error('No fue posible preparar PostgreSQL:', error.message); }
  server.listen(port, '0.0.0.0', () => {
    console.log(`C&C Control de Diésel disponible en el puerto ${port}`);
    startMotiveSyncSchedule();
  });
}
if (require.main === module) start();

module.exports = { createSimpleWorkbook, normalizeUsername, passwordHash, passwordMatches, xlsxArchive, xlsxCell };
