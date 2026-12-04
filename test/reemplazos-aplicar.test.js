// Reemplazos automaticos del SAD sobre las guias (aplicarReemplazosSad y el
// escaneo de etiquetas viejas/nuevas). La base se simula en memoria: solo
// entiende las consultas de este flujo, y cualquier otra truena la prueba.
const test = require('node:test');
const assert = require('node:assert');
const { pool } = require('../src/db');

let db;
function reiniciar() {
  db = {
    guias: new Map(),
    eventos: [],
    bitacora: [],
    reemplazos: new Map(),
  };
}
function guia(numero, estatus, extra = {}) {
  db.guias.set(numero, { numero_guia: numero, origen: 'MTY', destino: 'CDMX', estatus, creado_en: new Date(0),
    actualizado_en: new Date(0), estatus_desde: new Date(0), numero_anterior: null, complemento: null, ...extra });
  db.eventos.push({ numero_guia: numero, accion: 'SALIDA', usuario: 'operador' });
}
const porNumeroOComp = (n) => [...db.guias.values()].filter((g) => g.numero_guia === n || g.complemento === n);

async function consulta(sql, p = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
  if (s.startsWith('SELECT r.anterior FROM reemplazos r JOIN guias g ON g.numero_guia = r.anterior -- La guia que ya tiene la nueva como complemento')) {
    const rows = [...db.reemplazos].filter(([a, n]) => db.guias.has(a) && db.guias.get(a).complemento !== n).map(([anterior]) => ({ anterior })).sort((x, y) => x.anterior.localeCompare(y.anterior));
    return { rows: rows.slice(0, p[0]) };
  }
  if (s.startsWith('SELECT r.anterior FROM reemplazos r JOIN guias g ON g.numero_guia = r.anterior WHERE r.nueva = $1')) {
    const rows = [...db.reemplazos].filter(([a, n]) => n === p[0] && db.guias.has(a))
      .map(([anterior]) => ({ anterior }));
    return { rows: rows.slice(0, 1) };
  }
  if (s.startsWith('SELECT anterior, nueva FROM reemplazos WHERE anterior = ANY')) {
    return { rows: p[0].filter((a) => db.reemplazos.has(a)).map((a) => ({ anterior: a, nueva: db.reemplazos.get(a) })) };
  }
  if (s.startsWith('SELECT g.numero_guia AS actual, b.numero_guia AS original FROM guias g JOIN bitacora b')) {
    const rows = [];
    for (const g of db.guias.values()) {
      for (const b of db.bitacora) {
        if (b.tipo === 'CANCELACION' && b.usuario === p[1] && b.numero_nuevo === g.numero_guia &&
            db.reemplazos.has(b.numero_guia) && db.reemplazos.get(b.numero_guia) !== g.numero_guia) {
          rows.push({ actual: g.numero_guia, original: b.numero_guia });
        }
      }
    }
    return { rows: rows.slice(0, p[0]) };
  }
  if (s === 'UPDATE guias SET numero_anterior = $1 WHERE numero_guia = $2') {
    db.guias.get(p[1]).numero_anterior = p[0];
    return { rows: [] };
  }
  if (s === 'SELECT * FROM guias WHERE numero_anterior = $1 ORDER BY actualizado_en DESC LIMIT 1') {
    return { rows: [...db.guias.values()].filter((g) => g.numero_anterior === p[0]).slice(0, 1) };
  }
  if (s === 'SELECT * FROM guias WHERE numero_guia = $1 FOR UPDATE') {
    return { rows: db.guias.has(p[0]) ? [{ ...db.guias.get(p[0]) }] : [] };
  }
  if (s === 'SELECT numero_guia FROM guias WHERE numero_guia = $1 OR complemento = $1' || s === 'SELECT * FROM guias WHERE numero_guia = $1 OR complemento = $1') {
    return { rows: porNumeroOComp(p[0]).map((g) => ({ ...g })) };
  }
  if (s.startsWith('INSERT INTO guias (numero_guia, origen, destino, estatus, creado_en, actualizado_en, numero_anterior, complemento, estatus_desde) SELECT')) {
    const [nuevo, anterior, ahora, complemento] = p;
    const g = db.guias.get(anterior);
    db.guias.set(nuevo, { ...g, numero_guia: nuevo, actualizado_en: ahora, numero_anterior: anterior, complemento });
    return { rows: [] };
  }
  if (s === 'SELECT COUNT(*)::int AS n FROM eventos WHERE numero_guia = $1') {
    return { rows: [{ n: db.eventos.filter((e) => e.numero_guia === p[0]).length }] };
  }
  if (s === 'DELETE FROM eventos WHERE numero_guia = $1') {
    db.eventos = db.eventos.filter((e) => e.numero_guia !== p[0]);
    return { rows: [] };
  }
  if (s === 'UPDATE eventos SET numero_guia = $1 WHERE numero_guia = $2') {
    for (const e of db.eventos) if (e.numero_guia === p[1]) e.numero_guia = p[0];
    return { rows: [] };
  }
  if (s === 'DELETE FROM guias WHERE numero_guia = $1') { db.guias.delete(p[0]); return { rows: [] }; }
  if (s.startsWith('INSERT INTO eventos')) {
    db.eventos.push({ numero_guia: p[0], accion: p[1], estatus: p[2], plaza: p[3], descripcion: p[4], usuario: p[6] });
    return { rows: [] };
  }
  if (s.startsWith('INSERT INTO bitacora')) {
    db.bitacora.push({ tipo: p[0], numero_guia: p[1], numero_nuevo: p[2], motivo: p[3], usuario: p[4], estatus: p[5], complemento: p[6], eventos: p[7] });
    return { rows: [] };
  }
  throw new Error('consulta inesperada: ' + s);
}
pool.query = consulta;
pool.connect = async () => ({ query: consulta, release() {} });

const guias = require('../src/guias');

test('cancela la anterior y la pasa al numero nuevo con su historial y estatus', async () => {
  reiniciar();
  guia('AN819440', 'EN_BODEGA_CDMX', { complemento: 'AN900001' });
  db.reemplazos.set('AN819440', 'AN819481');
  const r = await guias.aplicarReemplazosSad();
  assert.deepStrictEqual(r.aplicados.map((x) => [x.anterior, x.nueva]), [['AN819440', 'AN819481']]);
  assert.ok(!db.guias.has('AN819440'));
  const nueva = db.guias.get('AN819481');
  assert.strictEqual(nueva.estatus, 'EN_BODEGA_CDMX');
  assert.strictEqual(nueva.numero_anterior, 'AN819440');
  assert.strictEqual(nueva.complemento, 'AN900001');
  assert.deepStrictEqual(db.eventos.filter((e) => e.numero_guia === 'AN819481').map((e) => [e.accion, e.usuario]),
    [['SALIDA', 'operador'], ['CAMBIO_NUMERO', 'SAD']]);
  assert.strictEqual(db.bitacora.length, 1);
  assert.deepStrictEqual([db.bitacora[0].tipo, db.bitacora[0].numero_guia, db.bitacora[0].numero_nuevo, db.bitacora[0].usuario],
    ['CANCELACION', 'AN819440', 'AN819481', 'SAD']);
  // Segunda vuelta: ya no hay nada que hacer
  assert.strictEqual((await guias.aplicarReemplazosSad()).aplicados.length, 0);
});

test('sigue la cadena A -> B -> C y deja la guia en C', async () => {
  reiniciar();
  guia('AN819313', 'EN_TRANSITO_A_CDMX');
  db.reemplazos.set('AN819313', 'AN819477');
  db.reemplazos.set('AN819477', 'AN819600');
  await guias.aplicarReemplazosSad();
  assert.deepStrictEqual([...db.guias.keys()], ['AN819600']);
});

test('no toca si la nueva es su complemento, ni cambios de serie', async () => {
  reiniciar();
  guia('AN2', 'EN_BODEGA_CDMX', { complemento: 'AN3' });
  guia('BN4', 'EN_BODEGA_MTY');
  db.reemplazos.set('AN2', 'AN3'); // la nueva es su propio complemento
  db.reemplazos.set('BN4', 'AN44'); // cambio de serie
  const r = await guias.aplicarReemplazosSad();
  assert.strictEqual(r.aplicados.length, 0);
  assert.deepStrictEqual([...db.guias.keys()].sort(), ['AN2', 'BN4']);
  assert.strictEqual(db.bitacora.length, 0);
});

test('escanear la etiqueta vieja cae en la guia nueva (no crea otra)', async () => {
  reiniciar();
  guia('AN819481', 'EN_TRANSITO_A_CDMX', { numero_anterior: 'AN819440' });
  db.reemplazos.set('AN819440', 'AN819481');
  const g = await guias.buscarGuia('AN819440');
  assert.strictEqual(g, undefined);
  // escanearGuia usa buscarGuiaOReemplazo por dentro; se prueba por la
  // salida del modo entrega, que solo necesita encontrar la guia
  await assert.rejects(guias.escanearGuia('AN819440', 'CDMX', 'domicilio', 'op'), /transito a CDMX/);
});

test('escanear la etiqueta nueva antes de la sincronizacion aplica el reemplazo', async () => {
  reiniciar();
  guia('AN819441', 'EN_TRANSITO_A_CDMX');
  db.reemplazos.set('AN819441', 'AN819484');
  await assert.rejects(guias.escanearGuia('AN819484', 'CDMX', 'domicilio', 'op'), /transito a CDMX/);
  assert.deepStrictEqual([...db.guias.keys()], ['AN819484']);
  assert.strictEqual(db.bitacora[0].numero_guia, 'AN819441');
});

test('el rastreo con el numero viejo encuentra la guia nueva sin modificar nada', async () => {
  reiniciar();
  guia('AN819441', 'EN_TRANSITO_A_CDMX');
  guia('AN819481', 'EN_BODEGA_CDMX', { numero_anterior: 'AN819440' });
  db.reemplazos.set('AN819440', 'AN819481');
  db.reemplazos.set('AN819441', 'AN819484');
  assert.strictEqual((await guias.buscarGuiaReemplazada('AN819440')).numero_guia, 'AN819481');
  // La nueva sin escanear no se da de alta desde el rastreo
  assert.strictEqual(await guias.buscarGuiaReemplazada('AN819484'), undefined);
  assert.ok(db.guias.has('AN819441'));
  assert.strictEqual(db.bitacora.length, 0);
});

test('corrige una guia que el SAD paso a un numero que despues se cancelo (AN819441)', async () => {
  reiniciar();
  // Lo que quedo en produccion: AN819441 se paso a AN819480 (cancelada en el SAD)
  guia('AN819480', 'EN_BODEGA_CDMX', { numero_anterior: 'AN819441' });
  db.bitacora.push({ tipo: 'CANCELACION', numero_guia: 'AN819441', numero_nuevo: 'AN819480', usuario: 'SAD' });
  // Con la fila vigente ganando, el reemplazo guardado ahora es AN819484
  db.reemplazos.set('AN819441', 'AN819484');
  const r = await guias.aplicarReemplazosSad();
  assert.deepStrictEqual(r.aplicados.map((x) => [x.anterior, x.nueva]), [['AN819480', 'AN819484']]);
  const g = db.guias.get('AN819484');
  assert.strictEqual(g.estatus, 'EN_BODEGA_CDMX');
  assert.strictEqual(g.numero_anterior, 'AN819441');
  assert.ok(!db.guias.has('AN819480'));
  assert.match(db.bitacora[1].motivo, /Correccion: AN819480 esta cancelada/);
  // Ya corregida, no se vuelve a tocar
  assert.strictEqual((await guias.aplicarReemplazosSad()).aplicados.length, 0);
});

test('una cadena ya aplicada (A paso directo a C) no se toma como correccion', async () => {
  reiniciar();
  guia('AN819313', 'EN_TRANSITO_A_CDMX');
  db.reemplazos.set('AN819313', 'AN819477');
  db.reemplazos.set('AN819477', 'AN819600');
  await guias.aplicarReemplazosSad();
  assert.strictEqual((await guias.aplicarReemplazosSad()).aplicados.length, 0);
  assert.deepStrictEqual([...db.guias.keys()], ['AN819600']);
});

test('la etiqueta vieja encuentra la guia por su numero anterior aunque no haya reemplazo guardado', async () => {
  reiniciar();
  guia('AN819480', 'EN_BODEGA_CDMX', { numero_anterior: 'AN819441' });
  assert.strictEqual((await guias.buscarGuiaReemplazada('AN819441')).numero_guia, 'AN819480');
});

test('si la guia nueva ya estaba registrada aparte, elimina la anterior (AN819480 / AN819484)', async () => {
  reiniciar();
  // Produccion despues de #30: AN819441 quedo como AN819480 y AN819484 ya
  // se habia escaneado como su propia guia
  guia('AN819480', 'EN_BODEGA_CDMX', { numero_anterior: 'AN819441' });
  db.eventos.push({ numero_guia: 'AN819480', accion: 'LLEGADA', usuario: 'operador' });
  guia('AN819484', 'EN_RUTA_ENTREGA_CDMX');
  db.bitacora.push({ tipo: 'CANCELACION', numero_guia: 'AN819441', numero_nuevo: 'AN819480', usuario: 'SAD' });
  db.reemplazos.set('AN819441', 'AN819484');
  const r = await guias.aplicarReemplazosSad();
  assert.deepStrictEqual(r.aplicados.map((x) => [x.anterior, x.nueva, x.eliminada]), [['AN819480', 'AN819484', true]]);
  assert.deepStrictEqual([...db.guias.keys()], ['AN819484']);
  assert.strictEqual(db.guias.get('AN819484').estatus, 'EN_RUTA_ENTREGA_CDMX');
  assert.ok(!db.eventos.some((e) => e.numero_guia === 'AN819480'));
  const b = db.bitacora[1];
  assert.deepStrictEqual([b.tipo, b.numero_guia, b.numero_nuevo, b.usuario, b.eventos], ['ELIMINACION', 'AN819480', 'AN819484', 'SAD', 2]);
  assert.match(b.motivo, /sustituye a AN819441 es AN819484/);
  assert.strictEqual((await guias.aplicarReemplazosSad()).aplicados.length, 0);
});

test('reemplazo directo con la nueva ya registrada: elimina la anterior', async () => {
  reiniciar();
  guia('AN819440', 'EN_BODEGA_CDMX');
  guia('AN819481', 'EN_TRANSITO_A_CDMX');
  db.reemplazos.set('AN819440', 'AN819481');
  const r = await guias.aplicarReemplazosSad();
  assert.strictEqual(r.aplicados[0].eliminada, true);
  assert.deepStrictEqual([...db.guias.keys()], ['AN819481']);
  assert.strictEqual(db.bitacora[0].tipo, 'ELIMINACION');
  // La etiqueta vieja ahora lleva a la guia que quedo
  assert.strictEqual((await guias.buscarGuiaReemplazada('AN819440')).numero_guia, 'AN819481');
});

test('una guia entregada tambien pasa al numero nuevo y sigue entregada (AN819435 -> AN819482)', async () => {
  reiniciar();
  guia('AN819435', 'ENTREGADO_CDMX');
  db.reemplazos.set('AN819435', 'AN819482');
  const r = await guias.aplicarReemplazosSad();
  assert.deepStrictEqual(r.aplicados.map((x) => [x.anterior, x.nueva, !!x.eliminada]), [['AN819435', 'AN819482', false]]);
  const g = db.guias.get('AN819482');
  assert.strictEqual(g.estatus, 'ENTREGADO_CDMX');
  assert.strictEqual(g.numero_anterior, 'AN819435');
  assert.ok(!db.guias.has('AN819435'));
  assert.deepStrictEqual([db.bitacora[0].tipo, db.bitacora[0].estatus], ['CANCELACION', 'ENTREGADO_CDMX']);
  assert.strictEqual((await guias.buscarGuiaReemplazada('AN819435')).numero_guia, 'AN819482');
});

test('no da de alta numeros con digitos de menos o de mas (AN81990)', async () => {
  reiniciar();
  for (const [n, plaza] of [['AN81990', 'MTY'], ['AN81999', 'MTY'], ['AN12345678', 'MTY'], ['BN102282', 'CDMX'], ['BN1A22829', 'CDMX']]) {
    await assert.rejects(guias.escanearGuia(n, plaza, 'bodega', 'op'), /Numero de guia invalido/);
  }
  assert.strictEqual(db.guias.size, 0);
});

test('una guia existente con numero corto se sigue pudiendo mover', async () => {
  reiniciar();
  guia('AN81990', 'EN_TRANSITO_A_CDMX');
  // El error ya no es de formato: la guia existe y el escaneo sigue su flujo
  await assert.rejects(guias.escanearGuia('AN81990', 'CDMX', 'domicilio', 'op'), (e) => !/Numero de guia invalido/.test(e.message));
});
