require('dotenv').config();
const express = require('express');
const path = require('path');
const { init, latenciaBd, estadoPool } = require('./db');
const guias = require('./guias');
const reportes = require('./reportes');
const auth = require('./auth');
const sad = require('./sad');
const reemplazos = require('./reemplazos');
const { mensajeEstatus, documentada } = require('./estatus');
const { extraerNumeroGuia, enviarMensaje } = require('./whatsapp');

// Red de seguridad del proceso.
//
// Desde Node 15, una promesa rechazada que nadie atrapa TUMBA el proceso. En
// este sistema eso significa que un solo error raro deja sin escanear a toda
// la operacion, en las dos plazas, hasta que el hosting lo reinicie. Se
// registra el error y se sigue vivo: perder una peticion es mucho menos grave
// que perder el servicio.
process.on('unhandledRejection', (razon) => {
  console.error('[grave] Promesa rechazada sin atrapar (el servidor sigue vivo):', razon);
});

// Una excepcion sin atrapar si deja el proceso en un estado dudoso: se
// registra y se sale para que el hosting levante una instancia limpia.
process.on('uncaughtException', (e) => {
  console.error('[fatal] Excepcion sin atrapar, reiniciando:', e);
  process.exit(1);
});

const app = express();
// Detras del proxy del hosting (Railway): req.ip debe ser la IP real del
// cliente, no la del proxy (la usa el limite de intentos de login)
app.set('trust proxy', 1);
// Un cuerpo enorme no debe poder agotar la memoria del servidor
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// La raiz del sitio es la pagina publica de rastreo para clientes; el panel
// interno (protegido con login) vive en /panel.
//
// Modo mantenimiento: mientras este activo, la raiz muestra el aviso de
// mantenimiento en lugar del buscador de guias. Para apagarlo basta con
// definir MANTENIMIENTO=0 en las variables de entorno del hosting (no hace
// falta tocar el codigo). El rastreo real sigue disponible en /rastreo.html
// para poder hacer pruebas, igual que el panel y la API.
const EN_MANTENIMIENTO = process.env.MANTENIMIENTO !== '0';
const paginaRaiz = EN_MANTENIMIENTO ? 'mantenimiento.html' : 'rastreo.html';
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', paginaRaiz)));
app.get('/panel', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'panel.html')));
// Compatibilidad con la ruta anterior del panel
app.get('/index.html', (req, res) => res.redirect('/panel'));

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || '';
const { requireAuth, requireAdmin } = auth;

// Envuelve rutas async para que un fallo inesperado (p. ej. la base de datos
// caida un instante) responda un error 500 en lugar de tumbar el proceso.
const seguro = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Salud del servicio, con el tiempo de un viaje redondo a la base de datos y
// el estado del pool. Si el escaneo se siente lento, aqui se ve de un vistazo
// si el problema es la distancia a la base (bd_ms alto) o el hosting.
app.get('/health', async (req, res) => {
  try {
    res.json({ status: 'ok', bd_ms: await latenciaBd(), pool: estadoPool() });
  } catch (e) {
    res.status(503).json({ status: 'sin base de datos', error: e.message, pool: estadoPool() });
  }
});

// ---------- Autenticacion (login del panel) ----------

app.post('/api/auth/login', async (req, res) => {
  const { usuario, password } = req.body || {};
  if (!usuario || !password) return res.status(400).json({ error: 'usuario y password son requeridos' });
  try {
    const sesion = await auth.login(String(usuario).trim(), String(password), req.ip);
    res.json(sesion);
  } catch (e) {
    res.status(401).json({ error: e.message });
  }
});

app.post('/api/auth/logout', requireAuth, seguro(async (req, res) => {
  const token = auth.extraerToken(req);
  if (token) await auth.logout(token);
  res.json({ ok: true });
}));

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ usuario: req.usuario });
});

// Solo los administradores pueden cambiar su propia contraseña; las de los
// operadores las restablece un administrador desde la gestion de usuarios.
app.post('/api/auth/password', requireAuth, requireAdmin, async (req, res) => {
  const { actual, nueva } = req.body || {};
  try {
    if (!req.usuario.id) throw new Error('No disponible para el token de integracion');
    await auth.cambiarPassword(req.usuario.id, String(actual || ''), String(nueva || ''), auth.extraerToken(req));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- Gestion de usuarios (solo administradores) ----------

app.get('/api/usuarios', requireAuth, requireAdmin, seguro(async (req, res) => {
  res.json(await auth.listarUsuarios());
}));

app.post('/api/usuarios', requireAuth, requireAdmin, async (req, res) => {
  const { usuario, nombre, password, roles, plaza } = req.body || {};
  try {
    res.status(201).json(await auth.crearUsuario({ usuario, nombre, password, roles, plaza }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/usuarios/:id/nombre', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json({ nombre: await auth.actualizarNombre(Number(req.params.id), (req.body || {}).nombre) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/usuarios/:id/plaza', requireAuth, requireAdmin, async (req, res) => {
  try {
    await auth.actualizarPlaza(Number(req.params.id), (req.body || {}).plaza);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/usuarios/:id/roles', requireAuth, requireAdmin, async (req, res) => {
  try {
    await auth.actualizarRoles(Number(req.params.id), (req.body || {}).roles, req.usuario);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Roles que se pueden asignar, con el nombre que ve el usuario y los tipos de
// escaneo de cada uno. El panel arma con esto el selector y los botones de
// escaneo, para no repetir la tabla de permisos en el navegador.
app.get('/api/roles', requireAuth, (req, res) => {
  res.json(auth.ROLES_ASIGNABLES.map((id) => ({ id, ...auth.ROLES[id] })));
});

app.delete('/api/usuarios/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await auth.eliminarUsuario(Number(req.params.id), req.usuario);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/usuarios/:id/password', requireAuth, requireAdmin, async (req, res) => {
  try {
    await auth.resetPassword(Number(req.params.id), String(req.body?.nueva || ''));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- API de escaneo (usada por la pistola / panel web) ----------

// Escaneo inteligente: se indica en que plaza estas (MTY o CDMX) y el modo de
// operacion (bodega, domicilio u ocurre); el sistema decide que significa el
// escaneo segun el estado actual de la guia.
//
// idEscaneo (opcional): id unico del escaneo generado por el panel. Con
// reintento: true el panel avisa que esta reenviando un escaneo del que no
// recibio respuesta; si ya se aplico, se contesta lo mismo que la primera
// vez en lugar de mover la guia otra vez.
app.post('/api/guias/escanear', requireAuth, async (req, res) => {
  const { numeroGuia, plaza, modo, idEscaneo, reintento } = req.body || {};
  if (!numeroGuia || !plaza) return res.status(400).json({ error: 'numeroGuia y plaza son requeridos' });
  const inicio = performance.now();
  // Si el usuario tiene plaza asignada, solo puede escanear en esa plaza
  if (req.usuario.plaza && String(plaza).trim().toUpperCase() !== req.usuario.plaza) {
    return res.status(403).json({ error: `Tu usuario solo puede escanear en ${req.usuario.plaza}` });
  }
  // Cada rol solo hace el tipo de escaneo que le toca (salidas, ocurre o
  // domicilio). El panel ya oculta los demas, pero se valida aqui tambien:
  // esconder un boton no es una restriccion.
  const modoPedido = String(modo || 'bodega').trim().toLowerCase();
  if (!auth.puedeModo(req.usuario.roles, modoPedido)) {
    const permitidos = auth.modosDeRoles(req.usuario.roles);
    return res.status(403).json({
      error: permitidos.length
        ? `Tu usuario (${auth.nombresDeRoles(req.usuario.roles).join(', ')}) no puede hacer escaneos de tipo "${modoPedido}"`
        : 'Tu usuario no tiene permitido escanear guias',
    });
  }
  try {
    const numero = String(numeroGuia).trim().toUpperCase();
    const resultado = await guias.escanearGuia(numero, String(plaza).trim().toUpperCase(), modoPedido, req.usuario.usuario, {
      idEscaneo,
      reintento: reintento === true,
    });
    // Una guia que se da de alta con este escaneo se coteja con el SAD: si no
    // aparece facturada o su factura esta cancelada, el panel lo avisa. Nunca
    // frena el escaneo (el paquete fisico manda) ni lo hace fallar si el
    // cotejo falla.
    if (resultado.nueva) {
      resultado.aviso = await sad.avisoAlRegistrar(numero).catch((e) => {
        console.warn('[sad] No se pudo cotejar la guia con el SAD:', e.message);
        return null;
      });
    }
    // El panel muestra quien y cuando en la confirmacion del escaneo
    resultado.operador = req.usuario.nombre || req.usuario.usuario;
    resultado.hora = new Date().toISOString();
    // Cuanto tardo el servidor en atenderlo (sin contar la red hasta el
    // navegador). Queda en el log para saber donde se va el tiempo.
    resultado.ms = Math.round(performance.now() - inicio);
    console.log(
      `[escaneo] ${req.usuario.usuario} ${plaza} ${modoPedido} ${numero} -> ${resultado.tipo}` +
        `${resultado.yaAplicado ? ' (reintento, ya aplicado)' : ''}${resultado.aviso ? ` [aviso SAD: ${resultado.aviso}]` : ''} ${resultado.ms} ms`
    );
    res.json(resultado);
  } catch (e) {
    console.log(`[escaneo] ${req.usuario.usuario} ${plaza} ${modoPedido} ${String(numeroGuia).trim().toUpperCase()} -> rechazado: ${e.message}`);
    res.status(400).json({ error: e.message });
  }
});

// Borrar TODAS las guias para dejar el sistema como nuevo (solo administradores).
// Requiere enviar { confirmar: "BORRAR" } para evitar borrados accidentales.
app.post('/api/guias/borrar-todas', requireAuth, requireAdmin, async (req, res) => {
  if ((req.body || {}).confirmar !== 'BORRAR') {
    return res.status(400).json({ error: 'Confirmacion invalida' });
  }
  try {
    const eliminadas = await guias.borrarTodas();
    console.log(`[guias] ${req.usuario.usuario} borro todas las guias (${eliminadas})`);
    res.json({ ok: true, eliminadas });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Eliminar UNA guia con todo su historial (solo administradores). Pensado para
// deshacer una captura equivocada. Es definitivo, asi que exige confirmar el
// numero exacto de la guia; el borrado queda en el log del servidor.
app.delete('/api/guias/:numeroGuia', requireAuth, requireAdmin, async (req, res) => {
  const numeroGuia = req.params.numeroGuia.trim().toUpperCase();
  const confirmar = String((req.body || {}).confirmar || req.query.confirmar || '').trim().toUpperCase();
  if (confirmar !== numeroGuia) {
    return res.status(400).json({ error: `Confirmacion invalida: escribe el numero exacto de la guia (${numeroGuia})` });
  }
  try {
    const r = await guias.borrarGuia(numeroGuia, req.usuario.usuario, (req.body || {}).motivo);
    console.log(
      `[guias] ${req.usuario.usuario} elimino la guia ${r.numeroGuia} (estatus ${r.estatus}, ${r.eventos} evento(s)` +
        `${r.complemento ? `, complemento ${r.complemento}` : ''}). Motivo: ${r.motivo}`
    );
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Revertir el ultimo escaneo de una guia (solo administradores). Acepta una
// resolucion opcional de que paso con la guia (p. ej. entrega no pagada):
//  { resolucion: 'cancelada', numero: 'AN...' }  -> la guia se cancelo y toma
//    el numero de la nueva guia, conservando todo su historial. Opcionalmente
//    acepta "estatus" (con que estatus arranca la guia nueva; si no se indica,
//    regresa al estatus anterior al ultimo escaneo), "tipoEntrega" ('ocurre' o
//    'domicilio', obligatorio si ese estatus es entregado) y "conservarComplemento"
//    (por omision el complemento se queda con la guia cancelada).
//  { resolucion: 'complemento', numero: 'AN...' } -> se emitio un complemento:
//    solo queda activa la guia del complemento, que registra la anterior.
//    Exige "motivo" y el mismo prefijo (AN/BN) que la guia anterior.
app.post('/api/guias/:numeroGuia/revertir', requireAuth, requireAdmin, async (req, res) => {
  const { resolucion, numero, estatus, tipoEntrega, conservarComplemento, motivo } = req.body || {};
  let r = null;
  if (resolucion === 'cancelada' || resolucion === 'complemento') {
    r = { tipo: resolucion, numero };
    if (resolucion === 'cancelada') {
      r.estatus = estatus || null;
      // Solo cuando el estatus elegido es entregado: 'ocurre' o 'domicilio'
      r.tipoEntrega = tipoEntrega || null;
      r.conservarComplemento = conservarComplemento === true;
    }
    // Obligatorio en ambos: queda en el historial de la guia y en la bitacora
    r.motivo = motivo;
  } else if (resolucion) {
    return res.status(400).json({ error: 'Resolucion invalida: usa "cancelada" o "complemento"' });
  }
  try {
    const resultado = await guias.revertirUltimoEscaneo(
      req.params.numeroGuia.trim().toUpperCase(),
      req.usuario.usuario,
      r,
      req.usuario.nombre
    );
    res.json(resultado);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Bitacora de eliminaciones y cancelaciones (solo administradores). Es el
// registro que sobrevive a la guia: dice quien la borro o la cancelo y por que.
// Solo lectura: no hay forma de editarla ni de borrarla desde la aplicacion,
// que es justamente lo que la hace util como constancia.
app.get('/api/bitacora', requireAuth, requireAdmin, seguro(async (req, res) => {
  const { tipo, buscar, limit } = req.query;
  res.json({
    resumen: await guias.resumenBitacora(),
    registros: await guias.listarBitacora({ tipo, buscar, limit }),
  });
}));

app.get('/api/guias/resumen', requireAuth, seguro(async (req, res) => {
  res.json(await guias.resumen());
}));

// Actividad por dia (guias enviadas y entregas) para las graficas del dashboard
app.get('/api/guias/estadisticas', requireAuth, seguro(async (req, res) => {
  res.json(await guias.estadisticas(req.query.dias));
}));

// Guias estancadas: las que llevan ?dias o mas sin cambiar de estatus. De aqui
// come el aviso de la barra superior del panel. Va ANTES de /api/guias/:numero,
// o esa ruta se llevaria "estancadas" como si fuera un numero de guia.
app.get('/api/guias/estancadas', requireAuth, seguro(async (req, res) => {
  res.json(await guias.listarEstancadas({ dias: req.query.dias }));
}));

// Guias detenidas: en transito y sin escaneo en ?horas o mas. Alimenta la
// campana de notificaciones. Tambien va antes de /api/guias/:numero.
app.get('/api/guias/detenidas', requireAuth, seguro(async (req, res) => {
  res.json(await guias.listarDetenidas({ horas: req.query.horas }));
}));

// ---------- Conexion con el SAD (facturacion) ----------

// Estado de la sincronizacion: si esta configurada, cuando leyo por ultima
// vez y si fallo.
app.get('/api/sad/estado', requireAuth, (req, res) => {
  res.json(sad.estadoSincronizacion());
});

// Guias facturadas en el SAD que nadie ha escaneado todavia (?plaza=MTY|CDMX)
app.get('/api/sad/por-salir', requireAuth, async (req, res) => {
  try {
    res.json(await sad.listarPorSalir({ plaza: req.query.plaza && String(req.query.plaza).toUpperCase() }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Guias que ya existen aqui y cuya factura se cancelo en el SAD (campana)
app.get('/api/sad/canceladas', requireAuth, seguro(async (req, res) => {
  res.json(await sad.listarCanceladasConGuia());
}));

// Un administrador ya reviso la cancelacion: deja de avisarse
app.post('/api/sad/canceladas/:factura/revisada', requireAuth, requireAdmin, async (req, res) => {
  try {
    const factura = req.params.factura.trim().toUpperCase();
    res.json(await sad.marcarCancelacionRevisada(factura, req.usuario.usuario));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Volver a hacer la carga historica (?dias, 30 por omision). Se hace sola la
// primera vez; esto es para repetirla o ampliarla (administradores). Contesta
// de inmediato: la carga sigue en segundo plano y su avance se ve en Por salir.
app.post('/api/sad/cargar-historial', requireAuth, requireAdmin, (req, res) => {
  if (!sad.habilitado) return res.status(400).json({ error: 'La conexion con el SAD no esta configurada' });
  sad.cargarHistorial({ dias: (req.body || {}).dias }).catch(() => {});
  res.json({ iniciado: true });
});

// Leer el SAD en este momento sin esperar al siguiente ciclo (administradores)
app.post('/api/sad/sincronizar', requireAuth, requireAdmin, async (req, res) => {
  try {
    const resumen = await sad.sincronizar({ forzar: true });
    if (resumen && resumen.enCurso) {
      return res.status(409).json({ error: 'Ya se esta leyendo el SAD en este momento; espera un minuto.' });
    }
    res.json({ resumen, estado: sad.estadoSincronizacion() });
  } catch (e) {
    res.status(502).json({ error: e.message, estado: sad.estadoSincronizacion() });
  }
});

const ACCIONES_INTERNAS = ['ESCANEO_REPETIDO', 'CORRECCION', 'CAMBIO_NUMERO', 'COMPLEMENTO'];

// Quien hizo cada movimiento es informacion solo para administradores. A los
// demas usuarios se les quita el usuario de cada evento y, en las notas
// administrativas (correccion, cancelacion, complemento), se sustituye el
// nombre con que arrancan por una referencia generica. Se hace aqui y no en
// el panel: ocultar una columna no es una restriccion.
const NOTAS_CON_NOMBRE = [
  [/^Correccion de .+?: /, 'Correccion del administrador: '],
  [/^.+? cancelo la guia /, 'Un administrador cancelo la guia '],
  [/^.+? registro el complemento /, 'Un administrador registro el complemento '],
  [/^.+? cambio el complemento /, 'Un administrador cambio el complemento '],
];
function sinUsuario(eventos, usuarioQueConsulta) {
  if (auth.esAdmin(usuarioQueConsulta?.roles)) return eventos;
  return eventos.map(({ usuario, operador, ...ev }) => {
    let descripcion = ev.descripcion;
    if (descripcion && ACCIONES_INTERNAS.includes(ev.accion)) {
      for (const [patron, reemplazo] of NOTAS_CON_NOMBRE) {
        if (patron.test(descripcion)) { descripcion = descripcion.replace(patron, reemplazo); break; }
      }
    }
    return { ...ev, descripcion };
  });
}

app.get('/api/eventos', requireAuth, seguro(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 500);
  res.json(sinUsuario(await guias.listarEventos({ limit }), req.usuario));
}));

// ---------- Reportes ----------

// Tres reportes, cada uno en JSON para la vista previa, en PDF con el
// formato de la casa y en CSV para abrir en Excel. ?plaza=MTY|CDMX (ambas por
// omision) en los tres.
//  - salidas: las guias a las que se les dio salida un dia (?fecha, hoy por
//    omision), con hora y operador, para cotejar contra el manifiesto.
//  - entregadas: las entregadas en un rango de dias (?desde y ?hasta).
//  - bodega: lo que hay en bodega al momento.
//  - estancadas: las que llevan ?dias (2) o mas sin cambiar de estatus.
const REPORTES = {
  salidas: {
    datos: (q) => reportes.salidasDelDia({ fecha: q.fecha, plaza: q.plaza }),
    pdf: reportes.generarPdfSalidas,
    csv: reportes.csvSalidas,
    nombre: reportes.nombreSalidas,
  },
  entregadas: {
    datos: (q) => reportes.entregasEnRango({ desde: q.desde, hasta: q.hasta, plaza: q.plaza }),
    pdf: reportes.generarPdfEntregadas,
    csv: reportes.csvEntregadas,
    nombre: reportes.nombreEntregadas,
  },
  bodega: {
    datos: (q) => reportes.guiasEnBodega({ plaza: q.plaza }),
    pdf: reportes.generarPdfBodega,
    csv: reportes.csvBodega,
    nombre: reportes.nombreBodega,
  },
  // Las mismas del aviso ambar de la barra, todas y sin tope, para revisarlas
  // en papel (?dias, 2 por omision)
  estancadas: {
    datos: (q) => reportes.guiasEstancadas({ plaza: q.plaza, dias: q.dias }),
    pdf: reportes.generarPdfEstancadas,
    csv: reportes.csvEstancadas,
    nombre: reportes.nombreEstancadas,
  },
  // Guias de una caja (o de todas, agrupadas) segun la fecha de embarque del
  // SAD: ?fecha, ?caja (266, C-266...) y ?plaza
  caja: {
    datos: (q) => reportes.guiasPorCaja({ fecha: q.fecha, plaza: q.plaza, caja: q.caja }),
    pdf: reportes.generarPdfCaja,
    csv: reportes.csvCaja,
    nombre: reportes.nombreCaja,
  },
};

// Reemplazos del "Consecutivo de facturas" del SAD: se pega la tabla en el
// panel y se guardan las parejas guia anterior -> guia nueva. El reporte de
// estancadas las usa para decir con que guia se reemplazo cada una. Cargar es
// solo para administradores: unos datos mal pegados se verian en el reporte.
app.get('/api/reemplazos', requireAuth, seguro(async (req, res) => {
  res.json(await reemplazos.resumenReemplazos());
}));

app.post('/api/reemplazos', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json(await reemplazos.cargarConsecutivo(req.body && req.body.texto, req.usuario.usuario));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/reportes/:tipo(salidas|entregadas|bodega|estancadas|caja).:formato(json|pdf|csv)?', requireAuth, async (req, res) => {
  const r = REPORTES[req.params.tipo];
  const formato = req.params.formato || 'json';
  let datos;
  try {
    datos = await r.datos(req.query);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (formato === 'json') return res.json(datos);

  res.setHeader('Content-Disposition', `attachment; filename="${r.nombre(datos, formato)}"`);
  if (formato === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    return res.send(r.csv(datos));
  }
  res.setHeader('Content-Type', 'application/pdf');
  try {
    await r.pdf(datos, req.usuario.nombre || req.usuario.usuario, res);
  } catch (e) {
    console.error(`Error generando el PDF de ${req.params.tipo}:`, e);
    if (!res.headersSent) res.status(500).json({ error: 'No se pudo generar el PDF' });
    else res.destroy();
  }
});

app.get('/api/guias/:numeroGuia', requireAuth, seguro(async (req, res) => {
  const numeroGuia = req.params.numeroGuia.trim().toUpperCase();
  // Busca tambien por el numero de complemento
  const guia = await guias.buscarGuia(numeroGuia);
  // Reemplazos segun el Consecutivo de facturas del SAD. Si falla la consulta
  // el detalle sale igual, solo sin ese dato.
  const relacion = (n) => reemplazos.relacionDe(n).catch(() => null);
  if (!guia) {
    // Una guia nueva que reemplazo a otra casi nunca se ha escaneado todavia:
    // se dice a cual reemplaza en vez de solo "no encontrada"
    return res.status(404).json({
      error: 'Guia no encontrada',
      reemplazo: await relacion(numeroGuia),
      sad: await sad.facturaDe(numeroGuia).catch(() => null),
    });
  }
  const historial = sinUsuario(await guias.obtenerHistorial(guia.numero_guia), req.usuario);
  const factura = await sad.facturaDe(guia.numero_guia).catch(() => null);
  const facturaComplemento = guia.complemento ? await sad.facturaDe(guia.complemento).catch(() => null) : null;
  res.json({
    ...guia,
    mensaje: mensajeEstatus(guia.numero_guia, guia.estatus),
    historial,
    sad: factura,
    sadComplemento: facturaComplemento,
    reemplazo: await relacion(guia.numero_guia),
  });
}));

// Listado de guias. Ademas de buscar por numero y filtrar por estatus y plaza,
// acepta un rango de fechas (desde/hasta en AAAA-MM-DD) sobre el ultimo
// movimiento o sobre la fecha de registro, segun campoFecha.
app.get('/api/guias', requireAuth, async (req, res) => {
  const { buscar, estatus, plaza, desde, hasta, campoFecha } = req.query;
  try {
    res.json(
      await guias.listarGuias({
        buscar,
        estatus,
        plaza: plaza && plaza.toUpperCase(),
        desde,
        hasta,
        campoFecha,
      })
    );
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- API publica de rastreo (sin token, para clientes) ----------

// Solo permite consultar una guia por su numero exacto; nunca expone la lista
// completa ni las operaciones de escaneo. CORS abierto para poder llamarla
// desde la pagina web de la empresa.

app.get('/api/publico/guias/:numeroGuia', seguro(async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  const numeroGuia = req.params.numeroGuia.trim().toUpperCase();
  if (!/^[A-Z0-9-]{3,40}$/.test(numeroGuia)) {
    return res.status(400).json({ error: 'Numero de guia invalido' });
  }
  // Busca tambien por el numero de complemento: ambos numeros rastrean la
  // guia. Un numero que el SAD reemplazo lleva a la guia nueva.
  const guia = await guias.buscarGuiaReemplazada(numeroGuia);
  if (!guia) {
    // Aun sin escanear, si ya se facturo en el SAD el cliente ve que su envio
    // fue documentado
    const factura = await sad.facturaDe(numeroGuia).catch(() => null);
    // Las facturas historicas (de la carga de semanas atras) no se muestran
    // como "Documentado": ese envio seguramente ya se entrego
    if (factura && !factura.cancelada && !factura.historica && factura.desde_inicio) {
      const estatus = documentada(factura.plaza_origen);
      const fecha = factura.registrada_en || factura.visto_en;
      return res.json({
        numeroGuia,
        complemento: null,
        estatus,
        mensaje: mensajeEstatus(numeroGuia, estatus),
        actualizado_en: fecha,
        historial: [eventoDocumentada(factura, null)],
      });
    }
    return res.status(404).json({ error: 'No encontramos esa guia. Verifica el numero e intenta de nuevo.' });
  }
  // Los escaneos repetidos, las anotaciones internas (correcciones, cambios de
  // numero, complementos) y los escaneos revertidos no se muestran al cliente
  const historial = (await guias.obtenerHistorial(guia.numero_guia))
    .filter((ev) => !ACCIONES_INTERNAS.includes(ev.accion) && !ev.revertido)
    .map(({ accion, descripcion, creado_en }) => ({ accion, descripcion, creado_en }));
  // El primer paso de la historia es cuando se documento en el SAD
  const factura = await sad.facturaDe(guia.numero_guia).catch(() => null);
  if (factura && !factura.cancelada && factura.desde_inicio) historial.push(eventoDocumentada(factura, guia));
  res.json({
    numeroGuia: guia.numero_guia,
    complemento: guia.complemento || null,
    estatus: guia.estatus,
    mensaje: mensajeEstatus(guia.numero_guia, guia.estatus),
    actualizado_en: guia.actualizado_en,
    historial,
  });
}));

// Primer paso de la historia: cuando se facturo. Mientras no se lee el
// detalle de la factura solo se sabe cuando la vio la sincronizacion, que
// puede ser DESPUES de los escaneos; en ese caso se usa el registro de la guia
// para que la historia no quede desordenada.
function eventoDocumentada(factura, guia) {
  const plaza = factura.plaza_origen === 'MTY' ? 'MTY' : 'CDMX';
  let fecha = factura.registrada_en || factura.visto_en;
  // Nunca despues del alta de la guia: una guia que el SAD reemplazo tiene
  // una factura nueva, posterior a su salida, y "documentado" saldria al
  // final del historial del cliente
  if (guia && new Date(guia.creado_en) < new Date(fecha)) fecha = guia.creado_en;
  return { accion: 'DOCUMENTADA', descripcion: `Envio documentado en ${plaza}`, creado_en: fecha };
}

// ---------- Webhook de WhatsApp Business Cloud API (Meta) ----------

// Verificacion del webhook (Meta hace un GET al configurar la URL)
app.get('/webhook/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Recepcion de mensajes entrantes
app.post('/webhook/whatsapp', async (req, res) => {
  res.sendStatus(200); // Meta requiere respuesta rapida

  try {
    const entry = req.body.entry?.[0];
    const change = entry?.changes?.[0];
    const mensaje = change?.value?.messages?.[0];
    if (!mensaje) return;

    const de = mensaje.from;
    const texto = mensaje.text?.body;
    const numeroGuia = extraerNumeroGuia(texto);

    if (!numeroGuia) {
      await enviarMensaje(de, 'Hola, por favor envia tu numero de guia para consultar su estatus.');
      return;
    }

    // Busca tambien por el numero de complemento y por el que reemplazo el SAD
    const guia = await guias.buscarGuiaReemplazada(numeroGuia);
    if (!guia) {
      const factura = await sad.facturaDe(numeroGuia).catch(() => null);
      if (factura && !factura.cancelada && !factura.historica && factura.desde_inicio) {
        await enviarMensaje(de, mensajeEstatus(numeroGuia, documentada(factura.plaza_origen)));
        return;
      }
      await enviarMensaje(de, `No encontramos la guia ${numeroGuia}. Verifica el numero e intenta de nuevo.`);
      return;
    }

    await enviarMensaje(de, mensajeEstatus(guia.numero_guia, guia.estatus));
  } catch (e) {
    console.error('Error procesando webhook de WhatsApp:', e);
  }
});

// Manejador final de errores: responde JSON claro y el servidor sigue vivo
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'El cuerpo de la peticion no es JSON valido' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'El cuerpo de la peticion es demasiado grande' });
  }
  console.error('Error no controlado:', err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Error interno del servidor. Intenta de nuevo en un momento.' });
  }
});

const PORT = process.env.PORT || 3000;
init()
  .then(() => auth.initAuth())
  .then(() => sad.initSad())
  .then(() => reemplazos.initReemplazos())
  .then(() => guias.marcarRevertidosHistoricos())
  .then(() => guias.marcarDuplicadosHistoricos())
  .then(() => guias.migrarComplementos())
  .then(() => guias.registrarComplementosEnBitacora())
  .then(() => guias.reescribirNotasConNombre())
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Sistema de guias escuchando en http://localhost:${PORT}`);
    });
    sad.arrancar();
  })
  .catch((e) => {
    console.error('Error inicializando la base de datos:', e);
    process.exit(1);
  });
