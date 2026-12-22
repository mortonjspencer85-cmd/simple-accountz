// Draws one invoice (or any screen) from the #d= part of the link as a print preview.
// Nothing prints until the person taps Print.
// The data never leaves the device (the fragment is not sent to any server),
// and it is only ever shown as text, never as HTML.
(function () {
  "use strict";

  function decode(hash) {
    const match = /^#d=([A-Za-z0-9_-]+)$/.exec(hash || "");
    if (!match) return null;
    try {
      const b64 = match[1].replace(/-/g, "+").replace(/_/g, "/");
      const binary = atob(b64 + "===".slice((b64.length + 3) % 4));
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      const view = JSON.parse(new TextDecoder().decode(bytes));
      if (view && typeof view === "object" && view.kind === "page" && Array.isArray(view.blocks)) return view;
      return view && typeof view === "object" && Array.isArray(view.lines) ? view : null;
    } catch (error) {
      return null;
    }
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function pretty(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return "—";
    // The invoice's own language and region, when it carries one.
    if (view && view.locale) {
      try { return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toLocaleDateString(view.locale, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }); } catch (error) { /* fall back to English */ }
    }
    return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1] + " " + Number(m[3]) + ", " + m[1];
  }

  const view = decode(location.hash);
  const root = document.getElementById("root");
  const button = document.getElementById("print-btn");
  button.addEventListener("click", () => window.print());

  // The preview bar: in the person's language, with the paper size they use.
  const ui = Object.assign({ printPreview: "Print preview", previewHint: "This is how it will look on paper. Tap Print, or choose \u201cSave as PDF\u201d in the print dialog.", print: "Print", close: "Close", paper: "Paper", letter: "Letter", a4: "A4" }, (view && view.ui) || {});
  document.getElementById("preview-title").textContent = ui.printPreview;
  document.getElementById("hint").textContent = ui.previewHint;
  button.textContent = ui.print;
  document.getElementById("paper-label").textContent = ui.paper;
  const paper = document.getElementById("paper");
  paper.options[0].textContent = ui.letter;
  paper.options[1].textContent = ui.a4;
  const pageSize = document.createElement("style");
  document.head.appendChild(pageSize);
  const PAPER_KEY = "simpleaccountz.paper.v1";
  function setPaper(size) {
    const letter = size !== "a4";
    paper.value = letter ? "letter" : "a4";
    document.body.dataset.paper = paper.value;
    pageSize.textContent = "@page { size: " + (letter ? "letter" : "A4") + "; margin: 10mm; }";
  }
  let remembered = "";
  try { remembered = localStorage.getItem(PAPER_KEY) || ""; } catch (error) { /* a private window remembers nothing */ }
  setPaper(remembered || (view && view.paper) || "letter");
  paper.addEventListener("change", () => {
    setPaper(paper.value);
    try { localStorage.setItem(PAPER_KEY, paper.value); } catch (error) { /* still works for this page */ }
  });
  const close = document.getElementById("close-btn");
  close.textContent = ui.close;
  // A tab the app opened can close itself; otherwise Close goes back to the app.
  if (!window.opener && history.length <= 1) close.hidden = true;
  close.addEventListener("click", () => {
    window.close();
    setTimeout(() => { if (history.length > 1) history.back(); }, 200);
  });

  if (!view) {
    document.querySelector(".bar").hidden = true;
    root.appendChild(el("p", "empty", "Open an invoice in Simple Accountz and tap Print to see it here."));
    return;
  }

  // Any screen of the app, printed as plain text blocks.
  if (view.kind === "page") {
    if (view.lang) document.documentElement.lang = String(view.lang).replace(/_/g, "-");
    document.title = (view.title || "Simple Accountz") + " \u00b7 " + (view.business || "Simple Accountz");
    const page = el("article", "sheet page");
    const head = el("header", "page-head");
    head.appendChild(el("div", "biz", view.business || "Simple Accountz"));
    head.appendChild(el("h1", null, view.title || ""));
    if (view.printed) head.appendChild(el("div", "sub", view.printed));
    page.appendChild(head);
    const body = el("div", "page-body");
    view.blocks.slice(0, 800).forEach((b) => {
      const kind = b && b.kind;
      body.appendChild(el(kind === "h" ? "h2" : kind === "h3" ? "h3" : "p", kind === "row" ? "row" : null, b && b.text));
    });
    page.appendChild(body);
    const foot = el("footer");
    foot.appendChild(el("span", null, view.business || ""));
    foot.appendChild(el("span", null, "Simple Accountz"));
    page.appendChild(foot);
    root.appendChild(page);
    return;
  }

  const words = Object.assign({ thanks: "Thank you for your business.", invoice: "INVOICE", po: "PO", balanceDue: "Balance due", billTo: "BILL TO", issued: "ISSUED", due: "DUE", description: "DESCRIPTION", qty: "QTY", rate: "RATE", amount: "AMOUNT", subtotal: "Subtotal", tax: "Tax", total: "Total", paid: "Paid", made: "Made with Simple Accountz" }, view.words || {});
  if (view.lang) document.documentElement.lang = String(view.lang).replace(/_/g, "-");
  document.title = (view.number || "Invoice") + " · " + (view.business || "Simple Accountz");
  const sheet = el("article", "sheet");
  const header = el("header");
  const left = el("div");
  left.appendChild(el("h1", null, view.business));
  left.appendChild(el("div", "sub", words.invoice + " " + (view.number || "") + (view.poNumber ? "  ·  " + words.po + " " + view.poNumber : "")));
  const right = el("div", "due");
  right.appendChild(el("b", null, view.balance));
  right.appendChild(el("div", "sub", words.balanceDue));
  header.appendChild(left);
  header.appendChild(right);
  sheet.appendChild(header);

  const meta = el("section", "meta");
  const who = el("div");
  who.appendChild(el("small", null, words.billTo));
  who.appendChild(el("b", null, view.client));
  if (view.address) who.appendChild(el("span", null, view.address));
  if (view.email) who.appendChild(el("span", null, view.email));
  if (view.phone) who.appendChild(el("span", null, view.phone));
  meta.appendChild(who);
  [[words.issued, view.issued], [words.due, view.due]].forEach(([label, value]) => {
    const box = el("div");
    box.appendChild(el("small", null, label));
    box.appendChild(el("b", null, pretty(value)));
    meta.appendChild(box);
  });
  sheet.appendChild(meta);
  const factBits = [view.status, view.terms, view.currency].filter(Boolean);
  if (factBits.length) sheet.appendChild(el("div", "facts", factBits.join("   ·   ")));

  const table = el("table");
  const head = el("tr");
  [[words.description, ""], [words.qty, "num"], [words.rate, "num"], [words.amount, "num"]].forEach(([label, cls]) => head.appendChild(el("th", cls, label)));
  table.appendChild(head);
  view.lines.forEach((line) => {
    const row = el("tr");
    row.appendChild(el("td", null, line.name));
    row.appendChild(el("td", "num", line.qty));
    row.appendChild(el("td", "num", line.rate));
    row.appendChild(el("td", "num", line.amount));
    table.appendChild(row);
  });
  sheet.appendChild(table);

  const totals = el("section", "totals");
  const add = (label, value, cls) => {
    const row = el("div", cls || "");
    row.appendChild(el("span", null, label));
    row.appendChild(el("span", null, value));
    totals.appendChild(row);
  };
  add(words.subtotal, view.subtotal);
  if (view.discount) add(words.discount || "Discount", view.discount);
  if (view.shipping) add(words.shipping || "Shipping", view.shipping);
  add(view.taxLabel || words.tax, view.tax);
  add(words.total, view.total, "strong");
  if (view.paid) add(words.paid, view.paid);
  add(words.balanceDue, view.balance, "balance");
  sheet.appendChild(totals);

  if (view.notes) sheet.appendChild(el("p", "notes", view.notes));

  const foot = el("footer");
  foot.appendChild(el("span", null, words.thanks));
  foot.appendChild(el("span", null, words.made));
  sheet.appendChild(foot);
  root.appendChild(sheet);
})();
