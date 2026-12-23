/**
 * Cliente del RESTlet de Transferencias (wms_transferencias_restlet.js).
 *
 * Distingue dos fallos, porque se atienden distinto:
 *  - NetSuite rechazó la operación: no hubo cambio (`incierto: false`).
 *  - No se sabe si se aplicó (timeout, red, 5xx): `incierto: true`. Se retoma
 *    repitiendo la misma llamada, que el RESTlet no duplica.
 */

const netsuiteClient = require('../config/netsuiteRestlet');
const config = require('../config/environments');

// Crear una IF tarda más de 20 s en sandbox
const TIMEOUT_MS = 90000;
const SIN_EJECUTAR = [401, 403, 404, 429];

async function publicar(script, deploy, cuerpo) {
  let data;
  try {
    ({ data } = await netsuiteClient.post(
      `/app/site/hosting/restlet.nl?script=${script}&deploy=${deploy}`,
      cuerpo,
      { timeout: TIMEOUT_MS }
    ));
  } catch (e) {
    const status = e.response?.status;
    throw Object.assign(new Error(status ? `NetSuite respondió HTTP ${status}` : 'NetSuite no respondió'), {
      incierto: !SIN_EJECUTAR.includes(status)
    });
  }

  if (data?.success) return data;
  throw Object.assign(new Error(data?.error || 'Respuesta inválida de NetSuite'), {
    code: data?.code,
    incierto: data?.success !== false
  });
}

async function llamar(action, datos) {
  const script = process.env.NETSUITE_TRANSFER_RESTLET_SCRIPT_ID;
  if (!script) {
    throw Object.assign(new Error('Falta configurar NETSUITE_TRANSFER_RESTLET_SCRIPT_ID'), { incierto: false });
  }
  return publicar(script, process.env.NETSUITE_TRANSFER_RESTLET_DEPLOY_ID || '1', { action, ...datos });
}

/** Pasa la IF a Shipped con el mismo RESTlet que usan las ventas. Repetirlo no cambia nada. */
const enviarIF = ifId => {
  const { scriptId, deployId } = config.netsuite.restlet;
  return publicar(scriptId, deployId, { action: 'updateIFStatus', internalId: ifId });
};

module.exports = { llamar, enviarIF, TIMEOUT_MS };
