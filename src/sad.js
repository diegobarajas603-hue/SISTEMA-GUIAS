// Conexion con el SAD (sistema de facturacion de Tauro, hospedado por DISA).
//
// Cada guia nace en el SAD: se arma un embarque, se factura, y el folio de la
// factura ES el numero de guia (AN... sale de MTY, BN... sale de CDMX). Este
// modulo lee el SAD cada pocos minutos y guarda en la tabla facturas_sad lo
// que encuentra, para que el sistema de guias sepa de una guia ANTES de que
// alguien la escanee:
//
//  - "Por salir": guias facturadas que nadie ha escaneado todavia.
//  - Las que el SAD ya tiene en "Transito" se dan de alta en transito solas.
//  - Aviso al escanear una guia nueva que no aparece en el SAD o cuya
//    factura esta cancelada.
//  - El cliente ve "Tu envio fue documentado" desde que se factura.
//  - Cliente, destinatario, telefono y si va a ocurre o a domicilio.
//  - Que guia reemplazo a cual (Consecutivo de facturas, solo remplazadas),
//    para el reporte de estancadas.
//
// Solo LEE el SAD: nunca crea, modifica ni cancela nada alla. El SAD no tiene
// API, asi que se inicia sesion como lo haria una persona y se leen sus
// pantallas. Si DISA cambia esas pantallas, este modulo es lo unico que hay
// que ajustar; el escaneo sigue funcionando igual aunque el SAD falle.
//
// Variables de entorno:
//   SAD_USUARIO, SAD_PASSWORD  usuario de solo consulta en el SAD. Sin ellas
//                              la sincronizacion queda apagada.
//   SAD_URL                    raiz del SAD (por omision la de Tauro).
//   SAD_INTERVALO_MIN          minutos entre lecturas (5 por omision).
//   SAD_DIAS                   dias hacia atras que se revisan (2 por omision).
//   SAD_DIAS_REEMPLAZOS        dias hacia atras del Consecutivo de facturas
//                              (reemplazos de guias; 60 por omision).
//   SAD_ZONA_UTC               desfase horario del SAD (-06:00, Monterrey).

const { pool } = require('./db');
const reemplazos = require('./reemplazos');

const BASE = (process.env.SAD_URL || 'https://srvr1disa.ddns.net/customer/tauro/sad').replace(/\/+$/, '');
const USUARIO = process.env.SAD_USUARIO || '';
const PASSWORD = process.env.SAD_PASSWORD || '';
const INTERVALO_MIN = Math.max(Number(process.env.SAD_INTERVALO_MIN) || 5, 1);
const DIAS = Math.min(Math.max(Number(process.env.SAD_DIAS) || 2, 1), 15);
// Dias hacia atras de la carga historica (una sola vez): completa cliente,
// destinatario y tipo de entrega de las guias que ya existian
const DIAS_HISTORIAL = Math.min(Math.max(Number(process.env.SAD_DIAS_HISTORIAL) || 30, 3), 120);
// Dias hacia atras del Consecutivo de facturas (reemplazos). Mas que SAD_DIAS:
// las guias estancadas son viejas por definicion y su reemplazo suele ser de
// hace semanas. El reporte es chico (unas 50 filas al mes) y cabe en una
// sola pagina de 250, asi que leerlo completo en cada ciclo cuesta poco.
const DIAS_REEMPLAZOS = Math.min(Math.max(Number(process.env.SAD_DIAS_REEMPLAZOS) || 60, DIAS), 180);
// Aun asi es la pantalla mas pesada que se pide: se lee cada tantos minutos,
// no en cada ciclo (los reemplazos guardados se siguen aplicando siempre)
const REEMPLAZOS_CADA_MIN = Math.max(Number(process.env.SAD_REEMPLAZOS_CADA_MIN) || 30, INTERVALO_MIN);
const ZONA = /^[+-]\d{2}:\d{2}$/.test(process.env.SAD_ZONA_UTC || '') ? process.env.SAD_ZONA_UTC : '-06:00';

// Topes para no cargar al SAD: paginas de embarques por ciclo y facturas de
// las que se consulta el detalle por ciclo (las demas esperan al siguiente).
const MAX_PAGINAS = 12;
const DETALLES_POR_CICLO = 30;
// Detalles de facturas historicas por ciclo (solo las que tienen guia aqui)
const DETALLES_HISTORIA_POR_CICLO = 60;
// Pendientes viejas (fuera de la ventana) cuyo estatus se vuelve a revisar
// por ciclo, abriendo su embarque en el SAD
const REVISIONES_POR_CICLO = 15;
const MAX_PAGINAS_HISTORIAL = 250;
const TIEMPO_LIMITE_MS = 30 * 1000;
// Tope de tiempo de un ciclo de lectura. Si el SAD esta lento, cada consulta
// puede tardar hasta un minuto y un ciclo hace decenas: al pasar el tope se
// dejan de pedir detalles, revisiones y reemplazos, y lo pendiente sigue en el
// siguiente ciclo. Lo esencial (embarques y canceladas) se lee antes.
const CICLO_MAX_MS = Math.max(Number(process.env.SAD_CICLO_MAX_MIN) || 3, 1) * 60 * 1000;
let limiteCiclo = Infinity;
const sinTiempo = () => Date.now() > limiteCiclo;

const FOLIO_GUIA = /^(AN|BN)\d+$/;
const PLAZA_DE_SERIE = { AN: 'MTY', BN: 'CDMX' };

const habilitado = Boolean(USUARIO && PASSWORD);

// ---------- Estado (lo muestra el panel) ----------

const estado = {
  habilitado,
  intervaloMin: INTERVALO_MIN,
  enCurso: false,
  ultimoIntento: null,
  ultimoExito: null,
  ultimoError: null,
  ultimoResumen: null,
  historial: null, // { enCurso, dias, embarques, nuevas, terminadoEn, error }
  // Fecha (AAAA-MM-DD) desde la que cuenta la conexion: solo las facturas de
  // ese dia en adelante entran a Por salir, al transito automatico, al
  // "Documentado" del cliente y a los avisos de factura cancelada. Lo anterior
  // no se sube. Se fija sola el dia que se activa, o con SAD_DESDE.
  desde: null,
};

function estadoSincronizacion() {
  return { ...estado };
}

// ---------- Tabla ----------

async function initSad() {
  await pool.query(`
    -- Lo que el SAD sabe de cada guia. Es una copia de consulta: la llena la
    -- sincronizacion y nunca se edita a mano. A proposito NO tiene llave
    -- foranea contra guias: casi siempre la factura existe antes que la guia.
    CREATE TABLE IF NOT EXISTS facturas_sad (
      numero_guia TEXT PRIMARY KEY,       -- folio de la factura (AN.../BN...)
      plaza_origen TEXT NOT NULL,         -- MTY (AN) o CDMX (BN)
      embarque TEXT,                      -- folio del embarque (MTY147810)
      embarque_id INTEGER,
      venta_id INTEGER,
      cliente TEXT,
      fecha_embarque DATE,
      estatus_sad TEXT,                   -- Cedis-Local, Transito, Cancelado...
      cancelada BOOLEAN NOT NULL DEFAULT FALSE,
      remitente_sucursal TEXT,
      destinatario TEXT,
      destinatario_sucursal TEXT,
      tipo_entrega TEXT,                  -- ocurre o domicilio
      telefono TEXT,
      direccion TEXT,
      registrada_en TIMESTAMPTZ,          -- cuando se capturo en el SAD
      detalle_en TIMESTAMPTZ,             -- cuando se leyo su detalle
      visto_en TIMESTAMPTZ NOT NULL,      -- primera vez que se vio aqui
      actualizado_en TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_facturas_sad_visto_en ON facturas_sad (visto_en DESC);
    -- Veces que fallo leer el detalle; despues de 3 se deja de intentar para
    -- que una factura rota no frene a las demas
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS detalle_fallos INTEGER NOT NULL DEFAULT 0;
    -- Facturas que llegaron con la carga historica (mas viejas que la ventana
    -- normal). Solo sirven para completar los datos de guias que ya existen:
    -- no van a "Por salir", no se muestran como "Documentado" al cliente y no
    -- se ponen en transito.
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS historica BOOLEAN NOT NULL DEFAULT FALSE;
    -- Ultima vez que se reviso el estatus de una pendiente vieja en su embarque
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS estatus_revisado_en TIMESTAMPTZ;
    -- Camion y caja con que se documento el flete (Carta Porte de la factura)
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS chofer TEXT;
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS unidad TEXT;
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS remolque TEXT;
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS remolque2 TEXT;
    -- Ultima vez que se volvio a leer el detalle de una guia activa a la que
    -- le faltaba camion o chofer
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS datos_revisados_en TIMESTAMPTZ;

    -- Marcas de una sola vez (p. ej. que ya se hizo la carga historica)
    CREATE TABLE IF NOT EXISTS sad_marcas (
      clave TEXT PRIMARY KEY,
      valor TEXT,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Cuando una factura se cancela en el SAD despues de que su guia ya
    -- existe aqui, se avisa en el panel hasta que un administrador lo revisa.
    -- cancelada_en: cuando se detecto la cancelacion.
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS cancelada_en TIMESTAMPTZ;
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS cancelacion_revisada_en TIMESTAMPTZ;
    ALTER TABLE facturas_sad ADD COLUMN IF NOT EXISTS cancelacion_revisada_por TEXT;
    CREATE INDEX IF NOT EXISTS idx_facturas_sad_sin_detalle ON facturas_sad (venta_id) WHERE detalle_en IS NULL;
  `);
  await fijarInicio();
  // Una sola vez: las facturas cuyo detalle se leyo antes de guardar camion y
  // caja se vuelven a leer (poco a poco, con el cupo normal de cada ciclo)
  const { rowCount } = await pool.query(
    "INSERT INTO sad_marcas (clave, valor) VALUES ('releer_unidad', '1') ON CONFLICT (clave) DO NOTHING"
  );
  if (rowCount) {
    await pool.query(
      'UPDATE facturas_sad SET detalle_en = NULL WHERE detalle_en IS NOT NULL AND unidad IS NULL AND chofer IS NULL AND NOT cancelada'
    );
  }
}

// La fecha de inicio: SAD_DESDE si viene; si no, la que se guardo la primera
// vez que arranco con la conexion activa; si es la primera vez, hoy.
async function fijarInicio() {
  const env = process.env.SAD_DESDE;
  if (/^\d{4}-\d{2}-\d{2}$/.test(env || '')) {
    estado.desde = env;
    return;
  }
  if (!habilitado) return;
  const { rows } = await pool.query("SELECT valor FROM sad_marcas WHERE clave = 'inicio'");
  if (rows[0]) {
    estado.desde = rows[0].valor;
    return;
  }
  const hoy = hoyMenos(0);
  await pool.query("INSERT INTO sad_marcas (clave, valor) VALUES ('inicio', $1) ON CONFLICT (clave) DO NOTHING", [hoy]);
  estado.desde = hoy;
  console.log(`[sad] Primera activacion: Por salir y el transito automatico cuentan desde ${hoy}`);
}

// Fecha de inicio para las consultas (si no hay, no filtra)
function desde() {
  return estado.desde || '1900-01-01';
}

// ---------- Cliente HTTP con sesion ----------

let cookies = {};

function guardarCookies(res) {
  const lista = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of lista) {
    const [par] = c.split(';');
    const i = par.indexOf('=');
    if (i > 0) cookies[par.slice(0, i).trim()] = par.slice(i + 1).trim();
  }
}

function cabeceraCookies() {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

// Error de tiempo agotado: se reintenta una vez y se explica en espanol
class SadLento extends Error {}

async function pedir(ruta, { tiempoMs = TIEMPO_LIMITE_MS, ...opciones } = {}) {
  let res;
  try {
    res = await fetch(ruta.startsWith('http') ? ruta : BASE + ruta, {
      ...opciones,
      redirect: 'manual',
      signal: AbortSignal.timeout(tiempoMs),
      headers: { 'User-Agent': 'SistemaGuias/1.0', Cookie: cabeceraCookies(), ...(opciones.headers || {}) },
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      const pantalla = ruta.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
      throw new SadLento(`el SAD tardo mas de ${Math.round(tiempoMs / 1000)} s en responder (${pantalla})`);
    }
    throw e;
  }
  guardarCookies(res);
  return res;
}

const esPantallaDeAcceso = (res) =>
  res.status >= 300 && res.status < 400 && /\/access\//.test(res.headers.get('location') || '');

async function iniciarSesion() {
  cookies = {};
  await (await pedir('/access/')).arrayBuffer();
  const cuerpo = new URLSearchParams({
    unknown_data: USUARIO,
    password: PASSWORD,
    redirection: BASE + '/route/embarque/search/',
    submit2: 'enviar',
  });
  const res = await pedir('/access/in.php', {
    method: 'POST',
    body: cuerpo.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  await res.arrayBuffer();
  // Con datos correctos el SAD redirige a la pagina pedida; con datos
  // incorrectos regresa a la pantalla de acceso
  const destino = res.headers.get('location') || '';
  if (!(res.status >= 300 && res.status < 400) || /\/access\//.test(destino)) {
    bloqueadoHasta = Date.now() + 60 * 60 * 1000;
    throw new Error('El SAD rechazo el usuario o la contrasena (revisa SAD_USUARIO y SAD_PASSWORD)');
  }
}

// Pide una pagina del SAD; si la sesion vencio, vuelve a entrar una vez.
// tiempoMs: para pantallas pesadas (el Consecutivo de facturas de 60 dias)
async function pagina(ruta, { tiempoMs } = {}) {
  let lento = 0;
  for (let intento = 0; intento < 2; intento++) {
    if (!Object.keys(cookies).length) await iniciarSesion();
    let res;
    try {
      res = await pedir(ruta, { tiempoMs });
    } catch (e) {
      // Un tiempo agotado suele ser un tropiezo del SAD: se intenta una vez mas
      if (e instanceof SadLento && !sinTiempo() && lento++ === 0) {
        intento--;
        continue;
      }
      throw e;
    }
    if (esPantallaDeAcceso(res)) {
      await res.arrayBuffer();
      cookies = {};
      continue;
    }
    if (!res.ok) throw new Error(`El SAD respondio ${res.status} en ${ruta}`);
    return res.text();
  }
  throw new Error('No se pudo mantener la sesion en el SAD');
}

// ---------- Lectura de pantallas ----------

function texto(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function idDeEnlace(html) {
  const m = /[?&]id=(\d+)/.exec(html || '');
  return m ? Number(m[1]) : null;
}

// Listado de embarques: folio, factura, cliente, fecha y estatus
function leerEmbarques(html) {
  const filas = [];
  const bloques = html.split('<div class="item">').slice(1);
  for (const b of bloques) {
    const celda = (clase) => {
      const m = new RegExp(`<div class="${clase}">([\\s\\S]*?)</div>`).exec(b);
      return m ? m[1] : '';
    };
    const embarque = celda('id embarque');
    const venta = celda('embarque sale');
    const fila = {
      embarque: texto(embarque),
      embarqueId: idDeEnlace(embarque),
      factura: texto(venta).toUpperCase(),
      ventaId: idDeEnlace(venta),
      cliente: texto(celda('embarque client')),
      fecha: texto(celda('embarque date')),
      estatus: texto(celda('embarque status')),
    };
    if (fila.embarque) filas.push(fila);
  }
  return filas;
}

// Detalle de un embarque: solo interesa su estatus
function leerEmbarque(html) {
  const m = /class="container subsidiaryContainer">\s*<div class="area1">\s*Status\s*<\/div>\s*<div class="area2">([\s\S]*?)<\/div>/.exec(html);
  return { estatus: m ? texto(m[1]) : null };
}

// Listado de ventas filtrado por canceladas: solo interesan los folios
function leerCanceladas(html) {
  const folios = [];
  const re = /<div class="item CANCELED"[\s\S]*?<div class="folio">([\s\S]*?)<\/div>/g;
  let m;
  while ((m = re.exec(html))) folios.push(texto(m[1]).toUpperCase());
  return folios;
}

// Detalle de una venta: remitente, destinatario, telefono, estatus y hora
function leerVenta(html) {
  const area22 = (clase) => {
    const m = new RegExp(`class="container ${clase}"[^>]*>[\\s\\S]*?class="area22">([\\s\\S]*?)</div>`).exec(html);
    return m ? texto(m[1]) : null;
  };
  const campo = (seg, clase) => {
    const m = new RegExp(`class="container ${clase}[^"]*">[\\s\\S]*?class="area2">([\\s\\S]*?)</div>`).exec(seg);
    return m ? texto(m[1]) : '';
  };
  const titulo = /<title>\s*venta # (\S+)/.exec(html);
  const iDest = html.indexOf('dataReceiverContainer');
  const dest = iDest >= 0 ? html.slice(iDest, iDest + 8000) : '';
  const estatus = /class="container statusContainer">[\s\S]*?class="area2">([\s\S]*?)<\/div>/.exec(html);
  const registro = /id="registred_by_oringin">[^<]*?(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2})/.exec(html);
  const cliente = /class="container clientContainer">[\s\S]*?class="area2">([\s\S]*?)<\/div>/.exec(html);

  // Camion: unidad, remolque(s) y chofer del flete
  const vehiculo = (etiqueta) => {
    const m = new RegExp(`fleteVehicleLabel">\\s*${etiqueta}\\s*:\\s*</div>\\s*<div class="area2 fleteVehicleField">([\\s\\S]*?)</div>`).exec(html);
    return m ? texto(m[1]) || null : null;
  };
  const chofer = /class="area2 driver_area2 fleteVehicleField">\s*([^<]*?)\s*<select/.exec(html);

  const destinatario = (area22('receiver receiverContainer') || '').replace(/^\d+\s*-\s*/, '') || null;
  const sucursal = area22('receiver receiverSubsidiaryContainer');
  const direccion = [campo(dest, 'client_address'), campo(dest, 'client_num'), campo(dest, 'client_ext'),
    campo(dest, 'client_suburb'), campo(dest, 'client_state'), campo(dest, 'client_cp')]
    .filter(Boolean).join(', ');
  return {
    folio: titulo ? titulo[1].toUpperCase() : null,
    remitenteSucursal: area22('sender senderSubsidiaryContainer'),
    destinatario,
    destinatarioSucursal: sucursal,
    tipoEntrega: sucursal ? (/OCURRE/i.test(sucursal) ? 'ocurre' : 'domicilio') : null,
    telefono: campo(dest, 'client_tel').replace(/[^\d+]/g, '') || null,
    direccion: direccion || null,
    estatus: estatus ? texto(estatus[1]).toLowerCase() : null,
    chofer: chofer ? texto(chofer[1]) || null : null,
    unidad: vehiculo('Unidad'),
    remolque: vehiculo('Remolque'),
    remolque2: vehiculo('Remolque 2'),
    cliente: cliente ? texto(cliente[1]) || null : null,
    registradaEn: registro
      ? new Date(`${registro[3]}-${registro[2]}-${registro[1]}T${registro[4]}:${registro[5]}:00${ZONA}`)
      : null,
  };
}

// Busqueda de ventas por folio (/sale/search/?folio=): cada resultado es un
// <div class="item [CANCELED]" id="item_309741"> con su id, el folio y el
// cliente. Un folio puede salir dos veces (BN1022829 tiene dos ventas).
function leerBusquedaVentas(html) {
  const ventas = [];
  const bloques = String(html || '').split(/<div class="item\b/).slice(1);
  for (const b of bloques) {
    const clase = /^[^"]*/.exec(b)[0];
    const id = /<div value="id" class="id">\s*(\d+)\s*<\/div>/.exec(b);
    const folio = /<div class="folio">([\s\S]*?)<\/div>/.exec(b);
    const cliente = /<div class="client">([\s\S]*?)<\/div>/.exec(b);
    if (!id || !folio) continue;
    ventas.push({
      ventaId: Number(id[1]),
      folio: texto(folio[1]).toUpperCase(),
      cliente: cliente ? texto(cliente[1]) || null : null,
      cancelada: /\bCANCELED\b/.test(clase),
    });
  }
  return ventas;
}

// Reporte "Consecutivo de facturas" con "Facturas Remplazadas: Si". Cada fila
// es un <div class="scrollitem item"> con dos celdas reports_folio (Folio y
// Remplazo); las canceladas llevan ademas la clase itemDISABLED y el cliente
// termina en "(OPERACION CANCELADA)". Al final de cada pagina viene una fila
// "Total" con "." en lugar de folios, que se ignora sola.
function leerConsecutivoSad(html) {
  const filas = [];
  const bloques = String(html || '').split(/<div class="scrollitem item\b/).slice(1);
  for (const b of bloques) {
    const clase = /^[^"]*/.exec(b)[0];
    const folios = [];
    const re = /<div class="reports_folio"[^>]*>([\s\S]*?)<\/div>/g;
    let m;
    while ((m = re.exec(b))) folios.push(texto(m[1]).toUpperCase());
    const [folio, remplazo] = folios.map((f) => (FOLIO_GUIA.test(f) ? f : null));
    if (!folio && !remplazo) continue;
    const cliente = /<div class="reports_client"[^>]*>([\s\S]*?)<\/div>/.exec(b);
    const fecha = /<span class="date">\s*([\d-]+)\s*<\/span>/.exec(b);
    filas.push({
      folio,
      remplazo,
      cancelada: /\bitemDISABLED\b/.test(clase) || /cancelad/i.test(cliente ? texto(cliente[1]) : ''),
      fecha: fecha ? fecha[1] : null,
    });
  }
  const total = /class="pagination_UStyle"[\s\S]*?<span class="total">\s*(\d+)\s*<\/span>/.exec(html || '');
  return { filas, paginas: total ? Number(total[1]) : null };
}

// ---------- Sincronizacion ----------

// Fecha (AAAA-MM-DD) de hace `dias` dias en la hora del SAD, no en UTC: a
// las 7 pm de Monterrey en UTC ya es el dia siguiente
function hoyMenos(dias) {
  const signo = ZONA[0] === '-' ? -1 : 1;
  const desfaseMs = signo * (Number(ZONA.slice(1, 3)) * 60 + Number(ZONA.slice(4, 6))) * 60000;
  return new Date(Date.now() + desfaseMs - dias * 86400000).toISOString().slice(0, 10);
}

async function guardarEmbarques(filas, { historica = false } = {}) {
  let nuevas = 0;
  const ahora = new Date();
  for (const f of filas) {
    if (!FOLIO_GUIA.test(f.factura)) continue;
    const { rows } = await pool.query(
      `INSERT INTO facturas_sad (numero_guia, plaza_origen, embarque, embarque_id, venta_id, cliente,
                                 fecha_embarque, estatus_sad, cancelada, visto_en, actualizado_en, historica)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11)
       ON CONFLICT (numero_guia) DO UPDATE SET
         -- Una factura que se ve en la lectura normal deja de ser historica
         historica = facturas_sad.historica AND EXCLUDED.historica,
         embarque = EXCLUDED.embarque, embarque_id = EXCLUDED.embarque_id,
         venta_id = COALESCE(EXCLUDED.venta_id, facturas_sad.venta_id),
         cliente = EXCLUDED.cliente, fecha_embarque = EXCLUDED.fecha_embarque,
         estatus_sad = EXCLUDED.estatus_sad,
         cancelada = facturas_sad.cancelada OR EXCLUDED.cancelada,
         cancelada_en = CASE WHEN EXCLUDED.cancelada AND NOT facturas_sad.cancelada
                             THEN EXCLUDED.actualizado_en ELSE facturas_sad.cancelada_en END,
         actualizado_en = CASE WHEN facturas_sad.estatus_sad IS DISTINCT FROM EXCLUDED.estatus_sad
                               THEN EXCLUDED.actualizado_en ELSE facturas_sad.actualizado_en END
       RETURNING (xmax = 0) AS nueva`,
      [
        f.factura,
        PLAZA_DE_SERIE[f.factura.slice(0, 2)],
        f.embarque,
        f.embarqueId,
        f.ventaId,
        f.cliente || null,
        /^\d{4}-\d{2}-\d{2}$/.test(f.fecha) ? f.fecha : null,
        f.estatus || null,
        /^cancelad/i.test(f.estatus),
        ahora,
        historica,
      ]
    );
    if (rows[0]?.nueva) nuevas++;
  }
  return nuevas;
}

async function leerEmbarquesRecientes(avisos = []) {
  const limite = hoyMenos(DIAS);
  const filas = [];
  for (let p = 0; p < MAX_PAGINAS; p++) {
    if (p > 0 && sinTiempo()) {
      avisos.push(`embarques: se leyeron ${p} paginas, se acabo el tiempo del ciclo`);
      break;
    }
    let html;
    try {
      html = await pagina(`/route/embarque/search/?regs_offset=${p}&regs_display=50`);
    } catch (e) {
      // Sin la primera pagina no hay nada que hacer; si falla una de las
      // siguientes se guarda lo que ya se leyo (lo nuevo sale primero)
      if (p === 0) throw e;
      avisos.push(`embarques: se leyeron ${p} paginas, ${e.message}`);
      break;
    }
    const pag = leerEmbarques(html);
    if (!pag.length) break;
    filas.push(...pag);
    const fechas = pag.map((f) => f.fecha).filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f)).sort();
    if (fechas.length && fechas[0] < limite) break;
  }
  return filas;
}

async function marcarCanceladas() {
  const html = await pagina('/sale/search/?status=3&regs_display=50&submit_=buscar');
  const folios = leerCanceladas(html).filter((f) => FOLIO_GUIA.test(f));
  if (!folios.length) return 0;
  const ahora = new Date();
  const { rowCount } = await pool.query(
    `INSERT INTO facturas_sad (numero_guia, plaza_origen, cancelada, cancelada_en, visto_en, actualizado_en)
     SELECT f, CASE WHEN f LIKE 'AN%' THEN 'MTY' ELSE 'CDMX' END, TRUE, $2, $2, $2 FROM unnest($1::text[]) AS f
     ON CONFLICT (numero_guia) DO UPDATE SET cancelada = TRUE, cancelada_en = $2, actualizado_en = $2
       WHERE facturas_sad.cancelada = FALSE`,
    [folios, ahora]
  );
  return rowCount;
}

// Reemplazos de guias: lee el Consecutivo de facturas (solo las remplazadas)
// de los ultimos DIAS_REEMPLAZOS dias y guarda las parejas anterior -> nueva
// en la tabla reemplazos, con la misma regla que lo pegado en el panel. Una
// sustitucion sale dos veces (la factura nueva y la cancelada); basta con que
// una caiga dentro de la ventana, y la nueva siempre tiene la fecha mas
// reciente.
async function leerReemplazos() {
  const params = new URLSearchParams({
    isReplace: '1',
    'date[from]': hoyMenos(DIAS_REEMPLAZOS),
    'date[until]': hoyMenos(0),
    submit_: 'buscar',
    regs_display: '250',
  });
  const filas = [];
  for (let p = 0; p < MAX_PAGINAS; p++) {
    if (p > 0 && sinTiempo()) break;
    params.set('regs_offset', String(p));
    // 250 filas de 60 dias: el SAD a veces tarda mas de los 30 s normales
    const html = await pagina(`/sale/reports/invoice-sales/?${params}`, { tiempoMs: 2 * TIEMPO_LIMITE_MS });
    const { filas: pag, paginas } = leerConsecutivoSad(html);
    filas.push(...pag);
    if (!pag.length || paginas == null || p + 1 >= paginas) break;
  }
  const { pares } = reemplazos.paresDeFilas(filas);
  if (!pares.length) return { leidos: 0, nuevos: 0, cambiados: 0 };
  const { nuevos, cambiados } = await reemplazos.guardarReemplazos(pares, 'SAD');
  return { leidos: pares.length, nuevos, cambiados };
}

// Las pendientes (sin guia aqui) que ya salieron de la ventana de lectura
// dejarian de actualizarse: si despues pasan a "Transito" en el SAD, nadie se
// enteraria y se quedarian en "Por salir" para siempre. En cada ciclo se
// revisa el embarque de algunas, empezando por las que hace mas que no se
// revisan.
async function revisarPendientesViejas() {
  const { rows } = await pool.query(
    `SELECT f.numero_guia, f.embarque, f.embarque_id, f.estatus_sad FROM facturas_sad f
      WHERE NOT f.cancelada AND NOT f.historica AND f.embarque_id IS NOT NULL
        AND (f.estatus_sad IS NULL OR f.estatus_sad <> ALL($1::text[]))
        AND f.fecha_embarque < $2::date AND f.fecha_embarque >= $4::date
        AND (f.estatus_revisado_en IS NULL OR f.estatus_revisado_en < now() - interval '30 minutes')
        AND NOT EXISTS (SELECT 1 FROM guias g WHERE g.numero_guia = f.numero_guia OR g.complemento = f.numero_guia)
      ORDER BY f.estatus_revisado_en NULLS FIRST, f.fecha_embarque
      LIMIT $3`,
    [ESTATUS_YA_SALIO, hoyMenos(DIAS), REVISIONES_POR_CICLO, desde()]
  );
  let cambiaron = 0;
  for (const r of rows) {
    if (sinTiempo()) break;
    let html;
    try {
      html = await pagina(`/route/embarque/view/?id=${r.embarque_id}`);
    } catch (e) {
      console.warn(`[sad] No se pudo revisar el embarque de ${r.numero_guia}:`, e.message);
      continue;
    }
    const { estatus } = leerEmbarque(html);
    // Si la pagina no es la del embarque esperado, no se toca nada
    if (!estatus || (r.embarque && !html.includes(r.embarque))) {
      await pool.query('UPDATE facturas_sad SET estatus_revisado_en = now() WHERE numero_guia = $1', [r.numero_guia]);
      continue;
    }
    const cambio = estatus !== r.estatus_sad;
    if (cambio) cambiaron++;
    await pool.query(
      `UPDATE facturas_sad SET estatus_sad = $2, estatus_revisado_en = now(),
              actualizado_en = CASE WHEN $3 THEN now() ELSE actualizado_en END,
              cancelada = cancelada OR $4,
              cancelada_en = CASE WHEN $4 AND NOT cancelada THEN now() ELSE cancelada_en END
        WHERE numero_guia = $1`,
      [r.numero_guia, estatus, cambio, /^cancelad/i.test(estatus)]
    );
  }
  return { revisadas: rows.length, cambiaron };
}

async function completarDetalles() {
  // Primero las facturas de la lectura normal; despues, con su propio cupo,
  // las historicas que SI tienen guia aqui (las demas no hace falta leerlas)
  const { rows } = await pool.query(
    `(SELECT f.numero_guia, f.venta_id FROM facturas_sad f
       WHERE f.detalle_en IS NULL AND f.venta_id IS NOT NULL AND f.detalle_fallos < 3 AND NOT f.historica
       -- Primero las que ya tienen guia aqui (salen en reportes y detalle)
       ORDER BY EXISTS (SELECT 1 FROM guias g WHERE g.numero_guia = f.numero_guia) DESC, f.visto_en DESC
       LIMIT $1)
     UNION ALL
     (SELECT f.numero_guia, f.venta_id FROM facturas_sad f
       WHERE f.detalle_en IS NULL AND f.venta_id IS NOT NULL AND f.detalle_fallos < 3 AND f.historica
         AND EXISTS (SELECT 1 FROM guias g WHERE g.numero_guia = f.numero_guia OR g.complemento = f.numero_guia)
       ORDER BY f.fecha_embarque DESC LIMIT $2)`,
    [DETALLES_POR_CICLO, DETALLES_HISTORIA_POR_CICLO]
  );
  let leidos = 0;
  for (const r of rows) {
    if (sinTiempo()) break;
    if (await leerDetalle(r.numero_guia, r.venta_id)) leidos++;
  }
  return leidos;
}

// Lee el detalle de una venta y lo guarda en su factura. Regresa si se leyo.
async function leerDetalle(numeroGuia, ventaId) {
  let v;
  try {
    v = leerVenta(await pagina(`/sale/view/?id=${ventaId}`));
  } catch (e) {
    // Una factura que no carga no debe frenar el ciclo: se anota el fallo
    // y se sigue con la siguiente (se reintenta hasta 3 veces en total)
    console.warn(`[sad] No se pudo leer el detalle de ${numeroGuia}:`, e.message);
    await pool.query('UPDATE facturas_sad SET detalle_fallos = detalle_fallos + 1 WHERE numero_guia = $1', [numeroGuia]);
    return false;
  }
  // Si el folio de la pantalla no coincide, el id no corresponde: no se
  // guarda nada para no mezclar datos de otra factura
  if (v.folio && v.folio !== numeroGuia) {
    console.warn(`[sad] La venta ${ventaId} es ${v.folio}, se esperaba ${numeroGuia}`);
    await pool.query('UPDATE facturas_sad SET detalle_en = $2 WHERE numero_guia = $1', [numeroGuia, new Date()]);
    return false;
  }
  // Camion y chofer: un dato que ya se tenia no se borra si en
  // esta lectura viene vacio
  await pool.query(
    `UPDATE facturas_sad SET remitente_sucursal = $2, destinatario = $3, destinatario_sucursal = $4,
            tipo_entrega = $5, telefono = $6, direccion = $7, registrada_en = $8,
            cancelada = cancelada OR $9,
            cancelada_en = CASE WHEN $9 AND NOT cancelada THEN $10 ELSE cancelada_en END,
            detalle_en = $10,
            chofer = COALESCE($11, chofer), unidad = COALESCE($12, unidad),
            remolque = COALESCE($13, remolque), remolque2 = COALESCE($14, remolque2),
            cliente = COALESCE(cliente, $15)
      WHERE numero_guia = $1`,
    [numeroGuia, v.remitenteSucursal, v.destinatario, v.destinatarioSucursal, v.tipoEntrega,
      v.telefono, v.direccion, v.registradaEn, v.estatus === 'cancelada', new Date(),
      v.chofer, v.unidad, v.remolque, v.remolque2, v.cliente]
  );
  return true;
}

// ---------- Guias activas sin datos del SAD ----------
//
// El detalle de una factura se lee una vez, poco despues de facturarse, y
// la Carta Porte (unidad, caja, chofer) muchas veces se captura despues: esa
// guia se quedaba "sin dato" para siempre. Tambien hay guias que existen aqui
// pero cuya factura nunca se leyo (anteriores a la conexion, o fuera de los
// embarques recientes). Para las que siguen activas (no entregadas):
//  - las que no tienen factura: se busca su folio en el SAD;
//  - las que no tienen camion ni chofer: se vuelve a
//    leer su detalle, cada 6 horas como maximo, hasta que lo tengan.
const BUSQUEDAS_POR_CICLO = 10;
const RELECTURAS_POR_CICLO = 20;
const FOLIO_SERIE = '^(AN[0-9]{6,7}|BN[0-9]{7,8})$';

async function completarGuiasActivas() {
  let encontradas = 0;
  let releidas = 0;

  const { rows: sinFactura } = await pool.query(
    `SELECT g.numero_guia FROM guias g
      WHERE g.estatus NOT IN ('ENTREGADO_MTY', 'ENTREGADO_CDMX')
        AND g.numero_guia ~ $2
        AND NOT EXISTS (SELECT 1 FROM facturas_sad f WHERE f.numero_guia = g.numero_guia)
      ORDER BY g.estatus_desde NULLS LAST
      LIMIT $1`,
    [BUSQUEDAS_POR_CICLO, FOLIO_SERIE]
  );
  for (const { numero_guia: folio } of sinFactura) {
    if (sinTiempo()) break;
    let ventas;
    try {
      ventas = leerBusquedaVentas(await pagina(`/sale/search/?folio=${encodeURIComponent(folio)}&submit_=buscar`))
        .filter((v) => v.folio === folio);
    } catch (e) {
      console.warn(`[sad] No se pudo buscar ${folio} en el SAD:`, e.message);
      continue;
    }
    // La vigente si hay; si todas estan canceladas, la primera
    const v = ventas.find((x) => !x.cancelada) || ventas[0] || null;
    const ahora = new Date();
    // Historica: solo completa datos de la guia; no entra a Por salir, al
    // transito automatico ni a los avisos. Si el SAD no la tiene, la fila
    // queda sin venta para no buscarla en cada ciclo.
    await pool.query(
      `INSERT INTO facturas_sad (numero_guia, plaza_origen, venta_id, cliente, cancelada, cancelada_en,
                                 historica, visto_en, actualizado_en)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 THEN $6::timestamptz END, TRUE, $6, $6)
       ON CONFLICT (numero_guia) DO NOTHING`,
      [folio, PLAZA_DE_SERIE[folio.slice(0, 2)], v ? v.ventaId : null, v ? v.cliente : null, Boolean(v && v.cancelada), ahora]
    );
    if (v && (await leerDetalle(folio, v.ventaId))) encontradas++;
  }

  const { rows: incompletas } = await pool.query(
    `SELECT DISTINCT ON (f.numero_guia) f.numero_guia, f.venta_id, f.datos_revisados_en
       FROM facturas_sad f
       JOIN guias g ON g.numero_guia = f.numero_guia OR g.complemento = f.numero_guia
      WHERE g.estatus NOT IN ('ENTREGADO_MTY', 'ENTREGADO_CDMX')
        AND f.venta_id IS NOT NULL AND f.detalle_en IS NOT NULL AND f.detalle_fallos < 3
        AND f.unidad IS NULL AND f.chofer IS NULL
        AND (f.datos_revisados_en IS NULL OR f.datos_revisados_en < now() - interval '6 hours')`
  );
  incompletas.sort((a, b) => (a.datos_revisados_en ? 1 : 0) - (b.datos_revisados_en ? 1 : 0) ||
    new Date(a.datos_revisados_en || 0) - new Date(b.datos_revisados_en || 0));
  for (const r of incompletas.slice(0, RELECTURAS_POR_CICLO)) {
    if (sinTiempo()) break;
    await pool.query('UPDATE facturas_sad SET datos_revisados_en = now() WHERE numero_guia = $1', [r.numero_guia]);
    if (await leerDetalle(r.numero_guia, r.venta_id)) releidas++;
  }
  return { encontradas, releidas };
}

// Estatus de embarque del SAD que significan que el paquete ya salio de su
// plaza de origen
const ESTATUS_YA_SALIO = ['Transito', 'Cedis Destino'];

// Guias que el SAD ya tiene en camino y que nadie escaneo al salir: se dan de
// alta EN TRANSITO hacia la otra plaza, con una salida registrada por "SAD".
// Solo crea guias que no existen: una guia ya escaneada nunca se toca (el
// escaneo manda). Tampoco revive numeros que un administrador elimino o
// cancelo (quedan en la bitacora). Una sola sentencia: guia y evento entran
// juntos, y si en ese instante alguien escanea la guia, gana el escaneo.
async function marcarEnTransito() {
  const ahora = new Date();
  const { rows } = await pool.query(
    `WITH candidatas AS (
       SELECT f.numero_guia, f.plaza_origen AS origen,
              CASE WHEN f.plaza_origen = 'MTY' THEN 'CDMX' ELSE 'MTY' END AS destino
         FROM facturas_sad f
        WHERE NOT f.cancelada AND NOT f.historica
          AND f.estatus_sad = ANY($2::text[])
          -- Solo lo que se acaba de leer: un estatus viejo que ya no se
          -- refresca no debe volver a crear guias (p. ej. tras "borrar todas")
          AND (f.fecha_embarque >= $3::date OR f.estatus_revisado_en > now() - interval '1 hour')
          -- Nada de antes de que se activara la conexion
          AND f.fecha_embarque >= $4::date
          AND NOT EXISTS (SELECT 1 FROM guias g WHERE g.numero_guia = f.numero_guia OR g.complemento = f.numero_guia)
          AND NOT EXISTS (SELECT 1 FROM bitacora b WHERE b.numero_guia = f.numero_guia)
     ), nuevas AS (
       INSERT INTO guias (numero_guia, origen, destino, estatus, creado_en, actualizado_en, estatus_desde)
       SELECT numero_guia, origen, destino, 'EN_TRANSITO_A_' || destino, $1, $1, $1 FROM candidatas
       ON CONFLICT (numero_guia) DO NOTHING
       RETURNING numero_guia, origen, destino, estatus
     )
     INSERT INTO eventos (numero_guia, accion, estatus, plaza, descripcion, creado_en, usuario)
     SELECT numero_guia, 'SALIDA', estatus, origen,
            'Salio de bodega ' || origen || ' con destino a ' || destino || ' (registrado en el SAD)', $1, 'SAD'
       FROM nuevas
     RETURNING numero_guia`,
    [ahora, ESTATUS_YA_SALIO, hoyMenos(DIAS), desde()]
  );
  return rows.length;
}

// Guias que creo el SAD (salida automatica) y cuya factura despues se cancelo,
// sin que ninguna persona las haya escaneado: existian solo por el SAD, asi
// que se eliminan solas. Queda la constancia en la bitacora (usuario "SAD"),
// que ademas impide que se vuelvan a crear. Si una persona ya la escaneo o
// corrigio, NO se toca: se queda el aviso para que un administrador decida.
const MOTIVO_CANCELADA_SAD =
  'Factura cancelada en el SAD. La guia la habia dado de alta el SAD y nadie la escaneo: se elimino automaticamente.';

async function eliminarCreadasPorSadCanceladas() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT g.numero_guia, g.estatus, g.complemento,
              (SELECT COUNT(*)::int FROM eventos e WHERE e.numero_guia = g.numero_guia) AS eventos
         FROM guias g JOIN facturas_sad f ON f.numero_guia = g.numero_guia
        WHERE f.cancelada
          AND EXISTS (SELECT 1 FROM eventos e WHERE e.numero_guia = g.numero_guia AND e.usuario = 'SAD')
          AND NOT EXISTS (SELECT 1 FROM eventos e WHERE e.numero_guia = g.numero_guia AND e.usuario IS DISTINCT FROM 'SAD')
        FOR UPDATE OF g`
    );
    const ahora = new Date();
    for (const g of rows) {
      // La constancia va ANTES de borrar, igual que en una eliminacion manual
      await client.query(
        `INSERT INTO bitacora (tipo, numero_guia, motivo, usuario, estatus, complemento, eventos, creado_en)
         VALUES ('ELIMINACION', $1, $2, 'SAD', $3, $4, $5, $6)`,
        [g.numero_guia, MOTIVO_CANCELADA_SAD, g.estatus, g.complemento, g.eventos, ahora]
      );
      await client.query('DELETE FROM eventos WHERE numero_guia = $1', [g.numero_guia]);
      await client.query('DELETE FROM guias WHERE numero_guia = $1', [g.numero_guia]);
    }
    await client.query('COMMIT');
    if (rows.length) console.log(`[sad] Eliminadas por factura cancelada: ${rows.map((g) => g.numero_guia).join(', ')}`);
    return rows.length;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

let bloqueadoHasta = 0;
// Cuando se leyo bien por ultima vez el Consecutivo de facturas (ms)
let reemplazosLeidosEn = 0;

async function sincronizar({ forzar = false } = {}) {
  if (!habilitado) throw new Error('La conexion con el SAD no esta configurada (faltan SAD_USUARIO y SAD_PASSWORD)');
  if (estado.enCurso) return { enCurso: true };
  // Despues de un usuario o contrasena rechazados se espera una hora antes de
  // volver a intentar, para no bloquear la cuenta en el SAD
  if (bloqueadoHasta > Date.now() && !forzar) {
    throw new Error(`${estado.ultimoError || 'El SAD rechazo el acceso'} (se reintenta a las ${new Date(bloqueadoHasta).toISOString().slice(11, 16)} UTC)`);
  }
  estado.enCurso = true;
  estado.ultimoIntento = new Date().toISOString();
  const inicio = Date.now();
  limiteCiclo = inicio + CICLO_MAX_MS;
  // Cosas que fallaron sin tumbar el ciclo (se muestran en el panel)
  const avisos = [];
  try {
    let filas;
    try {
      estado.paso = 'embarques';
      filas = await leerEmbarquesRecientes(avisos);
    } catch (e) {
      throw new Error(`Leyendo embarques: ${e.message}`);
    }
    const nuevas = await guardarEmbarques(filas);
    // Antes del transito automatico, para que tome los cambios de las viejas
    estado.paso = 'revisando pendientes viejas';
    const revision = await revisarPendientesViejas();
    // Si el listado de canceladas no carga, se intenta en el siguiente ciclo:
    // el detalle de cada factura tambien detecta las cancelaciones
    let canceladas = 0;
    try {
      estado.paso = 'canceladas';
      canceladas = await marcarCanceladas();
    } catch (e) {
      avisos.push(`canceladas: ${e.message}`);
      console.warn('[sad] No se pudo leer el listado de canceladas:', e.message);
    }
    // Reemplazos (Consecutivo de facturas): se leen y se aplican a las guias
    // ANTES del transito automatico, para que la guia nueva no se cree aparte
    // mientras la anterior sigue activa, y antes de eliminar las creadas por
    // el SAD con factura cancelada, para que una guia reemplazada pase a su
    // numero nuevo en vez de borrarse. Si algo de esto falla se anota y el
    // resto del ciclo sigue.
    let reemplazosLeidos = null;
    let reemplazosError = null;
    let reemplazadas = 0;
    // Es la pantalla mas pesada del SAD: se lee cada REEMPLAZOS_CADA_MIN
    // minutos (o al pedir la lectura a mano), no cada 5
    if (!sinTiempo() && (forzar || Date.now() - reemplazosLeidosEn >= REEMPLAZOS_CADA_MIN * 60000)) {
      try {
        estado.paso = 'reemplazos';
        reemplazosLeidos = await leerReemplazos();
        reemplazosLeidosEn = Date.now();
      } catch (e) {
        reemplazosError = e.message;
        avisos.push(`reemplazos: ${e.message}`);
        console.warn('[sad] No se pudieron leer los reemplazos del Consecutivo de facturas:', e.message);
      }
    }
    try {
      // Con lo que ya hay guardado, aunque la lectura de hoy haya fallado.
      // require aqui: guias.js tambien requiere este modulo
      reemplazadas = (await require('./guias').aplicarReemplazosSad()).aplicados.length;
    } catch (e) {
      reemplazosError = reemplazosError || e.message;
      console.warn('[sad] No se pudieron aplicar los reemplazos a las guias:', e.message);
    }
    // Despues de las canceladas: una factura cancelada nunca sale en transito
    estado.paso = 'transito';
    const enTransito = await marcarEnTransito();
    estado.paso = 'detalles de facturas';
    const detalles = await completarDetalles();
    // Camion y chofer de las guias activas que no los tienen. Si
    // falla, se anota y el ciclo sigue.
    let activas = { encontradas: 0, releidas: 0 };
    try {
      estado.paso = 'guias activas';
      activas = await completarGuiasActivas();
    } catch (e) {
      avisos.push(`guias activas: ${e.message}`);
      console.warn('[sad] No se pudieron completar los datos de las guias activas:', e.message);
    }
    // Al final: el detalle tambien puede revelar una cancelacion
    const eliminadas = await eliminarCreadasPorSadCanceladas();
    const resumen = {
      embarques: filas.length, nuevas, canceladas, enTransito, detalles, eliminadas,
      reemplazos: reemplazosLeidos, reemplazadas, reemplazosError,
      activasEncontradas: activas.encontradas, activasReleidas: activas.releidas,
      viejasRevisadas: revision.revisadas, viejasCambiaron: revision.cambiaron, ms: Date.now() - inicio,
      avisos,
    };
    if (sinTiempo()) avisos.push(`la lectura paso de ${CICLO_MAX_MS / 60000} min; lo pendiente sigue en el siguiente ciclo`);
    estado.ultimoExito = new Date().toISOString();
    estado.ultimoError = null;
    estado.ultimoResumen = resumen;
    console.log(
      `[sad] ${filas.length} embarques leidos, ${nuevas} nuevos, ${canceladas} cancelados, ` +
        `${enTransito} puestos en transito, ${eliminadas} eliminadas por cancelacion, ${detalles} detalles, ` +
        `${reemplazosLeidos ? `${reemplazosLeidos.leidos} reemplazos (${reemplazosLeidos.nuevos} nuevos)` : 'reemplazos sin leer'}, ` +
        `${avisos.length ? `avisos: ${avisos.join(' | ')}, ` : ''}` +
        `${reemplazadas} guias reemplazadas, ${activas.encontradas} facturas encontradas por folio, ` +
        `${activas.releidas} detalles releidos, ${resumen.ms} ms`
    );
    return resumen;
  } catch (e) {
    estado.ultimoError = e.message;
    console.error('[sad] Fallo la sincronizacion:', e.message);
    throw e;
  } finally {
    estado.enCurso = false;
    estado.paso = null;
    limiteCiclo = Infinity;
  }
}

// ---------- Carga historica (una sola vez) ----------

// Lee los embarques de los ultimos DIAS_HISTORIAL dias y los guarda como
// historicos. Espera a que termine la lectura normal en curso (comparten la
// sesion del SAD) y la bloquea mientras lee las paginas (un par de minutos).
// Los detalles se completan despues, poco a poco, en cada ciclo normal.
async function cargarHistorial({ dias = DIAS_HISTORIAL } = {}) {
  if (!habilitado) throw new Error('La conexion con el SAD no esta configurada');
  if (estado.historial && estado.historial.enCurso) return estado.historial;
  const d = Math.min(Math.max(Number(dias) || DIAS_HISTORIAL, 3), 120);
  while (estado.enCurso) await new Promise((r) => setTimeout(r, 2000));
  estado.enCurso = true;
  estado.historial = { enCurso: true, dias: d, embarques: 0, nuevas: 0, iniciadoEn: new Date().toISOString() };
  try {
    const limite = hoyMenos(d);
    for (let p = 0; p < MAX_PAGINAS_HISTORIAL; p++) {
      const pag = leerEmbarques(await pagina(`/route/embarque/search/?regs_offset=${p}&regs_display=50`));
      if (!pag.length) break;
      const dentro = pag.filter((f) => !/^\d{4}-\d{2}-\d{2}$/.test(f.fecha) || f.fecha >= limite);
      estado.historial.nuevas += await guardarEmbarques(dentro, { historica: true });
      estado.historial.embarques += dentro.length;
      if (dentro.length < pag.length) break; // ya se paso del limite
    }
    await pool.query(
      `INSERT INTO sad_marcas (clave, valor) VALUES ('carga_historial', $1)
       ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, creado_en = now()`,
      [String(d)]
    );
    estado.historial.terminadoEn = new Date().toISOString();
    console.log(`[sad] Carga historica: ${estado.historial.embarques} embarques de ${d} dias, ${estado.historial.nuevas} facturas nuevas`);
  } catch (e) {
    estado.historial.error = e.message;
    console.error('[sad] Fallo la carga historica:', e.message);
    throw e;
  } finally {
    estado.historial.enCurso = false;
    estado.enCurso = false;
  }
  return estado.historial;
}

// Cuantas guias de aqui todavia esperan sus datos de la carga historica
async function progresoHistorial() {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS pendientes FROM facturas_sad f
      WHERE f.historica AND f.detalle_en IS NULL AND f.venta_id IS NOT NULL AND f.detalle_fallos < 3
        AND EXISTS (SELECT 1 FROM guias g WHERE g.numero_guia = f.numero_guia OR g.complemento = f.numero_guia)`
  );
  return { ...(estado.historial || {}), pendientesDetalle: rows[0].pendientes };
}

async function historialHecho() {
  const { rows } = await pool.query("SELECT 1 FROM sad_marcas WHERE clave = 'carga_historial'");
  return rows.length > 0;
}

function arrancar() {
  if (!habilitado) {
    console.log('[sad] Sin SAD_USUARIO / SAD_PASSWORD: la conexion con el SAD esta apagada');
    return;
  }
  const ciclo = () => sincronizar().catch(() => {});
  // La carga historica ya no corre sola: lo anterior a la fecha de inicio no
  // se sube. Si algun dia se quiere, POST /api/sad/cargar-historial.
  setTimeout(ciclo, 5 * 1000).unref();
  setInterval(ciclo, INTERVALO_MIN * 60 * 1000).unref();
  console.log(`[sad] Conexion con el SAD activa: se lee cada ${INTERVALO_MIN} min`);
}

// ---------- Consultas para el resto del sistema ----------

async function facturaDe(numeroGuia, db = pool) {
  const { rows } = await db.query(
    'SELECT *, (fecha_embarque >= $2::date) AS desde_inicio FROM facturas_sad WHERE numero_guia = $1',
    [numeroGuia, desde()]
  );
  return rows[0] || null;
}

// Aviso al registrar una guia nueva con el escaneo. Nunca bloquea el
// escaneo: el paquete fisico manda, el aviso es para que alguien lo revise.
async function avisoAlRegistrar(numeroGuia) {
  if (!habilitado || !estado.ultimoExito) return null;
  const f = await facturaDe(numeroGuia);
  if (f && f.cancelada) {
    return `La factura ${numeroGuia} esta CANCELADA en el SAD. Revisa que la etiqueta sea la correcta.`;
  }
  if (f) return null;
  // Los folios de cada serie son consecutivos. Solo se avisa si el numero cae
  // dentro de los embarques que ya se leyeron del SAD (no cuentan las
  // canceladas viejas, que llegan sin embarque desde otro listado): uno mas nuevo puede ser una factura
  // de hace un minuto que todavia no se sincroniza, y uno mas viejo queda
  // fuera de los dias que se revisan.
  const m = /^(AN|BN)(\d+)$/.exec(numeroGuia);
  if (!m) return null;
  const { rows } = await pool.query(
    `SELECT MIN(substr(numero_guia, 3)::bigint) AS min, MAX(substr(numero_guia, 3)::bigint) AS max
       FROM facturas_sad
      WHERE numero_guia LIKE $1 AND numero_guia ~ '^(AN|BN)[0-9]+$' AND embarque IS NOT NULL`,
    [m[1] + '%']
  );
  const n = Number(m[2]);
  const { min, max } = rows[0] || {};
  if (min != null && max != null && n >= Number(min) && n <= Number(max)) {
    return `La guia ${numeroGuia} no aparece en el SAD. Revisa que este facturada.`;
  }
  return null;
}

// Guias facturadas que todavia no se escanean: no existen en guias ni como
// numero principal ni como complemento, y su factura no esta cancelada
async function listarPorSalir({ plaza, limit = 500 } = {}) {
  const params = [];
  let filtro = '';
  if (plaza) {
    if (!['MTY', 'CDMX'].includes(plaza)) throw new Error('Plaza invalida, usa MTY o CDMX');
    params.push(plaza);
    filtro = `AND f.plaza_origen = $${params.length}`;
  }
  params.push(Math.min(Number(limit) || 500, 2000));
  // Conteo por plaza aparte de la lista: la lista lleva tope, el conteo no
  const { rows: conteo } = await pool.query(
    `SELECT f.plaza_origen, COUNT(*)::int AS n
       FROM facturas_sad f
      WHERE NOT f.cancelada AND NOT f.historica
        -- Si el SAD ya la tiene en camino, no esta "por salir"
        AND (f.estatus_sad IS NULL OR f.estatus_sad <> ALL($1::text[]))
        AND f.fecha_embarque >= $2::date
        AND NOT EXISTS (SELECT 1 FROM guias g WHERE g.numero_guia = f.numero_guia OR g.complemento = f.numero_guia)
      GROUP BY f.plaza_origen`,
    [ESTATUS_YA_SALIO, desde()]
  );
  const porPlaza = { MTY: 0, CDMX: 0 };
  for (const c of conteo) porPlaza[c.plaza_origen] = c.n;
  const { rows } = await pool.query(
    `SELECT f.numero_guia, f.plaza_origen, f.embarque, f.cliente, f.destinatario, f.destinatario_sucursal,
            f.tipo_entrega, f.telefono, f.estatus_sad, f.fecha_embarque::text AS fecha_embarque,
            COALESCE(f.registrada_en, f.visto_en) AS facturada_en
       FROM facturas_sad f
      WHERE NOT f.cancelada AND NOT f.historica
        AND (f.estatus_sad IS NULL OR f.estatus_sad <> ALL($${params.length + 1}::text[]))
        AND f.fecha_embarque >= $${params.length + 2}::date
        AND NOT EXISTS (SELECT 1 FROM guias g WHERE g.numero_guia = f.numero_guia OR g.complemento = f.numero_guia)
        ${filtro}
      ORDER BY COALESCE(f.registrada_en, f.visto_en) ASC
      LIMIT $${params.length}`,
    [...params, ESTATUS_YA_SALIO, desde()]
  );
  return {
    sincronizacion: estadoSincronizacion(),
    historial: await progresoHistorial(),
    conteo: { total: porPlaza.MTY + porPlaza.CDMX, ...porPlaza },
    guias: rows,
  };
}

// Guias que existen en el sistema y cuya factura se cancelo en el SAD, sin
// revisar todavia. No se borran ni se mueven solas: un administrador decide
// (cancelar la guia con su numero nuevo, eliminarla o dejarla como esta).
// Cuenta tanto el numero principal como el complemento.
async function listarCanceladasConGuia({ limit = 200 } = {}) {
  const { rows } = await pool.query(
    `SELECT g.numero_guia, f.numero_guia AS factura, g.estatus, g.actualizado_en, f.cliente,
            COALESCE(f.cancelada_en, f.actualizado_en) AS cancelada_en
       FROM facturas_sad f
       JOIN guias g ON g.numero_guia = f.numero_guia OR g.complemento = f.numero_guia
      WHERE f.cancelada AND f.cancelacion_revisada_en IS NULL
        AND f.fecha_embarque >= $2::date
      ORDER BY COALESCE(f.cancelada_en, f.actualizado_en) DESC
      LIMIT $1`,
    [Math.min(Number(limit) || 200, 1000), desde()]
  );
  return { total: rows.length, guias: rows };
}

async function marcarCancelacionRevisada(factura, usuario) {
  const { rows } = await pool.query(
    `UPDATE facturas_sad SET cancelacion_revisada_en = $2, cancelacion_revisada_por = $3
      WHERE numero_guia = $1 AND cancelada
      RETURNING numero_guia, cancelacion_revisada_en, cancelacion_revisada_por`,
    [factura, new Date(), usuario]
  );
  if (!rows[0]) throw new Error('Esa factura no esta cancelada en el SAD');
  return rows[0];
}

module.exports = {
  habilitado,
  cargarHistorial,
  listarCanceladasConGuia,
  marcarCancelacionRevisada,
  initSad,
  arrancar,
  sincronizar,
  estadoSincronizacion,
  facturaDe,
  avisoAlRegistrar,
  listarPorSalir,
  // Para pruebas
  leerEmbarques,
  leerCanceladas,
  leerVenta,
  leerEmbarque,
  leerConsecutivoSad,
  leerBusquedaVentas,
  completarGuiasActivas,
};
