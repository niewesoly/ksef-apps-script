// Run: node --test
// Loads Code.gs with fake Google services that only record calls; nothing is sent.
// kor-doplata.parsed.json is the output of zhr-ksef's parseInvoiceFa3 for kor-doplata.xml.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../Code.gs"), "utf8");
const PARSED_KOR = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/kor-doplata.parsed.json"), "utf8"));
const HEADER = ["Nr faktury", "Numer KSeF", "Data wystawienia", "Sprzedawca", "Kwota brutto", "Odbiorca", "PDF", "Wydarzenie / Jednostka", "ID (nie usuwać)"];

const ORIGINAL = {
  id: "orig", ksefNumber: "1111111111-20260701-AAAAAA-AA", invoiceNumber: "FV/12/2026", issueDate: "2026-07-01",
  sellerNip: "1111111111", sellerName: "Ośrodek Testowy", buyerName: "ZHR", grossAmount: "1000.00", currency: "PLN"
};
const CORRECTION = {
  id: "kor", ksefNumber: "1111111111-20260720-BBBBBB-BB", invoiceNumber: "KOR/7/2026", issueDate: "2026-07-20",
  sellerNip: "1111111111", sellerName: "Ośrodek Testowy", buyerName: "ZHR", grossAmount: "120.50", currency: "PLN"
};

const pulaRow = (inv, unit) =>
  [inv.invoiceNumber, inv.ksefNumber, inv.issueDate, inv.sellerName, inv.grossAmount, inv.buyerName, "PDF", unit, inv.id];
const parsed = (overrides) => ({ ...PARSED_KOR, ...overrides });
const ref = (inv, overrides) => ({ numer: inv.invoiceNumber, dataWystawienia: inv.issueDate, nrKsef: inv.ksefNumber, ...overrides });

function fakeSheet(name, rows, options = {}) {
  // like the real dropdown: unit cells reject values that are not in Konfiguracja
  const check = (row, col, value) => {
    if (options.konfiguracja && col === 8 && value && !options.konfiguracja.includes(value)) {
      throw new Error("Dane wprowadzone w komórce H" + row + " naruszają reguły sprawdzania poprawności danych");
    }
  };
  const chain = (target) => new Proxy(target, { get: (t, k) => (k in t ? t[k] : () => chain(t)) });
  return chain({
    rows,
    getName: () => name,
    getLastRow: () => rows.length,
    getRange: (row, col, numRows = 1, numCols = 1) => chain({
      getSheet: () => fakeSheet(name, rows),
      getRow: () => row, getColumn: () => col, getNumRows: () => numRows, getNumColumns: () => numCols,
      getValue: () => rows[row - 1][col - 1],
      getValues: () => rows.slice(row - 1, row - 1 + numRows).map((r) => r.slice(col - 1, col - 1 + numCols)),
      clearDataValidations: () => { throw new Error("the script must not touch the dropdown rules"); },
      setValue: (value) => { check(row, col, value); if (!options.ignoreWrites) rows[row - 1][col - 1] = value; },
      setValues: (values) => values.forEach((v, i) => {
        v.forEach((cell, j) => check(row + i, col + j, cell));
        const target = (rows[row - 1 + i] ||= []);
        v.forEach((cell, j) => { target[col - 1 + j] = cell; });
      }),
      getRichTextValue: () => ({ getLinkUrl: () => "https://drive.google.com/file/d/manual-file/view" })
    })
  });
}

function setup(opts = {}) {
  const o = {
    invoices: [CORRECTION, ORIGINAL],
    pula: [pulaRow(ORIGINAL, "Obóz Alfa")],
    details: { kor: parsed() },
    uprawnienia: [["Obóz Alfa", "a@example.com"], ["Obóz Alfa", "b@example.com"], ["Obóz Beta", "c@example.com"]],
    konfiguracja: ["Obóz Alfa", "Obóz Beta"],
    adminEmail: "admin@example.com",
    pdfStatus: 200,
    viewers: [],
    mailQuota: 100,
    ...opts
  };
  const calls = { shares: [], mails: [], urls: [], logs: [] };
  const sheets = {
    Pula: fakeSheet("Pula", [HEADER, ...o.pula], o),
    ...(o.konfiguracja && { Konfiguracja: fakeSheet("Konfiguracja", [["Wydarzenie / Jednostka"], ...o.konfiguracja.map((u) => [u])]) }),
    Uprawnienia: fakeSheet("Uprawnienia", [["Jednostka", "Email"], ...o.uprawnienia])
  };
  const props = {
    ZHR_KSEF_API_KEY: "k", ZHR_KSEF_TENANT_ID: "t", ZHR_KSEF_DRIVE_FOLDER_ID: "f", ZHR_KSEF_ADMIN_EMAIL: o.adminEmail
  };
  const respond = (code, body, blob) => ({
    getResponseCode: () => code, getContentText: () => JSON.stringify(body),
    getBlob: () => ({ setName: (n) => ({ name: n }) })
  });
  const rule = { requireValueInRange: () => rule, setAllowInvalid: () => rule, build: () => ({}) };
  const richText = { setText: () => richText, setLinkUrl: () => richText, build: () => ({}) };
  const lock = { held: Boolean(o.lockHeld) };
  let now = 0;
  const context = vm.createContext({
    Date: { now: () => (now += o.msPerClockRead || 0) },
    LockService: { getScriptLock: () => ({
      tryLock: () => (lock.held ? false : (lock.held = true)),
      releaseLock: () => { lock.held = false; }
    }) },
    Logger: { log: (m) => calls.logs.push(m) },
    Utilities: { sleep() {} },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => props[k] || null,
      setProperty: (k, v) => { props[k] = v; },
      deleteProperty: (k) => { delete props[k]; }
    }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({ getSheetByName: (n) => sheets[n] || null, toast() {} }),
      flush() {},
      newDataValidation: () => rule,
      newRichTextValue: () => richText
    },
    DriveApp: {
      getFolderById: () => ({
        getFilesByName: () => ({ hasNext: () => false }),
        createFile: (blob) => ({ getUrl: () => "https://drive.google.com/file/d/" + blob.name.split("__")[1].replace(".pdf", "") + "-file/view" })
      }),
      getFileById: () => ({ getViewers: () => o.viewers.map((e) => ({ getEmail: () => e })), getEditors: () => [] })
    },
    Drive: { Permissions: { create: (resource, fileId, options) => {
      if (o.shareError) throw new Error("denied");
      calls.shares.push(JSON.parse(JSON.stringify({ email: resource.emailAddress, fileId, options })));
    } } },
    MailApp: {
      getRemainingDailyQuota: () => o.mailQuota,
      sendEmail: (to, subject, body) => {
        if (o.mailQuota < 1) throw new Error("Service invoked too many times for one day: email.");
        if (to === o.badAddress) throw new Error("Invalid email");
        o.mailQuota--;
        calls.mails.push({ to, subject, body, rowsSaved: sheets.Pula.rows.length });
      }
    },
    UrlFetchApp: { fetch: (url) => {
      calls.urls.push(url);
      if (url.includes("/invoices?")) return respond(200, { items: o.invoices });
      if (url.endsWith("/pdf")) return respond(o.pdfStatus);
      const id = url.split("/invoices/")[1];
      if (o.detailsError) throw new Error(o.detailsError);
      if (o.detailsStatus) return respond(o.detailsStatus, { error: "x" });
      return respond(200, { invoice: { parsedData: o.details[id] || { invoiceType: "VAT", daneFaKorygowanej: [] } } });
    } }
  });
  vm.runInContext(SOURCE, context);
  return { context, calls, lock, options: o, pula: sheets.Pula.rows, sync: () => context.syncInvoices() };
}

const rowOf = (env, id) => env.pula.find((r) => r[8] === id);
const adminMails = (env) => env.calls.mails.filter((m) => m.to === "admin@example.com");
const userMails = (env) => env.calls.mails.filter((m) => m.to !== "admin@example.com");
const unitOf = (env, id) => rowOf(env, id)[7];

function assertLeftToAdmin(env, pattern) {
  assert.equal(unitOf(env, "kor"), "");
  assert.equal(env.calls.shares.length, 0);
  assert.equal(env.calls.mails.length, 1);
  assert.equal(env.calls.mails[0].to, "admin@example.com");
  assert.match(env.calls.mails[0].body, /KOR\/7\/2026/);
  if (pattern) assert.match(env.calls.mails[0].body, pattern);
}

test("extra payment: copies the unit, shares silently and emails each unit address once", () => {
  const env = setup();
  env.sync();
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
  assert.deepEqual(env.calls.shares, ["a@example.com", "b@example.com"].map((email) => ({
    email, fileId: "kor-file", options: { sendNotificationEmail: false, supportsAllDrives: true }
  })));
  assert.deepEqual(env.calls.mails.map((m) => m.to), ["a@example.com", "b@example.com"]);
  assert.deepEqual(env.calls.mails[0], {
    to: "a@example.com",
    subject: "Nowa faktura korygująca: KOR/7/2026, dopłata 120,50 PLN",
    body: "Nowa faktura korygująca dla Ciebie: KOR/7/2026 (Ośrodek Testowy), korekta do FV/12/2026.\n\n" +
          "Kwota: dopłata 120,50 PLN - do zapłaty\n" +
          "Wydarzenie / Jednostka: Obóz Alfa\n" +
          "PDF: https://drive.google.com/file/d/kor-file/view",
    rowsSaved: 3
  });
  env.sync();
  assert.equal(env.calls.mails.length, 2, "second sync must not notify again");
  assert.equal(env.pula.length, 3);
});

for (const [amount, expected] of [
  ["-50.00", /zwrot \/ pomniejszenie 50,00 PLN/],
  ["0.00", /bez zmiany kwoty/],
  [null, /kwota do sprawdzenia w PDF/]
]) {
  test("amount " + amount + " in the email", () => {
    const env = setup({ invoices: [{ ...CORRECTION, grossAmount: amount }, ORIGINAL] });
    env.sync();
    const { subject, body } = env.calls.mails[0];
    assert.match(subject, expected);
    assert.match(body, expected);
    assert.doesNotMatch(subject + body, /dopłata|do zapłaty/);
  });
}

for (const invoiceType of ["KOR_ZAL", "KOR_ROZ"]) {
  test(invoiceType + " is handled like KOR", () => {
    const env = setup({ details: { kor: parsed({ invoiceType }) } });
    env.sync();
    assert.equal(unitOf(env, "kor"), "Obóz Alfa");
    assert.equal(env.calls.shares.length, 2);
  });
}

test("without a KSeF number, matches by number, seller NIP and date", () => {
  const env = setup({ details: { kor: parsed({ daneFaKorygowanej: [ref(ORIGINAL, { nrKsef: null })] }) } });
  env.sync();
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
});

for (const [name, change] of [["seller", { sellerNip: "9999999999" }], ["date", { issueDate: "2025-07-01" }]]) {
  test("same number but different " + name + " is not the original", () => {
    const other = { ...ORIGINAL, ...change };
    const env = setup({
      invoices: [CORRECTION, other],
      details: { kor: parsed({ daneFaKorygowanej: [ref(ORIGINAL, { nrKsef: null })] }) }
    });
    env.sync();
    assertLeftToAdmin(env);
  });
}

test("original missing: unassigned, admin told", () => {
  const env = setup({ invoices: [CORRECTION], pula: [] });
  env.sync();
  assertLeftToAdmin(env, /FV\/12\/2026/);
});

test("original without a unit: unassigned, admin told", () => {
  const env = setup({ pula: [pulaRow(ORIGINAL, "")] });
  env.sync();
  assertLeftToAdmin(env, /FV\/12\/2026/);
});

test("no reference in the correction: unassigned, admin told", () => {
  const env = setup({ details: { kor: parsed({ daneFaKorygowanej: [] }) } });
  env.sync();
  assertLeftToAdmin(env);
});

const SECOND = { ...ORIGINAL, id: "orig2", ksefNumber: "1111111111-20260702-CCCCCC-CC", invoiceNumber: "FV/13/2026", issueDate: "2026-07-02" };
for (const [unit, assigned] of [["Obóz Alfa", true], ["Obóz Beta", false]]) {
  test("bulk correction, second original in " + unit, () => {
    const env = setup({
      invoices: [CORRECTION, SECOND, ORIGINAL],
      pula: [pulaRow(ORIGINAL, "Obóz Alfa"), pulaRow(SECOND, unit)],
      details: { kor: parsed({ daneFaKorygowanej: [ref(ORIGINAL), ref(SECOND)] }) }
    });
    env.sync();
    if (assigned) assert.equal(unitOf(env, "kor"), "Obóz Alfa");
    else assertLeftToAdmin(env, /różnych/);
  });
}

for (const [name, opts, emailed, pattern] of [
  ["no PDF", { pdfStatus: 500 }, 2, /brak pliku PDF/],
  ["sharing error", { shareError: true }, 2, /nie udało się udostępnić PDF/],
  ["no addresses for the unit", { uprawnienia: [] }, 0, /Uprawnienia/],
  ["one address fails", { badAddress: "a@example.com" }, 1, /a@example\.com.*Invalid email/],
  ["mail quota runs out", { mailQuota: 2 }, 1, /b@example\.com.*limit emaili/]
]) {
  test("assigned with a problem (" + name + "): admin told", () => {
    const env = setup(opts);
    env.sync();
    assert.equal(unitOf(env, "kor"), "Obóz Alfa");
    assert.equal(userMails(env).length, emailed);
    assert.equal(adminMails(env).length, 1);
    assert.match(adminMails(env)[0].body, pattern);
  });
}

test("quota already used up: rows saved, run fails with the unsent list", () => {
  const env = setup({ mailQuota: 0 });
  assert.throws(env.sync, /nie wysłano podsumowania[^]*a@example\.com[^]*b@example\.com/);
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
});

test("address that already has access is still emailed", () => {
  const env = setup({ viewers: ["a@example.com"] });
  env.sync();
  assert.deepEqual(userMails(env).map((m) => m.to), ["a@example.com", "b@example.com"]);
  assert.equal(adminMails(env).length, 0);
});

for (const opts of [{ detailsStatus: 500 }, { detailsError: "DNS error" }]) {
  test("details unavailable " + JSON.stringify(opts) + ": row saved, admin told", () => {
    const env = setup(opts);
    env.sync();
    assertLeftToAdmin(env);
  });
}

for (const [name, brokenFn, emailed] of [
  ["formatting", "formatNewRows", 2],
  ["dropdowns", "updateDropdowns", 2],
  ["reading addresses", "getEmailsForUnit", 0]
]) {
  test("error in " + name + " after the rows are saved: admin told", () => {
    const env = setup();
    env.context[brokenFn] = () => { throw new Error("Service error: Spreadsheets"); };
    env.sync();
    assert.equal(unitOf(env, "kor"), "Obóz Alfa");
    assert.equal(userMails(env).length, emailed);
    assert.equal(adminMails(env).length, 1);
    assert.match(adminMails(env)[0].body, /Service error: Spreadsheets/);
  });
}

test("a sync already running: nothing happens, its lock is kept", () => {
  const env = setup({ lockHeld: true });
  env.sync();
  assert.equal(env.calls.urls.length + env.calls.mails.length, 0);
  assert.equal(env.lock.held, true);
});

test("the lock is released after success and after an error", () => {
  const ok = setup();
  ok.sync();
  assert.equal(ok.lock.held, false);
  const failing = setup({ mailQuota: 0 });
  assert.throws(failing.sync);
  assert.equal(failing.lock.held, false);
});

test("invoice listed twice by the API: one row, one email each", () => {
  const env = setup({ invoices: [CORRECTION, CORRECTION, ORIGINAL] });
  env.sync();
  assert.equal(env.pula.length, 3);
  assert.equal(env.calls.mails.length, 2);
});

test("out of time: saves what is ready, the next sync adds the rest", () => {
  const invoices = ["n1", "n2", "n3"].map((id) => ({ ...ORIGINAL, id }));
  const env = setup({ invoices, details: {}, msPerClockRead: 90 * 1000 });
  env.sync();
  assert.deepEqual(env.pula.slice(2).map((r) => r[8]), ["n1", "n2"]);
  env.sync();
  assert.deepEqual(env.pula.slice(2).map((r) => r[8]), ["n1", "n2", "n3"]);
});

test("correction marked as paid is not described as due", () => {
  const env = setup({ details: { kor: parsed({ payment: { zaplacono: "1" } }) } });
  env.sync();
  assert.match(env.calls.mails[0].body, /oznaczył jako zapłacone/);
  assert.doesNotMatch(env.calls.mails[0].body, /do zapłaty/);
});

test("quota hit while reading details: row left for the next sync", () => {
  const env = setup({ detailsError: "Bandwidth quota exceeded" });
  env.sync();
  assert.equal(rowOf(env, "kor"), undefined);
  assert.equal(env.calls.shares.length, 0);
});

test("missing admin address: rows saved, then a clear error", () => {
  const env = setup({ invoices: [CORRECTION], pula: [], adminEmail: null });
  assert.throws(env.sync, /ZHR_KSEF_ADMIN_EMAIL/);
  assert.equal(unitOf(env, "kor"), "");
});

test("ordinary invoice: unassigned, no notification", () => {
  const env = setup({ details: {} });
  env.sync();
  assert.deepEqual([...rowOf(env, "kor")], [
    "KOR/7/2026", "1111111111-20260720-BBBBBB-BB", "2026-07-20", "Ośrodek Testowy", "120.50", "ZHR",
    "https://drive.google.com/file/d/kor-file/view", "", "kor"
  ]);
  assert.equal(env.calls.shares.length + env.calls.mails.length, 0);
});

test("manual assignment sends the same Drive call as before", () => {
  const env = setup();
  env.context.onInvoiceEdit({ range: fakeSheet("Pula", env.pula).getRange(2, 8) });
  assert.deepEqual(env.calls.shares[0], {
    email: "a@example.com", fileId: "manual-file", options: { sendNotificationEmail: true, supportsAllDrives: true }
  });
  assert.equal(env.calls.mails.length, 0);
});

// --- corrections that were in Pula before the deploy ---

const existing = (opts = {}) => setup({ pula: [pulaRow(CORRECTION, ""), pulaRow(ORIGINAL, "Obóz Alfa")], ...opts });
const logs = (env) => env.calls.logs.join("\n");

test("preview only lists: no sheet change, share or email", () => {
  const env = existing();
  const before = JSON.stringify(env.pula);
  env.context.previewExistingCorrections();
  assert.equal(JSON.stringify(env.pula), before);
  assert.equal(env.calls.shares.length + env.calls.mails.length, 0);
  assert.match(logs(env), /Do przypisania: 1\nWiersz 2: KOR\/7\/2026.*Obóz Alfa, email do: a@example\.com, b@example\.com/);
  assert.equal(env.lock.held, false);
});

test("preview with problems does not email the admin", () => {
  const env = existing({ pula: [pulaRow(CORRECTION, "")] });
  env.context.previewExistingCorrections();
  assert.equal(env.calls.mails.length, 0);
  assert.match(logs(env), /Do ręcznego sprawdzenia: 1/);
});

test("process: assigns, shares silently and sends the sync's email, once", () => {
  const viaSync = setup();
  viaSync.sync();
  const env = existing();
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
  assert.deepEqual(env.calls.shares.map((s) => s.options.sendNotificationEmail), [false, false]);
  const text = (m) => [m.to, m.subject, m.body.replace("manual-file", "kor-file")];
  assert.deepEqual(env.calls.mails.map(text), viaSync.calls.mails.map(text));
  env.context.processExistingCorrections();
  env.sync();
  assert.equal(env.calls.mails.length, 2, "nobody is emailed again");
});

test("process leaves assigned rows and ordinary invoices alone", () => {
  const env = existing({
    pula: [pulaRow(CORRECTION, "Obóz Beta"), pulaRow(ORIGINAL, "Obóz Alfa"), pulaRow({ ...ORIGINAL, id: "plain" }, "")]
  });
  const before = JSON.stringify(env.pula);
  env.context.processExistingCorrections();
  assert.equal(JSON.stringify(env.pula), before);
  assert.equal(env.calls.shares.length + env.calls.mails.length, 0);
  assert.equal(env.calls.urls.some((u) => u.endsWith("/invoices/kor")), false);
});

for (const units of [["", "Obóz Alfa"], ["Obóz Alfa", ""], ["", ""]]) {
  test("duplicated correction rows with units " + JSON.stringify(units) + " are not emailed twice", () => {
    const env = existing({ pula: [pulaRow(CORRECTION, units[0]), pulaRow(CORRECTION, units[1]), pulaRow(ORIGINAL, "Obóz Alfa")] });
    env.context.processExistingCorrections();
    assert.equal(env.calls.mails.length, units.join("") ? 0 : 2);
  });
}

test("process: all problems go into one admin email", () => {
  const second = { ...CORRECTION, id: "kor2", invoiceNumber: "KOR/8/2026" };
  const env = existing({
    invoices: [CORRECTION, second],
    pula: [pulaRow(CORRECTION, ""), pulaRow(second, "")],
    details: { kor: parsed(), kor2: parsed({ daneFaKorygowanej: [] }) }
  });
  env.context.processExistingCorrections();
  assert.equal(userMails(env).length, 0);
  assert.equal(adminMails(env).length, 1);
  assert.match(adminMails(env)[0].body, /KOR\/7\/2026[^]*KOR\/8\/2026/);
  assert.equal(unitOf(env, "kor"), "");
});

test("process skips a row that changed while it was running", () => {
  const env = existing();
  const real = env.context.fetchInvoiceDetails_;
  env.context.fetchInvoiceDetails_ = (config, id) => {
    rowOf(env, "kor")[7] = "Obóz Beta";
    return real(config, id);
  };
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "Obóz Beta");
  assert.equal(userMails(env).length + env.calls.shares.length, 0);
});

test("process stops before assigning when the mail quota is too low, then continues", () => {
  const env = existing({ mailQuota: 2 });
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "");
  assert.equal(userMails(env).length, 0);
  assert.match(adminMails(env)[0].body, /NIEDOKOŃCZONE.*limit emaili/);
  assert.match(logs(env), /PRZERWANO na wierszu 2/);
  env.options.mailQuota = 100;
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
  assert.equal(userMails(env).length, 2);
});

test("out of time: the next run continues where the last one stopped", () => {
  const plain = ["n1", "n2", "n3"].map((id) => ({ ...ORIGINAL, id }));
  const env = existing({
    pula: [...plain.map((p) => pulaRow(p, "")), pulaRow(CORRECTION, ""), pulaRow(ORIGINAL, "Obóz Alfa")],
    msPerClockRead: 90 * 1000
  });
  env.context.previewExistingCorrections(); // keeps its own position
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "");
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
  assert.equal(env.calls.urls.filter((u) => u.endsWith("/invoices/n1")).length, 2, "one preview, one real run");
});

for (const fn of ["previewExistingCorrections", "processExistingCorrections"]) {
  test(fn + " does nothing while a sync is running", () => {
    const env = existing({ lockHeld: true });
    env.context[fn]();
    assert.equal(env.calls.urls.length + env.calls.mails.length, 0);
    assert.match(logs(env), /już trwa/);
  });
}

test("sendTestEmail sends one email, only to the admin", () => {
  const env = setup();
  env.context.sendTestEmail();
  assert.deepEqual(env.calls.mails.map((m) => m.to), ["admin@example.com"]);
  assert.match(env.calls.mails[0].body, /TEST/);
  assert.equal(env.calls.shares.length + env.calls.urls.length, 0);
  assert.throws(() => setup({ adminEmail: null }).context.sendTestEmail(), /ZHR_KSEF_ADMIN_EMAIL/);
});

test("a unit write that Sheets silently ignores: nobody is emailed, admin told", () => {
  const env = existing({ ignoreWrites: true });
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "");
  assert.equal(userMails(env).length + env.calls.shares.length, 0);
  assert.equal(adminMails(env).length, 1);
  assert.match(adminMails(env)[0].body, /jednostka nie zapisała się/);
});

test("a blank duplicate row of an assigned invoice is named in the log", () => {
  const env = existing({ pula: [pulaRow(CORRECTION, ""), pulaRow(CORRECTION, ""), pulaRow(ORIGINAL, "Obóz Alfa")] });
  env.context.processExistingCorrections();
  assert.equal(userMails(env).length, 2);
  assert.match(logs(env), /Wiersz 3.*duplikat/);
});

test("recovery writes only the units: no email to anyone, no share", () => {
  const missing = { ...CORRECTION, id: "kor2", invoiceNumber: "KOR/8/2026" };
  const env = existing({
    invoices: [CORRECTION, missing, ORIGINAL],
    pula: [pulaRow(CORRECTION, ""), pulaRow(missing, ""), pulaRow(ORIGINAL, "Obóz Alfa")],
    details: { kor: parsed(), kor2: parsed({ daneFaKorygowanej: [] }) },
    mailQuota: 0
  });
  env.context.assignExistingCorrectionsWithoutEmail();
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
  assert.equal(unitOf(env, "kor2"), "");
  assert.equal(env.calls.mails.length + env.calls.shares.length, 0);
  assert.match(logs(env), /BEZ MAILI/);
  assert.match(logs(env), /KOR\/8\/2026/);
  env.options.mailQuota = 100;
  env.context.processExistingCorrections();
  assert.equal(userMails(env).length, 0, "a later real run does not email the recovered row");
});

// --- cases from the first production run (anonymised) ---

const ARCHIVED = "Obóz 2025 Archiwalny";

for (const [name, run, pula] of [
  ["sync", "syncInvoices", [pulaRow(ORIGINAL, ARCHIVED)]],
  ["process", "processExistingCorrections", [pulaRow(CORRECTION, ""), pulaRow(ORIGINAL, ARCHIVED)]],
  ["recovery", "assignExistingCorrectionsWithoutEmail", [pulaRow(CORRECTION, ""), pulaRow(ORIGINAL, ARCHIVED)]]
]) {
  test(name + ": original's unit is no longer in Konfiguracja, so the row stays unassigned and the unit is named", () => {
    const env = setup({ pula });
    env.context[run]();
    assert.equal(unitOf(env, "kor"), "");
    assert.equal(env.calls.shares.length + userMails(env).length, 0);
    const report = name === "recovery" ? logs(env) : adminMails(env)[0].body;
    assert.match(report, /KOR\/7\/2026.*Obóz 2025 Archiwalny.*Konfiguracj/);
  });
}

test("without a Konfiguracja sheet there is no dropdown, so the unit is copied", () => {
  const env = setup({ konfiguracja: null });
  env.sync();
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
});

test("admin can tell a missing original from one without a unit", () => {
  const blank = existing({ pula: [pulaRow(CORRECTION, ""), pulaRow(ORIGINAL, "")] });
  blank.context.processExistingCorrections();
  assert.match(adminMails(blank)[0].body, /FV\/12\/2026 nie ma przypisanej jednostki/);
  const missing = existing({ invoices: [CORRECTION], pula: [pulaRow(CORRECTION, "")] });
  missing.context.processExistingCorrections();
  assert.match(adminMails(missing)[0].body, /Nie znaleziono faktury korygowanej FV\/12\/2026/);
});

test("interrupted run: the admin is told it is unfinished, the next run reaches the last row", () => {
  const plain = Array.from({ length: 5 }, (_, i) => ({ ...ORIGINAL, id: "n" + i }));
  const env = existing({
    pula: [pulaRow(ORIGINAL, "Obóz Alfa"), ...plain.map((p) => pulaRow(p, "")), pulaRow({ ...CORRECTION, grossAmount: "0.00" }, "")],
    msPerClockRead: 60 * 1000
  });
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "");
  assert.equal(adminMails(env).length, 1);
  assert.match(adminMails(env)[0].body, /przerwano na wierszu 7 z 8.*Uruchom.*ponownie/i);
  env.context.processExistingCorrections();
  assert.equal(unitOf(env, "kor"), "Obóz Alfa");
  assert.equal(userMails(env).length, 2);
});
