// Reemplazos de guias tomados del "Consecutivo de facturas" del SAD
// (Ventas > Reportes > Consecutivo de facturas, con "Facturas remplazadas: Si").
//
// Ese reporte dice, por cada factura que sustituyo a otra, cual era la
// anterior: el folio de la factura ES el numero de guia. Aqui se guardan esas
// parejas (anterior -> nueva) para que el reporte de estancadas diga solo
// "esta guia se reemplazo por BN...". Las canceladas directas (sin factura que
// las reemplace) no dan nada, a proposito.
//
// La tabla se llena pegando en el panel lo que se copia de esa pantalla del
// SAD (o de su Excel). Copiar una tabla del navegador da una linea por fila,
// con las celdas separadas por tabuladores, pero una celda con salto de linea
// (el cliente con "(OPERACION CANCELADA)" debajo) parte la fila en dos. Por eso
// cada fila empieza en la linea que trae la fecha y junta las siguientes.
//
// En cada fila los numeros de guia salen en orden: primero el Folio y luego
// el Remplazo. Su sentido depende de si la fila esta cancelada:
//  - Fila vigente:   Folio = guia nueva,    Remplazo = la que sustituyo.
//  - Fila cancelada: Folio = guia anterior, Remplazo = la que la sustituyo.
//  - Cancelada sin Remplazo: cancelada directa, se ignora.

const { pool } = require('./db');

const GUIA = /\b(?:AN|BN)\d{4,}\b/gi;
const INICIO_FILA = /^\s*\d{1,2}[-/]\d{1,2}[-/]\d{2,4}/;
const CANCELADA = /cancelad/i;
// Una cadena de reemplazos (A -> B -> C) se sigue hasta este tope; mas que eso
// solo puede ser un ciclo por datos mal pegados
const MAX_SALTOS = 10;

async function initReemplazos() {
  await pool.query(`
    -- Sin llave foranea contra guias: la guia anterior puede no existir aqui
    -- (nunca se escaneo) y la nueva casi nunca existe todavia al cargarla.
    CREATE TABLE IF NOT EXISTS reemplazos (
      anterior TEXT PRIMARY KEY,        -- guia que se reemplazo (cancelada)
      nueva TEXT NOT NULL,              -- guia que la sustituye
      fecha TEXT,                       -- fecha de la fila en el SAD, tal cual
      cargado_en TIMESTAMPTZ NOT NULL,
      cargado_por TEXT
    );
  `);
}

// Junta las lineas en filas: una fila empieza en la linea que trae fecha
function filasDe(texto) {
  const filas = [];
  for (const linea of String(texto || '').split(/\r?\n/)) {
    if (!linea.trim()) continue;
    if (INICIO_FILA.test(linea) || !filas.length) filas.push(linea);
    else filas[filas.length - 1] += ' ' + linea;
  }
  return filas;
}

// Lee lo pegado y regresa las parejas y lo que se ignoro
function leerConsecutivo(texto) {
  const pares = new Map(); // anterior -> { nueva, fecha }
  let canceladasDirectas = 0;
  let sinReemplazo = 0;
  for (const fila of filasDe(texto)) {
    const guias = (fila.match(GUIA) || []).map((g) => g.toUpperCase());
    if (!guias.length) continue;
    const cancelada = CANCELADA.test(fila);
    if (guias.length < 2 || guias[0] === guias[1]) {
      if (cancelada) canceladasDirectas++;
      else sinReemplazo++;
      continue;
    }
    const [folio, remplazo] = guias;
    const fecha = (INICIO_FILA.exec(fila) || [''])[0].trim() || null;
    const [anterior, nueva] = cancelada ? [folio, remplazo] : [remplazo, folio];
    pares.set(anterior, { nueva, fecha });
  }
  return {
    pares: [...pares].map(([anterior, p]) => ({ anterior, ...p })),
    canceladasDirectas,
    sinReemplazo,
  };
}

async function cargarConsecutivo(texto, usuario) {
  const leido = leerConsecutivo(texto);
  if (!leido.pares.length) {
    throw new Error(
      'No se encontro ningun reemplazo en lo que pegaste. Copia la tabla del Consecutivo de facturas ' +
        '(con "Facturas remplazadas: Si"), desde la fecha hasta el total.'
    );
  }
  const ahora = new Date();
  let nuevos = 0;
  let cambiados = 0;
  for (const p of leido.pares) {
    const { rows } = await pool.query(
      `INSERT INTO reemplazos (anterior, nueva, fecha, cargado_en, cargado_por)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (anterior) DO UPDATE
         SET nueva = EXCLUDED.nueva, fecha = EXCLUDED.fecha, cargado_en = EXCLUDED.cargado_en, cargado_por = EXCLUDED.cargado_por
         WHERE reemplazos.nueva IS DISTINCT FROM EXCLUDED.nueva
       RETURNING (xmax = 0) AS insertado`,
      [p.anterior, p.nueva, p.fecha, ahora, usuario]
    );
    if (rows[0]) rows[0].insertado ? nuevos++ : cambiados++;
  }
  return {
    leidos: leido.pares.length,
    nuevos,
    cambiados,
    yaEstaban: leido.pares.length - nuevos - cambiados,
    canceladasDirectas: leido.canceladasDirectas,
    pares: leido.pares,
    resumen: await resumenReemplazos(),
  };
}

async function resumenReemplazos() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS total, MAX(cargado_en) AS ultima_carga FROM reemplazos');
  return rows[0];
}

// Reemplazo final de cada guia pedida: si A se reemplazo por B y B por C, el
// de A es C. Regresa Map(guia -> numero final).
async function reemplazosDe(numeros) {
  const finales = new Map();
  // numero actual de la cadena -> guias originales que van por ahi
  let pendientes = new Map([...new Set(numeros)].map((n) => [n, [n]]));
  for (let salto = 0; salto < MAX_SALTOS && pendientes.size; salto++) {
    const { rows } = await pool.query('SELECT anterior, nueva FROM reemplazos WHERE anterior = ANY($1::text[])', [[...pendientes.keys()]]);
    const siguientes = new Map();
    for (const r of rows) {
      for (const original of pendientes.get(r.anterior)) {
        if (r.nueva === original) continue; // ciclo
        finales.set(original, r.nueva);
        siguientes.set(r.nueva, [...(siguientes.get(r.nueva) || []), original]);
      }
    }
    pendientes = siguientes;
  }
  return finales;
}

module.exports = { initReemplazos, leerConsecutivo, cargarConsecutivo, resumenReemplazos, reemplazosDe };
