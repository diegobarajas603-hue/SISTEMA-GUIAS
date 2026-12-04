// Ejecutivo (quien capturo la venta en el SAD), camion de la Carta Porte y
// busqueda de ventas por folio. HTML con la misma estructura que el SAD real
// (venta AN819249, 4-dic-2026), sin ids ni correos reales.
const test = require('node:test');
const assert = require('node:assert');
const { leerVenta, leerBusquedaVentas, nombreEjecutivo } = require('../src/sad');

const VENTA = `<html><head><title> venta # AN819249 @t SAD, Tauro.</title></head><body>
<div class="container clientContainer"> <div class="area1"> Cliente: </div> <div class="area2"> 4217 - HOLBERT DE MEXICO </div> </div>
<div class="container receiver receiverContainer"> <div class="area11">Destinatario:</div> <div class="area22"> 4217 - HOLBERT DE MEXICO </div> </div>
<div class="container receiver receiverSubsidiaryContainer"> <div class="area11">C. sucursal:</div> <div class="area22"> ZONE COMPRA </div> </div>
<div class="container statusContainer"> <div class="area1"> Status </div> <div class="area2"> pagada </div> </div>
<div class="area1 fleteVehicleLabel">Unidad:</div><div class="area2 fleteVehicleField">TR-181</div>
<div class="area1 fleteVehicleLabel">Remolque:</div><div class="area2 fleteVehicleField">C-269 - 53 PIES  - 25 TONELADAS</div>
<div class="area1 fleteVehicleLabel">Chofer:</div><div class="area2 driver_area2 fleteVehicleField"> SERGIO TORRES MARTINEZ <select name="d"></select></div>
<div class="container registredDataContainer"> <div class="area1"> Registrado por </div> <div class="area2" id="registred_by_oringin"> alexacab / 23-11-2026 08:49 </div> </div>
</body></html>`;

test('lee unidad, caja, chofer, cliente y el ejecutivo de la venta', () => {
  const v = leerVenta(VENTA);
  assert.strictEqual(v.folio, 'AN819249');
  assert.strictEqual(v.unidad, 'TR-181');
  assert.strictEqual(v.remolque, 'C-269 - 53 PIES - 25 TONELADAS');
  assert.strictEqual(v.chofer, 'SERGIO TORRES MARTINEZ');
  assert.strictEqual(v.registradoPor, 'alexacab');
  assert.strictEqual(v.cliente, '4217 - HOLBERT DE MEXICO');
  assert.strictEqual(v.tipoEntrega, 'domicilio');
});

test('venta sin Carta Porte ni registro: todo queda en null', () => {
  const v = leerVenta('<html><title> venta # AN1 @t SAD</title></html>');
  assert.deepStrictEqual([v.unidad, v.chofer, v.registradoPor], [null, null, null]);
});

test('nombre del ejecutivo a partir del usuario del SAD', () => {
  assert.strictEqual(nombreEjecutivo('alexacab'), 'Alecxa');
  assert.strictEqual(nombreEjecutivo('angela'), 'Angela');
  assert.strictEqual(nombreEjecutivo('IBONNE'), 'Ibonne');
  assert.strictEqual(nombreEjecutivo('alberto'), 'Alberto');
  assert.strictEqual(nombreEjecutivo(null), null);
});

const BUSQUEDA = `
<div class="item CANCELED" id="item_309126" style="x"> <div value="id" class="id">309126</div> <div class="folio"> <a href="L" tabindex="11">BN1022829</a> </div> <div class="client"><span><a href="L" >572-DURA BOND DE MEXICO</a></span></div> <div class="date " > <span class="date">27-11-2026</span></div></div>
<div class="item" id="item_309125"> <div value="id" class="id">309125</div> <div class="folio"> <a href="L">BN1022829</a> </div> <div class="client"><span><a href="L" >375-DISTRIBUIDORA MAYORISTA</a></span></div></div>
<div class="item" id="item_1"> <div class="nada"></div></div>`;

test('busqueda por folio: id, folio, cliente y si esta cancelada', () => {
  assert.deepStrictEqual(leerBusquedaVentas(BUSQUEDA), [
    { ventaId: 309126, folio: 'BN1022829', cliente: '572-DURA BOND DE MEXICO', cancelada: true },
    { ventaId: 309125, folio: 'BN1022829', cliente: '375-DISTRIBUIDORA MAYORISTA', cancelada: false },
  ]);
  assert.deepStrictEqual(leerBusquedaVentas('<html>sin resultados</html>'), []);
});
