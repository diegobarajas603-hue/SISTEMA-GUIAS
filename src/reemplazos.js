// Reemplazos de guias tomados del "Consecutivo de facturas" del SAD
// (Ventas > Reportes > Consecutivo de facturas, con "Facturas remplazadas: Si").
//
// Ese reporte dice, por cada factura que sustituyo a otra, cual era la
// anterior: el folio de la factura ES el numero de guia. Aqui se guardan esas
// parejas (anterior -> nueva) para que el reporte de estancadas diga solo
// "esta guia se reemplazo por BN...". Las canceladas directas (sin factura que
// las reemplace) no dan nada, a proposito.
//
// La tabla se llena sola: src/sad.js lee ese reporte en cada ciclo y guarda
// las parejas con cargado_por = 'SAD'. Como respaldo, tambien se puede pegar
// en el panel lo que se copia de esa pantalla del SAD (o de su Excel). Copiar una tabla del navegador da una linea por fila,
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

// Junta las filas ya separadas ({ folio, remplazo, cancelada, fecha }) en
// parejas anterior -> nueva. La usan lo pegado en el panel y la lectura
// automatica del SAD (src/sad.js), para que la regla viva en un solo lugar.
//
// Una guia puede salir con dos reemplazos distintos: A se sustituyo por B, B
// se cancelo y A se volvio a sustituir por C. El SAD deja la fila cancelada
// de A apuntando a B (ya cancelada) y la fila vigente de C diciendo que
// sustituye a A. Manda la fila vigente; entre filas del mismo tipo, la de
// fecha mas reciente.
function fechaOrdenable(f) {
  const m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/.exec(String(f || '').trim());
  return m ? `${m[3].padStart(4, '20')}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
}

function ganaSobre(nuevo, actual) {
  if (nuevo.vigente !== actual.vigente) return nuevo.vigente;
  return fechaOrdenable(nuevo.fecha) > fechaOrdenable(actual.fecha);
}

function paresDeFilas(filas) {
  const pares = new Map(); // anterior -> { nueva, fecha, vigente }
  let canceladasDirectas = 0;
  let sinReemplazo = 0;
  for (const f of filas) {
    const folio = String(f.folio || '').toUpperCase();
    const remplazo = String(f.remplazo || '').toUpperCase();
    if (!folio && !remplazo) continue;
    if (!folio || !remplazo || folio === remplazo) {
      if (f.cancelada) canceladasDirectas++;
      else sinReemplazo++;
      continue;
    }
    const [anterior, nueva] = f.cancelada ? [folio, remplazo] : [remplazo, folio];
    const candidato = { nueva, fecha: f.fecha || null, vigente: !f.cancelada };
    const actual = pares.get(anterior);
    if (!actual || ganaSobre(candidato, actual)) pares.set(anterior, candidato);
  }
  return {
    pares: [...pares].map(([anterior, { nueva, fecha }]) => ({ anterior, nueva, fecha })),
    canceladasDirectas,
    sinReemplazo,
  };
}

// Lee lo pegado y regresa las parejas y lo que se ignoro
function leerConsecutivo(texto) {
  const filas = [];
  for (const fila of filasDe(texto)) {
    const guias = (fila.match(GUIA) || []).map((g) => g.toUpperCase());
    if (!guias.length) continue;
    filas.push({
      folio: guias[0],
      remplazo: guias[1] || null,
      cancelada: CANCELADA.test(fila),
      fecha: (INICIO_FILA.exec(fila) || [''])[0].trim() || null,
    });
  }
  return paresDeFilas(filas);
}

// Guarda las parejas; una que ya estaba igual no se toca
async function guardarReemplazos(pares, usuario) {
  const ahora = new Date();
  let nuevos = 0;
  let cambiados = 0;
  for (const p of pares) {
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
  return { nuevos, cambiados };
}

async function cargarConsecutivo(texto, usuario) {
  const leido = leerConsecutivo(texto);
  if (!leido.pares.length) {
    throw new Error(
      'No se encontro ningun reemplazo en lo que pegaste. Copia la tabla del Consecutivo de facturas ' +
        '(con "Facturas remplazadas: Si"), desde la fecha hasta el total.'
    );
  }
  const { nuevos, cambiados } = await guardarReemplazos(leido.pares, usuario);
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

// Para el detalle de una guia: por cual se reemplazo (la final de la cadena)
// y a cuales reemplaza ella. Sirve tambien cuando la guia nunca se escaneo
// aqui (la nueva casi nunca existe todavia en guias).
async function relacionDe(numero) {
  const n = String(numero || '').trim().toUpperCase();
  if (!n) return { reemplazadaPor: null, reemplazaA: [] };
  const [finales, { rows }] = await Promise.all([
    reemplazosDe([n]),
    pool.query('SELECT anterior FROM reemplazos WHERE nueva = $1 ORDER BY anterior', [n]),
  ]);
  return { reemplazadaPor: finales.get(n) || null, reemplazaA: rows.map((r) => r.anterior) };
}

module.exports = {
  initReemplazos,
  relacionDe,
  paresDeFilas,
  leerConsecutivo,
  guardarReemplazos,
  cargarConsecutivo,
  resumenReemplazos,
  reemplazosDe,
};
