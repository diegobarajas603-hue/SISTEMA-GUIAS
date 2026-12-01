// Prueba del lector del "Consecutivo de facturas" del SAD (solo remplazadas)
// con una copia de la pantalla real. Correr con: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { leerConsecutivoSad } = require('../src/sad');
const { paresDeFilas, leerConsecutivo } = require('../src/reemplazos');

const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'sad-consecutivo-remplazadas.html'), 'utf8');

test('lee las 9 filas, ignora el encabezado y la fila Total', () => {
  const { filas, paginas } = leerConsecutivoSad(html);
  assert.strictEqual(paginas, 1);
  assert.strictEqual(filas.length, 9);
  assert.deepStrictEqual(filas[0], { folio: 'BN1022849', remplazo: 'BN1022696', cancelada: false, fecha: '28-11-2026' });
  assert.deepStrictEqual(filas[7], { folio: 'BN1022750', remplazo: 'BN1022848', cancelada: true, fecha: '26-11-2026' });
  assert.strictEqual(filas.filter((f) => f.cancelada).length, 7);
});

test('vigente: Folio es la nueva; cancelada: Folio es la anterior', () => {
  const { pares, canceladasDirectas } = paresDeFilas(leerConsecutivoSad(html).filas);
  const nuevaDe = Object.fromEntries(pares.map((p) => [p.anterior, p.nueva]));
  assert.strictEqual(nuevaDe.BN1022696, 'BN1022849'); // fila vigente
  assert.strictEqual(nuevaDe.BN1022750, 'BN1022848'); // sale como vigente y como cancelada
  assert.strictEqual(nuevaDe.AN819441, 'AN819480'); // fila cancelada
  assert.strictEqual(nuevaDe.BN1022748, 'BN1022878');
  assert.strictEqual(pares.length, 8);
  assert.strictEqual(canceladasDirectas, 0);
  // Ninguna guia nueva queda registrada como anterior de si misma
  for (const p of pares) assert.notStrictEqual(p.anterior, p.nueva);
});

test('cancelada directa (sin Remplazo) se ignora', () => {
  const sinRemplazo = html.replace('>AN819482<', '>.<');
  const { pares, canceladasDirectas } = paresDeFilas(leerConsecutivoSad(sinRemplazo).filas);
  assert.strictEqual(canceladasDirectas, 1);
  assert.ok(!pares.some((p) => p.anterior === 'AN819435'));
});

test('lee el total de paginas para saber cuando parar', () => {
  const varias = html.replace('<span class="total">1</span>', '<span class="total">4</span>');
  assert.strictEqual(leerConsecutivoSad(varias).paginas, 4);
  assert.deepStrictEqual(leerConsecutivoSad('<html>sin resultados</html>'), { filas: [], paginas: null });
});

test('lo pegado en el panel da las mismas parejas que el SAD', () => {
  const pegado = [
    '28-11-2026\t+2\tBN1022849\tBN1022696\t5414-COMERCIALIZADOR..\t$4,320.00\t$691.20\t4,883.20\tMXN',
    '26-11-2026\t\tBN1022750\tBN1022848\tGRUPO EMPRESARIAL MAKIA',
    '(OPERACION CANCELADA)\t-\t-\t-\tMXN',
  ].join('\n');
  const { pares } = leerConsecutivo(pegado);
  assert.deepStrictEqual(pares.map((p) => [p.anterior, p.nueva]), [['BN1022696', 'BN1022849'], ['BN1022750', 'BN1022848']]);
});

test('si una guia sale con dos reemplazos, gana la fila vigente (AN819441 -> AN819484, no AN819480)', () => {
  const filas = [
    { folio: 'AN819484', remplazo: 'AN819441', cancelada: false, fecha: '30-11-2026' },
    { folio: 'AN819441', remplazo: 'AN819480', cancelada: true, fecha: '27-11-2026' },
  ];
  for (const orden of [filas, [...filas].reverse()]) {
    const { pares } = paresDeFilas(orden);
    assert.deepStrictEqual(pares.map((p) => [p.anterior, p.nueva]), [['AN819441', 'AN819484']]);
  }
  // Entre dos filas canceladas, la mas reciente
  const { pares } = paresDeFilas([
    { folio: 'AN1', remplazo: 'AN2', cancelada: true, fecha: '01-11-2026' },
    { folio: 'AN1', remplazo: 'AN3', cancelada: true, fecha: '05-11-2026' },
  ]);
  assert.strictEqual(pares[0].nueva, 'AN3');
});
