const test = require('node:test');
const assert = require('node:assert/strict');
const { createSimpleWorkbook, normalizeUsername, passwordHash, passwordMatches } = require('../server');

test('normaliza nombres de usuario sin espacios ni acentos', () => {
  assert.equal(normalizeUsername(' María González '), 'maria.gonzalez');
  assert.equal(normalizeUsername('OPERADOR__01'), 'operador__01');
});

test('las contraseñas se validan con hash scrypt', () => {
  const hash = passwordHash('TemporalSegura2026');
  assert.match(hash, /^scrypt\$/);
  assert.equal(passwordMatches('TemporalSegura2026', hash), true);
  assert.equal(passwordMatches('OtraClave', hash), false);
});

test('el exportador genera un archivo XLSX con las partes requeridas', () => {
  const workbook = createSimpleWorkbook('Cargas de diesel', [['Folio', 'Galones'], ['DC-2026-00001', '80']]);
  assert.equal(workbook.readUInt32LE(0), 0x04034b50);
  assert.ok(workbook.includes(Buffer.from('[Content_Types].xml')));
  assert.ok(workbook.includes(Buffer.from('xl/workbook.xml')));
  assert.ok(workbook.includes(Buffer.from('xl/worksheets/sheet1.xml')));
  assert.ok(workbook.includes(Buffer.from('DC-2026-00001')));
  assert.equal(workbook.readUInt32LE(workbook.length - 22), 0x06054b50);
});
