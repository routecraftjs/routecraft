import { afterEach, describe, expect, test } from "bun:test";
import { testContext, spy, type TestContext } from "@routecraft/testing";
import { extractHtml } from "../src/adapters/html/shared.ts";
import {
  craft,
  simple,
  html,
  only,
  type HtmlResult,
} from "@routecraft/routecraft";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

describe("HTML Adapter", () => {
  let t: TestContext;

  afterEach(async () => {
    if (t) await t.stop();
  });

  describe("single-element extraction", () => {
    /**
     * @case Extract text from single element when body is HTML string
     * @preconditions Body is HTML string, selector matches one element
     * @expectedResult Single string (text content) is returned
     */
    test("extracts text from single element (body as HTML string)", async () => {
      const s = spy();
      const htmlString = "<html><title>Hello World</title></html>";

      t = await testContext()
        .routes(
          craft()
            .id("html-text-single")
            .from(simple(htmlString))
            .transform(html({ selector: "title", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("Hello World");
    });

    /**
     * @case Extract inner HTML from single element
     * @preconditions extract: "html", selector matches one element
     * @expectedResult Inner HTML string is returned
     */
    test("extracts html from single element", async () => {
      const s = spy();
      const htmlString = '<div class="wrap"><span>inner</span></div>';

      t = await testContext()
        .routes(
          craft()
            .id("html-html-single")
            .from(simple(htmlString))
            .transform(html({ selector: ".wrap", extract: "html" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as HtmlResult;
      expect(body).toContain("<span>inner</span>");
    });

    /**
     * @case Extract attribute value from single element
     * @preconditions extract: "attr", attr option set, selector matches one element
     * @expectedResult Attribute value string is returned
     */
    test("extracts attr from single element", async () => {
      const s = spy();
      const htmlString = '<a href="https://example.com">link</a>';

      t = await testContext()
        .routes(
          craft()
            .id("html-attr-single")
            .from(simple(htmlString))
            .transform(html({ selector: "a", extract: "attr", attr: "href" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("https://example.com");
    });

    /**
     * @case Default extract is "text"
     * @preconditions No extract option
     * @expectedResult Text content is returned
     */
    test("default extract is text", async () => {
      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-default-extract")
            .from(simple("<p>Default text</p>"))
            .transform(html({ selector: "p" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("Default text");
    });
  });

  describe("multi-element extraction", () => {
    /**
     * @case Multiple matches return array of strings
     * @preconditions Selector matches multiple elements
     * @expectedResult Array of extracted values
     */
    test("returns array when selector matches multiple elements", async () => {
      const s = spy();
      const htmlString = "<ul><li>one</li><li>two</li><li>three</li></ul>";

      t = await testContext()
        .routes(
          craft()
            .id("html-multi")
            .from(simple(htmlString))
            .transform(html({ selector: "li", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as HtmlResult;
      expect(Array.isArray(body)).toBe(true);
      expect(body).toEqual(["one", "two", "three"]);
    });

    /**
     * @case Multiple elements with attr extraction
     * @preconditions Selector matches multiple links
     * @expectedResult Array of href values
     */
    test("multi-element attr returns array", async () => {
      const s = spy();
      const htmlString = '<a href="/a">A</a><a href="/b">B</a>';

      t = await testContext()
        .routes(
          craft()
            .id("html-multi-attr")
            .from(simple(htmlString))
            .transform(html({ selector: "a", extract: "attr", attr: "href" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toEqual(["/a", "/b"]);
    });
  });

  describe("text extraction fidelity", () => {
    let tempDir: string;

    afterEach(async () => {
      if (tempDir) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    });

    /**
     * @case Escaped markup inside a <pre> survives text extraction
     * @preconditions Body is HTML whose text content contains entity-escaped angle brackets, extract: "text"
     * @expectedResult The decoded angle brackets and the content between them are returned intact
     */
    test("keeps escaped markup in extracted text", async () => {
      const s = spy();
      const htmlString = "<pre>type X = Array&lt;string&gt;;</pre>";

      t = await testContext()
        .routes(
          craft()
            .id("html-text-escaped-markup")
            .from(simple(htmlString))
            .transform(html({ selector: "pre", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("type X = Array<string>;");
    });

    /**
     * @case A multi-line <pre> keeps its line breaks under text extraction
     * @preconditions Body is HTML with a <pre> spanning several lines and indented, extract: "text"
     * @expectedResult Newlines and inner indentation are preserved; only leading and trailing whitespace is trimmed
     */
    test("preserves newlines and indentation in extracted text", async () => {
      const s = spy();
      const htmlString = "<pre>function f() {\n  return 1;\n}</pre>";

      t = await testContext()
        .routes(
          craft()
            .id("html-text-multiline")
            .from(simple(htmlString))
            .transform(html({ selector: "pre", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("function f() {\n  return 1;\n}");
    });

    /**
     * @case <style> and <script> subtrees are still excluded from text extraction
     * @preconditions Selector matches a container holding style, script and visible text, extract: "text"
     * @expectedResult Only the visible text is returned; neither CSS nor script source appears
     */
    test("still removes style and script content from extracted text", async () => {
      const s = spy();
      const htmlString =
        '<div class="wrap"><style>.hide { display: none; }</style><p>Visible</p><script>alert("hi");</script></div>';

      t = await testContext()
        .routes(
          craft()
            .id("html-text-style-script")
            .from(simple(htmlString))
            .transform(html({ selector: ".wrap", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("Visible");
    });

    /**
     * @case Escaped markup survives on the multi-match path
     * @preconditions Selector matches several elements, each containing entity-escaped angle brackets, extract: "text"
     * @expectedResult Every array entry carries its decoded angle brackets intact
     */
    test("keeps escaped markup in every entry of a multi-match result", async () => {
      const s = spy();
      const htmlString =
        "<pre>List&lt;T&gt;</pre><pre>Promise&lt;void&gt;</pre><pre>a &lt; b</pre>";

      t = await testContext()
        .routes(
          craft()
            .id("html-text-escaped-multi")
            .from(simple(htmlString))
            .transform(html({ selector: "pre", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toEqual(["List<T>", "Promise<void>", "a < b"]);
    });

    /**
     * @case extract "html" is unaffected by the text-extraction change
     * @preconditions Same escaped-markup body as the text case, extract: "html"
     * @expectedResult The raw inner HTML is returned with its entities still encoded
     */
    test("extract html still returns the raw encoded markup", async () => {
      const s = spy();
      const htmlString = "<pre>type X = Array&lt;string&gt;;</pre>";

      t = await testContext()
        .routes(
          craft()
            .id("html-html-escaped-markup")
            .from(simple(htmlString))
            .transform(html({ selector: "pre", extract: "html" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("type X = Array&lt;string&gt;;");
    });

    /**
     * @case An ordinary indented page yields its source whitespace
     * @preconditions Selector matches a container whose children are indented across several lines, extract: "text"
     * @expectedResult Inner newlines and indentation are returned as the source has them; only the ends are trimmed
     */
    test("returns source whitespace from an indented container", async () => {
      const s = spy();
      const htmlString =
        '<div class="card">\n  <h2>Getting started</h2>\n  <p>Install the   package\n     and run it.</p>\n</div>';

      t = await testContext()
        .routes(
          craft()
            .id("html-text-indented-prose")
            .from(simple(htmlString))
            .transform(html({ selector: ".card", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe(
        "Getting started\n  Install the   package\n     and run it.",
      );
    });

    /**
     * @case Source whitespace survives on the multi-match path
     * @preconditions Selector matches several list items, one of them wrapped across lines, extract: "text"
     * @expectedResult Each entry is trimmed at its ends but keeps the newline and indentation inside it
     */
    test("returns source whitespace in every entry of a multi-match result", async () => {
      const s = spy();
      const htmlString =
        "<ul>\n  <li>One</li>\n  <li>Two\n      wrapped</li>\n</ul>";

      t = await testContext()
        .routes(
          craft()
            .id("html-text-indented-multi")
            .from(simple(htmlString))
            .transform(html({ selector: "li", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toEqual(["One", "Two\n      wrapped"]);
    });

    /**
     * @case The source role extracts through the same corrected text path
     * @preconditions An HTML file holds entity-escaped markup, read with .from(html({ path, extract: "text" }))
     * @expectedResult The escaped markup survives, proving the fix reaches the deferred source parse and not only the transformer
     */
    test("source role keeps escaped markup in extracted text", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-test-"));
      const testFile = path.join(tempDir, "escaped.html");
      await fs.writeFile(
        testFile,
        "<html><body><pre>type X = Array&lt;string&gt;;</pre></body></html>",
      );

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-source-escaped-markup")
            .from(html({ path: testFile, selector: "pre", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("type X = Array<string>;");
    });

    /**
     * @case The enricher role extracts through the same corrected text path
     * @preconditions An HTML file holds entity-escaped markup, read with .enrich(html({ path, selector }))
     * @expectedResult The escaped markup survives on the enriched field
     */
    test("enricher role keeps escaped markup in extracted text", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-test-"));
      const testFile = path.join(tempDir, "escaped-enrich.html");
      await fs.writeFile(
        testFile,
        "<html><body><pre>type X = Array&lt;string&gt;;</pre></body></html>",
      );

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-enrich-escaped-markup")
            .from(simple<{ keep: boolean }>({ keep: true }))
            .enrich(
              html({ path: testFile, selector: "pre", extract: "text" }),
              only((code: HtmlResult) => code, "code"),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as { code: string };
      expect(body.code).toBe("type X = Array<string>;");
    });
  });

  describe("malformed Unicode", () => {
    /**
     * @case HTML from outside holds surrogates that form no valid pair
     * @preconditions Two low surrogates in a row in text and in an attribute, and a valid pair beside them
     * @expectedResult The exchange completes, each stray surrogate reads as U+FFFD and the valid pair is kept
     */
    test("reads unpaired surrogates as replacement characters", async () => {
      const s = spy();
      const htmlString = '<p title="\udfff\udfff">a\udc00\udc00b \u{1f600}</p>';

      t = await testContext()
        .routes(
          craft()
            .id("html-unpaired-surrogates")
            .from(simple(htmlString))
            .transform(html({ selector: "p", extract: "outerHtml" }))
            .to(s),
        )
        .build();

      await t.test();

      expect(t.errors).toHaveLength(0);
      expect(s.received).toHaveLength(1);
      expect(s.received[0].body).toBe(
        '<p title="\ufffd\ufffd">a\ufffd\ufffdb \u{1f600}</p>',
      );
    });
  });

  describe("default and from option", () => {
    /**
     * @case By default uses body.body when body is object (e.g. after http())
     * @preconditions Body is object with string body property, no from() option
     * @expectedResult Extraction uses body.body
     */
    test("default uses body.body when body is object with body property", async () => {
      const s = spy();
      const httpLike = {
        status: 200,
        headers: {} as Record<string, string>,
        body: "<html><title>From body.body</title></html>",
        url: "https://example.com",
      };

      t = await testContext()
        .routes(
          craft()
            .id("html-default-body-body")
            .from(simple(httpLike))
            .transform(html({ selector: "title", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("From body.body");
    });

    /**
     * @case Pluck HTML from custom property via from (e.g. body.html)
     * @preconditions Body is object with HTML in a field, from() provided
     * @expectedResult Extraction uses the plucked HTML
     */
    test("from option plucks HTML from nested body", async () => {
      const s = spy();
      const wrapped = {
        status: 200,
        body: "<html><h1>From nested</h1></html>",
      };

      t = await testContext()
        .routes(
          craft()
            .id("html-from")
            .from(simple(wrapped))
            .transform(
              html({
                from: (b) => b.body,
                selector: "h1",
                extract: "text",
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("From nested");
    });
  });

  describe("to option", () => {
    /**
     * @case to option writes extracted result to a sub-field of body
     * @preconditions from plucks HTML from body.field, to writes result back to body.field
     * @expectedResult Body is { ...body, field: extractedValue }
     */
    test("to option writes result to sub-field", async () => {
      const s = spy();
      const wrapped = {
        id: 1,
        body: "<html><title>Sub-field title</title></html>",
      };

      t = await testContext()
        .routes(
          craft()
            .id("html-to-subfield")
            .from(simple(wrapped))
            .transform(
              html({
                from: (b) => b.body,
                selector: "title",
                extract: "text",
                to: (body, result) => ({ ...body, title: result }),
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as {
        id: number;
        body: string;
        title: string;
      };
      expect(body.id).toBe(1);
      expect(body.body).toBe(wrapped.body);
      expect(body.title).toBe("Sub-field title");
    });
  });

  describe("missing selector", () => {
    /**
     * @case No elements match selector
     * @preconditions Selector matches zero elements
     * @expectedResult Empty string is returned
     */
    test("returns empty string when no match", async () => {
      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-no-match")
            .from(simple("<div>content</div>"))
            .transform(html({ selector: ".missing", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("");
    });
  });

  describe("source mode (with path)", () => {
    let tempDir: string;
    let testFile: string;

    afterEach(async () => {
      // Clean up temp files
      if (tempDir) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      }
    });

    /**
     * @case Read HTML file and extract text using selector
     * @preconditions HTML file exists with content
     * @expectedResult Text is extracted from file
     */
    test("reads HTML file and extracts text", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-test-"));
      testFile = path.join(tempDir, "test.html");
      await fs.writeFile(
        testFile,
        "<html><head><title>File Title</title></head><body><h1>Hello from file</h1></body></html>",
      );

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-source-text")
            .from(html({ path: testFile, selector: "h1", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("Hello from file");
    });

    /**
     * @case Read HTML file and extract multiple elements
     * @preconditions HTML file with multiple matching elements
     * @expectedResult Array of extracted values
     */
    test("reads HTML file and extracts multiple elements", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-test-"));
      testFile = path.join(tempDir, "list.html");
      await fs.writeFile(
        testFile,
        "<html><body><ul><li>Item 1</li><li>Item 2</li><li>Item 3</li></ul></body></html>",
      );

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-source-multi")
            .from(html({ path: testFile, selector: "li", extract: "text" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as HtmlResult;
      expect(Array.isArray(body)).toBe(true);
      expect(body).toEqual(["Item 1", "Item 2", "Item 3"]);
    });

    /**
     * @case Read HTML file and extract attribute
     * @preconditions HTML file with element having attribute
     * @expectedResult Attribute value is extracted
     */
    test("reads HTML file and extracts attribute", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-test-"));
      testFile = path.join(tempDir, "links.html");
      await fs.writeFile(
        testFile,
        '<html><body><a href="https://example.com">Link</a></body></html>',
      );

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-source-attr")
            .from(
              html({
                path: testFile,
                selector: "a",
                extract: "attr",
                attr: "href",
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as HtmlResult;
      expect(body).toBe("https://example.com");
    });
  });

  describe("destination mode (with path)", () => {
    let tempDir: string;
    let testFile: string;

    afterEach(async () => {
      // Clean up temp files
      if (tempDir) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      }
    });

    /**
     * @case Write HTML string to file
     * @preconditions HTML string in exchange body
     * @expectedResult File is created with HTML content
     */
    test("writes HTML string to file", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-test-"));
      testFile = path.join(tempDir, "output.html");

      const htmlContent =
        "<html><head><title>Output</title></head><body><h1>Generated HTML</h1></body></html>";

      t = await testContext()
        .routes(
          craft()
            .id("html-dest-write")
            .from(simple(htmlContent))
            .to(html({ path: testFile })),
        )
        .build();

      await t.ctx.start();

      // Verify file was created with correct content
      const fileContent = await fs.readFile(testFile, "utf-8");
      expect(fileContent).toBe(htmlContent);
    });

    /**
     * @case Write HTML from body.body object
     * @preconditions Exchange body is object with body property containing HTML
     * @expectedResult File is created with HTML from body.body
     */
    test("writes HTML from body.body to file", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-test-"));
      testFile = path.join(tempDir, "output.html");

      const httpLike = {
        status: 200,
        headers: {} as Record<string, string>,
        body: "<html><body><p>From body.body</p></body></html>",
        url: "https://example.com",
      };

      t = await testContext()
        .routes(
          craft()
            .id("html-dest-body-body")
            .from(simple(httpLike))
            .to(html({ path: testFile })),
        )
        .build();

      await t.ctx.start();

      // Verify file was created with correct content
      const fileContent = await fs.readFile(testFile, "utf-8");
      expect(fileContent).toBe(httpLike.body);
    });

    /**
     * @case Create parent directories when writing HTML
     * @preconditions createDirs is true, parent directory doesn't exist
     * @expectedResult Parent directories are created, file is written
     */
    test("creates parent directories when createDirs is true", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-test-"));
      testFile = path.join(tempDir, "nested", "dir", "output.html");

      const htmlContent = "<html><body><p>Nested file</p></body></html>";

      t = await testContext()
        .routes(
          craft()
            .id("html-dest-createDirs")
            .from(simple(htmlContent))
            .to(html({ path: testFile, createDirs: true })),
        )
        .build();

      await t.ctx.start();

      // Verify file was created with correct content
      const fileContent = await fs.readFile(testFile, "utf-8");
      expect(fileContent).toBe(htmlContent);
    });
  });

  describe("source-mode onParseError handling", () => {
    let tempDir: string;
    let testFile: string;

    afterEach(async () => {
      if (tempDir) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    });

    /**
     * @case Default 'fail' routes extraction failure through .error()
     * @preconditions HTML source with extract: 'attr' but no attr option (extractHtml throws)
     * @expectedResult .error() handler invoked with RC5016; spy receives nothing
     */
    test("default 'fail' routes extraction failure through .error()", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-parse-test-"));
      testFile = path.join(tempDir, "page.html");
      await fs.writeFile(
        testFile,
        "<html><body><a href='/x'>x</a></body></html>",
      );

      const s = spy();
      const errors: { rc?: string }[] = [];

      t = await testContext()
        .routes(
          craft()
            .id("html-source-fail")
            .error((err) => {
              errors.push(err as { rc?: string });
              return undefined;
            })
            .from(
              html({
                path: testFile,
                selector: "a",
                extract: "attr",
                // attr intentionally omitted so extractHtml throws.
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();
      await new Promise((r) => setTimeout(r, 0));

      expect(errors.length).toBe(1);
      expect(errors[0].rc).toBe("RC5016");
      expect(s.received.length).toBe(0);
    });

    /**
     * @case 'drop' mode emits exchange:dropped on extraction failure
     * @preconditions HTML source with malformed extract config and onParseError: 'drop'
     * @expectedResult exchange:dropped fires with reason 'parse-failed'; no .error() invocation
     */
    test("'drop' emits exchange:dropped on extraction failure", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-parse-test-"));
      testFile = path.join(tempDir, "page.html");
      await fs.writeFile(
        testFile,
        "<html><body><a href='/x'>x</a></body></html>",
      );

      const s = spy();
      const dropped: { reason: string }[] = [];

      t = await testContext()
        .routes(
          craft()
            .id("html-source-drop")
            .from(
              html({
                path: testFile,
                selector: "a",
                extract: "attr",
                onParseError: "drop",
              }),
            )
            .to(s),
        )
        .build();

      t.ctx.on(
        "route:exchange:dropped" as never,
        ((payload: { details: { reason: string } }) => {
          dropped.push({ reason: payload.details.reason });
        }) as never,
      );

      await t.ctx.start();
      await new Promise((r) => setTimeout(r, 0));

      expect(dropped.length).toBe(1);
      expect(dropped[0].reason).toBe("parse-failed");
      expect(s.received.length).toBe(0);
    });

    /**
     * @case 'abort' emits per-item exchange:failed before context:error
     * @preconditions HTML source with extraction failure and onParseError: 'abort'
     * @expectedResult exchange:failed fires for the item; context:error fires
     */
    test("'abort' emits exchange:failed then context:error", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-parse-test-"));
      testFile = path.join(tempDir, "page.html");
      await fs.writeFile(
        testFile,
        "<html><body><a href='/x'>x</a></body></html>",
      );

      const s = spy();
      const failed: { error: unknown }[] = [];
      const ctxErrs: { error: unknown }[] = [];

      t = await testContext()
        .routes(
          craft()
            .id("html-source-abort")
            .from(
              html({
                path: testFile,
                selector: "a",
                extract: "attr",
                onParseError: "abort",
              }),
            )
            .to(s),
        )
        .build();

      t.ctx.on(
        "route:exchange:failed" as never,
        ((payload: { details: { error: unknown } }) => {
          failed.push({ error: payload.details.error });
        }) as never,
      );
      t.ctx.on("context:error", (payload) => {
        ctxErrs.push({ error: payload.details.error });
      });

      await t.ctx.start();
      await new Promise((r) => setTimeout(r, 0));

      expect(failed.length).toBe(1);
      expect((failed[0].error as { rc?: string }).rc).toBe("RC5016");
      expect(ctxErrs.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("read mode as destination (mid-route read)", () => {
    let tempDir: string;
    let testFile: string;

    afterEach(async () => {
      if (tempDir) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    });

    /**
     * @case .enrich(html({ path, selector })) reads the file, extracts via
     *   the selector, and merges the result onto the body
     * @preconditions File holds HTML with a matching element
     * @expectedResult The extracted text is placed on the chosen field
     */
    test("enrich merges the extracted value onto the body", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-read-test-"));
      testFile = path.join(tempDir, "page.html");
      await fs.writeFile(
        testFile,
        "<html><body><h1>Title Here</h1></body></html>",
      );

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-read-enrich")
            .from(simple<{ keep: boolean }>({ keep: true }))
            .enrich(
              html({ path: testFile, selector: "h1" }),
              only((title: HtmlResult) => title, "title"),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      expect(s.received[0].body).toEqual({ keep: true, title: "Title Here" });
    });

    /**
     * @case The fetch role resolves a dynamic (function) path from the body
     * @preconditions Body carries the file name; path is a function of the body
     * @expectedResult The file selected by the body is read and extracted
     */
    test("supports a dynamic (function) path", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-read-test-"));
      testFile = path.join(tempDir, "page.html");
      await fs.writeFile(testFile, "<html><body><p>Picked</p></body></html>");

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-read-dynamic")
            .from(simple<{ file: string }>({ file: testFile }))
            .enrich(
              html({
                path: (ex) => (ex.body as { file: string }).file,
                selector: "p",
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      expect(s.received[0].body).toBe("Picked");
    });
  });

  describe("delete mode", () => {
    let tempDir: string;
    let testFile: string;

    afterEach(async () => {
      if (tempDir) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    });

    /**
     * @case html({ delete: true }) removes the file and passes the body through
     * @preconditions File exists
     * @expectedResult The file is gone and the body is unchanged
     */
    test("deletes the file and passes the body through", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-delete-test-"));
      testFile = path.join(tempDir, "page.html");
      await fs.writeFile(testFile, "<html></html>");

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-delete")
            .from(simple({ keep: true }))
            .to(html({ path: testFile, delete: true }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      await expect(fs.access(testFile)).rejects.toThrow();
      expect(s.received).toHaveLength(1);
      expect(s.received[0].body).toEqual({ keep: true });
    });

    /**
     * @case Deleting via a dynamic (function) path works mid-route
     * @preconditions Body carries the path to delete; file exists
     * @expectedResult The file selected by the body is removed
     */
    test("supports a dynamic (function) path", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-delete-test-"));
      testFile = path.join(tempDir, "page.html");
      await fs.writeFile(testFile, "<html></html>");

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("html-delete-dynamic")
            .from(simple<{ file: string }>({ file: testFile }))
            .to(
              html({
                path: (ex) => (ex.body as { file: string }).file,
                delete: true,
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      await expect(fs.access(testFile)).rejects.toThrow();
      expect(s.received).toHaveLength(1);
    });
  });

  describe("text extraction", () => {
    /**
     * @case Text leaves out nested styles and scripts, but not a style that was itself selected
     * @preconditions A div holding a style and, deeper, a script
     * @expectedResult The div's text has neither; selecting the style returns its rules
     */
    test("removes styles and scripts inside the element only", async () => {
      const page =
        "<div>a<style>x</style><p>b<script>c</script></p></div><p>d</p>";
      expect(await extractHtml(page, { selector: "div" })).toBe("ab");
      expect(await extractHtml(page, { selector: "style" })).toBe("x");
    });

    /**
     * @case An element with very many children is read in linear time
     * @preconditions A body with 150,000 child elements, about 1 MB; searching it directly took about 7 seconds, because domutils before 4.1.0 is quadratic in the length of the child list (CVE-2026-145165)
     * @expectedResult All text is returned well inside the bound
     */
    test("reads an element with very many children quickly", async () => {
      const page = `<body>${"<b>a</b>".repeat(150_000)}</body>`;
      const started = performance.now();
      const text = await extractHtml(page, { selector: "body" });
      expect((text as string).length).toBe(150_000);
      expect(performance.now() - started).toBeLessThan(4_000);
    });
  });

  describe("dynamic (function) path destination", () => {
    let tempDir: string;

    afterEach(async () => {
      if (tempDir) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    });

    /**
     * @case A function path writes the HTML body to the resolved file
     * @preconditions Body carries the target file name
     * @expectedResult The file is written at the path derived from the body
     */
    test("writes to a path derived from the body", async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "html-dyn-test-"));
      const target = path.join(tempDir, "out.html");
      const htmlContent = "<html><body><p>Dynamic</p></body></html>";

      t = await testContext()
        .routes(
          craft()
            .id("html-dest-dynamic")
            .from(
              simple<{ file: string; html: string }>({
                file: target,
                html: htmlContent,
              }),
            )
            .transform((b) => b.html)
            .to(html({ path: () => target })),
        )
        .build();

      await t.ctx.start();

      const fileContent = await fs.readFile(target, "utf-8");
      expect(fileContent).toBe(htmlContent);
    });
  });
});
