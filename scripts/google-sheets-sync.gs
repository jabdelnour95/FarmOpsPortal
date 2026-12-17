/**
 * Finca Tierramor — espejo de solo lectura de Supabase en Google Sheets.
 * Instrucciones: Docs/GOOGLE_SHEETS_SYNC.md
 *
 * Las credenciales viven en Propiedades del script, nunca en este archivo.
 */

var REPORTES = [
  { reporte: 'cosechas', hoja: 'Datos_Cosechas', columnas: [
    ['fecha', 'Fecha'], ['semana', 'Semana'], ['cultivo', 'Cultivo'], ['area', 'Área'], ['cama', 'Cama'],
    ['cantidad', 'Cantidad'], ['unidad', 'Unidad'], ['precio_referencia', 'Precio referencia'],
    ['valor_monetario', 'Valor'], ['moneda', 'Moneda'], ['destino', 'Destino'],
    ['fecha_entrega_pedido', 'Entrega del pedido'], ['estado_pedido', 'Estado del pedido'], ['id_cosecha', 'ID']] },
  { reporte: 'siembras', hoja: 'Datos_Siembras', columnas: [
    ['fecha', 'Fecha'], ['semana', 'Semana'], ['cultivo', 'Cultivo'], ['area', 'Área'], ['camas', 'Camas'],
    ['cantidad', 'Cantidad'], ['material', 'Material'], ['estado', 'Estado'], ['lote', 'Lote'], ['id_siembra', 'ID']] },
  { reporte: 'biofabrica', hoja: 'Datos_Biofabrica', columnas: [
    ['fecha', 'Fecha'], ['semana', 'Semana'], ['tipo', 'Tipo'], ['producto', 'Producto'],
    ['cantidad', 'Cantidad'], ['unidad', 'Unidad'], ['destino', 'Destino'], ['referencia', 'Referencia']] },
  { reporte: 'inventarios', hoja: 'Datos_Inventarios', columnas: [
    ['categoria', 'Categoría'], ['producto', 'Producto'], ['unidad', 'Unidad'],
    ['stock_actual', 'Stock actual'], ['stock_minimo', 'Stock mínimo'], ['bajo_minimo', 'Bajo mínimo']] }
];

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Finca Tierramor')
    .addItem('Actualizar datos', 'actualizarDatos')
    .addSeparator()
    .addItem('Configurar conexión', 'configurarConexion')
    .addItem('Activar actualización diaria (6 a. m.)', 'activarActualizacionDiaria')
    .addToUi();
}

/** Guarda la URL y la clave pública, y genera el token de reportes. */
function configurarConexion() {
  var ui = SpreadsheetApp.getUi();
  var url = ui.prompt('URL del proyecto Supabase', 'Ejemplo: https://xxxx.supabase.co', ui.ButtonSet.OK_CANCEL);
  if (url.getSelectedButton() !== ui.Button.OK) return;
  var key = ui.prompt('Clave pública (anon o publishable)', 'NO pegues la clave service_role ni una clave secreta.', ui.ButtonSet.OK_CANCEL);
  if (key.getSelectedButton() !== ui.Button.OK) return;

  var limpia = key.getResponseText().trim();
  if (limpia.indexOf('sb_secret_') === 0 || rolDeClave_(limpia) === 'service_role') {
    ui.alert('Esa es una clave secreta. Usá la clave pública. No se guardó nada.');
    return;
  }

  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('REPORT_TOKEN') || (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  props.setProperties({
    SUPABASE_URL: url.getResponseText().trim().replace(/\/+$/, ''),
    SUPABASE_PUBLIC_KEY: limpia,
    REPORT_TOKEN: token
  });

  var hash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  var sql = "INSERT INTO public.report_tokens (token_hash, label) VALUES ('" + hash + "', 'google-sheets') ON CONFLICT DO NOTHING;";
  ui.showModalDialog(HtmlService.createHtmlOutput(
    '<p style="font-family:sans-serif">Copiá esta línea, pegala en el SQL Editor de Supabase y ejecutala una sola vez:</p>' +
    '<textarea style="width:100%;height:110px" onclick="this.select()">' + sql + '</textarea>'
  ).setWidth(520).setHeight(220), 'Último paso');
}

function rolDeClave_(key) {
  try {
    var parte = key.split('.')[1];
    while (parte.length % 4) parte += '=';
    return JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parte)).getDataAsString()).role;
  } catch (e) {
    return null;
  }
}

function pedirReporte_(nombre) {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('SUPABASE_URL');
  var key = props.getProperty('SUPABASE_PUBLIC_KEY');
  var token = props.getProperty('REPORT_TOKEN');
  if (!url || !key || !token) throw new Error('Falta configurar: menú Finca Tierramor → Configurar conexión.');

  var headers = { apikey: key };
  if (key.indexOf('eyJ') === 0) headers.Authorization = 'Bearer ' + key;
  var res = UrlFetchApp.fetch(url + '/rest/v1/rpc/finca_reporte', {
    method: 'post',
    contentType: 'application/json',
    headers: headers,
    payload: JSON.stringify({ p_token: token, p_reporte: nombre }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('No se pudo leer "' + nombre + '" (' + res.getResponseCode() + '): ' + res.getContentText().slice(0, 200));
  }
  return JSON.parse(res.getContentText());
}

// Un texto que empieza como fórmula no debe ejecutarse en la hoja.
function celda_(valor) {
  if (valor === null || valor === undefined) return '';
  if (typeof valor === 'string' && /^[=+\-@]/.test(valor)) return "'" + valor;
  return valor;
}

function actualizarDatos() {
  var libro = SpreadsheetApp.getActive();
  // Primero se descarga todo: si algo falla, las hojas conservan los datos anteriores.
  var datos = REPORTES.map(function (r) { return pedirReporte_(r.reporte); });
  var ahora = Utilities.formatDate(new Date(), 'America/Costa_Rica', 'dd/MM/yyyy HH:mm');

  REPORTES.forEach(function (r, i) {
    var hoja = libro.getSheetByName(r.hoja);
    if (!hoja) {
      hoja = libro.insertSheet(r.hoja);
      hoja.protect().setDescription('Espejo de Supabase: los cambios se hacen en la app').setWarningOnly(true);
    }
    var filas = [r.columnas.map(function (c) { return c[1]; })].concat(datos[i].map(function (fila) {
      return r.columnas.map(function (c) { return celda_(fila[c[0]]); });
    }));
    hoja.clearContents();
    hoja.getRange(1, 1, filas.length, r.columnas.length).setValues(filas);
    hoja.getRange(1, 1, 1, r.columnas.length).setFontWeight('bold');
    hoja.setFrozenRows(1);
    hoja.getRange('A1').setNote('Actualizado: ' + ahora);
  });

  libro.toast('Datos actualizados: ' + ahora, 'Finca Tierramor');
}

function activarActualizacionDiaria() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'actualizarDatos') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('actualizarDatos').timeBased().everyDays(1).atHour(6).inTimezone('America/Costa_Rica').create();
  SpreadsheetApp.getActive().toast('Se actualizará todos los días entre las 6 y las 7 a. m.', 'Finca Tierramor');
}
