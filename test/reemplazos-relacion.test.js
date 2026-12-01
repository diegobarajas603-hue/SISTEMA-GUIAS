// relacionDe(): lo que el detalle de guia dice de los reemplazos. La base se
// simula en memoria con las parejas del Consecutivo de facturas del 30-11-2026.
const test = require('node:test');
const assert = require('node:assert');
const { pool } = require('../src/db');

const PARES = { AN819440: 'AN819481', AN819441: 'AN819484', AN819313: 'AN819477', AN819477: 'AN819999' };
pool.query = async (sql, [arg]) => {
  if (/WHERE anterior = ANY/.test(sql)) {
    return { rows: arg.filter((a) => PARES[a]).map((a) => ({ anterior: a, nueva: PARES[a] })) };
  }
  if (/WHERE nueva = \$1/.test(sql)) {
    return { rows: Object.keys(PARES).filter((a) => PARES[a] === arg).sort().map((anterior) => ({ anterior })) };
  }
  throw new Error('consulta inesperada: ' + sql);
};

const { relacionDe } = require('../src/reemplazos');

test('la guia nueva (sin escanear) dice a cual reemplaza', async () => {
  assert.deepStrictEqual(await relacionDe('an819481'), { reemplazadaPor: null, reemplazaA: ['AN819440'] });
});

test('la guia anterior dice por cual se reemplazo', async () => {
  assert.deepStrictEqual(await relacionDe('AN819440'), { reemplazadaPor: 'AN819481', reemplazaA: [] });
});

test('sigue la cadena hasta la ultima y a la vez dice a cual reemplaza', async () => {
  assert.deepStrictEqual(await relacionDe('AN819313'), { reemplazadaPor: 'AN819999', reemplazaA: [] });
  assert.deepStrictEqual(await relacionDe('AN819477'), { reemplazadaPor: 'AN819999', reemplazaA: ['AN819313'] });
});

test('una guia sin reemplazos no dice nada', async () => {
  assert.deepStrictEqual(await relacionDe('BN1000000'), { reemplazadaPor: null, reemplazaA: [] });
});
