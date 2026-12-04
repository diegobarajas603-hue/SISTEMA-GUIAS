const { pool } = require('./db');
const sad = require('./sad');
const reemplazos = require('./reemplazos');
const {
  PLAZAS,
  ACCIONES,
  ESTATUS,
  plazaDeEstatus,
  eventoDeEstatus,
  otraPlaza,
  enTransitoA,
  enBodega,
  enRutaEntrega,
  entregado,
} = require('./estatus');

const MODOS = ['bodega', 'domicilio', 'ocurre'];

function now() {
  return new Date();
}

// Acciones que no representan un escaneo con estatus propio: se ignoran al
// reconstruir la pila de escaneos vigentes para revertir.
const ACCIONES_ADMINISTRATIVAS = [
  ACCIONES.ESCANEO_REPETIDO,
  ACCIONES.CORRECCION,
  ACCIONES.CAMBIO_NUMERO,
  ACCIONES.COMPLEMENTO,
];

async function registrarEvento(numeroGuia, accion, estatus, plaza, descripcion, db = pool, usuario = null, idEscaneo = null) {
  await db.query(
    'INSERT INTO eventos (numero_guia, accion, estatus, plaza, descripcion, creado_en, usuario, id_escaneo) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [numeroGuia, accion, estatus, plaza, descripcion, now(), usuario, idEscaneo]
  );
}

// Columnas que se insertan en eventos desde las consultas combinadas de abajo
const COLUMNAS_EVENTO = 'numero_guia, accion, estatus, plaza, descripcion, creado_en, usuario, id_escaneo';

// Cambia la guia de estatus y registra el evento en UNA sola consulta.
//
// Antes eran dos viajes a la base de datos (UPDATE y luego INSERT); con la
// base en otro servidor cada viaje cuesta lo mismo que la consulta, asi que
// juntarlos recorta a la mitad el tiempo de escritura de cada escaneo. Ambas
// partes viven en la misma sentencia: o se aplican las dos o ninguna.
//
// origen/destino solo se tocan cuando se mandan (una salida los fija; una
// llegada o una entrega los deja como estan).
async function moverGuia(numeroGuia, { estatus, origen = null, destino = null }, evento, usuario, idEscaneo) {
  const { rows } = await pool.query(
    `WITH g AS (
       UPDATE guias
          SET estatus = $2, actualizado_en = $3, estatus_desde = $3,
              origen = COALESCE($4, origen), destino = COALESCE($5, destino)
        WHERE numero_guia = $1
        RETURNING *
     ), e AS (
       INSERT INTO eventos (${COLUMNAS_EVENTO})
       SELECT g.numero_guia, $6, $2, $7, $8, $3, $9, $10 FROM g
     )
     SELECT * FROM g`,
    [numeroGuia, estatus, now(), origen, destino, evento.accion, evento.plaza, evento.descripcion, usuario, idEscaneo]
  );
  return rows[0];
}

// Da de alta una guia nueva y registra su salida, tambien en una sola consulta
async function crearGuiaConSalida(numeroGuia, plaza, destino, evento, usuario, idEscaneo) {
  const estatus = enTransitoA(destino);
  const { rows } = await pool.query(
    `WITH g AS (
       INSERT INTO guias (numero_guia, origen, destino, estatus, creado_en, actualizado_en, estatus_desde)
       VALUES ($1, $2, $3, $4, $5, $5, $5)
       ON CONFLICT (numero_guia) DO NOTHING
       RETURNING *
     ), e AS (
       INSERT INTO eventos (${COLUMNAS_EVENTO})
       SELECT g.numero_guia, $6, $4, $2, $7, $5, $8, $9 FROM g
     )
     SELECT * FROM g`,
    [numeroGuia, plaza, destino, estatus, now(), evento.accion, evento.descripcion, usuario, idEscaneo]
  );
  return rows[0];
}

// Da de alta una guia que LLEGA sin haberse escaneado su salida, cuando el
// SAD confirma que existe (ya se facturo y embarco en la otra plaza). Quedan
// dos movimientos en una sola consulta: la salida de la plaza de origen, con
// la hora del SAD, y la llegada con este escaneo. Asi el historial, el rastreo
// del cliente, los reportes y "revertir ultimo escaneo" ven una guia normal.
async function crearGuiaConLlegada(numeroGuia, origen, plaza, horaSalida, descripcionLlegada, usuario, idEscaneo) {
  const ahora = now();
  const salida = horaSalida && new Date(horaSalida) < ahora ? new Date(horaSalida) : ahora;
  const { rows } = await pool.query(
    `WITH g AS (
       INSERT INTO guias (numero_guia, origen, destino, estatus, creado_en, actualizado_en, estatus_desde)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (numero_guia) DO NOTHING
       RETURNING *
     ), e AS (
       INSERT INTO eventos (${COLUMNAS_EVENTO})
       SELECT g.numero_guia, $7, $8, $2, $9, $5, 'SAD', NULL FROM g
       UNION ALL
       SELECT g.numero_guia, $10, $4, $3, $11, $6, $12, $13 FROM g
     )
     SELECT * FROM g`,
    [
      numeroGuia, origen, plaza, enBodega(plaza), salida, ahora,
      ACCIONES.SALIDA, enTransitoA(plaza), `Salio de bodega ${origen} con destino a ${plaza} (registrado en el SAD)`,
      ACCIONES.LLEGADA, descripcionLlegada, usuario, idEscaneo,
    ]
  );
  return rows[0];
}

// Tipo de resultado que corresponde a cada accion (lo que el panel usa para
// el titulo de la card y el sonido)
const TIPO_DE_ACCION = {
  [ACCIONES.SALIDA]: 'salida',
  [ACCIONES.LLEGADA]: 'llegada',
  [ACCIONES.RUTA_ENTREGA]: 'ruta',
  [ACCIONES.ENTREGA]: 'entregado',
  [ACCIONES.ESCANEO_REPETIDO]: 'repetido',
};

// Si un escaneo con este id ya se aplico, devuelve el mismo resultado que se
// dio entonces. Es lo que hace seguro reintentar: el panel reenvia un escaneo
// cuando no recibio respuesta, pero no sabe si el servidor lo alcanzo a
// procesar; sin esto, reenviar una llegada la convertiria en una salida.
async function resultadoPrevio(idEscaneo) {
  const { rows } = await pool.query(
    `SELECT e.accion, e.descripcion, g.*
       FROM eventos e JOIN guias g ON g.numero_guia = e.numero_guia
      WHERE e.id_escaneo = $1`,
    [idEscaneo]
  );
  if (!rows[0]) return null;
  const { accion, descripcion, ...guia } = rows[0];
  return { guia, tipo: TIPO_DE_ACCION[accion] || 'repetido', mensaje: descripcion, yaAplicado: true };
}

// Id de escaneo que manda el panel: se acepta solo con forma de identificador
const FORMATO_ID_ESCANEO = /^[A-Za-z0-9_-]{8,64}$/;
function normalizarIdEscaneo(id) {
  const v = String(id || '').trim();
  return FORMATO_ID_ESCANEO.test(v) ? v : null;
}

async function obtenerGuia(numeroGuia, db = pool) {
  const { rows } = await db.query('SELECT * FROM guias WHERE numero_guia = $1', [numeroGuia]);
  return rows[0];
}

// Busca una guia por su numero principal o por su numero de complemento, de
// modo que cualquiera de los dos numeros sirva para rastrear y escanear.
async function buscarGuia(numero, db = pool) {
  const { rows } = await db.query('SELECT * FROM guias WHERE numero_guia = $1 OR complemento = $1', [numero]);
  return rows[0];
}

const FORMATO_NUMERO = /^[A-Z0-9-]{3,40}$/;

function normalizarNumero(numero, etiqueta) {
  const n = String(numero || '').trim().toUpperCase();
  if (!FORMATO_NUMERO.test(n)) {
    throw new Error(`${etiqueta} invalido: usa de 3 a 40 letras, numeros o guiones`);
  }
  return n;
}

// El motivo es obligatorio en las acciones que no se pueden deshacer
// (eliminar, cancelar y registrar un complemento). Se exige algo escrito de verdad: un motivo de dos
// letras no le sirve a nadie que revise la bitacora meses despues.
const MOTIVO_MINIMO = 5;
const MOTIVO_MAXIMO = 500;

function normalizarMotivo(motivo, accion) {
  const m = String(motivo == null ? '' : motivo).trim().replace(/\s+/g, ' ');
  if (!m) throw new Error(`Escribe el motivo de la ${accion}`);
  if (m.length < MOTIVO_MINIMO) {
    throw new Error(`El motivo de la ${accion} es muy corto: explica en pocas palabras que paso`);
  }
  return m.slice(0, MOTIVO_MAXIMO);
}

// Deja constancia de una eliminacion o una cancelacion. Se escribe dentro de
// la misma transaccion que la accion: o quedan las dos, o no queda ninguna.
async function registrarBitacora(db, datos) {
  await db.query(
    `INSERT INTO bitacora (tipo, numero_guia, numero_nuevo, motivo, usuario, estatus, complemento, eventos, creado_en)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      datos.tipo,
      datos.numeroGuia,
      datos.numeroNuevo || null,
      datos.motivo,
      datos.usuario || null,
      datos.estatus || null,
      datos.complemento || null,
      datos.eventos == null ? null : datos.eventos,
      now(),
    ]
  );
}

// Historial de eliminaciones y cancelaciones, del mas reciente al mas antiguo.
// El nombre visible del responsable sale de usuarios con un LEFT JOIN: si la
// cuenta se borro, queda al menos el login que hizo la accion.
async function listarBitacora({ tipo, buscar, limit = 200 } = {}) {
  const cond = [];
  const params = [];
  if (tipo === 'ELIMINACION' || tipo === 'CANCELACION' || tipo === 'COMPLEMENTO') {
    params.push(tipo);
    cond.push(`b.tipo = $${params.length}`);
  }
  if (buscar) {
    params.push('%' + String(buscar).trim().toUpperCase() + '%');
    cond.push(`(b.numero_guia LIKE $${params.length} OR b.numero_nuevo LIKE $${params.length})`);
  }
  params.push(Math.min(Number(limit) || 200, 500));
  const { rows } = await pool.query(
    `SELECT b.id, b.tipo, b.numero_guia, b.numero_nuevo, b.motivo, b.usuario,
            COALESCE(u.nombre, b.usuario) AS responsable,
            b.estatus, b.complemento, b.eventos, b.creado_en
       FROM bitacora b LEFT JOIN usuarios u ON u.usuario = b.usuario
      ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''}
      ORDER BY b.id DESC LIMIT $${params.length}`,
    params
  );
  return rows;
}

// Cuantas eliminaciones y cancelaciones hay, para rotular la pantalla
async function resumenBitacora() {
  const { rows } = await pool.query('SELECT tipo, COUNT(*)::int AS total FROM bitacora GROUP BY tipo');
  const r = { ELIMINACION: 0, CANCELACION: 0, COMPLEMENTO: 0 };
  for (const f of rows) r[f.tipo] = f.total;
  return {
    eliminaciones: r.ELIMINACION,
    cancelaciones: r.CANCELACION,
    complementos: r.COMPLEMENTO,
    total: r.ELIMINACION + r.CANCELACION + r.COMPLEMENTO,
  };
}

function normalizarEstatus(estatus) {
  const e = String(estatus || '').trim().toUpperCase();
  if (!ESTATUS.includes(e)) throw new Error(`Estatus invalido para la guia nueva: ${estatus}`);
  return e;
}

// Rechaza un numero que ya este ocupado como numero principal o complemento
async function verificarNumeroDisponible(numero, db) {
  const { rows } = await db.query('SELECT numero_guia FROM guias WHERE numero_guia = $1 OR complemento = $1', [
    numero,
  ]);
  if (rows.length) throw new Error(`El numero ${numero} ya esta en uso por la guia ${rows[0].numero_guia}`);
}

async function obtenerHistorial(numeroGuia) {
  const { rows } = await pool.query(
    // El nombre del operador se toma de la tabla de usuarios; si esa cuenta ya
    // no existe (o el evento es anterior a que se registrara quien escanea) se
    // queda en NULL y la interfaz lo muestra como "sin registrar".
    `SELECT e.accion, e.estatus, e.plaza, e.descripcion, e.revertido, e.usuario,
            COALESCE(u.nombre, e.usuario) AS operador, e.creado_en
       FROM eventos e LEFT JOIN usuarios u ON u.usuario = e.usuario
      -- Por fecha, no por orden de insercion: las notas administrativas
      -- (correcciones, complementos) se escriben con la fecha del momento,
      -- asi que ordenar por id dejaba la historia salteada en el tiempo. El
      -- id solo desempata cuando dos eventos caen en el mismo instante.
      WHERE e.numero_guia = $1 ORDER BY e.creado_en DESC, e.id DESC`,
    [numeroGuia]
  );
  return rows;
}

// Prefijo del numero de guia segun la plaza de la que sale:
// AN = salidas de MTY, BN = salidas de CDMX.
const PREFIJO_PLAZA = { MTY: 'AN', CDMX: 'BN' };

// Valida que una guia pueda REGISTRAR SU SALIDA desde la plaza indicada.
// (Las llegadas y entregas no pasan por aqui: una AN si se escanea en CDMX
// para darle llegada o entregarla, porque ahi termina su recorrido.)
function validarPrefijoSalida(numeroGuia, plaza) {
  const propio = PREFIJO_PLAZA[plaza];
  const otro = PREFIJO_PLAZA[otraPlaza(plaza)];
  if (numeroGuia.startsWith(propio)) return;
  if (numeroGuia.startsWith(otro)) {
    throw new Error(
      `La guia ${numeroGuia} es una salida de ${otraPlaza(plaza)} (prefijo ${otro}); no se puede registrar como salida de ${plaza}`
    );
  }
  throw new Error(`Numero de guia invalido: las salidas de ${plaza} empiezan con ${propio}`);
}

// Cuantos digitos lleva cada serie despues del prefijo. Hoy las AN tienen 6
// (AN819249) y las BN 7 (BN1022829); se acepta uno mas para cuando los
// folios del SAD crezcan. Un numero mas corto es una captura mal hecha: el
// 26-nov se dieron de alta AN81990..AN81999 (un digito menos) y se quedaron
// "en transito" para siempre.
const DIGITOS_SERIE = { AN: [6, 7], BN: [7, 8] };

// Solo al dar de alta una guia nueva: las que ya existen se siguen moviendo
// aunque su numero no cumpla
function validarDigitosNueva(numeroGuia) {
  const m = /^(AN|BN)(.*)$/.exec(numeroGuia);
  if (!m) return;
  const [min, max] = DIGITOS_SERIE[m[1]];
  if (!new RegExp(`^\\d{${min},${max}}$`).test(m[2])) {
    throw new Error(
      `Numero de guia invalido: ${numeroGuia}. Las guias ${m[1]} llevan ${min} digitos despues de ${m[1]} ` +
        `(por ejemplo ${m[1] === 'AN' ? 'AN819249' : 'BN1022829'}). Revisa que se haya leido completo.`
    );
  }
}

// Plaza de la que sale una guia: la dice el prefijo (AN = MTY, BN = CDMX) y,
// en guias antiguas sin prefijo, la columna origen.
function plazaDeSalida(numeroGuia, guia) {
  for (const plaza of PLAZAS) {
    if (numeroGuia.startsWith(PREFIJO_PLAZA[plaza])) return plaza;
  }
  return guia && guia.origen;
}

const fmtFechaHora = new Intl.DateTimeFormat('es-MX', {
  timeZone: 'America/Mexico_City',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function fechaHora(fecha) {
  return fecha ? fmtFechaHora.format(new Date(fecha)) : null;
}

async function marcarSalida(numeroGuia, plaza, destino, usuario, idEscaneo) {
  validarPrefijoSalida(numeroGuia, plaza);
  const descripcion = `Salio de bodega ${plaza} con destino a ${destino}`;
  const guia = await moverGuia(
    numeroGuia,
    { estatus: enTransitoA(destino), origen: plaza, destino },
    { accion: ACCIONES.SALIDA, plaza, descripcion },
    usuario,
    idEscaneo
  );
  return { guia, tipo: 'salida', mensaje: descripcion };
}

// Escaneo inteligente: segun la plaza donde se escanea, el modo de operacion y
// el estado actual de la guia, decide automaticamente que significa el escaneo.
//
// Modo "bodega" (transito MTY <-> CDMX), estando en la plaza P (la otra es Q):
//  - La guia no existe          -> se registra y sale de P hacia Q (EN_TRANSITO_A_Q)
//  - EN_TRANSITO_A_P            -> llego: queda en bodega de P (EN_BODEGA_P)
//  - EN_BODEGA_P, siendo la guia una salida de P
//                               -> vuelve a salir de P hacia Q (EN_TRANSITO_A_Q)
//  - EN_BODEGA_P, siendo P su destino
//                               -> error: ahi termina su viaje; lo que sigue es
//                                  entregarla (modo domicilio u ocurre)
//  - EN_RUTA_ENTREGA_P          -> regreso de un intento de entrega (EN_BODEGA_P)
//  - ENTREGADO_*                -> error: la guia ya termino su recorrido; el
//                                  escaneo se rechaza y no cambia nada
//  - EN_TRANSITO_A_Q            -> escaneo repetido: ya se registro su salida, no cambia
//  - EN_BODEGA_Q / EN_RUTA_ENTREGA_Q, siendo la guia una salida de P (AN en
//    MTY, BN en CDMX)          -> error: la guia ya llego a su destino Q; el
//                                  escaneo se rechaza y no cambia nada
//  - EN_BODEGA_Q / EN_RUTA_ENTREGA_Q, siendo la guia una salida de Q
//                               -> llego a P sin escaneo de salida en Q: queda EN_BODEGA_P
//
// Modo "domicilio" (entrega a domicilio), estando en la plaza P:
//  - EN_BODEGA_P                -> paquete en ruta de entrega (EN_RUTA_ENTREGA_P)
//  - EN_RUTA_ENTREGA_P          -> entregado a domicilio (ENTREGADO_P)
//  - EN_TRANSITO_A_P            -> error: primero debe registrarse la llegada
//                                  escaneando en modo bodega
//
// Modo "ocurre" (el cliente recoge en bodega), estando en la plaza P:
//  - EN_BODEGA_P                -> entregado en ocurre (ENTREGADO_P)
//  - EN_TRANSITO_A_P            -> error: primero debe registrarse la llegada
//                                  escaneando en modo bodega
//  - EN_RUTA_ENTREGA_P          -> error: el paquete anda en reparto; primero
//                                  debe registrarse su regreso a bodega
//
// opciones.idEscaneo: id unico que manda el panel por cada escaneo (se guarda
// en el evento). opciones.reintento: el panel esta reenviando un escaneo del
// que no recibio respuesta; si ya se aplico, se devuelve el resultado de
// entonces sin volver a moverla.
//
// Cada escaneo cuesta dos viajes a la base de datos: buscar la guia y
// aplicar el movimiento (guia + evento en una sola consulta).
async function escanearGuia(numeroGuia, plaza, modo = 'bodega', usuario = null, opciones = {}) {
  if (!PLAZAS.includes(plaza)) throw new Error('Plaza invalida, usa MTY o CDMX');
  if (!MODOS.includes(modo)) throw new Error('Modo invalido, usa bodega, domicilio u ocurre');
  const idEscaneo = normalizarIdEscaneo(opciones.idEscaneo);
  if (idEscaneo && opciones.reintento) {
    const previo = await resultadoPrevio(idEscaneo);
    if (previo) return previo;
  }
  if (modo !== 'bodega') return escanearEntrega(numeroGuia, plaza, modo, usuario, idEscaneo);

  const destino = otraPlaza(plaza);
  // Si se escanea el numero de complemento, se opera sobre la guia principal;
  // si es una etiqueta que el SAD reemplazo, sobre la guia nueva
  const guia = await buscarGuiaOReemplazo(numeroGuia);
  if (guia) numeroGuia = guia.numero_guia;

  if (!guia) {
    // Antes que nada: un numero con digitos de menos o de mas no se da de alta
    validarDigitosNueva(numeroGuia);
    // Una guia de la otra plaza (una BN escaneada en MTY) que nunca se
    // escaneo al salir: si el SAD la tiene facturada, ya viene embarcada y
    // este escaneo es su LLEGADA. Sin factura en el SAD se rechaza como antes,
    // para que un numero mal capturado no se registre.
    const origenSerie = plazaDeSalida(numeroGuia, null);
    if (origenSerie && origenSerie !== plaza) {
      const factura = await sad.facturaDe(numeroGuia).catch(() => null);
      if (factura && !factura.cancelada) {
        const descripcion = `Llego a bodega ${plaza} (sin escaneo de salida de ${origenSerie}; salida tomada del SAD)`;
        const g = await crearGuiaConLlegada(
          numeroGuia, origenSerie, plaza, factura.registrada_en || factura.visto_en, descripcion, usuario, idEscaneo
        );
        // La sincronizacion con el SAD la dio de alta en ese mismo instante:
        // se vuelve a evaluar el escaneo con la guia ya existente
        if (!g) return escanearGuia(numeroGuia, plaza, modo, usuario, { ...opciones, reintento: false });
        return { guia: g, tipo: 'llegada', mensaje: descripcion };
      }
      if (factura && factura.cancelada) {
        throw new Error(
          `La guia ${numeroGuia} es una salida de ${origenSerie} y su factura esta CANCELADA en el SAD: no se registra su llegada. Revisa la etiqueta.`
        );
      }
      if (sad.habilitado) {
        throw new Error(
          `La guia ${numeroGuia} es una salida de ${origenSerie} y no aparece en el SAD: no se puede registrar su llegada a ${plaza}. ` +
            `Revisa el numero; si se acaba de facturar, espera unos minutos a que se lea el SAD.`
        );
      }
    }
    // Registrar una guia nueva es registrar su salida: el prefijo debe
    // corresponder a la plaza (AN sale de MTY, BN sale de CDMX)
    validarPrefijoSalida(numeroGuia, plaza);
    const descripcion = `Salio de bodega ${plaza} con destino a ${destino}`;
    const nueva = await crearGuiaConSalida(numeroGuia, plaza, destino, { accion: ACCIONES.SALIDA, descripcion }, usuario, idEscaneo);
    // Igual que arriba: si la sincronizacion la creo en ese instante, se
    // evalua de nuevo (sera un escaneo repetido de su salida)
    if (!nueva) return escanearGuia(numeroGuia, plaza, modo, usuario, { ...opciones, reintento: false });
    // nueva: el escaneo dio de alta la guia; el servidor la coteja con el SAD
    return { guia: nueva, tipo: 'salida', mensaje: descripcion, nueva: true };
  }

  if (guia.estatus === enTransitoA(plaza)) {
    const descripcion = `Llego a bodega ${plaza}`;
    const g = await moverGuia(numeroGuia, { estatus: enBodega(plaza) }, { accion: ACCIONES.LLEGADA, plaza, descripcion }, usuario, idEscaneo);
    return { guia: g, tipo: 'llegada', mensaje: descripcion };
  }

  // Una guia tiene un solo viaje: sale de su plaza de origen, se entrega en
  // la otra y ahi termina. Entregada, ya no se mueve con ningun escaneo.
  if (guia.estatus === entregado(plaza) || guia.estatus === entregado(destino)) {
    const plazaEntrega = plazaDeEstatus(guia.estatus);
    const desde = fechaHora(guia.estatus_desde);
    throw new Error(
      `La guia ${numeroGuia} ya fue entregada en ${plazaEntrega}${desde ? ` el ${desde}` : ''}: su recorrido termino. ` +
        `Si el escaneo de entrega fue un error, pide a un administrador que lo corrija.`
    );
  }

  if (guia.estatus === enBodega(plaza)) {
    // En bodega de su destino la guia ya no sale hacia ningun lado: lo que
    // sigue es entregarla (domicilio u ocurre), no volverla a embarcar.
    if (plazaDeSalida(numeroGuia, guia) !== plaza) {
      const desde = fechaHora(guia.estatus_desde);
      throw new Error(
        `La guia ${numeroGuia} esta en bodega ${plaza}${desde ? ` desde el ${desde}` : ''} y ${plaza} es su destino: ` +
          `ya no sale hacia ${destino}. Para entregarla, escaneala en modo domicilio u ocurre.`
      );
    }
    return marcarSalida(numeroGuia, plaza, destino, usuario, idEscaneo);
  }

  if (guia.estatus === enRutaEntrega(plaza)) {
    const descripcion = `Regreso a bodega ${plaza} (entrega no completada)`;
    const g = await moverGuia(numeroGuia, { estatus: enBodega(plaza) }, { accion: ACCIONES.LLEGADA, plaza, descripcion }, usuario, idEscaneo);
    return { guia: g, tipo: 'llegada', mensaje: descripcion };
  }

  if (guia.estatus === enTransitoA(destino)) {
    const descripcion = `Escaneo repetido en bodega ${plaza}: el envio ya salio con destino a ${destino}`;
    await registrarEvento(numeroGuia, ACCIONES.ESCANEO_REPETIDO, guia.estatus, plaza, descripcion, pool, usuario, idEscaneo);
    return { guia, tipo: 'repetido', mensaje: descripcion };
  }

  // EN_BODEGA_Q o EN_RUTA_ENTREGA_Q.
  //
  // Si la guia es una salida de P (una AN escaneada en MTY, una BN en CDMX),
  // su recorrido termina en Q: ya llego a su destino y un escaneo en P no la
  // puede "regresar" a bodega P. Caso real: una AN sale de MTY, en CDMX le
  // dan llegada y alguien la vuelve a escanear en MTY; antes quedaba
  // EN_BODEGA_MTY cuando el paquete estaba en CDMX. Se rechaza sin tocar nada.
  if (plazaDeSalida(numeroGuia, guia) === plaza) {
    const donde =
      guia.estatus === enRutaEntrega(destino) ? `en ruta de entrega en ${destino}` : `en bodega ${destino}`;
    const desde = fechaHora(guia.estatus_desde);
    throw new Error(
      `La guia ${numeroGuia} ya esta ${donde}${desde ? ` desde el ${desde}` : ''}. ` +
        `Es una salida de ${plaza} y su recorrido termina en ${destino}: no se le puede dar llegada en ${plaza}. ` +
        `Si el paquete de verdad esta en ${plaza}, pide a un administrador que corrija el ultimo escaneo.`
    );
  }

  // La guia es una salida de Q: aparecio en P sin los escaneos previos en Q
  const descripcion = `Llego a bodega ${plaza} (sin registro de salida de bodega ${destino})`;
  const g = await moverGuia(
    numeroGuia,
    { estatus: enBodega(plaza), origen: destino, destino: plaza },
    { accion: ACCIONES.LLEGADA, plaza, descripcion },
    usuario,
    idEscaneo
  );
  return { guia: g, tipo: 'llegada', mensaje: descripcion };
}

// Escaneos de entrega (a domicilio o en ocurre) en la plaza donde esta el paquete
async function escanearEntrega(numeroGuia, plaza, modo, usuario = null, idEscaneo = null) {
  // Si se escanea el numero de complemento, se opera sobre la guia principal;
  // si es una etiqueta que el SAD reemplazo, sobre la guia nueva
  const guia = await buscarGuiaOReemplazo(numeroGuia);
  if (!guia) throw new Error('Guia no registrada; escaneala primero en modo bodega');
  numeroGuia = guia.numero_guia;

  // La entrega exige que la llegada ya este registrada: si viene en transito,
  // primero hay que escanearla en modo bodega para darle llegada.
  if (guia.estatus === enTransitoA(plaza)) {
    throw new Error(
      `La guia viene en transito a ${plaza} y aun no se registra su llegada. Escaneala primero en modo bodega para darle llegada a ${plaza}.`
    );
  }

  if (guia.estatus === entregado(plaza) || guia.estatus === entregado(otraPlaza(plaza))) {
    const descripcion = 'Escaneo repetido: el envio ya fue entregado';
    await registrarEvento(numeroGuia, ACCIONES.ESCANEO_REPETIDO, guia.estatus, plaza, descripcion, pool, usuario, idEscaneo);
    return { guia, tipo: 'repetido', mensaje: descripcion };
  }

  if (modo === 'domicilio' && guia.estatus === enBodega(plaza)) {
    const descripcion = `Paquete en ruta de entrega en ${plaza}`;
    const g = await moverGuia(numeroGuia, { estatus: enRutaEntrega(plaza) }, { accion: ACCIONES.RUTA_ENTREGA, plaza, descripcion }, usuario, idEscaneo);
    return { guia: g, tipo: 'ruta', mensaje: descripcion };
  }

  if (modo === 'domicilio' && guia.estatus === enRutaEntrega(plaza)) {
    const descripcion = `Entregado a domicilio en ${plaza}`;
    const g = await moverGuia(numeroGuia, { estatus: entregado(plaza) }, { accion: ACCIONES.ENTREGA, plaza, descripcion }, usuario, idEscaneo);
    return { guia: g, tipo: 'entregado', mensaje: descripcion };
  }

  // Ocurre solo aplica a paquetes que estan fisicamente en la bodega: si el
  // paquete anda en ruta de entrega a domicilio, primero debe registrarse su
  // regreso a bodega (escaneo en modo bodega) y despues entregarse en ocurre.
  if (modo === 'ocurre' && guia.estatus === enRutaEntrega(plaza)) {
    throw new Error(
      `La guia esta en ruta de entrega a domicilio en ${plaza}. Si el paquete regreso a bodega, escaneala primero en modo bodega para registrar el regreso y despues entregala en ocurre.`
    );
  }

  if (modo === 'ocurre' && guia.estatus === enBodega(plaza)) {
    const descripcion = `Entregado en ocurre (bodega ${plaza})`;
    const g = await moverGuia(numeroGuia, { estatus: entregado(plaza) }, { accion: ACCIONES.ENTREGA, plaza, descripcion }, usuario, idEscaneo);
    return { guia: g, tipo: 'entregado', mensaje: descripcion };
  }

  throw new Error(`La guia no esta disponible para entrega en ${plaza} (estatus actual: ${guia.estatus})`);
}

// Revierte el ultimo escaneo que cambio el estatus de la guia, regresandola
// al estatus que tenia antes (accion de administrador). El escaneo revertido
// no se borra del historial: se agrega un evento CORRECCION que documenta
// quien lo revirtio y que quedo deshecho.
//
// Ademas acepta una resolucion opcional que documenta que paso con la guia
// (caso tipico: el cliente no pago y la entrega no se completo):
//  - { tipo: 'cancelada', numero }   la guia se cancelo y se emitio una nueva:
//    la guia toma el numero nuevo conservando todo su historial, y el numero
//    anterior queda registrado (columna numero_anterior + evento CAMBIO_NUMERO).
//    Admite ademas:
//      · estatus: estatus con el que arranca la guia nueva. Si se indica, no se
//        deshace el ultimo escaneo (el estatus lo define el administrador) y se
//        deja en el historial el movimiento equivalente.
//      · tipoEntrega: 'ocurre' o 'domicilio'; obligatorio si el estatus elegido
//        es ENTREGADO_*, para que el historial diga como se entrego.
//      · conservarComplemento: por omision la guia nueva arranca SIN el
//        complemento de la cancelada, porque ese numero pertenecia a la guia
//        que se cancelo; con true se traslada a la guia nueva.
//  - { tipo: 'complemento', numero } se emitio un complemento: la guia
//    anterior deja de estar activa y solo queda la del complemento, que toma
//    todo el historial y registra de que guia viene (columna numero_anterior
//    + evento COMPLEMENTO). El numero anterior ya no se puede escanear.
// Todo ocurre en una sola transaccion: si algo falla, no se revierte nada.
// `usuario` es el login (queda en la columna usuario de cada evento, que es
// por la que se cruza con la tabla de usuarios); `nombre` es como se llama la
// persona y es lo que se escribe en las notas del historial, para que quien
// lea "Correccion de ..." sepa de quien se trata sin conocer los logins.
async function revertirUltimoEscaneo(numeroGuia, usuario, resolucion = null, nombre = null) {
  const quien = nombre || usuario;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const guia = await obtenerGuia(numeroGuia, client);
    if (!guia) throw new Error('Guia no encontrada');

    const { rows: eventos } = await client.query(
      'SELECT id, accion, estatus, plaza, descripcion FROM eventos WHERE numero_guia = $1 AND NOT revertido ORDER BY id ASC',
      [numeroGuia]
    );

    // Pila de escaneos vigentes: los ya revertidos (marcados al corregir o por
    // las migraciones) quedan fuera, de modo que revertir varias veces sigue
    // caminando hacia atras en el historial (no rebota).
    const pila = eventos.filter((ev) => !ACCIONES_ADMINISTRATIVAS.includes(ev.accion));
    if (!resolucion && pila.length < 2) {
      throw new Error('No hay un estatus anterior: ese fue el escaneo con el que se registro la guia');
    }

    // Al cancelar se puede fijar a mano el estatus con el que arranca la guia
    // nueva. En ese caso no se deshace el ultimo escaneo: el estatus lo decide
    // el administrador y no la reconstruccion del historial.
    const cancelada = resolucion && resolucion.tipo === 'cancelada';
    const esComplemento = resolucion && resolucion.tipo === 'complemento';
    const estatusElegido = cancelada && resolucion.estatus ? normalizarEstatus(resolucion.estatus) : null;
    // Cancelar una guia es irreversible para el numero anterior: exige motivo,
    // igual que eliminar
    if (estatusElegido && estatusElegido.startsWith('ENTREGADO_') && !['ocurre', 'domicilio'].includes(resolucion.tipoEntrega)) {
      throw new Error('Indica si la guia se entrego en ocurre o a domicilio');
    }
    const motivoCancelacion = cancelada ? normalizarMotivo(resolucion.motivo, 'cancelacion') : null;
    // El complemento tambien retira el numero anterior: exige motivo
    const motivoComplemento = esComplemento ? normalizarMotivo(resolucion.motivo, 'complemento') : null;

    let estatusFinal = guia.estatus;
    let plazaEvento = guia.destino;
    let mensaje = '';

    // Con resolucion, si no hay escaneo que revertir (solo queda el registro
    // inicial) se aplica de todos modos la cancelacion o el complemento.
    if (pila.length >= 2 && !estatusElegido) {
      const ultimo = pila[pila.length - 1];

      // Marca el escaneo deshecho para que deje de mostrarse al cliente
      await client.query('UPDATE eventos SET revertido = TRUE WHERE id = $1', [ultimo.id]);

      // El estatus indica en/hacia que plaza esta la guia; de ahi se reconstruye
      // la ruta (en este flujo MTY <-> CDMX el destino siempre es esa plaza)
      const estatus = pila[pila.length - 2].estatus;
      const plazaDelEstatus = estatus.endsWith('_MTY') ? 'MTY' : 'CDMX';
      await client.query(
        'UPDATE guias SET origen = $1, destino = $2, estatus = $3, actualizado_en = $4, estatus_desde = $4 WHERE numero_guia = $5',
        [otraPlaza(plazaDelEstatus), plazaDelEstatus, estatus, now(), numeroGuia]
      );

      mensaje = `Correccion de ${quien}: se revirtio "${ultimo.descripcion || ultimo.accion}" y la guia regreso a su estatus anterior`;
      await registrarEvento(numeroGuia, ACCIONES.CORRECCION, estatus, ultimo.plaza, mensaje, client, usuario);
      estatusFinal = estatus;
      plazaEvento = ultimo.plaza;
    }

    let numeroFinal = numeroGuia;

    if (cancelada) {
      const nuevo = normalizarNumero(resolucion.numero, 'El nuevo numero de guia');
      if (nuevo === numeroGuia) throw new Error('El nuevo numero debe ser diferente al numero actual');
      verificarPrefijo(numeroGuia, nuevo, 'el nuevo numero');
      await verificarNumeroDisponible(nuevo, client);

      // El complemento pertenece a la guia que se cancelo: la guia nueva
      // arranca sin el (y ese numero vuelve a quedar libre), salvo que se pida
      // conservarlo expresamente.
      const complemento = resolucion.conservarComplemento ? guia.complemento || null : null;

      await renumerarGuia(client, numeroGuia, nuevo, complemento);

      // Estatus elegido a mano: se fija en la guia nueva y se deja el escaneo
      // equivalente en el historial, para que el rastreo del cliente y las
      // correcciones posteriores partan de un historial coherente.
      const evEstatus = estatusElegido ? eventoDeEstatus(estatusElegido, resolucion.tipoEntrega) : null;
      if (estatusElegido) {
        const plazaDestino = plazaDeEstatus(estatusElegido);
        await client.query(
          'UPDATE guias SET origen = $1, destino = $2, estatus = $3, actualizado_en = $4, estatus_desde = $4 WHERE numero_guia = $5',
          [otraPlaza(plazaDestino), plazaDestino, estatusElegido, now(), nuevo]
        );
        estatusFinal = estatusElegido;
        plazaEvento = evEstatus.plaza;
      }

      mensaje = `${quien} cancelo la guia ${numeroGuia} y la reemplazo por la nueva guia ${nuevo}; el historial se conserva`;
      if (guia.complemento && !complemento) {
        mensaje += `. El complemento ${guia.complemento} quedo con la guia cancelada y ya no aplica a ${nuevo}`;
      }
      if (estatusElegido) {
        mensaje += `. La guia nueva arranca en estatus ${estatusElegido}`;
        if (estatusElegido.startsWith('ENTREGADO_')) mensaje += ` (${resolucion.tipoEntrega === 'ocurre' ? 'ocurre' : 'domicilio'})`;
      }
      // El motivo viaja en el propio evento (para quien mira el historial de la
      // guia) y ademas en la bitacora (para quien revisa todas las
      // cancelaciones juntas)
      mensaje += `. Motivo: ${motivoCancelacion}`;
      await registrarEvento(nuevo, ACCIONES.CAMBIO_NUMERO, estatusFinal, plazaEvento, mensaje, client, usuario);
      await registrarBitacora(client, {
        tipo: 'CANCELACION',
        numeroGuia,
        numeroNuevo: nuevo,
        motivo: motivoCancelacion,
        usuario,
        estatus: guia.estatus,
        complemento: guia.complemento,
      });
      // El movimiento visible para el cliente va sin la nota interna
      if (evEstatus) {
        await registrarEvento(nuevo, evEstatus.accion, estatusElegido, evEstatus.plaza, evEstatus.descripcion, client, usuario);
      }
      numeroFinal = nuevo;
    }

    if (resolucion && resolucion.tipo === 'complemento') {
      const comp = normalizarNumero(resolucion.numero, 'El numero del complemento');
      if (comp === numeroGuia) throw new Error('El complemento debe ser diferente al numero de la guia');
      verificarPrefijo(numeroGuia, comp, 'el complemento');
      // Un complemento con el numero que ya tenia la guia como complemento
      // (esquema anterior) no esta ocupado por otra guia: es ella misma
      if (comp !== guia.complemento) await verificarNumeroDisponible(comp, client);

      // Solo queda activa la guia del complemento: toma el historial y
      // registra de que guia viene; la anterior deja de existir como guia
      await renumerarGuia(client, numeroGuia, comp, null);
      mensaje = `${quien} registro el complemento ${comp}, que reemplaza a la guia ${numeroGuia}; la guia anterior queda inactiva y el historial se conserva. Motivo: ${motivoComplemento}`;
      await registrarEvento(comp, ACCIONES.COMPLEMENTO, estatusFinal, plazaEvento, mensaje, client, usuario);
      await registrarBitacora(client, {
        tipo: 'COMPLEMENTO',
        numeroGuia,
        numeroNuevo: comp,
        motivo: motivoComplemento,
        usuario,
        estatus: guia.estatus,
      });
      numeroFinal = comp;
    }

    await client.query('COMMIT');
    return { guia: await obtenerGuia(numeroFinal), tipo: 'correccion', mensaje };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// La guia que reemplaza a otra (por cancelacion o complemento) debe conservar
// su prefijo: una AN se reemplaza con otra AN y una BN con otra BN (el prefijo
// indica la plaza de salida).
function verificarPrefijo(anterior, nuevo, que) {
  const prefijo = /^(AN|BN)/.exec(anterior)?.[1];
  if (prefijo) {
    if (!nuevo.startsWith(prefijo)) {
      throw new Error(`La guia ${anterior} es ${prefijo}: ${que} tambien debe empezar con ${prefijo}`);
    }
  } else if (!nuevo.startsWith('AN') && !nuevo.startsWith('BN')) {
    // Guias antiguas sin prefijo: al menos exigir un prefijo valido
    throw new Error(`${que[0].toUpperCase() + que.slice(1)} debe empezar con AN (guia de MTY) o BN (guia de CDMX)`);
  }
}

// Renumera una guia conservando todo su historial: copia la fila con el
// numero nuevo (guardando el anterior en numero_anterior), traslada los
// eventos y elimina la fila anterior (la llave foranea de eventos impide
// cambiar el numero con un UPDATE directo). Lo usan la cancelacion y el
// complemento: en ambos casos solo queda activa la guia nueva.
async function renumerarGuia(client, anterior, nuevo, complemento) {
  await client.query(
    `INSERT INTO guias (numero_guia, origen, destino, estatus, creado_en, actualizado_en, numero_anterior, complemento, estatus_desde)
     SELECT $1, origen, destino, estatus, creado_en, $3, numero_guia, $4, estatus_desde FROM guias WHERE numero_guia = $2`,
    [nuevo, anterior, now(), complemento]
  );
  await client.query('UPDATE eventos SET numero_guia = $1 WHERE numero_guia = $2', [nuevo, anterior]);
  await client.query('DELETE FROM guias WHERE numero_guia = $1', [anterior]);
}

// ---------- Reemplazos automaticos del SAD ----------
//
// Cuando el Consecutivo de facturas del SAD dice que la factura (guia) A se
// sustituyo por B, aqui se hace solo lo mismo que un administrador hace al
// cancelar A con su numero nuevo: la guia toma el numero B (alta de la nueva)
// y A queda cancelada en la bitacora, conservando todo el historial y el
// estatus en que iba el paquete. Responsable: "SAD".
//
// Si el numero nuevo ya se escaneo como su propia guia, esa es la que vale:
// la anterior se elimina (constancia ELIMINACION en la bitacora, responsable
// "SAD", con cuantos escaneos tenia).
//
// Tambien aplica a guias ya entregadas: el paquete se entrego con la etiqueta
// vieja pero la factura que vale es la nueva, y el cliente rastrea con esa.
// La guia pasa al numero nuevo conservando el estatus de entregada.
//
// No se toca un reemplazo que cambia de serie (AN por BN), que no deberia
// pasar.
const REEMPLAZOS_SAD_POR_CICLO = 100;
const USUARIO_SAD = 'SAD';

// original: en una correccion, la guia que el SAD reemplazo al principio (la
// guia ya tiene un numero que el propio SAD dio y despues cancelo)
async function reemplazarPorSad(anterior, nueva, { original = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM guias WHERE numero_guia = $1 FOR UPDATE', [anterior]);
    const guia = rows[0];
    const sinCambio = async (motivo) => {
      await client.query('ROLLBACK');
      return { aplicado: false, anterior, nueva, motivo };
    };
    if (!guia) return await sinCambio('ya no existe');
    if (anterior.slice(0, 2) !== nueva.slice(0, 2)) return await sinCambio('cambia de serie');
    const { rows: ocupada } = await client.query(
      'SELECT numero_guia FROM guias WHERE numero_guia = $1 OR complemento = $1',
      [nueva]
    );
    const otra = ocupada.find((g) => g.numero_guia !== anterior);
    if (otra) {
      // El numero nuevo ya se escaneo como su propia guia: esa es la que vale
      // y la anterior sobra. Se elimina como una eliminacion manual (constancia
      // en la bitacora antes de borrar, con cuantos escaneos tenia).
      const { rows: cuenta } = await client.query('SELECT COUNT(*)::int AS n FROM eventos WHERE numero_guia = $1', [anterior]);
      const motivo = original
        ? `${anterior} esta cancelada en el SAD; la factura vigente que sustituye a ${original} es ${nueva}, que ya estaba registrada como la guia ${otra.numero_guia}. Se elimino la guia duplicada (Consecutivo de facturas)`
        : `El SAD sustituyo la factura ${anterior} por ${nueva}, que ya estaba registrada como la guia ${otra.numero_guia}. Se elimino la guia duplicada (Consecutivo de facturas)`;
      await registrarBitacora(client, {
        tipo: 'ELIMINACION',
        numeroGuia: anterior,
        numeroNuevo: nueva,
        motivo,
        usuario: USUARIO_SAD,
        estatus: guia.estatus,
        complemento: guia.complemento,
        eventos: cuenta[0].n,
      });
      await client.query('DELETE FROM eventos WHERE numero_guia = $1', [anterior]);
      await client.query('DELETE FROM guias WHERE numero_guia = $1', [anterior]);
      await client.query('COMMIT');
      return { aplicado: true, eliminada: true, anterior, nueva };
    }
    // El numero nuevo es el complemento de esta misma guia: no hay nada que mover
    if (ocupada.length) return await sinCambio(`${nueva} ya es el complemento de ${anterior}`);

    // El complemento (cobro adicional) sigue siendo del mismo paquete: se
    // conserva para que su etiqueta siga encontrando la guia
    await renumerarGuia(client, anterior, nueva, guia.complemento || null);
    const motivo = original
      ? `Correccion: ${anterior} esta cancelada en el SAD; la factura vigente que sustituye a ${original} es ${nueva} (Consecutivo de facturas)`
      : `El SAD sustituyo la factura ${anterior} por ${nueva} (Consecutivo de facturas, facturas remplazadas)`;
    // La guia anterior que vale para el negocio es la original, no el numero
    // intermedio que el SAD cancelo
    if (original) await client.query('UPDATE guias SET numero_anterior = $1 WHERE numero_guia = $2', [original, nueva]);
    await registrarEvento(
      nueva,
      ACCIONES.CAMBIO_NUMERO,
      guia.estatus,
      guia.destino,
      `Se cancelo la guia ${anterior} y se reemplazo por la nueva guia ${nueva} segun el SAD; el historial se conserva. Motivo: ${motivo}`,
      client,
      USUARIO_SAD
    );
    await registrarBitacora(client, {
      tipo: 'CANCELACION',
      numeroGuia: anterior,
      numeroNuevo: nueva,
      motivo,
      usuario: USUARIO_SAD,
      estatus: guia.estatus,
      complemento: guia.complemento,
    });
    await client.query('COMMIT');
    return { aplicado: true, anterior, nueva };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Aplica los reemplazos guardados (tabla reemplazos) a las guias que siguen
// aqui con el numero anterior (entregadas incluidas). Lo llama la
// sincronizacion con el SAD.
async function aplicarReemplazosSad() {
  const { rows } = await pool.query(
    `SELECT r.anterior FROM reemplazos r
       JOIN guias g ON g.numero_guia = r.anterior
      -- La guia que ya tiene la nueva como complemento no tiene nada que mover
      WHERE g.complemento IS DISTINCT FROM r.nueva
      ORDER BY r.anterior
      LIMIT $1`,
    [REEMPLAZOS_SAD_POR_CICLO]
  );
  // Correcciones: guias que el SAD ya paso a un numero nuevo y cuyo
  // reemplazo vigente resulto ser otro (A -> B, B se cancelo, A -> C)
  const { rows: corregir } = await pool.query(
    `SELECT g.numero_guia AS actual, b.numero_guia AS original
       FROM guias g
       JOIN bitacora b ON b.tipo = 'CANCELACION' AND b.usuario = $2 AND b.numero_nuevo = g.numero_guia
       JOIN reemplazos r ON r.anterior = b.numero_guia
      WHERE r.nueva <> g.numero_guia
      ORDER BY g.numero_guia
      LIMIT $1`,
    [REEMPLAZOS_SAD_POR_CICLO, USUARIO_SAD]
  );
  if (!rows.length && !corregir.length) return { aplicados: [], omitidos: [] };
  // Si A -> B -> C, la guia A pasa directo a C
  const finales = await reemplazos.reemplazosDe([...rows.map((r) => r.anterior), ...corregir.map((c) => c.original)]);
  const trabajos = rows.map(({ anterior }) => ({ anterior, nueva: finales.get(anterior) }));
  for (const c of corregir) {
    const nueva = finales.get(c.original);
    // En una cadena A -> B -> C la guia ya quedo en C: no hay nada que corregir
    if (nueva && nueva !== c.actual) trabajos.push({ anterior: c.actual, nueva, original: c.original });
  }
  const aplicados = [];
  const omitidos = [];
  for (const { anterior, nueva, original } of trabajos) {
    if (!nueva) continue;
    try {
      const r = await conCandado(anterior, () => reemplazarPorSad(anterior, nueva, { original }));
      (r.aplicado ? aplicados : omitidos).push(r);
    } catch (e) {
      // Una guia que falla no frena a las demas
      omitidos.push({ aplicado: false, anterior, nueva, motivo: e.message });
    }
  }
  const movidas = aplicados.filter((r) => !r.eliminada);
  const eliminadas = aplicados.filter((r) => r.eliminada);
  if (movidas.length) {
    console.log(`[sad] Reemplazadas segun el SAD: ${movidas.map((r) => `${r.anterior} -> ${r.nueva}`).join(', ')}`);
  }
  if (eliminadas.length) {
    console.log(`[sad] Eliminadas por duplicadas (la nueva ya estaba registrada): ${eliminadas.map((r) => `${r.anterior} (nueva ${r.nueva})`).join(', ')}`);
  }
  return { aplicados, omitidos };
}

// Una etiqueta vieja que se escanea despues de que el SAD la reemplazo debe
// caer en la guia nueva, no volver a crear la cancelada. Y al reves: si se
// escanea la etiqueta nueva antes de que la sincronizacion aplique el
// reemplazo, se aplica en ese momento en vez de crear una guia duplicada.
//
// buscarGuiaReemplazada solo busca (rastreo del cliente, WhatsApp);
// buscarGuiaOReemplazo es la del escaneo y puede aplicar el reemplazo.
async function buscarGuiaReemplazada(numero) {
  const guia = await buscarGuia(numero);
  if (guia) return guia;
  const final = (await reemplazos.reemplazosDe([numero]).catch(() => new Map())).get(numero);
  const g = final ? await buscarGuia(final) : undefined;
  if (g) return g;
  // La guia que se renumero desde este numero (cancelacion manual o del SAD)
  const { rows } = await pool.query(
    'SELECT * FROM guias WHERE numero_anterior = $1 ORDER BY actualizado_en DESC LIMIT 1',
    [numero]
  );
  return rows[0];
}

async function buscarGuiaOReemplazo(numero) {
  const guia = await buscarGuiaReemplazada(numero);
  if (guia) return guia;
  try {
    const { rows } = await pool.query(
      `SELECT r.anterior FROM reemplazos r JOIN guias g ON g.numero_guia = r.anterior
        WHERE r.nueva = $1
        ORDER BY r.anterior LIMIT 1`,
      [numero]
    );
    if (rows[0]) {
      const r = await reemplazarPorSad(rows[0].anterior, numero);
      if (r.aplicado) console.log(`[sad] Reemplazada al escanear la etiqueta nueva: ${r.anterior} -> ${r.nueva}`);
      return buscarGuia(numero);
    }
  } catch (e) {
    // El escaneo nunca se frena por esto: sigue como guia no registrada
    console.warn(`[sad] No se pudo revisar el reemplazo de ${numero}:`, e.message);
  }
  return undefined;
}

// Migracion idempotente al arrancar: las guias que se registraron con el
// esquema anterior de complemento (la guia seguia activa con sus dos
// numeros) pasan al esquema actual: solo queda la guia del complemento, que
// registra de que guia viene. Cada guia va en su propia transaccion.
async function migrarComplementos() {
  const { rows } = await pool.query('SELECT numero_guia, complemento, estatus, destino FROM guias WHERE complemento IS NOT NULL');
  for (const g of rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // El complemento ya no puede estar usado por otra guia (se valida al
      // registrarlo); si por algun motivo lo esta, se deja la guia como esta
      const { rows: ocupado } = await client.query('SELECT 1 FROM guias WHERE numero_guia = $1', [g.complemento]);
      if (ocupado.length) {
        await client.query('ROLLBACK');
        continue;
      }
      await renumerarGuia(client, g.numero_guia, g.complemento, null);
      await registrarEvento(
        g.complemento,
        ACCIONES.COMPLEMENTO,
        g.estatus,
        g.destino,
        `El complemento ${g.complemento} reemplaza a la guia ${g.numero_guia}; la guia anterior queda inactiva y el historial se conserva`,
        client,
        'sistema'
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`No se pudo migrar el complemento de ${g.numero_guia}:`, e.message);
    } finally {
      client.release();
    }
  }
}

// Migracion idempotente al arrancar: los complementos registrados antes de que
// pasaran por la bitacora solo dejaron su evento COMPLEMENTO en el historial
// de la guia. De ese evento se recupera el numero anterior y el complemento
// (el texto era "...la guia conserva sus dos numeros (ANTERIOR y COMPLEMENTO)")
// y se asientan en la bitacora con su fecha y responsable originales. No
// tenian motivo, asi que se deja constancia de eso en su lugar.
async function registrarComplementosEnBitacora() {
  const { rows } = await pool.query(
    `SELECT e.estatus, e.usuario, e.descripcion, e.creado_en FROM eventos e
      WHERE e.accion = $1 AND e.descripcion LIKE '%conserva sus dos numeros (%'
      ORDER BY e.id ASC`,
    [ACCIONES.COMPLEMENTO]
  );
  for (const ev of rows) {
    const m = /conserva sus dos numeros \((\S+) y ([^)\s]+)\)/.exec(ev.descripcion);
    if (!m) continue;
    const [, anterior, comp] = m;
    await pool.query(
      `INSERT INTO bitacora (tipo, numero_guia, numero_nuevo, motivo, usuario, estatus, creado_en)
       SELECT 'COMPLEMENTO', $1::text, $2::text, $3, $4, $5, $6
        WHERE NOT EXISTS (
          SELECT 1 FROM bitacora WHERE tipo = 'COMPLEMENTO' AND numero_guia = $1::text AND numero_nuevo = $2::text
        )`,
      [anterior, comp, 'Registrado antes de que el complemento pidiera motivo', ev.usuario, ev.estatus, ev.creado_en]
    );
  }
}

// Migracion idempotente al arrancar: marca como revertidos los escaneos que
// fueron deshechos por correcciones hechas antes de existir la columna
// "revertido", para que tampoco se muestren al cliente.
async function marcarRevertidosHistoricos() {
  const { rows } = await pool.query('SELECT DISTINCT numero_guia FROM eventos WHERE accion = $1', [
    ACCIONES.CORRECCION,
  ]);
  for (const { numero_guia } of rows) {
    const { rows: eventos } = await pool.query(
      'SELECT id, accion, revertido FROM eventos WHERE numero_guia = $1 ORDER BY id ASC',
      [numero_guia]
    );
    const pila = [];
    const deshechos = [];
    for (const ev of eventos) {
      if (ev.accion === ACCIONES.ESCANEO_REPETIDO || ev.accion === ACCIONES.CAMBIO_NUMERO || ev.accion === ACCIONES.COMPLEMENTO) continue;
      if (ev.accion === ACCIONES.CORRECCION) {
        const p = pila.pop();
        if (p && !p.revertido) deshechos.push(p.id);
      } else {
        pila.push(ev);
      }
    }
    if (deshechos.length) {
      await pool.query('UPDATE eventos SET revertido = TRUE WHERE id = ANY($1)', [deshechos]);
    }
  }
}

// Migracion idempotente al arrancar: oculta duplicados historicos causados
// por escaneos dobles casi simultaneos (el mismo evento registrado dos veces
// por una condicion de carrera que ahora previene el candado por guia).
async function marcarDuplicadosHistoricos() {
  const { rows } = await pool.query(
    `SELECT id, numero_guia, accion, estatus, plaza, creado_en, revertido FROM eventos
      WHERE accion NOT IN ($1, $2, $3, $4) ORDER BY numero_guia, id ASC`,
    ACCIONES_ADMINISTRATIVAS
  );
  const duplicados = [];
  let prev = null;
  for (const ev of rows) {
    const esDuplicado =
      prev &&
      !prev.revertido &&
      prev.numero_guia === ev.numero_guia &&
      prev.accion === ev.accion &&
      prev.estatus === ev.estatus &&
      prev.plaza === ev.plaza &&
      new Date(ev.creado_en) - new Date(prev.creado_en) < 2 * 60 * 1000;
    if (esDuplicado) {
      if (!ev.revertido) duplicados.push(ev.id);
      continue; // conserva prev para marcar tambien triples
    }
    prev = ev;
  }
  if (duplicados.length) {
    await pool.query('UPDATE eventos SET revertido = TRUE WHERE id = ANY($1)', [duplicados]);
    console.log(`[guias] ${duplicados.length} escaneo(s) duplicado(s) historicos ocultados del rastreo`);
  }
}

// Las notas administrativas escritas antes de que llevaran el nombre de la
// persona empiezan con su login ("Correccion de admin: ..."). Se reescriben
// con el nombre que tiene esa cuenta en la tabla de usuarios, que es lo que
// hoy se escribe en las notas nuevas. Solo se toca el arranque de la nota;
// el resto del texto y la columna usuario (el login) quedan igual. Es
// idempotente: una nota ya reescrita no empieza con el login y no vuelve a
// coincidir. Las cuentas que ya no existen no se pueden resolver y se dejan.
async function reescribirNotasConNombre() {
  const { rowCount: correcciones } = await pool.query(
    `UPDATE eventos e
        SET descripcion = 'Correccion de ' || u.nombre || substr(e.descripcion, length('Correccion de ' || e.usuario) + 1)
       FROM usuarios u
      WHERE u.usuario = e.usuario
        AND u.nombre <> e.usuario
        AND e.accion = $1
        AND left(e.descripcion, length('Correccion de ' || e.usuario || ':')) = 'Correccion de ' || e.usuario || ':'`,
    [ACCIONES.CORRECCION]
  );
  const { rowCount: otras } = await pool.query(
    `UPDATE eventos e
        SET descripcion = u.nombre || substr(e.descripcion, length(e.usuario) + 1)
       FROM usuarios u
      WHERE u.usuario = e.usuario
        AND u.nombre <> e.usuario
        AND e.accion IN ($1, $2)
        AND left(e.descripcion, length(e.usuario || ' ')) = e.usuario || ' '`,
    [ACCIONES.CAMBIO_NUMERO, ACCIONES.COMPLEMENTO]
  );
  const total = correcciones + otras;
  if (total) console.log(`[guias] ${total} nota(s) administrativa(s) reescritas con el nombre de la persona`);
}

// Serializa las operaciones sobre una misma guia: si la pistola dispara dos
// veces casi al mismo tiempo, el segundo escaneo espera a que termine el
// primero y entonces se detecta como repetido en lugar de registrarse doble.
const candados = new Map(); // numero_guia -> promesa de la operacion en curso
async function conCandado(numeroGuia, fn) {
  const previa = candados.get(numeroGuia) || Promise.resolve();
  const actual = previa.catch(() => {}).then(fn);
  candados.set(numeroGuia, actual);
  try {
    return await actual;
  } finally {
    if (candados.get(numeroGuia) === actual) candados.delete(numeroGuia);
  }
}

// Valida una fecha en formato YYYY-MM-DD (la que produce <input type="date">)
const FORMATO_FECHA = /^\d{4}-\d{2}-\d{2}$/;
function normalizarFecha(fecha, etiqueta) {
  const f = String(fecha || '').trim();
  if (!f) return null;
  if (!FORMATO_FECHA.test(f)) throw new Error(`${etiqueta} no es valida: usa el formato AAAA-MM-DD`);
  return f;
}

// Campos por los que se puede filtrar una fecha. "movimiento" es el ultimo
// escaneo (lo que muestra la columna Movimiento) y "registro" es cuando se dio
// de alta la guia. Son preguntas distintas: "que se movio hoy" y "que se
// capturo hoy".
const CAMPOS_FECHA = { movimiento: 'actualizado_en', registro: 'creado_en' };

async function listarGuias({ buscar, estatus, plaza, desde, hasta, campoFecha, limit = 200 } = {}) {
  const condiciones = [];
  const params = [];

  // El dia se calcula en horario de Mexico: de lo contrario, lo escaneado
  // despues de las 18:00 aparecia como del dia siguiente (la base guarda UTC)
  const columna = CAMPOS_FECHA[campoFecha] || CAMPOS_FECHA.movimiento;
  const d = normalizarFecha(desde, 'La fecha inicial');
  const h = normalizarFecha(hasta, 'La fecha final');
  if (d && h && d > h) throw new Error('La fecha inicial no puede ser posterior a la final');
  if (d) {
    params.push(d);
    condiciones.push(`(${columna} AT TIME ZONE 'America/Mexico_City')::date >= $${params.length}::date`);
  }
  if (h) {
    params.push(h);
    condiciones.push(`(${columna} AT TIME ZONE 'America/Mexico_City')::date <= $${params.length}::date`);
  }

  if (buscar) {
    params.push(`%${buscar}%`);
    // Busca tambien por el numero de complemento y por el numero anterior
    // de guias canceladas y renumeradas
    condiciones.push(
      `(numero_guia ILIKE $${params.length} OR complemento ILIKE $${params.length} OR numero_anterior ILIKE $${params.length})`
    );
  }
  if (estatus) {
    params.push(estatus);
    condiciones.push(`estatus = $${params.length}`);
  }
  if (plaza && PLAZAS.includes(plaza)) {
    // Guias "de" una plaza: todas las que se enviaron desde ahi, en cualquier
    // punto de su recorrido (en transito a la otra plaza, en su bodega, en
    // reparto o ya entregadas alla)
    const destino = otraPlaza(plaza);
    params.push([enTransitoA(destino), enBodega(destino), enRutaEntrega(destino), entregado(destino)]);
    condiciones.push(`estatus = ANY($${params.length})`);
  }
  params.push(limit);
  const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT * FROM guias ${where} ORDER BY actualizado_en DESC LIMIT $${params.length}`,
    params
  );
  return rows;
}

// ---------- Guias estancadas ----------
//
// Una guia estancada es la que lleva DIAS o mas sin cambiar de estatus: sigue
// en transito, en bodega o en reparto y nadie la ha movido. Es la falla que
// antes solo se descubria cuando llamaba el cliente.
//
// Se mide con estatus_desde, no con actualizado_en: un escaneo repetido o el
// alta de un complemento tocan la guia sin sacarla de donde esta, y no deben
// reiniciar el conteo.
//
// Las entregadas quedan fuera: ya llegaron a su destino y llevar semanas asi
// es lo normal, no una anomalia. La condicion se escribe igual que el indice
// parcial idx_guias_estancadas de db.js para que Postgres pueda usarlo.
const NO_ENTREGADAS = "estatus NOT IN ('ENTREGADO_MTY', 'ENTREGADO_CDMX')";

const DIAS_ESTANCADA = 2;

async function listarEstancadas({ dias = DIAS_ESTANCADA, limit = 200 } = {}) {
  const d = Math.min(Math.max(Number(dias) || DIAS_ESTANCADA, 1), 90);
  const limite = new Date(Date.now() - d * 24 * 3600 * 1000);
  // El COUNT sobre la ventana viaja en cada fila y se calcula antes del LIMIT:
  // asi el aviso puede decir "213 guias" aunque solo se manden las 200
  // primeras, y todo sale en una sola consulta.
  const { rows } = await pool.query(
    `SELECT *, COUNT(*) OVER ()::int AS total
       FROM guias
      WHERE ${NO_ENTREGADAS} AND estatus_desde <= $1
      ORDER BY estatus_desde ASC
      LIMIT $2`,
    [limite, limit]
  );
  return {
    dias: d,
    total: rows.length ? rows[0].total : 0,
    guias: rows.map(({ total, ...guia }) => guia),
  };
}

// ---------- Guias detenidas ----------
//
// Una guia detenida va en transito y lleva HORAS o mas sin ningun escaneo
// (actualizado_en: cuenta tambien un escaneo repetido, que prueba que alguien
// la tuvo en la mano). Lo decide el servidor sobre TODAS las guias: antes el
// panel lo filtraba sobre el listado normal, que solo trae las 200 movidas mas
// recientemente, y justo las detenidas (las que llevan mas sin moverse) eran
// las que se quedaban fuera.
const HORAS_DETENIDA = 24;

async function listarDetenidas({ horas = HORAS_DETENIDA, limit = 500 } = {}) {
  const h = Math.min(Math.max(Number(horas) || HORAS_DETENIDA, 1), 24 * 90);
  const limite = new Date(Date.now() - h * 3600 * 1000);
  const { rows } = await pool.query(
    `SELECT *, COUNT(*) OVER ()::int AS total
       FROM guias
      WHERE estatus = ANY($1) AND actualizado_en < $2
      ORDER BY actualizado_en ASC
      LIMIT $3`,
    [PLAZAS.map(enTransitoA), limite, limit]
  );
  return {
    horas: h,
    total: rows.length ? rows[0].total : 0,
    guias: rows.map(({ total, ...guia }) => guia),
  };
}

async function listarEventos({ limit = 50 } = {}) {
  const { rows } = await pool.query(
    `SELECT e.numero_guia, e.accion, e.estatus, e.plaza, e.descripcion, e.revertido, e.usuario,
            COALESCE(u.nombre, e.usuario) AS operador, e.creado_en
       FROM eventos e LEFT JOIN usuarios u ON u.usuario = e.usuario
      ORDER BY e.creado_en DESC, e.id DESC LIMIT $1`,
    [limit]
  );
  return rows;
}

// Borra UNA guia y todo su historial. Sirve para deshacer una captura
// equivocada (p. ej. un numero mal escaneado que creo una guia que no existe).
// Es definitivo: no queda rastro de la guia y su numero vuelve a quedar libre,
// junto con el de su complemento si tenia. Por eso solo lo hace un
// administrador y se pide confirmar el numero exacto.
async function borrarGuia(numeroGuia, usuario = null, motivo = null) {
  // El motivo se valida antes de abrir la transaccion: no tiene sentido tocar
  // la base si la peticion viene incompleta
  const motivoLimpio = normalizarMotivo(motivo, 'eliminacion');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const guia = await obtenerGuia(numeroGuia, client);
    if (!guia) throw new Error('Guia no encontrada');
    const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM eventos WHERE numero_guia = $1', [numeroGuia]);
    // La constancia se escribe ANTES de borrar: es lo unico que va a quedar
    await registrarBitacora(client, {
      tipo: 'ELIMINACION',
      numeroGuia,
      motivo: motivoLimpio,
      usuario,
      estatus: guia.estatus,
      complemento: guia.complemento,
      eventos: rows[0].n,
    });
    // Los eventos van primero: la llave foranea impide borrar la guia antes
    await client.query('DELETE FROM eventos WHERE numero_guia = $1', [numeroGuia]);
    await client.query('DELETE FROM guias WHERE numero_guia = $1', [numeroGuia]);
    await client.query('COMMIT');
    return { numeroGuia, estatus: guia.estatus, complemento: guia.complemento, eventos: rows[0].n, motivo: motivoLimpio };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Borra TODAS las guias y sus eventos para dejar el sistema como nuevo.
// No toca usuarios ni sesiones. Devuelve cuantas guias se eliminaron.
async function borrarTodas() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM guias');
  await pool.query('DELETE FROM eventos');
  await pool.query('DELETE FROM guias');
  return rows[0].n;
}

// Actividad por dia para las graficas del dashboard: guias enviadas (eventos
// SALIDA por plaza de origen) y entregas, agrupadas por dia calendario en la
// zona horaria de Mexico. Devuelve todos los dias del rango, incluso sin
// movimientos, para que las graficas no tengan huecos.
async function estadisticas(dias = 14) {
  const n = Math.min(Math.max(Number(dias) || 14, 1), 90);
  const { rows } = await pool.query(
    `SELECT to_char(creado_en AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD') AS dia,
            COUNT(*) FILTER (WHERE accion = 'SALIDA' AND plaza = 'MTY')::int AS enviadas_mty,
            COUNT(*) FILTER (WHERE accion = 'SALIDA' AND plaza = 'CDMX')::int AS enviadas_cdmx,
            COUNT(*) FILTER (WHERE accion = 'LLEGADA')::int AS llegadas,
            COUNT(*) FILTER (WHERE accion = 'ENTREGA')::int AS entregadas
       FROM eventos
      WHERE NOT revertido AND accion IN ('SALIDA', 'LLEGADA', 'ENTREGA')
        AND creado_en >= now() - make_interval(days => $1)
      GROUP BY dia`,
    [n]
  );
  const porDia = new Map(rows.map((r) => [r.dia, r]));

  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const serie = [];
  const totales = { enviadas: 0, enviadasMty: 0, enviadasCdmx: 0, llegadas: 0, entregadas: 0 };
  for (let i = n - 1; i >= 0; i--) {
    const fecha = fmt.format(new Date(Date.now() - i * 86400000));
    const r = porDia.get(fecha) || { enviadas_mty: 0, enviadas_cdmx: 0, llegadas: 0, entregadas: 0 };
    serie.push({
      fecha,
      enviadasMty: r.enviadas_mty,
      enviadasCdmx: r.enviadas_cdmx,
      llegadas: r.llegadas,
      entregadas: r.entregadas,
    });
    totales.enviadasMty += r.enviadas_mty;
    totales.enviadasCdmx += r.enviadas_cdmx;
    totales.llegadas += r.llegadas;
    totales.entregadas += r.entregadas;
  }
  totales.enviadas = totales.enviadasMty + totales.enviadasCdmx;
  return { dias: n, serie, totales };
}

async function resumen() {
  const { rows } = await pool.query('SELECT estatus, COUNT(*)::int AS total FROM guias GROUP BY estatus');
  const porEstatus = {};
  let totalGuias = 0;
  for (const r of rows) {
    porEstatus[r.estatus] = r.total;
    totalGuias += r.total;
  }
  const { rows: ev } = await pool.query(
    `SELECT COUNT(*)::int AS eventos, COUNT(*) FILTER (WHERE accion = 'ENTREGA')::int AS entregas
     FROM eventos WHERE creado_en >= now() - interval '24 hours'`
  );

  // Operadores que han escaneado hoy (en horario de Mexico)
  const { rows: op } = await pool.query(
    `SELECT COUNT(DISTINCT usuario)::int AS n FROM eventos
      WHERE usuario IS NOT NULL AND NOT revertido
        AND (creado_en AT TIME ZONE 'America/Mexico_City')::date = (now() AT TIME ZONE 'America/Mexico_City')::date`
  );

  // Tiempo medio entre la salida de una guia y su llegada, sobre los ultimos
  // 30 dias. Es el indicador que de verdad mide el servicio.
  const { rows: t } = await pool.query(
    `WITH pares AS (
       SELECT e.numero_guia,
              MIN(e.creado_en) FILTER (WHERE e.accion = 'SALIDA')  AS salida,
              MIN(e.creado_en) FILTER (WHERE e.accion = 'LLEGADA') AS llegada
         FROM eventos e
        WHERE NOT e.revertido AND e.creado_en >= now() - interval '30 days'
        GROUP BY e.numero_guia
     )
     SELECT COUNT(*)::int AS n,
            COALESCE(AVG(EXTRACT(EPOCH FROM (llegada - salida))), 0)::float AS segundos
       FROM pares WHERE salida IS NOT NULL AND llegada IS NOT NULL AND llegada > salida`
  );

  return {
    porEstatus,
    totalGuias,
    eventos24h: ev[0].eventos,
    entregas24h: ev[0].entregas,
    operadoresHoy: op[0].n,
    transito: { guias: t[0].n, segundos: Math.round(t[0].segundos) },
  };
}

module.exports = {
  aplicarReemplazosSad,
  listarDetenidas,
  escanearGuia: (numeroGuia, plaza, modo, usuario, opciones = {}) =>
    conCandado(numeroGuia, async () => {
      try {
        return await escanearGuia(numeroGuia, plaza, modo, usuario, opciones);
      } catch (e) {
        // El mismo id de escaneo ya quedo registrado (el panel reenvio sin
        // marcarlo como reintento, o llegaron dos copias): se contesta lo que
        // se aplico la primera vez en vez de fallar.
        if (e.code === '23505' && e.constraint === 'idx_eventos_id_escaneo') {
          const previo = await resultadoPrevio(normalizarIdEscaneo(opciones.idEscaneo));
          if (previo) return previo;
        }
        throw e;
      }
    }),
  revertirUltimoEscaneo: (numeroGuia, usuario, resolucion, nombre) =>
    conCandado(numeroGuia, () => revertirUltimoEscaneo(numeroGuia, usuario, resolucion, nombre)),
  marcarRevertidosHistoricos,
  migrarComplementos,
  registrarComplementosEnBitacora,
  marcarDuplicadosHistoricos,
  reescribirNotasConNombre,
  borrarGuia: (numeroGuia, usuario, motivo) => conCandado(numeroGuia, () => borrarGuia(numeroGuia, usuario, motivo)),
  listarBitacora,
  resumenBitacora,
  borrarTodas,
  obtenerGuia,
  buscarGuia,
  buscarGuiaReemplazada,
  obtenerHistorial,
  listarGuias,
  listarEstancadas,
  listarEventos,
  resumen,
  estadisticas,
};
