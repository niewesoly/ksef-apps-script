// ============================================================
// zhr-ksef-sheets — sync faktur KSeF do Google Sheets
// ============================================================

// Script Properties (ustaw w: Apps Script → Ustawienia projektu → Właściwości skryptu)
var PROP_API_KEY = "ZHR_KSEF_API_KEY";
var PROP_TENANT_ID = "ZHR_KSEF_TENANT_ID";
var PROP_DRIVE_FOLDER_ID = "ZHR_KSEF_DRIVE_FOLDER_ID";
var PROP_ADMIN_EMAIL = "ZHR_KSEF_ADMIN_EMAIL";
// set by the script itself: the row where an interrupted run should continue
var PROP_EXISTING_CORRECTIONS_ROW = "ZHR_KSEF_EXISTING_CORRECTIONS_ROW";

var API_BASE_URL = "https://ksef.zhr.pl";
var API_PAGE_SIZE = 100;
var SYNC_INTERVAL_MINUTES = 30;
var VALIDATION_MAX_ROWS = 1000;
var SYNC_TIME_BUDGET_MS = 4 * 60 * 1000; // Apps Script kills a run after 6 minutes
var CORRECTION_TYPES = ["KOR", "KOR_ZAL", "KOR_ROZ"];

var SHEET_PULA = "Pula";
var SHEET_CONFIG = "Konfiguracja";
var SHEET_UPRAWNIENIA = "Uprawnienia";

var COL = {
  NR_FAKTURY: 1,
  NUMER_KSEF: 2,
  DATA: 3,
  SPRZEDAWCA: 4,
  KWOTA_BRUTTO: 5,
  ODBIORCA: 6,
  PDF: 7,
  WYDARZENIE: 8,
  INVOICE_ID: 9
};

var HEADERS = [
  "Nr faktury",
  "Numer KSeF",
  "Data wystawienia",
  "Sprzedawca",
  "Kwota brutto",
  "Odbiorca",
  "PDF",
  "Wydarzenie / Jednostka",
  "ID (nie usuwać)"
];

// ============================================================
// Sync — pobiera faktury z zhr-ksef i dopisuje nowe do PULI
// ============================================================

function syncInvoices() {
  withSyncLock_(syncInvoicesLocked_);
}

// two runs at once would add the same invoices and email people twice
function withSyncLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    Logger.log("Synchronizacja już trwa. Spróbuj za kilka minut.");
    SpreadsheetApp.getActiveSpreadsheet().toast("Synchronizacja już trwa. Spróbuj za kilka minut.", "Sync KSeF");
    return;
  }
  try {
    fn();
  } finally {
    lock.releaseLock();
  }
}

function syncInvoicesLocked_() {
  var startedAt = Date.now();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var pula = getOrCreatePula(ss);
  var config = getConfig();
  var folder = getDriveFolder();

  var existingIds = getExistingInvoiceIds(pula);
  var unitsById = getUnitsByInvoiceId_(pula);
  var configuredUnits = getConfiguredUnits_(ss);
  var invoices = fetchAllInvoices(config);

  var newRows = [];
  var adminProblems = [];
  var assignedCorrections = [];
  var quotaHit = false;
  var timeUp = false;
  for (var i = 0; i < invoices.length; i++) {
    var inv = invoices[i];
    if (existingIds[inv.id]) continue;
    if (Date.now() - startedAt > SYNC_TIME_BUDGET_MS) {
      timeUp = true;
      break;
    }
    existingIds[inv.id] = true; // the API can list an invoice twice when pages shift

    var sellerName = inv.sellerName || "";
    var buyerName = inv.buyerName || "";
    var grossAmount = inv.grossAmount !== undefined ? inv.grossAmount : "";

    var pdfDriveUrl;
    var details;
    try {
      details = fetchInvoiceDetails_(config, inv.id);
      pdfDriveUrl = fetchAndSavePdf(config, folder, inv.id, inv.invoiceNumber || inv.ksefNumber || inv.id);
    } catch (err) {
      var msg = String(err);
      if (msg.indexOf("Bandwidth quota") !== -1 || msg.indexOf("quota") !== -1) {
        Logger.log("syncInvoices: limit pasma wyczerpany, przerywam. Przetworzone: " + newRows.length + "/" + invoices.length);
        quotaHit = true;
        break;
      }
      throw err;
    }

    var unitName = "";
    if (!details) {
      adminProblems.push(describeInvoice_(inv) + ": nie udało się odczytać szczegółów, więc nie wiadomo, czy to korekta. Sprawdź ją ręcznie.");
    } else if (CORRECTION_TYPES.indexOf(details.invoiceType) !== -1) {
      var resolved = resolveCorrectionUnit_(details.daneFaKorygowanej || [], inv, invoices, unitsById, configuredUnits);
      unitName = resolved.unitName;
      if (unitName) {
        assignedCorrections.push({ unitName: unitName, pdfUrl: pdfDriveUrl, inv: inv, refs: details.daneFaKorygowanej, payment: details.payment });
      } else {
        adminProblems.push(describeInvoice_(inv) + ", " + describeCorrectionAmount_(inv) + ". " + resolved.problem);
      }
    }

    newRows.push([
      inv.invoiceNumber || "",
      inv.ksefNumber || "",
      inv.issueDate || "",
      sellerName,
      grossAmount,
      buyerName,
      pdfDriveUrl,
      unitName,
      inv.id
    ]);
  }

  if (newRows.length > 0) {
    var startRow = pula.getLastRow() + 1;
    pula.getRange(startRow, 1, newRows.length, HEADERS.length).setValues(newRows);

    SpreadsheetApp.flush();

    // the rows are saved and will not be synced again, so a cosmetic error must not stop the notifications
    try {
      formatNewRows(pula, startRow, newRows.length);
      updateDropdowns(pula);
    } catch (err) {
      adminProblems.push("Nowe wiersze zapisano, ale bez pełnego formatowania lub list wyboru (" + err + ").");
    }
  }

  // only after the rows are saved: a retried sync must not email people twice
  for (var c = 0; c < assignedCorrections.length; c++) {
    try {
      adminProblems = adminProblems.concat(notifyAboutCorrection_(assignedCorrections[c]));
    } catch (err) {
      adminProblems.push(describeInvoice_(assignedCorrections[c].inv) + ". Przypisano do: " + assignedCorrections[c].unitName +
                         ", ale powiadomienie przerwał błąd (" + err + "). Powiadom te osoby ręcznie.");
    }
  }

  if (quotaHit) {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      "Limit pasma Apps Script wyczerpany. Dodano " + newRows.length + " faktur. Reszta — po reset limitu (co 24h, o północy PT).",
      "Sync KSeF — limit",
      10
    );
  } else if (timeUp) {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      "Dodano " + newRows.length + " faktur. Reszta zostanie pobrana przy następnej synchronizacji.",
      "Sync KSeF — limit czasu",
      10
    );
  } else if (newRows.length > 0) {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      newRows.length + " nowych faktur dodanych do Puli.",
      "Sync KSeF"
    );
  } else {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      "Brak nowych faktur.",
      "Sync KSeF"
    );
  }

  // last on purpose: a mail failure must be visible but must not lose rows
  if (adminProblems.length > 0) notifyAdmin_(adminProblems);
}

// ============================================================
// Korekty, które były w Puli przed wdrożeniem — uruchamiane ręcznie z edytora
// ============================================================

// Only lists in the execution log what processExistingCorrections would do.
function previewExistingCorrections() {
  withSyncLock_(function() { runExistingCorrections_(true); });
}

function processExistingCorrections() {
  withSyncLock_(function() { runExistingCorrections_(false); });
}

// Recovery: writes only the units, for corrections whose people were already emailed.
function assignExistingCorrectionsWithoutEmail() {
  withSyncLock_(function() { runExistingCorrections_(false, true); });
}

function runExistingCorrections_(dryRun, withoutEmail) {
  var startedAt = Date.now();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var pula = ss.getSheetByName(SHEET_PULA);
  if (!pula) throw new Error("Brak zakładki '" + SHEET_PULA + "'.");

  var config = getConfig();
  var unitsById = getUnitsByInvoiceId_(pula);
  var configuredUnits = getConfiguredUnits_(ss);
  var lastRow = pula.getLastRow();
  var rows = pula.getRange(1, 1, lastRow, HEADERS.length).getValues();
  var invoices = fetchAllInvoices(config);
  var invoicesById = {};
  invoices.forEach(function(inv) { invoicesById[inv.id] = inv; });

  // shortcut: continues by row number, sorting Pula between two partial runs can skip rows; run again from the start then
  var props = PropertiesService.getScriptProperties();
  var resumeKey = PROP_EXISTING_CORRECTIONS_ROW + (dryRun ? "_PREVIEW" : withoutEmail ? "_NO_EMAIL" : "");
  var row = Number(props.getProperty(resumeKey)) || 2;
  if (row > lastRow) row = 2;

  var done = [];
  var problems = [];
  var stopReason = "";
  Logger.log((dryRun ? "PODGLĄD, nic nie zmieniam i nie wysyłam. " : withoutEmail ? "BEZ MAILI, zapisuję tylko jednostki. " : "") + "Sprawdzam wiersze " + row + "-" + lastRow + ".");

  for (; row <= lastRow; row++) {
    var id = rows[row - 1][COL.INVOICE_ID - 1];
    if (!id) continue;
    if (unitsById[id]) {
      if (!rows[row - 1][COL.WYDARZENIE - 1]) {
        Logger.log("Wiersz " + row + ": duplikat faktury, która ma już jednostkę " + unitsById[id] + ". Pominięto.");
      }
      continue;
    }
    if (Date.now() - startedAt > SYNC_TIME_BUDGET_MS) { stopReason = "limit czasu"; break; }

    var inv = invoicesById[id] || {
      id: id,
      invoiceNumber: rows[row - 1][COL.NR_FAKTURY - 1],
      ksefNumber: rows[row - 1][COL.NUMER_KSEF - 1],
      sellerName: rows[row - 1][COL.SPRZEDAWCA - 1]
    };
    var label = "Wiersz " + row + ": " + describeInvoice_(inv);

    var details;
    try {
      details = fetchInvoiceDetails_(config, id);
    } catch (err) {
      stopReason = "limit Google (" + err + ")";
      break;
    }
    if (!details) {
      problems.push(label + ": nie udało się odczytać szczegółów, więc nie wiadomo, czy to korekta.");
      continue;
    }
    if (CORRECTION_TYPES.indexOf(details.invoiceType) === -1) continue;

    label += ", " + describeCorrectionAmount_(inv);
    try {
      var refs = details.daneFaKorygowanej || [];
      var resolved = resolveCorrectionUnit_(refs, inv, invoices, unitsById, configuredUnits);
      if (!resolved.unitName) {
        problems.push(label + ". " + resolved.problem);
        continue;
      }

      var emails = getEmailsForUnit(resolved.unitName, getOrCreateUprawnieniaSheet(ss));
      // a row with a unit is never retried, so do not assign what cannot be emailed today
      if (!dryRun && !withoutEmail && MailApp.getRemainingDailyQuota() <= emails.length) {
        stopReason = "dzienny limit emaili, dokończ po 24 godzinach";
        break;
      }

      if (!dryRun) {
        var unitCell = pula.getRange(row, COL.WYDARZENIE);
        // someone may have edited or sorted the sheet since it was read
        if (unitCell.getValue() || pula.getRange(row, COL.INVOICE_ID).getValue() !== id) {
          problems.push(label + ". Wiersz zmienił się w trakcie pracy, pominięto. Uruchom funkcję ponownie.");
          continue;
        }
        unitCell.setValue(resolved.unitName);
        SpreadsheetApp.flush();
        // the unit marks the row as done, so never email before it is really in the sheet
        var saved = pula.getRange(row, COL.WYDARZENIE).getValue();
        if (saved !== resolved.unitName) {
          problems.push(label + ": jednostka nie zapisała się w Puli (jest „" + saved + "”, powinno być „" +
                        resolved.unitName + "”). Nikt nie dostał emaila. Sprawdź tę komórkę, np. czy nie jest scalona.");
          continue;
        }
      }
      unitsById[id] = resolved.unitName;
      done.push(label + " -> " + resolved.unitName + (withoutEmail ? ", bez emaila do: " : ", email do: ") + (emails.join(", ") || "BRAK ADRESÓW"));

      if (!dryRun && !withoutEmail) {
        var pdfCell = pula.getRange(row, COL.PDF);
        var richText = pdfCell.getRichTextValue();
        problems = problems.concat(notifyAboutCorrection_({
          unitName: resolved.unitName,
          pdfUrl: richText ? richText.getLinkUrl() : pdfCell.getValue(),
          inv: inv,
          refs: refs,
          payment: details.payment
        }));
      }
    } catch (err) {
      problems.push(label + ": przerwał błąd (" + err + "). Sprawdź w Puli, czy ma jednostkę; jeśli tak, powiadom te osoby ręcznie.");
    }
  }

  if (stopReason) {
    props.setProperty(resumeKey, String(row));
    problems.unshift("NIEDOKOŃCZONE: przerwano na wierszu " + row + " z " + lastRow + " (" + stopReason +
                     "). Uruchom tę samą funkcję ponownie, dokończy od tego miejsca.");
  } else {
    props.deleteProperty(resumeKey);
  }

  Logger.log((dryRun ? "Do przypisania: " : "Przypisano: ") + done.length + "\n" + done.join("\n"));
  Logger.log("Do ręcznego sprawdzenia: " + problems.length + "\n" + problems.join("\n"));
  Logger.log(stopReason ? "PRZERWANO na wierszu " + row + " z " + lastRow + ". Uruchom funkcję ponownie."
                        : "Koniec, sprawdzono wszystkie wiersze.");

  if (!dryRun && !withoutEmail && problems.length > 0) notifyAdmin_(problems);
}

// Sends one email, only to the admin address.
function sendTestEmail() {
  notifyAdmin_(["TEST: wysyłka maili działa, nic nie trzeba robić."]);
}

// ============================================================
// Setup — jednorazowa konfiguracja
// ============================================================

function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  getOrCreatePula(ss);
  getOrCreateConfigSheet(ss);
  getOrCreateUprawnieniaSheet(ss);

  createTimeTrigger();
  installOnEditTrigger_();

  var ui = SpreadsheetApp.getUi();
  ui.alert(
    "Setup zakończony",
    "1. Uzupełnij zakładkę 'Konfiguracja' — nazwy wydarzeń / jednostek.\n" +
    "2. Uzupełnij zakładkę 'Uprawnienia' — jednostka + email (jeden email na wiersz).\n" +
    "3. W: Rozszerzenia → Apps Script → Ustawienia projektu → Właściwości skryptu — ustaw:\n" +
    "   • " + PROP_API_KEY + " — klucz API\n" +
    "   • " + PROP_TENANT_ID + " — ID tenanta\n" +
    "   • " + PROP_DRIVE_FOLDER_ID + " — ID folderu na shared drive\n" +
    "   • " + PROP_ADMIN_EMAIL + " — email administratora (korekty wymagające uwagi)\n" +
    "4. W: Rozszerzenia → Apps Script → Services → kliknij '+' → Drive API → v3 → Add.\n" +
    "5. Uruchom 'Synchronizuj faktury' z menu KSeF.",
    ui.ButtonSet.OK
  );
}

// ============================================================
// Menu
// ============================================================

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("KSeF")
    .addItem("Synchronizuj faktury", "syncInvoices")
    .addItem("Udostępnij oznaczone faktury", "shareAllAssigned")
    .addSeparator()
    .addItem("Zainstaluj trigger onEdit", "reinstallOnEditTrigger")
    .addItem("Diagnostyka", "diagnostics")
    .addSeparator()
    .addItem("Jednorazowa konfiguracja", "setup")
    .addToUi();
}

function reinstallOnEditTrigger() {
  installOnEditTrigger_();
  SpreadsheetApp.getUi().alert(
    "Trigger zainstalowany",
    "Trigger onEdit dla funkcji 'onInvoiceEdit' został zainstalowany.\n\n" +
    "Sprawdź w: Rozszerzenia → Apps Script → Triggers (ikona zegara).",
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}

function diagnostics() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var ui = SpreadsheetApp.getUi();
  var report = [];

  var triggers = ScriptApp.getProjectTriggers();
  report.push("Triggerów w projekcie: " + triggers.length);
  for (var i = 0; i < triggers.length; i++) {
    var t = triggers[i];
    var eventType = "";
    try { eventType = String(t.getEventType()); } catch (e) { eventType = "?"; }
    var source = "";
    try { source = String(t.getTriggerSource()); } catch (e) { source = "?"; }
    var srcId = "";
    try { srcId = String(t.getTriggerSourceId()); } catch (e) { srcId = "?"; }
    report.push("  [" + (i+1) + "] fn=" + t.getHandlerFunction() +
                " | event=" + eventType +
                " | source=" + source +
                " | srcId=" + srcId);
  }
  report.push("Aktywny arkusz ID: " + ss.getId());

  report.push("Advanced Drive Service ('Drive' obiekt): " + (typeof Drive !== "undefined" ? "TAK" : "NIE — włącz w Services"));

  var folderProp = PropertiesService.getScriptProperties().getProperty(PROP_DRIVE_FOLDER_ID);
  report.push("Script Property " + PROP_DRIVE_FOLDER_ID + ": " + (folderProp ? "ustawione" : "BRAK"));
  var adminProp = PropertiesService.getScriptProperties().getProperty(PROP_ADMIN_EMAIL);
  report.push("Script Property " + PROP_ADMIN_EMAIL + ": " + (adminProp ? "ustawione" : "BRAK"));

  var uprSheet = ss.getSheetByName(SHEET_UPRAWNIENIA);
  if (!uprSheet) {
    report.push("Zakładka 'Uprawnienia': BRAK");
  } else {
    var lastRow = uprSheet.getLastRow();
    report.push("Zakładka 'Uprawnienia': istnieje, wierszy danych: " + Math.max(0, lastRow - 1));
  }

  var konfSheet = ss.getSheetByName(SHEET_CONFIG);
  if (!konfSheet) {
    report.push("Zakładka 'Konfiguracja': BRAK");
  } else {
    var lastRowK = konfSheet.getLastRow();
    report.push("Zakładka 'Konfiguracja': istnieje, wierszy danych: " + Math.max(0, lastRowK - 1));
  }

  ui.alert("Diagnostyka KSeF", report.join("\n"), ui.ButtonSet.OK);
}

// ============================================================
// Helpers — API
// ============================================================

function getConfig() {
  var props = PropertiesService.getScriptProperties();
  var apiKey = props.getProperty(PROP_API_KEY);
  var tenantId = props.getProperty(PROP_TENANT_ID);

  if (!apiKey || !tenantId) {
    throw new Error(
      "Brak konfiguracji API. Ustaw " + PROP_API_KEY + " i " + PROP_TENANT_ID + " w właściwościach skryptu."
    );
  }

  return {
    baseUrl: API_BASE_URL,
    apiKey: apiKey,
    tenantId: tenantId
  };
}

function fetchAllInvoices(config) {
  var all = [];
  var page = 1;

  while (true) {
    var url = config.baseUrl + "/api/v1/tenants/" + config.tenantId +
              "/invoices?page=" + page + "&pageSize=" + API_PAGE_SIZE;

    var response = UrlFetchApp.fetch(url, {
      method: "get",
      headers: { "X-API-Key": config.apiKey },
      muteHttpExceptions: true
    });

    if (response.getResponseCode() !== 200) {
      throw new Error("Błąd API: " + response.getResponseCode() + " — " + response.getContentText());
    }

    var data = JSON.parse(response.getContentText());
    var invoices = data.items || [];

    if (!Array.isArray(invoices) || invoices.length === 0) break;

    all = all.concat(invoices);

    if (invoices.length < API_PAGE_SIZE) break;
    page++;
  }

  return all;
}

// parsedData = invoice XML already parsed by zhr-ksef; null when unavailable
function fetchInvoiceDetails_(config, invoiceId) {
  var url = config.baseUrl + "/api/v1/tenants/" + config.tenantId + "/invoices/" + invoiceId;
  try {
    var response = UrlFetchApp.fetch(url, {
      method: "get",
      headers: { "X-API-Key": config.apiKey },
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) return null;
    return JSON.parse(response.getContentText()).invoice.parsedData || null;
  } catch (err) {
    if (String(err).indexOf("quota") !== -1) throw err;
    Logger.log("fetchInvoiceDetails_ error (invoiceId=" + invoiceId + "): " + err);
    return null;
  }
}

function fetchAndSavePdf(config, folder, invoiceId, fileName) {
  // invoiceId w nazwie — numer faktury nie jest globalnie unikalny (kolizja = cudzy PDF)
  var safeBase = String(fileName).replace(/[\/\\:*?"<>|]/g, "_");
  var safeId = String(invoiceId).replace(/[\/\\:*?"<>|]/g, "_");
  var safeName = safeBase + "__" + safeId + ".pdf";

  var existingUrl = retryOnTransient_(function() {
    var existing = folder.getFilesByName(safeName);
    return existing.hasNext() ? existing.next().getUrl() : null;
  });
  if (existingUrl) return existingUrl;

  var url = config.baseUrl + "/api/v1/tenants/" + config.tenantId +
            "/invoices/" + invoiceId + "/pdf";

  var response;
  try {
    response = UrlFetchApp.fetch(url, {
      method: "get",
      headers: { "X-API-Key": config.apiKey },
      muteHttpExceptions: true
    });
  } catch (err) {
    var msg = String(err);
    if (msg.indexOf("Bandwidth quota") !== -1 || msg.indexOf("quota") !== -1) {
      throw err;
    }
    Logger.log("fetchAndSavePdf network error (invoiceId=" + invoiceId + "): " + err);
    return "";
  }

  if (response.getResponseCode() !== 200) {
    return "";
  }

  var blob = response.getBlob().setName(safeName);
  var file = retryOnTransient_(function() {
    return folder.createFile(blob);
  });
  return file.getUrl();
}

// ============================================================
// Helpers — Sheets
// ============================================================

function styleHeaderRow_(range) {
  range
    .setFontWeight("bold")
    .setBackground("#1a73e8")
    .setFontColor("#ffffff");
}

function getOrCreatePula(ss) {
  var sheet = ss.getSheetByName(SHEET_PULA);
  if (!sheet) {
    sheet = ss.getActiveSheet();
    sheet.setName(SHEET_PULA);
  }

  if (sheet.getLastRow() === 0 || sheet.getRange(1, 1).getValue() !== HEADERS[0]) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    styleHeaderRow_(sheet.getRange(1, 1, 1, HEADERS.length));

    sheet.setFrozenRows(1);
    sheet.setColumnWidth(COL.NR_FAKTURY, 180);
    sheet.setColumnWidth(COL.NUMER_KSEF, 200);
    sheet.setColumnWidth(COL.DATA, 120);
    sheet.setColumnWidth(COL.SPRZEDAWCA, 250);
    sheet.setColumnWidth(COL.KWOTA_BRUTTO, 120);
    sheet.setColumnWidth(COL.ODBIORCA, 200);
    sheet.setColumnWidth(COL.PDF, 80);
    sheet.setColumnWidth(COL.WYDARZENIE, 200);
    sheet.setColumnWidth(COL.INVOICE_ID, 300);

    sheet.hideColumns(COL.INVOICE_ID);
  }

  return sheet;
}

function getOrCreateConfigSheet(ss) {
  var sheet = ss.getSheetByName(SHEET_CONFIG);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_CONFIG);
    sheet.getRange(1, 1, 1, 1).setValues([["Wydarzenie / Jednostka"]]);
    styleHeaderRow_(sheet.getRange(1, 1, 1, 1));

    sheet.setColumnWidth(1, 300);

    sheet.getRange(2, 1).setValue("Przykład: Obóz Alfa");
    sheet.getRange(2, 1).setFontColor("#999999");
  }
  return sheet;
}

function getExistingInvoiceIds(sheet) {
  var ids = {};
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return ids;

  var values = sheet.getRange(2, COL.INVOICE_ID, lastRow - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    if (values[i][0]) ids[values[i][0]] = true;
  }
  return ids;
}

function getUnitsByInvoiceId_(sheet) {
  var units = {};
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return units;

  var values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
  for (var i = 0; i < values.length; i++) {
    var id = values[i][COL.INVOICE_ID - 1];
    units[id] = units[id] || values[i][COL.WYDARZENIE - 1]; // a duplicated row without a unit must not hide the unit
  }
  return units;
}

// Units allowed by the dropdown in Pula; null when there is no Konfiguracja sheet and so no dropdown.
function getConfiguredUnits_(ss) {
  var sheet = ss.getSheetByName(SHEET_CONFIG);
  if (!sheet) return null;
  var units = {};
  if (sheet.getLastRow() <= 1) return units;
  sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().forEach(function(row) { units[row[0]] = true; });
  return units;
}

function updateDropdowns(pula) {
  var lastRow = pula.getLastRow();
  if (lastRow <= 1) return;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var configSheet = ss.getSheetByName(SHEET_CONFIG);
  if (!configSheet) return;

  var rule = SpreadsheetApp.newDataValidation()
    .requireValueInRange(configSheet.getRange("A2:A"), true)
    .setAllowInvalid(false)
    .build();

  pula.getRange(2, COL.WYDARZENIE, lastRow - 1, 1).setDataValidation(rule);
}

function formatNewRows(sheet, startRow, count) {
  var pdfRange = sheet.getRange(startRow, COL.PDF, count, 1);
  var values = pdfRange.getValues();
  var richValues = [];

  for (var i = 0; i < values.length; i++) {
    var url = values[i][0];
    if (url) {
      richValues.push([SpreadsheetApp.newRichTextValue().setText("PDF").setLinkUrl(url).build()]);
    } else {
      richValues.push([SpreadsheetApp.newRichTextValue().setText("—").build()]);
    }
  }

  pdfRange.setRichTextValues(richValues);
}

function getDriveFolder() {
  var props = PropertiesService.getScriptProperties();
  var folderId = props.getProperty(PROP_DRIVE_FOLDER_ID);
  if (!folderId) {
    throw new Error(
      "Brak konfiguracji folderu docelowego. Ustaw Script Property '" + PROP_DRIVE_FOLDER_ID +
      "' na ID folderu na shared drive (Project Settings → Script Properties)."
    );
  }
  try {
    return DriveApp.getFolderById(folderId);
  } catch (err) {
    throw new Error(
      "Nie mogę otworzyć folderu o ID '" + folderId + "'. " +
      "Sprawdź czy ID jest poprawne i czy masz dostęp do folderu. (" + err + ")"
    );
  }
}

function createTimeTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "syncInvoices") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }

  ScriptApp.newTrigger("syncInvoices")
    .timeBased()
    .everyMinutes(SYNC_INTERVAL_MINUTES)
    .create();
}

// ============================================================
// Helpers — Faktury korygujące
// ============================================================

function findOriginalInvoice_(ref, correction, invoices) {
  var i;
  if (ref.nrKsef) {
    for (i = 0; i < invoices.length; i++) {
      if (invoices[i].ksefNumber === ref.nrKsef) return invoices[i];
    }
  }
  if (!ref.numer) return null;
  // the invoice number alone is not unique, so seller and date must match too
  for (i = 0; i < invoices.length; i++) {
    if (invoices[i].invoiceNumber === ref.numer &&
        invoices[i].sellerNip === correction.sellerNip &&
        invoices[i].issueDate === ref.dataWystawienia) return invoices[i];
  }
  return null;
}

function resolveCorrectionUnit_(refs, correction, invoices, unitsById, configuredUnits) {
  if (refs.length === 0) {
    return { unitName: "", problem: "Korekta nie wskazuje faktury korygowanej. Przypisz jednostkę ręcznie." };
  }
  var unitName = "";
  for (var i = 0; i < refs.length; i++) {
    var original = findOriginalInvoice_(refs[i], correction, invoices);
    var number = refs[i].numer || refs[i].nrKsef;
    if (!original) {
      return { unitName: "", problem: "Nie znaleziono faktury korygowanej " + number + ". Przypisz jednostkę ręcznie." };
    }
    var unit = unitsById[original.id];
    if (!unit) {
      return { unitName: "", problem: "Faktura korygowana " + number + " nie ma przypisanej jednostki. Przypisz jednostkę obu fakturom." };
    }
    if (unitName && unit !== unitName) {
      return { unitName: "", problem: "Korekta dotyczy faktur z różnych jednostek. Przypisz jednostkę ręcznie." };
    }
    unitName = unit;
  }
  // the dropdown in Pula rejects units that are no longer in Konfiguracja, e.g. archived camps
  if (configuredUnits && !configuredUnits[unitName]) {
    return { unitName: "", problem: "Jednostki „" + unitName + "” z faktury korygowanej nie ma już w Konfiguracji. Przypisz inną ręcznie." };
  }
  return { unitName: unitName, problem: "" };
}

function describeInvoice_(inv) {
  return (inv.invoiceNumber || inv.ksefNumber) + " (" + (inv.sellerName || "?") + ")";
}

// on a corrective invoice the gross amount (P_15) is the difference, not the new total
function describeCorrectionAmount_(inv) {
  if (inv.grossAmount === null || inv.grossAmount === undefined || inv.grossAmount === "") return "kwota do sprawdzenia w PDF";
  var amount = Number(inv.grossAmount);
  if (amount === 0) return "bez zmiany kwoty";
  return (amount > 0 ? "dopłata " : "zwrot / pomniejszenie ") +
         Math.abs(amount).toFixed(2).replace(".", ",") + " " + (inv.currency || "PLN");
}

function buildCorrectionEmail_(correction) {
  var inv = correction.inv;
  var amount = describeCorrectionAmount_(inv);
  var paid = correction.payment && correction.payment.zaplacono === "1";
  var numbers = correction.refs.map(function(ref) { return ref.numer || ref.nrKsef; }).join(", ");
  return {
    subject: "Nowa faktura korygująca: " + (inv.invoiceNumber || inv.ksefNumber) + ", " + amount,
    body: "Nowa faktura korygująca dla Ciebie: " + describeInvoice_(inv) + ", korekta do " + numbers + ".\n\n" +
          "Kwota: " + amount + (Number(inv.grossAmount) > 0 ? (paid ? " - sprzedawca oznaczył jako zapłacone" : " - do zapłaty") : "") + "\n" +
          "Wydarzenie / Jednostka: " + correction.unitName + "\n" +
          "PDF: " + (correction.pdfUrl || "niedostępny, skontaktuj się z administratorem")
  };
}

// Shares the PDF silently and sends our own email. Returns problems for the admin.
function notifyAboutCorrection_(correction) {
  var problems = [];
  var prefix = describeInvoice_(correction.inv) + ", " + describeCorrectionAmount_(correction.inv) +
               ". Przypisano do: " + correction.unitName + ", ale ";

  var fileId = extractDriveFileId(correction.pdfUrl);
  if (!fileId) {
    problems.push(prefix + "brak pliku PDF.");
  } else {
    var stats = shareRowByUnit(correction.unitName, fileId, true);
    if (stats.errors > 0) problems.push(prefix + "nie udało się udostępnić PDF (liczba osób: " + stats.errors + "). Udostępnij plik ręcznie.");
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var emails = getEmailsForUnit(correction.unitName, getOrCreateUprawnieniaSheet(ss));
  if (emails.length === 0) {
    problems.push(prefix + "ta jednostka nie ma adresów w zakładce Uprawnienia. Nikt nie dostał powiadomienia.");
  }

  var message = buildCorrectionEmail_(correction);
  for (var i = 0; i < emails.length; i++) {
    try {
      // the last email of the day is kept for the admin summary
      if (MailApp.getRemainingDailyQuota() <= 1) throw new Error("wyczerpany dzienny limit emaili MailApp");
      MailApp.sendEmail(emails[i], message.subject, message.body);
    } catch (err) {
      problems.push(prefix + "nie wysłano emaila do " + emails[i] + " (" + err + "). Powiadom tę osobę ręcznie.");
    }
  }
  return problems;
}

function notifyAdmin_(problems) {
  var body = "Te faktury wymagają uwagi:\n\n- " + problems.join("\n- ");
  var adminEmail = PropertiesService.getScriptProperties().getProperty(PROP_ADMIN_EMAIL);
  if (!adminEmail) {
    throw new Error("Faktury zapisano, ale brak adresu administratora. Ustaw Script Property '" + PROP_ADMIN_EMAIL + "'. " + body);
  }
  try {
    MailApp.sendEmail(adminEmail, "KSeF: faktury wymagające uwagi (" + problems.length + ")", body);
  } catch (err) {
    // fail the run so the problems stay visible in the execution log
    throw new Error("Faktury zapisano, ale nie wysłano podsumowania do administratora (" + err + "). " + body);
  }
}

// ============================================================
// Helpers — Udostępnianie
// ============================================================

function retryOnTransient_(fn, attempts) {
  attempts = attempts || 3;
  var lastErr = null;
  for (var a = 0; a < attempts; a++) {
    try {
      return fn();
    } catch (err) {
      var msg = String(err);
      if (msg.indexOf("Bandwidth quota") !== -1) throw err;
      var isTransient =
        msg.indexOf("Service error") !== -1 ||
        msg.indexOf("Błąd usługi") !== -1 ||
        msg.indexOf("internal error") !== -1 ||
        msg.indexOf("timeout") !== -1 ||
        msg.indexOf("timed out") !== -1 ||
        msg.indexOf("rate limit") !== -1;
      if (!isTransient) throw err;
      lastErr = err;
      Logger.log("retryOnTransient_: próba " + (a + 1) + "/" + attempts + " nieudana: " + err);
      if (a < attempts - 1) Utilities.sleep(Math.pow(2, a) * 1000);
    }
  }
  throw lastErr;
}

function extractDriveFileId(url) {
  if (!url || typeof url !== "string") return null;
  var m = url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  m = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  return null;
}

function getOrCreateUprawnieniaSheet(ss) {
  var sheet = ss.getSheetByName(SHEET_UPRAWNIENIA);
  if (sheet) return sheet;

  sheet = ss.insertSheet(SHEET_UPRAWNIENIA);
  sheet.getRange(1, 1, 1, 2).setValues([["Jednostka", "Email"]]);
  styleHeaderRow_(sheet.getRange(1, 1, 1, 2));
  sheet.setFrozenRows(1);
  sheet.setColumnWidth(1, 250);
  sheet.setColumnWidth(2, 300);

  var configSheet = ss.getSheetByName(SHEET_CONFIG);
  if (configSheet) {
    var rule = SpreadsheetApp.newDataValidation()
      .requireValueInRange(configSheet.getRange("A2:A"), true)
      .setAllowInvalid(false)
      .build();
    sheet.getRange(2, 1, VALIDATION_MAX_ROWS, 1).setDataValidation(rule);
  }

  return sheet;
}

function getEmailsForUnit(unitName, uprawnieniaSheet) {
  if (!unitName) return [];
  var lastRow = uprawnieniaSheet.getLastRow();
  if (lastRow <= 1) return [];

  var values = uprawnieniaSheet.getRange(2, 1, lastRow - 1, 2).getValues();
  var seen = {};
  var result = [];
  var emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  for (var i = 0; i < values.length; i++) {
    var unit = values[i][0];
    var cell = values[i][1];
    if (unit !== unitName) continue;
    if (cell === null || cell === undefined) continue;

    var parts = String(cell).split(/[,;\s]+/);
    for (var j = 0; j < parts.length; j++) {
      var email = parts[j].trim().toLowerCase();
      if (!email) continue;
      if (!emailRegex.test(email)) {
        Logger.log("getEmailsForUnit: pomijam niepoprawny email w wierszu " + (i + 2) + ": '" + email + "'");
        continue;
      }
      if (seen[email]) continue;
      seen[email] = true;
      result.push(email);
    }
  }
  return result;
}

function shareFileWithUser(fileId, email, silent) {
  if (typeof Drive === "undefined") {
    Logger.log("shareFileWithUser: Advanced Drive Service nie jest włączone. Włącz w Apps Script: Services → Drive API → v3 → Add.");
    return "error";
  }
  try {
    return retryOnTransient_(function() {
      var file = DriveApp.getFileById(fileId);
      var existingEmails = {};
      var viewers = file.getViewers();
      for (var i = 0; i < viewers.length; i++) {
        existingEmails[viewers[i].getEmail()] = true;
      }
      var editors = file.getEditors();
      for (var j = 0; j < editors.length; j++) {
        existingEmails[editors[j].getEmail()] = true;
      }
      if (existingEmails[email]) {
        return "skipped";
      }

      Drive.Permissions.create(
        {
          role: "reader",
          type: "user",
          emailAddress: email
        },
        fileId,
        {
          sendNotificationEmail: !silent,
          supportsAllDrives: true
        }
      );
      return "added";
    });
  } catch (err) {
    Logger.log("shareFileWithUser error (fileId=" + fileId + ", email=" + email + "): " + err);
    return "error";
  }
}

function shareRowByUnit(unitName, fileId, silent) {
  var stats = { added: 0, skipped: 0, errors: 0 };
  if (!unitName || !fileId) return stats;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var uprawnieniaSheet = getOrCreateUprawnieniaSheet(ss);
  var emails = getEmailsForUnit(unitName, uprawnieniaSheet);
  if (emails.length === 0) return stats;

  for (var i = 0; i < emails.length; i++) {
    var result = shareFileWithUser(fileId, emails[i], silent);
    if (result === "added") stats.added++;
    else if (result === "skipped") stats.skipped++;
    else stats.errors++;
  }
  return stats;
}

function onInvoiceEdit(e) {
  if (!e || !e.range) return;
  var sheet = e.range.getSheet();
  if (sheet.getName() !== SHEET_PULA) return;

  var editedCol = e.range.getColumn();
  var editedNumCols = e.range.getNumColumns();
  // reaguj tylko gdy edycja obejmuje kolumnę WYDARZENIE
  if (editedCol > COL.WYDARZENIE || editedCol + editedNumCols - 1 < COL.WYDARZENIE) return;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.toast("Trigger odpalony, przetwarzam...", "KSeF — udostępnienie", 3);

  var startRow = e.range.getRow();
  var numRows = e.range.getNumRows();

  var totals = { added: 0, skipped: 0, errors: 0, rowsProcessed: 0, rowsSkippedEmptyUnit: 0, rowsSkippedNoFile: 0, rowsSkippedNoEmails: 0 };

  for (var i = 0; i < numRows; i++) {
    var row = startRow + i;
    if (row < 2) continue;

    var unitName = sheet.getRange(row, COL.WYDARZENIE).getValue();
    if (!unitName) { totals.rowsSkippedEmptyUnit++; continue; } // bez jednostki — brak auto-revoke

    var pdfCell = sheet.getRange(row, COL.PDF);
    var richText = pdfCell.getRichTextValue();
    var url = richText ? richText.getLinkUrl() : pdfCell.getValue();
    var fileId = extractDriveFileId(url);
    if (!fileId) {
      Logger.log("onInvoiceEdit: row " + row + " — brak/błędny PDF URL: " + url);
      totals.rowsSkippedNoFile++;
      continue;
    }

    var stats = shareRowByUnit(unitName, fileId);
    if (stats.added === 0 && stats.skipped === 0 && stats.errors === 0) {
      totals.rowsSkippedNoEmails++;
      Logger.log("onInvoiceEdit: row " + row + " (unit='" + unitName + "') — brak emaili w Uprawnieniach");
    }
    totals.added += stats.added;
    totals.skipped += stats.skipped;
    totals.errors += stats.errors;
    totals.rowsProcessed++;
  }

  var msg = "Wierszy: " + totals.rowsProcessed +
            " | Dodano: " + totals.added +
            " | Pominięto: " + totals.skipped +
            " | Błędy: " + totals.errors;
  if (totals.rowsSkippedEmptyUnit) msg += " | Pusta jednostka: " + totals.rowsSkippedEmptyUnit;
  if (totals.rowsSkippedNoFile) msg += " | Bez PDF: " + totals.rowsSkippedNoFile;
  if (totals.rowsSkippedNoEmails) msg += " | Bez emaili: " + totals.rowsSkippedNoEmails;

  ss.toast(msg, "KSeF — udostępnienie", 8);
}

function installOnEditTrigger_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "onInvoiceEdit") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger("onInvoiceEdit")
    .forSpreadsheet(ss)
    .onEdit()
    .create();
}

function shareAllAssigned() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var pula = ss.getSheetByName(SHEET_PULA);
  var ui = SpreadsheetApp.getUi();

  if (!pula) {
    ui.alert("Brak zakładki 'Pula'. Uruchom najpierw setup.");
    return;
  }

  var lastRow = pula.getLastRow();
  if (lastRow <= 1) {
    ui.alert("Brak faktur w Puli.");
    return;
  }

  var totals = { added: 0, skipped: 0, errors: 0, rowsProcessed: 0, rowsWithoutUnit: 0, rowsWithoutFile: 0 };

  for (var row = 2; row <= lastRow; row++) {
    var unitName = pula.getRange(row, COL.WYDARZENIE).getValue();
    if (!unitName) { totals.rowsWithoutUnit++; continue; }

    var pdfCell = pula.getRange(row, COL.PDF);
    var richText = pdfCell.getRichTextValue();
    var url = richText ? richText.getLinkUrl() : pdfCell.getValue();
    var fileId = extractDriveFileId(url);
    if (!fileId) { totals.rowsWithoutFile++; continue; }

    var stats = shareRowByUnit(unitName, fileId);
    totals.added += stats.added;
    totals.skipped += stats.skipped;
    totals.errors += stats.errors;
    totals.rowsProcessed++;
  }

  ui.alert(
    "Udostępnianie zakończone",
    "Przetworzono wierszy: " + totals.rowsProcessed + "\n" +
    "Dodano uprawnień: " + totals.added + "\n" +
    "Pominięto (już miał dostęp): " + totals.skipped + "\n" +
    "Błędów: " + totals.errors + "\n\n" +
    "Wierszy bez jednostki: " + totals.rowsWithoutUnit + "\n" +
    "Wierszy bez pliku PDF: " + totals.rowsWithoutFile,
    ui.ButtonSet.OK
  );
}