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

function fakeSheet(name, rows) {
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
      setValues: (values) => values.forEach((v, i) => {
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
    adminEmail: "admin@example.com",
    pdfStatus: 200,
    viewers: [],
    mailQuota: 100,
    ...opts
  };
  const calls = { shares: [], mails: [], urls: [] };
  const sheets = {
    Pula: fakeSheet("Pula", [HEADER, ...o.pula]),
    Uprawnienia: fakeSheet("Uprawnienia", [["Jednostka", "Email"], ...o.uprawnienia])
  };
  const props = {
    ZHR_KSEF_API_KEY: "k", ZHR_KSEF_TENANT_ID: "t", ZHR_KSEF_DRIVE_FOLDER_ID: "f", ZHR_KSEF_ADMIN_EMAIL: o.adminEmail
  };
  const respond = (code, body, blob) => ({
    getResponseCode: () => code, getContentText: () => JSON.stringify(body),
    getBlob: () => ({ setName: (n) => ({ name: n }) })
  });
  const richText = { setText: () => richText, setLinkUrl: () => richText, build: () => ({}) };
  const context = vm.createContext({
    Logger: { log() {} },
    Utilities: { sleep() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({ getSheetByName: (n) => sheets[n] || null, toast() {} }),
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
  return { context, calls, pula: sheets.Pula.rows, sync: () => context.syncInvoices() };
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
