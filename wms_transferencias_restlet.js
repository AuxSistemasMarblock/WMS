/**
 * WMS · Transferencias (TOs)
 *
 * RESTlet propio para apartar material con una Transfer Order y surtirla.
 * Es independiente de wms_restlet.js (firmas y cierre de IF).
 *
 * POST { action, ... } -> { success: true, ... } | { success: false, code, error }
 *
 *   consultarLotes  { articuloId?, ubicacionId, loteIds? }
 *   crearTO         { wmsId, origenId, destinoId, lineas, memo? }
 *   actualizarTO    { toId, lineas }              solo si la TO no tiene IF
 *   cancelarTO      { toId }                      solo si la TO no tiene IF
 *   crearIF         { wmsId, toId }               nace en Picked
 *   empacarIF       { ifId, toId }                Picked -> Packed
 *   eliminarIF      { ifId, toId }                solo si no está enviada
 *   probarVenta     { clienteId, ubicacionId, articuloId, loteId, cantidad, campos? }
 *                   SOLO SANDBOX: intenta una SO con el lote y la borra
 *
 * lineas: [{ articuloId, lotes: [{ loteId, cantidad }] }], una por artículo.
 * loteId es el internalid del inventory number, no el texto del lote.
 * wmsId identifica la operación: repetirla devuelve el registro ya creado.
 *
 * @NApiVersion 2.1
 * @NScriptType RESTlet
 * @NModuleScope SameAccount
 */
define(['N/record', 'N/search', 'N/runtime', 'N/error'], (record, search, runtime, error) => {

    const PICKED = 'A';
    const PACKED = 'B';
    const SHIPPED = 'C';
    const TO_PENDIENTE_SURTIR = 'B';

    const fallar = (name, message) => { throw error.create({ name, message, notifyOff: true }); };

    const requerir = (datos, campos) => {
        const faltan = campos.filter(c => datos[c] === undefined || datos[c] === null || datos[c] === '');
        if (faltan.length) fallar('WMS_DATOS_INVALIDOS', 'Faltan: ' + faltan.join(', '));
    };

    // m² con hasta 5 decimales (precisión de cantidades en NetSuite)
    const redondear = n => Math.round(Number(n) * 1e5) / 1e5;

    // ---------- Validación y lectura ----------

    const validarLineas = (lineas) => {
        if (!Array.isArray(lineas) || !lineas.length) fallar('WMS_DATOS_INVALIDOS', 'lineas está vacío');
        const articulos = new Set();
        const lotes = new Set();
        return lineas.map(l => {
            const articuloId = String(l.articuloId || '');
            if (!articuloId || articulos.has(articuloId)) {
                fallar('WMS_DATOS_INVALIDOS', 'Artículo vacío o repetido: ' + articuloId);
            }
            articulos.add(articuloId);
            if (!Array.isArray(l.lotes) || !l.lotes.length) {
                fallar('WMS_DATOS_INVALIDOS', 'El artículo ' + articuloId + ' no tiene lotes');
            }
            const asignados = l.lotes.map(x => {
                const loteId = String(x.loteId || '');
                const cantidad = redondear(x.cantidad);
                if (!loteId || lotes.has(loteId)) fallar('WMS_DATOS_INVALIDOS', 'Lote vacío o repetido: ' + loteId);
                if (!(cantidad > 0)) fallar('WMS_DATOS_INVALIDOS', 'Cantidad inválida en el lote ' + loteId);
                lotes.add(loteId);
                return { loteId, cantidad };
            });
            return {
                articuloId,
                lotes: asignados,
                cantidad: redondear(asignados.reduce((s, x) => s + x.cantidad, 0))
            };
        });
    };

    const buscarPorExternalId = (tipo, externalId) => {
        const r = search.create({ type: tipo, filters: [['externalid', 'anyof', externalId], 'and', ['mainline', 'is', 'T']] })
            .run().getRange({ start: 0, end: 1 });
        return r.length ? r[0].id : null;
    };

    const buscarIFsDeTO = (toId) => search.create({
        type: 'itemfulfillment',
        filters: [['createdfrom', 'anyof', toId], 'and', ['mainline', 'is', 'T']]
    }).run().getRange({ start: 0, end: 10 }).map(r => r.id);

    const exigirSinIF = (toId) => {
        const ifs = buscarIFsDeTO(toId);
        if (ifs.length) fallar('WMS_TO_CON_IF', 'La TO ' + toId + ' ya tiene IF: ' + ifs.join(', '));
    };

    const leerLineas = (rec) => {
        const lineas = [];
        for (let i = 0; i < rec.getLineCount({ sublistId: 'item' }); i++) {
            const lotes = [];
            if (rec.hasSublistSubrecord({ sublistId: 'item', fieldId: 'inventorydetail', line: i })) {
                const det = rec.getSublistSubrecord({ sublistId: 'item', fieldId: 'inventorydetail', line: i });
                for (let j = 0; j < det.getLineCount({ sublistId: 'inventoryassignment' }); j++) {
                    const leer = f => det.getSublistValue({ sublistId: 'inventoryassignment', fieldId: f, line: j });
                    lotes.push({ loteId: String(leer('issueinventorynumber')), cantidad: Number(leer('quantity')) });
                }
            }
            lineas.push({
                articuloId: String(rec.getSublistValue({ sublistId: 'item', fieldId: 'item', line: i })),
                cantidad: Number(rec.getSublistValue({ sublistId: 'item', fieldId: 'quantity', line: i })),
                lotes
            });
        }
        return lineas;
    };

    // Se relee lo guardado: el WMS compara contra NetSuite, no contra lo que envió.
    const describir = (tipo, id) => {
        const rec = record.load({ type: tipo, id });
        return { id: String(id), tranid: rec.getValue({ fieldId: 'tranid' }), lineas: leerLineas(rec) };
    };

    // ---------- Escritura de lotes ----------

    // Un lote que la TO ya aparta conserva su asignación: si se quita y se vuelve
    // a agregar, NetSuite lo cuenta como no disponible y rechaza el cambio.
    const escribirLinea = (rec, i, linea) => {
        rec.setSublistValue({ sublistId: 'item', fieldId: 'quantity', line: i, value: linea.cantidad });
        const det = rec.getSublistSubrecord({ sublistId: 'item', fieldId: 'inventorydetail', line: i });
        const sublistId = 'inventoryassignment';
        const pendientes = new Map(linea.lotes.map(x => [x.loteId, x.cantidad]));

        for (let j = det.getLineCount({ sublistId }) - 1; j >= 0; j--) {
            const loteId = String(det.getSublistValue({ sublistId, fieldId: 'issueinventorynumber', line: j }));
            if (!pendientes.has(loteId)) {
                det.removeLine({ sublistId, line: j });
                continue;
            }
            const cantidad = pendientes.get(loteId);
            if (redondear(det.getSublistValue({ sublistId, fieldId: 'quantity', line: j })) !== cantidad) {
                det.setSublistValue({ sublistId, fieldId: 'quantity', line: j, value: cantidad });
            }
            pendientes.delete(loteId);
        }
        pendientes.forEach((cantidad, loteId) => {
            const j = det.getLineCount({ sublistId });
            det.insertLine({ sublistId, line: j });
            det.setSublistValue({ sublistId, fieldId: 'issueinventorynumber', line: j, value: loteId });
            det.setSublistValue({ sublistId, fieldId: 'quantity', line: j, value: cantidad });
        });
    };

    const agregarLinea = (rec, linea) => {
        const i = rec.getLineCount({ sublistId: 'item' });
        rec.insertLine({ sublistId: 'item', line: i });
        rec.setSublistValue({ sublistId: 'item', fieldId: 'item', line: i, value: linea.articuloId });
        escribirLinea(rec, i, linea);
        return i;
    };

    // ---------- Acciones ----------

    const consultarLotes = (d) => {
        requerir(d, ['ubicacionId']);
        const filters = [['location', 'anyof', d.ubicacionId]];
        if (d.articuloId) filters.push('and', ['item', 'anyof', d.articuloId]);
        if (d.loteIds && d.loteIds.length) filters.push('and', ['internalid', 'anyof', d.loteIds]);
        if (filters.length === 1) fallar('WMS_DATOS_INVALIDOS', 'Falta articuloId o loteIds');

        const lotes = search.create({
            type: 'inventorynumber',
            filters,
            columns: ['inventorynumber', 'item', 'location', 'quantityonhand', 'quantityavailable']
        }).run().getRange({ start: 0, end: 1000 }).map(r => ({
            loteId: String(r.id),
            lote: r.getValue({ name: 'inventorynumber' }),
            articuloId: String(r.getValue({ name: 'item' })),
            ubicacionId: String(r.getValue({ name: 'location' })),
            fisico: Number(r.getValue({ name: 'quantityonhand' })) || 0,
            disponible: Number(r.getValue({ name: 'quantityavailable' })) || 0
        }));
        return { lotes, truncado: lotes.length === 1000 };
    };

    const crearTO = (d) => {
        requerir(d, ['wmsId', 'origenId', 'destinoId']);
        if (String(d.origenId) === String(d.destinoId)) {
            fallar('WMS_DATOS_INVALIDOS', 'El origen y el destino son la misma ubicación');
        }
        const lineas = validarLineas(d.lineas);
        const externalid = 'WMS-TO-' + d.wmsId;

        const existente = buscarPorExternalId('transferorder', externalid);
        if (existente) return { repetida: true, to: describir('transferorder', existente) };

        const rec = record.create({ type: 'transferorder', isDynamic: false });
        const poner = (fieldId, value) => rec.setValue({ fieldId, value });
        if (runtime.isFeatureInEffect({ feature: 'SUBSIDIARIES' })) {
            // En OneWorld la subsidiaria va antes que las ubicaciones
            const sub = record.load({ type: 'location', id: d.origenId }).getValue({ fieldId: 'subsidiary' });
            poner('subsidiary', Array.isArray(sub) ? sub[0] : sub);
        }
        poner('externalid', externalid);
        poner('location', d.origenId);
        poner('transferlocation', d.destinoId);
        poner('orderstatus', TO_PENDIENTE_SURTIR);
        if (d.memo) poner('memo', d.memo);
        lineas.forEach(l => agregarLinea(rec, l));

        return { repetida: false, to: describir('transferorder', rec.save()) };
    };

    const actualizarTO = (d) => {
        requerir(d, ['toId']);
        const lineas = validarLineas(d.lineas);
        exigirSinIF(d.toId);

        const rec = record.load({ type: 'transferorder', id: d.toId, isDynamic: false });
        const pendientes = new Map(lineas.map(l => [l.articuloId, l]));
        for (let i = rec.getLineCount({ sublistId: 'item' }) - 1; i >= 0; i--) {
            const articuloId = String(rec.getSublistValue({ sublistId: 'item', fieldId: 'item', line: i }));
            const linea = pendientes.get(articuloId);
            if (linea) {
                escribirLinea(rec, i, linea);
                pendientes.delete(articuloId);
            } else {
                rec.removeLine({ sublistId: 'item', line: i });
            }
        }
        pendientes.forEach(l => agregarLinea(rec, l));
        rec.save();
        return { to: describir('transferorder', d.toId) };
    };

    // Se cierran las líneas en lugar de borrar la TO, para conservar el historial.
    const cancelarTO = (d) => {
        requerir(d, ['toId']);
        exigirSinIF(d.toId);
        const rec = record.load({ type: 'transferorder', id: d.toId, isDynamic: false });
        for (let i = 0; i < rec.getLineCount({ sublistId: 'item' }); i++) {
            rec.setSublistValue({ sublistId: 'item', fieldId: 'isclosed', line: i, value: true });
        }
        rec.save();
        return { toId: String(d.toId) };
    };

    const crearIF = (d) => {
        requerir(d, ['wmsId', 'toId']);
        const externalid = 'WMS-IF-' + d.wmsId;
        const existente = buscarPorExternalId('itemfulfillment', externalid);
        if (existente) {
            cargarIF({ ifId: existente, toId: d.toId });
            return { repetida: true, if: describir('itemfulfillment', existente) };
        }
        exigirSinIF(d.toId);

        const rec = record.transform({ fromType: 'transferorder', fromId: d.toId, toType: 'itemfulfillment' });
        rec.setValue({ fieldId: 'externalid', value: externalid });
        rec.setValue({ fieldId: 'shipstatus', value: PICKED });
        for (let i = 0; i < rec.getLineCount({ sublistId: 'item' }); i++) {
            rec.setSublistValue({ sublistId: 'item', fieldId: 'itemreceive', line: i, value: true });
        }
        return { repetida: false, if: describir('itemfulfillment', rec.save()) };
    };

    // Exige que la IF sea de esa TO: un id equivocado nunca toca la IF de una venta.
    const cargarIF = (d) => {
        requerir(d, ['ifId', 'toId']);
        const rec = record.load({ type: 'itemfulfillment', id: d.ifId });
        if (String(rec.getValue({ fieldId: 'createdfrom' })) !== String(d.toId)) {
            fallar('WMS_IF_AJENA', 'La IF ' + d.ifId + ' no pertenece a la TO ' + d.toId);
        }
        return rec;
    };

    const empacarIF = (d) => {
        const rec = cargarIF(d);
        const estado = rec.getValue({ fieldId: 'shipstatus' });
        if (estado === SHIPPED) fallar('WMS_IF_ENVIADA', 'La IF ' + d.ifId + ' ya fue enviada');
        if (estado === PICKED) {
            rec.setValue({ fieldId: 'shipstatus', value: PACKED });
            rec.save();
        }
        return { ifId: String(d.ifId), estado: PACKED };
    };

    const eliminarIF = (d) => {
        const rec = cargarIF(d);
        if (rec.getValue({ fieldId: 'shipstatus' }) === SHIPPED) {
            fallar('WMS_IF_ENVIADA', 'La IF ' + d.ifId + ' ya fue enviada');
        }
        record.delete({ type: 'itemfulfillment', id: d.ifId });
        return { ifId: String(d.ifId) };
    };

    const probarVenta = (d) => {
        if (runtime.envType !== runtime.EnvType.SANDBOX) fallar('WMS_SOLO_SANDBOX', 'Acción disponible solo en sandbox');
        requerir(d, ['clienteId', 'ubicacionId', 'articuloId', 'loteId', 'cantidad']);

        const rec = record.create({ type: 'salesorder', isDynamic: false });
        rec.setValue({ fieldId: 'entity', value: d.clienteId });
        rec.setValue({ fieldId: 'location', value: d.ubicacionId });
        rec.setValue({ fieldId: 'orderstatus', value: 'B' });
        rec.setValue({ fieldId: 'memo', value: 'PRUEBA WMS TRANSFERENCIAS' });
        // Campos obligatorios del formulario de SO de cada cuenta
        Object.entries(d.campos || {}).forEach(([fieldId, value]) => rec.setValue({ fieldId, value }));
        const cantidad = redondear(d.cantidad);
        const i = agregarLinea(rec, {
            articuloId: d.articuloId, cantidad, lotes: [{ loteId: d.loteId, cantidad }]
        });
        rec.setSublistValue({ sublistId: 'item', fieldId: 'location', line: i, value: d.ubicacionId });

        let soId;
        try {
            soId = rec.save();
        } catch (e) {
            return { vendible: false, motivo: e.message, codigo: e.name };
        }
        record.delete({ type: 'salesorder', id: soId });
        return { vendible: true };
    };

    const ACCIONES = {
        consultarLotes, crearTO, actualizarTO, cancelarTO, crearIF, empacarIF, eliminarIF, probarVenta
    };

    const post = (cuerpo) => {
        let accion;
        try {
            const datos = typeof cuerpo === 'string' ? JSON.parse(cuerpo) : cuerpo;
            accion = datos && datos.action;
            if (!Object.prototype.hasOwnProperty.call(ACCIONES, accion)) {
                fallar('WMS_ACCION_INVALIDA', 'Acción no reconocida: ' + accion);
            }
            return Object.assign({ success: true }, ACCIONES[accion](datos));
        } catch (e) {
            log.error({ title: 'WMS transferencias · ' + accion, details: e });
            return { success: false, code: e.name, error: e.message };
        }
    };

    return { post };
});
