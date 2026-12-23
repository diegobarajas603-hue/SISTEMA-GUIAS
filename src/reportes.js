const path = require('path');
const fs = require('fs');
const PDFDocument = require('pdfkit');
const { pool } = require('./db');
const { reemplazosDe } = require('./reemplazos');
const { PLAZAS, NOMBRES_PLAZA, otraPlaza, plazaDeEstatus } = require('./estatus');

// ---------------------------------------------------------------------------
//  Reporte de salidas del dia
//
//  Contesta la pregunta del corte: "a que guias les dimos salida hoy (o ayer),
//  a que hora y quien las escaneo". Se compara contra el manifiesto en papel
//  para encontrar las que faltaron por escanear.
//
//  La fuente es la tabla de EVENTOS, no el estatus actual de la guia: una
//  guia que salio ayer puede estar hoy ya en bodega o entregada, y aun asi
//  debe aparecer en el reporte de ayer. Los escaneos revertidos por un
//  administrador quedan fuera: una salida deshecha no fue una salida.
// ---------------------------------------------------------------------------

// El dia se corta en horario de Mexico, igual que en el resto del sistema:
// la base guarda UTC y sin esta conversion lo escaneado despues de las 18:00
// apareceria como del dia siguiente.
const ZONA = 'America/Mexico_City';

const FORMATO_FECHA = /^\d{4}-\d{2}-\d{2}$/;

// La fecha de "hoy" en horario de Mexico como AAAA-MM-DD (en-CA da ese formato)
function hoyEnMexico() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function normalizarFecha(fecha) {
  const f = String(fecha || '').trim();
  if (!f) return hoyEnMexico();
  if (!FORMATO_FECHA.test(f)) throw new Error('La fecha no es valida: usa el formato AAAA-MM-DD');
  return f;
}

function normalizarPlaza(plaza) {
  const p = String(plaza || '').trim().toUpperCase();
  if (!p) return null; // sin plaza = las dos
  if (!PLAZAS.includes(p)) throw new Error('Plaza invalida: usa MTY, CDMX o vacia para ambas');
  return p;
}

// Salidas registradas en un dia, opcionalmente de una sola plaza. Cada fila es
// un evento SALIDA vigente (no revertido) con la hora exacta del escaneo y el
// nombre del operador; si la cuenta ya se borro queda al menos su login.
async function salidasDelDia({ fecha, plaza } = {}) {
  const f = normalizarFecha(fecha);
  const p = normalizarPlaza(plaza);

  const params = [f];
  let filtroPlaza = '';
  if (p) {
    params.push(p);
    filtroPlaza = `AND e.plaza = $${params.length}`;
  }

  const { rows } = await pool.query(
    `SELECT e.numero_guia, e.plaza, e.creado_en,
            COALESCE(u.nombre, e.usuario) AS operador,
            g.complemento, g.estatus AS estatus_actual,
            f.cliente, f.destinatario, f.tipo_entrega AS entrega_sad, f.telefono, f.embarque, f.unidad, f.remolque, f.remolque2, f.chofer
       FROM eventos e
       LEFT JOIN usuarios u ON u.usuario = e.usuario
       LEFT JOIN guias g ON g.numero_guia = e.numero_guia
       LEFT JOIN facturas_sad f ON f.numero_guia = e.numero_guia
      WHERE e.accion = 'SALIDA' AND NOT e.revertido
        AND (e.creado_en AT TIME ZONE '${ZONA}')::date = $1::date
        ${filtroPlaza}
      ORDER BY e.creado_en ASC, e.id ASC`,
    params
  );

  const porPlaza = { MTY: 0, CDMX: 0 };
  for (const r of rows) porPlaza[r.plaza] = (porPlaza[r.plaza] || 0) + 1;

  return { fecha: f, plaza: p, total: rows.length, porPlaza, salidas: rows };
}

// Un rango de fechas largo no tiene sentido en un reporte de corte y solo
// carga la base; un año alcanza para cualquier cierre.
const MAX_DIAS_RANGO = 366;

function normalizarRango(desde, hasta) {
  const d = normalizarFecha(desde);
  const h = hasta ? normalizarFecha(hasta) : d;
  if (d > h) throw new Error('La fecha inicial es posterior a la final');
  const dias = (Date.parse(`${h}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86400000;
  if (dias >= MAX_DIAS_RANGO) throw new Error('El rango no puede pasar de un año');
  return { desde: d, hasta: h };
}

function contarPorPlaza(filas) {
  const porPlaza = { MTY: 0, CDMX: 0 };
  for (const r of filas) porPlaza[r.plaza] = (porPlaza[r.plaza] || 0) + 1;
  return porPlaza;
}

// El escaneo de entrega deja dicho como se entrego: en ocurre (el cliente
// recoge en bodega) o a domicilio. Las entregas fijadas a mano sin tipo
// quedan sin dato.
function tipoDeEntrega(descripcion) {
  const d = String(descripcion || '').toLowerCase();
  if (d.includes('ocurre')) return 'Ocurre';
  if (d.includes('domicilio')) return 'Domicilio';
  return '';
}

// Entregas registradas en un rango de dias, opcionalmente de una sola plaza.
// Igual que las salidas, sale de EVENTOS: una guia entregada que despues
// volvio a viajar sigue contando como entregada el dia que se entrego.
async function entregasEnRango({ desde, hasta, plaza } = {}) {
  const rango = normalizarRango(desde, hasta);
  const p = normalizarPlaza(plaza);

  const params = [rango.desde, rango.hasta];
  let filtroPlaza = '';
  if (p) {
    params.push(p);
    filtroPlaza = `AND e.plaza = $${params.length}`;
  }

  const { rows } = await pool.query(
    `SELECT e.numero_guia, e.plaza, e.creado_en, e.descripcion,
            COALESCE(u.nombre, e.usuario) AS operador,
            g.complemento,
            f.cliente, f.destinatario, f.tipo_entrega AS entrega_sad, f.telefono, f.embarque, f.unidad, f.remolque, f.remolque2, f.chofer
       FROM eventos e
       LEFT JOIN usuarios u ON u.usuario = e.usuario
       LEFT JOIN guias g ON g.numero_guia = e.numero_guia
       LEFT JOIN facturas_sad f ON f.numero_guia = e.numero_guia
      WHERE e.accion = 'ENTREGA' AND NOT e.revertido
        AND (e.creado_en AT TIME ZONE '${ZONA}')::date BETWEEN $1::date AND $2::date
        ${filtroPlaza}
      ORDER BY e.creado_en ASC, e.id ASC`,
    params
  );

  const entregas = rows.map(({ descripcion, ...r }) => ({ ...r, tipo: tipoDeEntrega(descripcion) }));
  return { ...rango, plaza: p, total: entregas.length, porPlaza: contarPorPlaza(entregas), entregas };
}

// Dias completos entre la llegada y ahora: 0 es "llego hoy"
function diasDesde(fecha, ahora = Date.now()) {
  return Math.max(0, Math.floor((ahora - new Date(fecha).getTime()) / 86400000));
}

// Lo que hay ahorita en bodega, de una plaza o de las dos. Las que llevan mas
// tiempo van primero: son las que hay que mover. estatus_desde es la hora en
// que la guia entro a la bodega (llegada o regreso de reparto); las guias
// anteriores a esa columna caen en su ultimo movimiento.
async function guiasEnBodega({ plaza } = {}) {
  const p = normalizarPlaza(plaza);
  const estatus = p ? [`EN_BODEGA_${p}`] : PLAZAS.map((x) => `EN_BODEGA_${x}`);

  const { rows } = await pool.query(
    `SELECT g.numero_guia, g.complemento, g.estatus,
            COALESCE(g.estatus_desde, g.actualizado_en) AS llegada,
            f.cliente, f.destinatario, f.tipo_entrega AS entrega_sad, f.telefono, f.embarque, f.unidad, f.remolque, f.remolque2, f.chofer
       FROM guias g
       LEFT JOIN facturas_sad f ON f.numero_guia = g.numero_guia
      WHERE g.estatus = ANY($1::text[])
      ORDER BY COALESCE(g.estatus_desde, g.actualizado_en) ASC, g.numero_guia ASC`,
    [estatus]
  );

  const ahora = Date.now();
  const guias = rows.map(({ estatus: e, ...r }) => ({
    ...r,
    plaza: e.endsWith('_MTY') ? 'MTY' : 'CDMX',
    dias: diasDesde(r.llegada, ahora),
  }));
  // Cuantas espera el cliente en mostrador (ocurre) y cuantas hay que mandar
  // a ruta (domicilio), segun el SAD
  const porEntrega = { ocurre: 0, domicilio: 0, sinDato: 0 };
  for (const g of guias) porEntrega[g.entrega_sad === 'ocurre' || g.entrega_sad === 'domicilio' ? g.entrega_sad : 'sinDato']++;
  return { corte: new Date(ahora).toISOString(), plaza: p, total: guias.length, porPlaza: contarPorPlaza(guias), porEntrega, guias };
}

// ---------------------------------------------------------------------------
//  Guias por caja y dia
//
//  "Que guias iban en la caja C-266 el martes". La caja (remolque) y la unidad
//  salen del SAD, de la Carta Porte de cada factura, asi que la fuente es
//  facturas_sad y el dia es la fecha del embarque en el SAD. Trae tambien las
//  guias facturadas que nadie escaneo todavia: justo las que interesa
//  encontrar. Las facturas canceladas quedan fuera.
//
//  Sin caja trae todas las del dia, agrupadas por caja.
// ---------------------------------------------------------------------------

// "266", "c266" y "C-266" son la misma caja
function normalizarCaja(caja) {
  const t = String(caja || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!t) return null;
  return /^\d+$/.test(t) ? 'C' + t : t;
}

async function guiasPorCaja({ fecha, plaza, caja } = {}) {
  const f = normalizarFecha(fecha);
  const p = normalizarPlaza(plaza);
  const buscada = normalizarCaja(caja);

  const params = [f];
  let filtroPlaza = '';
  if (p) {
    params.push(p);
    filtroPlaza = `AND f.plaza_origen = $${params.length}`;
  }

  const { rows } = await pool.query(
    `SELECT f.numero_guia, f.plaza_origen AS plaza, f.fecha_embarque::text AS fecha_embarque,
            f.cliente, f.destinatario, f.tipo_entrega AS entrega_sad, f.telefono, f.embarque,
            f.unidad, f.remolque, f.remolque2, f.chofer,
            g.complemento, g.estatus AS estatus_actual,
            (SELECT MIN(e.creado_en) FROM eventos e
              WHERE e.numero_guia = f.numero_guia AND e.accion = 'SALIDA' AND NOT e.revertido) AS salida_en
       FROM facturas_sad f
       LEFT JOIN guias g ON g.numero_guia = f.numero_guia
      WHERE f.fecha_embarque = $1::date AND NOT f.cancelada
        ${filtroPlaza}
      ORDER BY f.embarque NULLS LAST, f.numero_guia`,
    params
  );

  // Cada guia con su(s) caja(s): una full lleva dos remolques
  const todas = rows.map((r) => {
    const codigos = [codigoCaja(r.remolque), codigoCaja(r.remolque2)].filter(Boolean);
    return { ...r, codigos, caja: codigos.length ? codigos.join(' + ') : 'Sin caja' };
  });

  // Las cajas del dia (antes de filtrar), para elegir una en el panel
  const cuenta = new Map();
  for (const g of todas) cuenta.set(g.caja, (cuenta.get(g.caja) || 0) + 1);
  const orden = (a, b) => (a === 'Sin caja') - (b === 'Sin caja') || a.localeCompare(b, 'es', { numeric: true });
  const cajas = [...cuenta].sort((a, b) => orden(a[0], b[0])).map(([c, total]) => ({ caja: c, total }));

  const guias = buscada ? todas.filter((g) => g.codigos.some((c) => normalizarCaja(c) === buscada)) : todas;

  // Un grupo por viaje: la misma caja puede ir y volver el mismo dia con otra
  // unidad y otro chofer, y cada viaje es una hoja distinta al revisarla
  const grupos = new Map();
  for (const g of guias) {
    const clave = [g.caja, g.plaza, g.unidad || '', g.chofer || ''].join('|');
    if (!grupos.has(clave)) {
      grupos.set(clave, { caja: g.caja, plaza: g.plaza, unidad: g.unidad, chofer: g.chofer, guias: [] });
    }
    grupos.get(clave).guias.push(g);
  }

  let nombreCajaBuscada = null;
  if (buscada) {
    const conCodigo = guias.find((g) => g.codigos.some((c) => normalizarCaja(c) === buscada));
    nombreCajaBuscada = conCodigo
      ? conCodigo.codigos.find((c) => normalizarCaja(c) === buscada)
      : String(caja).trim().toUpperCase();
  }

  return {
    fecha: f,
    plaza: p,
    caja: nombreCajaBuscada,
    total: guias.length,
    porPlaza: contarPorPlaza(guias),
    cajas,
    grupos: [...grupos.values()].sort((a, b) => orden(a.caja, b.caja)),
    guias: guias.map(({ codigos, ...g }) => g),
  };
}

// ---------------------------------------------------------------------------
//  Guias estancadas
//
//  Las mismas que cuenta el aviso ambar de la barra del panel: las que no
//  estan entregadas y llevan DIAS o mas sin cambiar de estatus. El reporte es
//  para revisarlas en papel una por una (se cancelo, se le hizo complemento,
//  se quedo en otra bodega...), asi que trae TODAS, sin el tope de 200 del
//  aviso, y deja una columna en blanco para anotar a mano.
//
//  La condicion se escribe igual que en listarEstancadas() de guias.js y que
//  el indice parcial idx_guias_estancadas de db.js: si cambia alla, cambia
//  aqui, o el PDF y el aviso dirian numeros distintos.
// ---------------------------------------------------------------------------

const DIAS_ESTANCADA = 2;

async function guiasEstancadas({ plaza, dias } = {}) {
  const p = normalizarPlaza(plaza);
  const d = Math.min(Math.max(Number(dias) || DIAS_ESTANCADA, 1), 90);
  const ahora = Date.now();
  const limite = new Date(ahora - d * 24 * 3600 * 1000);

  const { rows } = await pool.query(
    `SELECT g.numero_guia, g.complemento, g.numero_anterior, g.estatus, g.estatus_desde,
            f.cliente, f.destinatario, f.tipo_entrega AS entrega_sad, f.telefono, f.embarque, f.unidad, f.remolque, f.remolque2, f.chofer
       FROM guias g
       LEFT JOIN facturas_sad f ON f.numero_guia = g.numero_guia
      WHERE g.estatus NOT IN ('ENTREGADO_MTY', 'ENTREGADO_CDMX') AND g.estatus_desde <= $1
      ORDER BY g.estatus_desde ASC, g.numero_guia ASC`,
    [limite]
  );

  // La plaza de una estancada es la que tiene que moverla: donde esta (en
  // bodega o en reparto) o hacia donde iba (en transito).
  const guias = rows
    .map((r) => ({ ...r, plaza: plazaDeEstatus(r.estatus), dias: diasDesde(r.estatus_desde, ahora) }))
    .filter((g) => !p || g.plaza === p);

  // Con que guia se reemplazo cada una, segun el Consecutivo de facturas que
  // se cargo en el panel, y como va esa guia nueva aqui (si ya se escaneo)
  // Por numero principal y por complemento: la factura reemplazada puede ser
  // cualquiera de los dos
  const reemplazo = await reemplazosDe(guias.flatMap((g) => [g.numero_guia, g.complemento].filter(Boolean)));
  const nuevas = [...new Set(reemplazo.values())];
  const estatusNueva = new Map();
  if (nuevas.length) {
    const { rows: rn } = await pool.query(
      'SELECT numero_guia, complemento, estatus FROM guias WHERE numero_guia = ANY($1::text[]) OR complemento = ANY($1::text[])',
      [nuevas]
    );
    for (const r of rn) {
      estatusNueva.set(r.numero_guia, r.estatus);
      if (r.complemento) estatusNueva.set(r.complemento, r.estatus);
    }
  }
  for (const g of guias) {
    g.reemplazo = reemplazo.get(g.numero_guia) || (g.complemento && reemplazo.get(g.complemento)) || null;
    g.reemplazo_estatus = g.reemplazo ? estatusNueva.get(g.reemplazo) || null : null;
  }
  const reemplazadas = guias.filter((g) => g.reemplazo).length;

  return { corte: new Date(ahora).toISOString(), dias: d, plaza: p, total: guias.length, reemplazadas, porPlaza: contarPorPlaza(guias), guias };
}

// ---------------------------------------------------------------------------
//  El PDF
//
//  Se dibuja con pdfkit, igual que las cotizaciones del CRM: el contenedor de
//  produccion no lleva navegador y convertir HTML costaria un Chrome headless
//  entero para el mismo resultado. Colores y margenes tomados del formato
//  oficial de la empresa (azul marino 0F3A5D en encabezados).
// ---------------------------------------------------------------------------

const LOGO = path.resolve(__dirname, 'activos', 'logo-tauro.png');

const AZUL = '#0F3A5D'; // encabezados
const TINTA = '#1C1C1E';
const GRIS = '#6B6F76';
const BORDE = '#D8DEE5';
const FONDO_FILA = '#F5F8FA'; // filas alternas
const FONDO_BANDA = '#E9EEF3'; // banda del resumen

// Carta: 612 x 792 pt, con los margenes del formato oficial
const MARGEN = 46.8;
const ANCHO = 612 - MARGEN * 2; // 518.4
const PIE = 40; // reservado al pie de cada pagina

// Columnas de cada reporte. La primera siempre es el consecutivo; el ancho
// de la ultima es lo que sobra de la hoja.
const COL_NUM = { titulo: '#', ancho: 30, alinear: 'right' };
// La columna CLIENTE lleva debajo, en chico, el destinatario; ENTREGA lleva
// debajo el telefono. Todo sale del SAD; sin datos del SAD queda "sin dato".
const COL_SALIDAS = [
  COL_NUM,
  { titulo: 'GUIA', ancho: 88 },
  { titulo: 'CLIENTE / DESTINATARIO', ancho: 140 },
  { titulo: 'ENTREGA', ancho: 70 },
  { titulo: 'UNIDAD / CAJA', ancho: 78 },
  { titulo: 'HORA', ancho: 40 },
  { titulo: 'ESCANEÓ', ancho: ANCHO - 30 - 88 - 140 - 70 - 78 - 40 },
];
const COL_ENTREGADAS = [
  COL_NUM,
  { titulo: 'GUIA', ancho: 92 },
  { titulo: 'CLIENTE / DESTINATARIO', ancho: 170 },
  { titulo: 'FECHA Y HORA', ancho: 92 },
  { titulo: 'TIPO', ancho: 62 },
  { titulo: 'ENTREGÓ', ancho: ANCHO - 30 - 92 - 170 - 92 - 62 },
];
const COL_BODEGA = [
  COL_NUM,
  { titulo: 'GUIA', ancho: 92 },
  { titulo: 'CLIENTE / DESTINATARIO', ancho: 180 },
  { titulo: 'ENTREGA', ancho: 80 },
  { titulo: 'LLEGÓ', ancho: 80 },
  { titulo: 'DÍAS', ancho: ANCHO - 30 - 92 - 180 - 80 - 80 },
];
// Estancadas: la ultima columna va en blanco para anotar a mano que paso
// con cada guia, y por eso las filas son mas altas: hay que poder escribir.
// Unidad y caja con el chofer debajo
const COL_ESTANCADAS = [
  COL_NUM,
  { titulo: 'GUIA', ancho: 68 },
  { titulo: 'CLIENTE / DESTINO', ancho: 104 },
  { titulo: 'ESTATUS', ancho: 70 },
  { titulo: 'SIN MOVER', ancho: 57 },
  { titulo: 'DÍAS', ancho: 34 },
  { titulo: 'UNIDAD / CHOFER', ancho: 88 },
  { titulo: 'REEMPLAZO', ancho: ANCHO - 30 - 68 - 104 - 70 - 57 - 34 - 88 },
];
// Por caja: una seccion por caja; SALIDA es cuando se escaneo la salida (o
// "sin escanear"), que es lo que se busca al revisar una caja
const COL_CAJA = [
  COL_NUM,
  { titulo: 'GUIA', ancho: 88 },
  { titulo: 'CLIENTE / DESTINATARIO', ancho: 160 },
  { titulo: 'ENTREGA', ancho: 72 },
  { titulo: 'SALIDA', ancho: 70 },
  { titulo: 'ESTATUS', ancho: ANCHO - 30 - 88 - 160 - 72 - 70 },
];
const ALTO_FILA = 19;
const ALTO_FILA_ANOTAR = 28;
// Filas de dos renglones (cliente arriba, destinatario abajo)
const ALTO_FILA_DOBLE = 26;

// Una guia que lleva este tiempo en bodega ya cuenta como estancada en el
// resto del sistema; en el PDF se marca para que salte a la vista.
const DIAS_ATENCION = 2;
const AMBAR = '#B4532A';

// Las fuentes estandar del PDF solo saben WinAnsi: lo que se sale de ahi
// (emojis, alfabetos ajenos) pdfkit lo pinta como garabato. Se sustituye lo
// sustituible y lo demas se omite; un hueco se lee mejor que un jeroglifico.
function imprimible(texto) {
  let salida = '';
  for (const ch of String(texto ?? '')) {
    if (ch === '→') { salida += ' a '; continue; }
    const n = ch.charCodeAt(0);
    if (ch === '\n' || (n >= 0x20 && n <= 0x7e) || (n >= 0xa0 && n <= 0xff)) salida += ch;
  }
  return salida;
}

const fmtHora = new Intl.DateTimeFormat('es-MX', {
  timeZone: ZONA,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const fmtFechaHora = new Intl.DateTimeFormat('es-MX', {
  timeZone: ZONA,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

// Fecha y hora por separado y en formato fijo, para el Excel
const fmtFechaCsv = new Intl.DateTimeFormat('en-CA', { timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtHoraCsv = new Intl.DateTimeFormat('en-GB', { timeZone: ZONA, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function fechaLarga(f, conDia = true) {
  // La fecha AAAA-MM-DD se ancla a mediodia UTC para que el dia no se corra
  // al formatearla en horario de Mexico
  const texto = new Intl.DateTimeFormat('es-MX', {
    timeZone: ZONA,
    ...(conDia ? { weekday: 'long' } : {}),
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(`${f}T12:00:00Z`));
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}

function textoRango({ desde, hasta }) {
  if (desde === hasta) return fechaLarga(desde);
  return `Del ${fechaLarga(desde, false).toLowerCase()} al ${fechaLarga(hasta, false).toLowerCase()}`;
}

function textoDias(n) {
  if (n === 0) return 'Hoy';
  return `${n} día${n === 1 ? '' : 's'}`;
}

function sufijoPlaza(plaza) {
  return plaza ? '-' + plaza.toLowerCase() : '';
}

function nombreSalidas({ fecha, plaza }, ext) {
  return `salidas-${fecha}${sufijoPlaza(plaza)}.${ext}`;
}

function nombreEntregadas({ desde, hasta, plaza }, ext) {
  const rango = desde === hasta ? desde : `${desde}_a_${hasta}`;
  return `entregadas-${rango}${sufijoPlaza(plaza)}.${ext}`;
}

function nombreBodega({ corte, plaza }, ext) {
  return `en-bodega-${fmtFechaCsv.format(new Date(corte))}${sufijoPlaza(plaza)}.${ext}`;
}

function nombreEstancadas({ corte, plaza }, ext) {
  return `estancadas-${fmtFechaCsv.format(new Date(corte))}${sufijoPlaza(plaza)}.${ext}`;
}

// Mismo texto que las etiquetas del panel, con acentos (WinAnsi los tiene)
function textoEstatus(estatus) {
  const p = plazaDeEstatus(estatus);
  if (estatus.startsWith('EN_TRANSITO_A_')) return `En tránsito a ${p}`;
  if (estatus.startsWith('EN_BODEGA_')) return `En bodega ${p}`;
  if (estatus.startsWith('EN_RUTA_ENTREGA_')) return `En reparto ${p}`;
  return estatus;
}

const fmtFechaCorta = new Intl.DateTimeFormat('es-MX', {
  timeZone: ZONA, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

const ENTREGA_TXT = { ocurre: 'Ocurre', domicilio: 'Domicilio' };

// Cliente con el destinatario debajo (si es distinto del cliente)
function celdaCliente(f) {
  if (!f.cliente && !f.destinatario) return { texto: 'sin dato del SAD', gris: true, chica: true };
  const cliente = f.cliente || f.destinatario;
  const nombreCliente = cliente.replace(/^\d+\s*-\s*/, '');
  const sub = f.destinatario && f.destinatario !== nombreCliente ? `Para: ${f.destinatario}` : null;
  return { texto: cliente, chica: true, sub };
}

// Solo el codigo de la caja: "C-266 - 53 PIES - 25 TONELADAS" -> "C-266"
function codigoCaja(remolque) {
  return remolque ? remolque.split(' - ')[0].trim() : null;
}

// Unidad arriba y caja(s) debajo
function celdaUnidad(f) {
  if (!f.unidad && !f.remolque) return { texto: 'sin dato', gris: true, chica: true };
  const cajas = [codigoCaja(f.remolque), codigoCaja(f.remolque2)].filter(Boolean).join(' + ');
  return { texto: f.unidad || '-', negrita: true, sub: cajas ? `Caja ${cajas}` : null };
}

// Estancadas: "TR-181 · C-269" arriba y el chofer debajo
function celdaUnidadChofer(f) {
  if (!f.unidad && !f.remolque && !f.chofer) return { texto: 'sin dato', gris: true, chica: true };
  const cajas = [codigoCaja(f.remolque), codigoCaja(f.remolque2)].filter(Boolean).join('+');
  // Nombre y primer apellido: el nombre completo no cabe en la columna
  const chofer = f.chofer ? f.chofer.split(/\s+/).slice(0, 2).join(' ') : null;
  return { texto: [f.unidad, cajas].filter(Boolean).join(' · ') || '-', negrita: true, sub: chofer };
}

// Ocurre / Domicilio con el telefono debajo
function celdaEntrega(f) {
  const tipo = ENTREGA_TXT[f.entrega_sad];
  return tipo
    ? { texto: tipo, negrita: f.entrega_sad === 'ocurre', sub: f.telefono ? `Tel. ${f.telefono}` : null }
    : { texto: 'sin dato', gris: true, chica: true };
}

function nombreCaja({ fecha, plaza, caja }, ext) {
  const c = caja ? normalizarCaja(caja).toLowerCase() : 'todas';
  return `caja-${c}-${fecha}${sufijoPlaza(plaza)}.${ext}`;
}

function guiaConComplemento(f) {
  return f.complemento ? `${f.numero_guia}  (comp. ${f.complemento})` : f.numero_guia;
}

// ---------------------------------------------------------------------------
//  Los tres reportes en PDF comparten formato: encabezado con logo, banda de
//  totales y una tabla por plaza. Cada uno solo dice sus textos, sus columnas
//  y que va en cada celda.
// ---------------------------------------------------------------------------

function totalesPorPlaza(porPlaza, conPrefijo) {
  return conPrefijo
    ? `Monterrey (AN): ${porPlaza.MTY || 0}      Ciudad de Mexico (BN): ${porPlaza.CDMX || 0}`
    : `Monterrey: ${porPlaza.MTY || 0}      Ciudad de Mexico: ${porPlaza.CDMX || 0}`;
}

// Escribe el PDF del reporte de salidas directamente en el stream de la
// respuesta. Devuelve una promesa que se resuelve cuando el documento termina.
function generarPdfSalidas(datos, generadoPor, stream) {
  const { fecha, plaza, total, porPlaza, salidas } = datos;
  return generarPdf(stream, generadoPor, {
    titulo: 'REPORTE DE SALIDAS',
    subtitulo: 'Guias con salida registrada por escaneo · Fletes Tauro',
    fecha: fechaLarga(fecha),
    alcance: plaza ? `Solo salidas de ${NOMBRES_PLAZA[plaza]}` : 'Salidas de Monterrey y Ciudad de Mexico',
    total: `Total de salidas: ${total}`,
    desglose: plaza ? null : totalesPorPlaza(porPlaza, true),
    vacio: `No se registro ninguna salida${plaza ? ` de ${NOMBRES_PLAZA[plaza]}` : ''} ese dia.`,
    columnas: COL_SALIDAS,
    secciones: secciones(plaza, salidas, (p) =>
      `SALIDAS DE ${NOMBRES_PLAZA[p].toUpperCase()} → ${NOMBRES_PLAZA[otraPlaza(p)].toUpperCase()}`),
    // El numero va en negrita: es la columna que se coteja contra el
    // manifiesto y debe distinguirse de un vistazo.
    altoFila: ALTO_FILA_DOBLE,
    celdas: (f) => [
      { texto: guiaConComplemento(f), negrita: true },
      celdaCliente(f),
      celdaEntrega(f),
      celdaUnidad(f),
      { texto: fmtHora.format(new Date(f.creado_en)).slice(0, 5) },
      operadorCelda(f.operador),
    ],
  });
}

function generarPdfCaja(datos, generadoPor, stream) {
  const { fecha, plaza, caja, total, porPlaza, grupos } = datos;
  const deDonde = plaza ? ` de ${NOMBRES_PLAZA[plaza]}` : '';
  const nCajas = new Set(grupos.map((g) => g.caja).filter((c) => c !== 'Sin caja')).size;
  return generarPdf(stream, generadoPor, {
    titulo: caja ? `GUIAS DE LA CAJA ${caja}` : 'GUIAS POR CAJA',
    subtitulo: 'Segun la Carta Porte del SAD · Fletes Tauro',
    fecha: fechaLarga(fecha),
    alcance: (caja ? `Caja ${caja}` : `${nCajas} caja${nCajas === 1 ? '' : 's'}`) +
      (plaza ? ` · solo embarques${deDonde}` : ' · Monterrey y Ciudad de Mexico'),
    total: `Total de guias: ${total}`,
    desglose: plaza ? null : totalesPorPlaza(porPlaza, true),
    vacio: caja
      ? `La caja ${caja} no lleva ninguna guia${deDonde} con embarque de ese dia.`
      : `No hay guias${deDonde} con embarque de ese dia.`,
    columnas: COL_CAJA,
    altoFila: ALTO_FILA_DOBLE,
    secciones: grupos.map((g) => ({
      titulo: [g.caja === 'Sin caja' ? 'SIN CAJA EN EL SAD' : `CAJA ${g.caja}`, g.unidad,
        g.chofer && g.chofer.split(/\s+/).slice(0, 3).join(' '), `SALE DE ${g.plaza}`].filter(Boolean).join('  ·  '),
      filas: g.guias,
    })),
    celdas: (f) => [
      { texto: guiaConComplemento(f), negrita: true },
      celdaCliente(f),
      celdaEntrega(f),
      f.salida_en
        ? { texto: fmtFechaCorta.format(new Date(f.salida_en)), chica: true }
        : { texto: 'sin escanear', chica: true, color: AMBAR },
      f.estatus_actual
        ? { texto: textoEstatus(f.estatus_actual), chica: true }
        : { texto: 'no esta en el sistema', chica: true, gris: true },
    ],
  });
}

function generarPdfEntregadas(datos, generadoPor, stream) {
  const { plaza, total, porPlaza, entregas } = datos;
  const unDia = datos.desde === datos.hasta;
  return generarPdf(stream, generadoPor, {
    titulo: 'REPORTE DE ENTREGADAS',
    subtitulo: 'Guias entregadas al cliente · Fletes Tauro',
    fecha: textoRango(datos),
    alcance: plaza ? `Solo entregas en ${NOMBRES_PLAZA[plaza]}` : 'Entregas en Monterrey y Ciudad de Mexico',
    total: `Total de entregadas: ${total}`,
    desglose: plaza ? null : totalesPorPlaza(porPlaza),
    vacio: `No se registro ninguna entrega${plaza ? ` en ${NOMBRES_PLAZA[plaza]}` : ''} ${unDia ? 'ese dia' : 'en esas fechas'}.`,
    columnas: COL_ENTREGADAS,
    secciones: secciones(plaza, entregas, (p) => `ENTREGADAS EN ${NOMBRES_PLAZA[p].toUpperCase()}`),
    altoFila: ALTO_FILA_DOBLE,
    celdas: (f) => [
      { texto: guiaConComplemento(f), negrita: true },
      celdaCliente(f),
      { texto: fmtFechaCorta.format(new Date(f.creado_en)), chica: true },
      f.tipo ? { texto: f.tipo } : { texto: 'sin dato', gris: true },
      operadorCelda(f.operador),
    ],
  });
}

function generarPdfBodega(datos, generadoPor, stream) {
  const { plaza, total, porPlaza, guias } = datos;
  return generarPdf(stream, generadoPor, {
    titulo: 'GUIAS EN BODEGA',
    subtitulo: 'Lo que esta en bodega al momento del corte · Fletes Tauro',
    fecha: `Corte al ${fmtFechaHora.format(new Date(datos.corte))}`,
    alcance: plaza ? `Solo bodega de ${NOMBRES_PLAZA[plaza]}` : 'Bodegas de Monterrey y Ciudad de Mexico',
    total: `Total en bodega: ${total}`,
    desglose: [plaza ? null : totalesPorPlaza(porPlaza), textoPorEntrega(datos.porEntrega)].filter(Boolean).join('      '),
    vacio: `No hay guias en ${plaza ? `la bodega de ${NOMBRES_PLAZA[plaza]}` : 'bodega'} en este momento.`,
    columnas: COL_BODEGA,
    altoFila: ALTO_FILA_DOBLE,
    secciones: secciones(plaza, guias, (p) => `EN BODEGA DE ${NOMBRES_PLAZA[p].toUpperCase()}`),
    celdas: (f) => [
      { texto: guiaConComplemento(f), negrita: true },
      celdaCliente(f),
      celdaEntrega(f),
      { texto: fmtFechaCorta.format(new Date(f.llegada)), chica: true },
      f.dias >= DIAS_ATENCION
        ? { texto: textoDias(f.dias), negrita: true, color: AMBAR }
        : { texto: textoDias(f.dias) },
    ],
  });
}

function textoPorEntrega(pe) {
  if (!pe) return null;
  return `Ocurre: ${pe.ocurre}   Domicilio: ${pe.domicilio}${pe.sinDato ? `   Sin dato: ${pe.sinDato}` : ''}`;
}

function generarPdfEstancadas(datos, generadoPor, stream) {
  const { plaza, total, porPlaza, guias, dias } = datos;
  return generarPdf(stream, generadoPor, {
    titulo: 'GUIAS ESTANCADAS',
    subtitulo: `Sin cambiar de estatus en ${dias} días o más · Fletes Tauro`,
    fecha: `Corte al ${fmtFechaHora.format(new Date(datos.corte))}`,
    alcance: plaza
      ? `Solo ${NOMBRES_PLAZA[plaza]} (en bodega, en reparto o en camino hacia alla)`
      : 'Monterrey y Ciudad de Mexico',
    total: `Total estancadas: ${total}${datos.reemplazadas ? `  (${datos.reemplazadas} reemplazada${datos.reemplazadas === 1 ? '' : 's'})` : ''}`,
    desglose: plaza ? null : totalesPorPlaza(porPlaza),
    vacio: `Ninguna guia${plaza ? ` de ${NOMBRES_PLAZA[plaza]}` : ''} lleva ${dias} dias o mas sin moverse.`,
    columnas: COL_ESTANCADAS,
    altoFila: ALTO_FILA_ANOTAR,
    secciones: secciones(plaza, guias, (p) => `${NOMBRES_PLAZA[p].toUpperCase()}: EN BODEGA, EN REPARTO O EN CAMINO HACIA ALLA`),
    celdas: (f) => [
      { texto: guiaConComplemento(f), negrita: true },
      celdaCliente(f),
      { texto: textoEstatus(f.estatus), chica: true },
      { texto: fmtFechaCorta.format(new Date(f.estatus_desde)), chica: true },
      { texto: textoDias(f.dias), negrita: true, color: AMBAR },
      celdaUnidadChofer(f),
      celdaReemplazo(f),
    ],
  });
}

// La revision: si el Consecutivo de facturas dice que la guia se reemplazo,
// sale la guia nueva y como va; si no (o fue una cancelada directa), queda en
// blanco para anotar a mano lo que se encuentre.
function celdaReemplazo(f) {
  if (!f.reemplazo) return { texto: '' };
  const como = f.reemplazo_estatus ? textoEstatus(f.reemplazo_estatus) : 'Sin escanear aquí';
  return { texto: f.reemplazo, negrita: true, color: AZUL, sub: como };
}

function textoReemplazo(f) {
  if (!f.reemplazo) return '';
  return `Reemplazada por ${f.reemplazo} (${f.reemplazo_estatus ? textoEstatus(f.reemplazo_estatus) : 'sin escanear'})`;
}

function operadorCelda(operador) {
  return operador ? { texto: operador, chica: true } : { texto: 'sin registrar', chica: true, gris: true };
}

// Una seccion por plaza que tenga filas (o la plaza pedida, aunque este vacia)
function secciones(plaza, filas, titulo) {
  const plazas = plaza ? [plaza] : PLAZAS.filter((p) => filas.some((f) => f.plaza === p));
  return plazas.map((p) => ({ titulo: titulo(p), filas: filas.filter((f) => f.plaza === p) }));
}

function generarPdf(stream, generadoPor, r) {
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: 40, bottom: PIE, left: MARGEN, right: MARGEN }, bufferPages: true });
  doc.pipe(stream);

  // ---------- Encabezado: logo, titulo y datos del reporte ----------
  if (fs.existsSync(LOGO)) {
    doc.image(LOGO, MARGEN, 42, { fit: [110, 74] });
  }
  doc.font('Helvetica-Bold').fontSize(17).fillColor(AZUL)
    .text(r.titulo, MARGEN + 130, 50, { width: ANCHO - 130, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(GRIS)
    .text(r.subtitulo, MARGEN + 130, doc.y + 2, { width: ANCHO - 130, align: 'right' });

  doc.font('Helvetica-Bold').fontSize(10.5).fillColor(TINTA)
    .text(imprimible(r.fecha), MARGEN + 130, doc.y + 10, { width: ANCHO - 130, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(GRIS)
    .text(imprimible(r.alcance), MARGEN + 130, doc.y + 2, { width: ANCHO - 130, align: 'right' });

  let y = 128;
  doc.moveTo(MARGEN, y).lineTo(MARGEN + ANCHO, y).lineWidth(1).strokeColor(BORDE).stroke();
  y += 12;

  // ---------- Banda de totales ----------
  doc.rect(MARGEN, y, ANCHO, 30).fill(FONDO_BANDA);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(AZUL)
    .text(r.total, MARGEN + 14, y + 9, { lineBreak: false });
  if (r.desglose) {
    doc.font('Helvetica').fontSize(9.5).fillColor(TINTA)
      .text(r.desglose, MARGEN, y + 10.5, { width: ANCHO - 14, align: 'right' });
  }
  y += 30 + 18;

  // ---------- Sin filas: se dice claro y se acaba ----------
  if (!r.secciones.some((s) => s.filas.length)) {
    doc.font('Helvetica').fontSize(10.5).fillColor(GRIS)
      .text(imprimible(r.vacio), MARGEN, y + 8);
    terminar(doc, generadoPor);
    return promesaDeCierre(doc, stream);
  }

  for (const s of r.secciones) {
    y = seccionPlaza(doc, y, s, r.columnas, r.celdas, r.altoFila || ALTO_FILA);
  }

  terminar(doc, generadoPor);
  return promesaDeCierre(doc, stream);
}

// Dibuja el titulo de la seccion y su tabla; regresa la Y donde quedo el cursor.
function seccionPlaza(doc, y, seccion, columnas, celdas, alto = ALTO_FILA) {
  const { titulo, filas } = seccion;
  y = saltoSiNoCabe(doc, y, 26 + alto * 2);

  doc.rect(MARGEN, y, ANCHO, 24).fill(AZUL);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#FFFFFF')
    .text(imprimible(titulo), MARGEN + 14, y + 7, { lineBreak: false });
  doc.font('Helvetica').fontSize(9).fillColor('#FFFFFF')
    .text(`${filas.length} guia${filas.length === 1 ? '' : 's'}`, MARGEN, y + 7.5, { width: ANCHO - 14, align: 'right' });
  y += 24;

  y = encabezadoTabla(doc, y, columnas);

  for (let i = 0; i < filas.length; i++) {
    if (y + alto > alturaUtil(doc)) {
      doc.addPage();
      y = doc.page.margins.top;
      y = encabezadoTabla(doc, y, columnas);
    }
    if (i % 2 === 1) doc.rect(MARGEN, y, ANCHO, alto).fill(FONDO_FILA);

    const linea = y + (alto - 8) / 2;
    // Con segundo renglon, el principal sube y el secundario va debajo
    const lineaArriba = y + 4.5;
    const lineaAbajo = y + 14.5;
    let x = MARGEN;
    doc.font('Helvetica').fontSize(9).fillColor(GRIS)
      .text(String(i + 1), x, linea, { width: columnas[0].ancho - 8, align: 'right', lineBreak: false });
    x += columnas[0].ancho;

    celdas(filas[i]).forEach((c, j) => {
      const col = columnas[j + 1];
      doc.font(c.negrita ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(c.negrita ? 9.5 : c.chica ? 8.5 : 9.5)
        .fillColor(c.color || (c.gris ? GRIS : TINTA))
        .text(imprimible(c.texto), x + 8, c.sub ? lineaArriba : linea, { width: col.ancho - 12, height: 12, ellipsis: true, lineBreak: false });
      if (c.sub) {
        doc.font('Helvetica').fontSize(7.5).fillColor(GRIS)
          .text(imprimible(c.sub), x + 8, lineaAbajo, { width: col.ancho - 12, height: 10, ellipsis: true, lineBreak: false });
      }
      x += col.ancho;
    });

    y += alto;
    doc.moveTo(MARGEN, y).lineTo(MARGEN + ANCHO, y).lineWidth(0.5).strokeColor(BORDE).stroke();
  }

  return y + 22;
}

function encabezadoTabla(doc, y, columnas) {
  doc.rect(MARGEN, y, ANCHO, 18).fill('#F0F3F6');
  let x = MARGEN;
  doc.font('Helvetica-Bold').fontSize(8).fillColor(AZUL);
  for (const c of columnas) {
    const derecha = c.alinear === 'right';
    doc.text(c.titulo, x + (derecha ? 0 : 8), y + 5.5, { width: c.ancho - (derecha ? 8 : 12), align: c.alinear || 'left', lineBreak: false });
    x += c.ancho;
  }
  return y + 18;
}

function alturaUtil(doc) {
  return doc.page.height - doc.page.margins.bottom - 8;
}

function saltoSiNoCabe(doc, y, altoNecesario) {
  if (y + altoNecesario > alturaUtil(doc)) {
    doc.addPage();
    return doc.page.margins.top;
  }
  return y;
}

// Pie en todas las paginas (se escribe al final, cuando ya se sabe cuantas son)
function terminar(doc, generadoPor) {
  const cuando = new Intl.DateTimeFormat('es-MX', {
    timeZone: ZONA,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date());

  const paginas = doc.bufferedPageRange();
  for (let i = 0; i < paginas.count; i++) {
    doc.switchToPage(paginas.start + i);
    // El pie vive dentro del margen inferior; si se escribe con el margen
    // puesto, pdfkit cree que el texto se desbordo y agrega paginas en blanco.
    const margenAbajo = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const yPie = doc.page.height - 30;
    doc.font('Helvetica').fontSize(7.5).fillColor(GRIS);
    doc.text('www.rastreofletestauro.com', MARGEN, yPie, { lineBreak: false });
    doc.text(`Pagina ${i + 1} de ${paginas.count}`, MARGEN, yPie, { width: ANCHO, align: 'center', lineBreak: false });
    doc.text(imprimible(`Generado el ${cuando} por ${generadoPor}`), MARGEN, yPie, { width: ANCHO, align: 'right', lineBreak: false });
    doc.page.margins.bottom = margenAbajo;
  }
  doc.end();
}

function promesaDeCierre(doc, stream) {
  return new Promise((resolver, rechazar) => {
    stream.on('finish', resolver);
    stream.on('close', resolver);
    doc.on('error', rechazar);
    stream.on('error', rechazar);
  });
}

// ---------------------------------------------------------------------------
//  Excel (CSV)
//
//  CSV y no .xlsx: lo abre Excel con doble clic y no hace falta otra
//  dependencia. Va con BOM para que Excel lea los acentos como UTF-8, y la
//  fecha y la hora en columnas separadas para poder filtrar por dia.
// ---------------------------------------------------------------------------

function celdaCsv(v) {
  const t = String(v ?? '');
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

function aCsv(encabezados, filas) {
  return '\ufeff' + [encabezados, ...filas].map((f) => f.map(celdaCsv).join(',')).join('\r\n') + '\r\n';
}

// Columnas del SAD que llevan todos los reportes en Excel
const ENC_SAD = ['Cliente', 'Destinatario', 'Entrega (SAD)', 'Telefono', 'Embarque', 'Unidad', 'Caja', 'Caja 2', 'Chofer'];
function datosSad(f) {
  return [f.cliente, f.destinatario, ENTREGA_TXT[f.entrega_sad] || '', f.telefono, f.embarque,
    f.unidad, f.remolque, f.remolque2, f.chofer];
}

function csvSalidas({ salidas }) {
  return aCsv(
    ['Guia', 'Complemento', 'Salio de', 'Fecha', 'Hora', 'Escaneo', 'Estatus actual', ...ENC_SAD],
    salidas.map((f) => {
      const d = new Date(f.creado_en);
      return [f.numero_guia, f.complemento, f.plaza, fmtFechaCsv.format(d), fmtHoraCsv.format(d), f.operador, f.estatus_actual, ...datosSad(f)];
    })
  );
}

function csvEntregadas({ entregas }) {
  return aCsv(
    ['Guia', 'Complemento', 'Plaza', 'Fecha', 'Hora', 'Tipo de entrega', 'Entrego', ...ENC_SAD],
    entregas.map((f) => {
      const d = new Date(f.creado_en);
      return [f.numero_guia, f.complemento, f.plaza, fmtFechaCsv.format(d), fmtHoraCsv.format(d), f.tipo, f.operador, ...datosSad(f)];
    })
  );
}

function csvBodega({ guias }) {
  return aCsv(
    ['Guia', 'Complemento', 'Plaza', 'Fecha de llegada', 'Hora de llegada', 'Dias en bodega', ...ENC_SAD],
    guias.map((f) => {
      const d = new Date(f.llegada);
      return [f.numero_guia, f.complemento, f.plaza, fmtFechaCsv.format(d), fmtHoraCsv.format(d), f.dias, ...datosSad(f)];
    })
  );
}

function csvEstancadas({ guias }) {
  return aCsv(
    ['Guia', 'Complemento', 'Numero anterior', 'Plaza', 'Estatus', 'Sin moverse desde (fecha)', 'Sin moverse desde (hora)', 'Dias', ...ENC_SAD, 'Reemplazo / revision'],
    guias.map((f) => {
      const d = new Date(f.estatus_desde);
      return [f.numero_guia, f.complemento, f.numero_anterior, f.plaza, textoEstatus(f.estatus), fmtFechaCsv.format(d), fmtHoraCsv.format(d), f.dias, ...datosSad(f), textoReemplazo(f)];
    })
  );
}

function csvCaja({ guias }) {
  return aCsv(
    ['Guia', 'Complemento', 'Plaza', 'Fecha de embarque', 'Caja(s)', 'Salida escaneada (fecha)', 'Salida escaneada (hora)', 'Estatus actual', ...ENC_SAD],
    guias.map((f) => {
      const d = f.salida_en ? new Date(f.salida_en) : null;
      return [f.numero_guia, f.complemento, f.plaza, f.fecha_embarque, f.caja,
        d ? fmtFechaCsv.format(d) : '', d ? fmtHoraCsv.format(d) : '',
        f.estatus_actual ? textoEstatus(f.estatus_actual) : 'No esta en el sistema', ...datosSad(f)];
    })
  );
}

module.exports = {
  salidasDelDia, generarPdfSalidas, csvSalidas, nombreSalidas,
  entregasEnRango, generarPdfEntregadas, csvEntregadas, nombreEntregadas,
  guiasEnBodega, generarPdfBodega, csvBodega, nombreBodega,
  guiasEstancadas, generarPdfEstancadas, csvEstancadas, nombreEstancadas,
  guiasPorCaja, generarPdfCaja, csvCaja, nombreCaja,
};
