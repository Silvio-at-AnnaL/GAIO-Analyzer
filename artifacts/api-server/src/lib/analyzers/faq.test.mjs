import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [new URL("./faq.ts", import.meta.url).pathname],
  bundle: true, platform: "node", format: "esm", write: false,
  plugins: [{
    name: "extraction-only",
    setup(builder) {
      builder.onResolve({ filter: /^cheerio$/ }, args => ({ path: import.meta.resolve(args.path), external: true }));
      builder.onResolve({ filter: /\/(?:ai-client|prompt-manager|logger)(?:\.js)?$/ }, () => ({ path: "services", namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
        contents: `export function callLLM(){throw Error("not used");}
          export function getPrompt(){throw Error("not used");}
          export function fillTemplate(){throw Error("not used");}
          export const logger={warn(){}};`,
      }));
    },
  }],
});
const { extractFaqPairs, looksLikeFaqPage, findUndetectedFaqPages } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const extract = html => extractFaqPairs([{ html }]).visible;
const answer = n => `Antwort ${n}: Diese ausführliche Erklärung gehört ausschließlich zur zugehörigen Frage und ist lang genug.`;

test("stacked header/h3 accordions ignore empty icons and retain only their own answers", () => {
  const html = [1, 2, 3].map(n => `<div class="accordion-item"><div class="wrapper">
    <header><h3>Wie funktioniert Verfahren ${n}?</h3><i></i><button></button></header>
    <div aria-expanded="false"><p>${answer(n)}</p></div>
    </div></div>`).join("");
  assert.deepEqual(extract(html), [1, 2, 3].map(n => ({ question: `Wie funktioniert Verfahren ${n}?`, answer: answer(n) })));
});

test("direct sibling answers stop at a sibling containing any h1–h6 heading", () => {
  for (let level = 1; level <= 6; level++) {
    const pairs = extract(`<h3>Was ist das erste Verfahren?</h3><p>${answer(1)}</p>
      <article><h${level}>Zweite Rubrik</h${level}><p>${answer(2)}</p></article><p>${answer(3)}</p>`);
    assert.deepEqual(pairs, [{ question: "Was ist das erste Verfahren?", answer: answer(1) }]);
  }
});

test("ancestor-climbed answers stop before the next item containing a heading", () => {
  const pairs = extract(`<section><header><h3>Wie funktioniert es?</h3></header>
    <p>${answer(1)}</p><div><h4>Was folgt danach?</h4><p>${answer(2)}</p></div></section>`);
  assert.equal(pairs[0].answer, answer(1));
});

test("a parent with additional text must not be climbed", () => {
  assert.deepEqual(extract(`<header>Zusatztext<h3>Wie funktioniert es?</h3></header><p>${answer(1)}</p>`), []);
});

test("ancestor climbing is limited to three parent levels", () => {
  assert.equal(extract(`<div><header><span><h3>Wie funktioniert es?</h3></span></header></div><p>${answer(1)}</p>`).length, 1);
  assert.deepEqual(extract(`<div><div><header><span><h3>Wie funktioniert es?</h3></span></header></div></div><p>${answer(1)}</p>`), []);
});

test("Bootstrap heading/button aria-controls produces one deduplicated pair", () => {
  const pairs = extract(`<h2><button aria-controls="c1">Wie wird das montiert?</button></h2><div id="c1">${answer(1)}</div>`);
  assert.deepEqual(pairs, [{ question: "Wie wird das montiert?", answer: answer(1) }]);
});

test("ARIA question starts work without a question mark and IDs are matched literally", () => {
  assert.deepEqual(extract(`<button aria-controls="a:b[1]">Wie wird das montiert</button>
    <section id="a:b[1]">${answer(1)}</section>`),
  [{ question: "Wie wird das montiert", answer: answer(1) }]);
});

test("ARIA rejects unresolved IDs, non-questions and short answers", () => {
  assert.deepEqual(extract(`<button aria-controls="missing">Wie funktioniert es?</button>
    <button aria-controls="long">Produktübersicht</button><div id="long">${answer(1)}</div>
    <button aria-controls="short">Was ist das?</button><div id="short">Zu kurz.</div>`), []);
});

test("details and direct-sibling extraction and questionKey dedup are preserved", () => {
  const html = `<details><summary>Wie funktioniert es?</summary><p>${answer(1)}</p></details>
    <h3>Was kostet das?</h3><p>${answer(2)}</p><h2>Weitere Informationen</h2>
    <details><summary>wie funktioniert es?</summary><p>${answer(3)}</p></details>`;
  assert.deepEqual(extract(html), [
    { question: "Wie funktioniert es?", answer: answer(1) },
    { question: "Was kostet das?", answer: answer(2) },
  ]);
});

test("heading detection still requires ? and all visible answers require 40 characters", () => {
  assert.deepEqual(extract(`<h3>Wie funktioniert es</h3><p>${answer(1)}</p>
    <h3>Was kostet das?</h3><p>Kurz.</p><details><summary>Was?</summary>Kurz.</details>`), []);
});

test("heading CTA followed by text and a form discards the entire pair rather than truncating it", () => {
  const html = `<h3>Sie möchten eine persönliche telefonische Beratung?</h3>
    <p>${answer(1)}</p><form><label>Name<input name="name"></label></form>`;
  assert.deepEqual(extract(html), []);
});

test("heading answer rejects each form element, directly or nested, while normal accordions remain", () => {
  for (const element of ["form", "input", "textarea", "select"]) {
    for (const nested of [false, true]) {
      const field = `<${element}></${element}>`;
      assert.deepEqual(extract(`<header><h3>Wie funktioniert es?</h3></header>
        <p>${answer(1)}</p>${nested ? `<div>${field}</div>` : field}`), []);
    }
  }
  assert.deepEqual(extract(`<header><h3>Wie funktioniert es?</h3></header><div>${answer(1)}</div>`),
    [{question:"Wie funktioniert es?",answer:answer(1)}]);
});

test("class-based stacked page-builder accordions extract each item with only its own answer", () => {
  const html = [1, 2, 3].map(n => `
    <div class="draggable et-item accordion"><div class="container"><div class="container-inner">
      <div class="draggable et-item accordion-headline js-accordion"><div class="container"><div class="container-inner">
        <div data-textbox="de"><b>Wie lange hält eine Rückstauklappe ${n}?</b></div>
      </div></div></div>
      <div class="draggable et-item accordion-content"><div class="container"><div class="container-inner">
        <div data-textbox="de">${answer(n)}</div>
      </div></div></div>
    </div></div></div>`).join("");
  assert.deepEqual(
    extract(html),
    [1, 2, 3].map(n => ({ question: `Wie lange hält eine Rückstauklappe ${n}?`, answer: answer(n) })),
  );
});

test("class-based accordion requires a trailing question mark and does not use SUMMARY_QUESTION_START", () => {
  const html = `
    <div class="draggable et-item accordion"><div class="container"><div class="container-inner">
      <div class="draggable et-item accordion-headline js-accordion"><div class="container"><div class="container-inner">
        <div data-textbox="de"><b>Wie wir arbeiten</b></div>
      </div></div></div>
      <div class="draggable et-item accordion-content"><div class="container"><div class="container-inner">
        <div data-textbox="de">${answer(1)}</div>
      </div></div></div>
    </div></div></div>`;
  assert.deepEqual(extract(html), []);
});

test("class-based accordion rejects short answers and content containing a form", () => {
  assert.deepEqual(
    extract(`<div class="faq-question">Wie lange dauert es?</div><div class="faq-answer">Zu kurz.</div>`),
    [],
  );
  assert.deepEqual(
    extract(`<div class="faq-question">Wie lange dauert es?</div>
      <div class="faq-answer"><p>${answer(1)}</p><form><input name="email"></form></div>`),
    [],
  );
});

test("class-based accordion matches Divi toggle and BEM faq classes", () => {
  assert.deepEqual(
    extract(`<h5 class="et_pb_toggle_title">Wie erfolgt die Wartung?</h5>
      <div class="et_pb_toggle_content">${answer(1)}</div>`),
    [{ question: "Wie erfolgt die Wartung?", answer: answer(1) }],
  );
  assert.deepEqual(
    extract(`<span class="faq__question">Welche Garantie gilt?</span>
      <div class="faq__answer">${answer(2)}</div>`),
    [{ question: "Welche Garantie gilt?", answer: answer(2) }],
  );
});

test("class-based accordion ignores generic or non-role classes", () => {
  assert.deepEqual(extract(`<div class="page-title">Was ist neu?</div><div class="content">${answer(1)}</div>`), []);
  assert.deepEqual(extract(`<div class="accordion">Was ist neu?</div><div class="accordion-item">${answer(1)}</div>`), []);
  assert.deepEqual(extract(`<div class="accordion-title">Was ist neu?</div><div class="text">${answer(1)}</div>`), []);
});

test("Bootstrap accordion-header with aria-controls deduplicates to exactly one pair", () => {
  const html = `<h2 class="accordion-header"><button aria-controls="c1">Wie wird das montiert?</button></h2>
    <div id="c1" class="accordion-collapse collapse"><div class="accordion-body">${answer(1)}</div></div>`;
  assert.deepEqual(extract(html), [{ question: "Wie wird das montiert?", answer: answer(1) }]);
});

test("class-based accordion climbs question-only wrappers up to the content sibling and stops on extra text", () => {
  assert.deepEqual(
    extract(`<div><div><div class="accordion-headline">Wie funktioniert das?</div></div></div>
      <div class="accordion-content">${answer(1)}</div>`),
    [{ question: "Wie funktioniert das?", answer: answer(1) }],
  );
  assert.deepEqual(
    extract(`<div>Zusatztext<div><div class="accordion-headline">Wie funktioniert das?</div></div></div>
      <div class="accordion-content">${answer(1)}</div>`),
    [],
  );
});

test("findUndetectedFaqPages flags FAQ-looking pages without detectable pairs across URL, phrase, H1 and title", () => {
  const undetectableBody = `<p><strong>Was kostet das?</strong></p><p>${answer(1)}</p>`;
  const pages = [
    { url: "https://example.test/de/faq", html: undetectableBody },
    { url: "https://example.test/service/haeufige-fragen.html", html: undetectableBody },
    { url: "https://example.test/service/h%c3%a4ufige-fragen", html: undetectableBody },
    { url: "https://example.test/info", html: `<h1>Häufige Fragen zur Montage</h1>${undetectableBody}` },
    { url: "https://example.test/support", html: `<title>FAQ | Firma</title>${undetectableBody}` },
  ];
  assert.deepEqual(findUndetectedFaqPages(pages), pages.map(p => p.url));
  assert.equal(looksLikeFaqPage({ url: "not-a-valid-url", html: "<h1>Häufige Fragen</h1>" }), true);
  assert.equal(looksLikeFaqPage({ url: "not-a-valid-url", html: "<p>Normaler Inhalt</p>" }), false);
});

test("findUndetectedFaqPages does not flag pages with detectable pairs or non-FAQ URLs", () => {
  const undetectableBody = `<p><strong>Was kostet das?</strong></p><p>${answer(1)}</p>`;
  const detectableBody = `<h3>Was kostet das?</h3><p>${answer(1)}</p>`;
  assert.deepEqual(findUndetectedFaqPages([
    { url: "https://example.test/de/faq", html: detectableBody },
    { url: "https://example.test/produkte", html: undetectableBody },
    { url: "https://example.test/faqir-teppiche", html: undetectableBody },
  ]), []);
});

test("findUndetectedFaqPages prefers finalUrl over url, deduplicates, and caps at 5", () => {
  const undetectableBody = `<p><strong>Was kostet das?</strong></p><p>${answer(1)}</p>`;
  assert.deepEqual(findUndetectedFaqPages([
    { url: "https://example.test/start", finalUrl: "https://example.test/de/faq", html: undetectableBody },
    { url: "https://example.test/de/faq", finalUrl: "https://example.test/produkte", html: undetectableBody },
  ]), ["https://example.test/de/faq"]);

  const eightPages = Array.from({ length: 8 }, (_, index) => ({
    url: `https://example.test/de/faq-${index + 1}`,
    html: undetectableBody,
  }));
  assert.deepEqual(
    findUndetectedFaqPages(eightPages),
    eightPages.slice(0, 5).map(p => p.url),
  );
});
