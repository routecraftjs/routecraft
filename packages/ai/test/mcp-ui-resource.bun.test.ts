import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CraftContext, Exchange } from "@routecraft/routecraft";
import { fromFile, type BlockClient } from "../src/index.ts";
import type { McpUiOptions } from "../src/mcp/types.ts";
import {
  loadUiHtml,
  MCP_APP_MIME_TYPE,
  uiReadResult,
  uiResourceUri,
  unversionedUri,
  viewVersion,
  ViewVersions,
} from "../src/mcp/ui-resource.ts";

describe("MCP Apps view helpers", () => {
  /**
   * @case A server name that is not URI-safe still yields a valid ui:// URI
   * @preconditions Server name with a space and a slash; route id "send-mail"
   * @expectedResult The name is percent-encoded so it cannot split the authority from the path
   */
  test("uiResourceUri encodes the server name", () => {
    expect(uiResourceUri("routecraft", "send-mail")).toBe(
      "ui://routecraft/send-mail",
    );
    expect(uiResourceUri("my server/x", "send-mail")).toBe(
      "ui://my%20server%2Fx/send-mail",
    );
  });

  /**
   * @case A version names the content and comes off again
   * @preconditions Two contents, and a URI built with the version of one
   * @expectedResult Equal content gives an equal version, other content another; unversionedUri gives back the plain URI and leaves other queries alone
   */
  test("a version follows the content and can be removed", () => {
    expect(viewVersion("<p/>", null)).toBe(viewVersion("<p/>", null));
    expect(viewVersion("<p/>", null)).not.toBe(viewVersion("<b/>", null));
    const uri = uiResourceUri("s", "t", viewVersion("<p/>"));
    expect(uri).not.toBe("ui://s/t");
    expect(unversionedUri(uri)).toBe("ui://s/t");
    expect(unversionedUri("ui://s/t?v=other")).toBe("ui://s/t?v=other");
  });

  /**
   * @case What a host reads beside the HTML is part of the version
   * @preconditions The same HTML with and without csp and prefersBorder
   * @expectedResult Three different versions, known without loading anything
   */
  test("csp and prefersBorder change the version", () => {
    const versions = new ViewVersions();
    const html = "<p/>";
    const all = [
      versions.of({ html }),
      versions.of({ html, prefersBorder: true }),
      versions.of({ html, csp: { connectDomains: ["https://a.example"] } }),
    ];
    expect(new Set(all).size).toBe(3);
    expect(all).not.toContain(undefined);
  });

  /**
   * @case A listing waits for a loader only so long, and once per run
   * @preconditions A loader held open past a 20 ms wait, refreshed twice, then released
   * @expectedResult Both refreshes return without a version from one loader call; once the loader answers the version is known
   */
  test("a slow loader is left behind and picked up later", async () => {
    const held = Promise.withResolvers<string>();
    let calls = 0;
    const ui: McpUiOptions = {
      html: () => {
        calls += 1;
        return held.promise;
      },
    };
    const versions = new ViewVersions(20);
    await versions.refresh([ui]);
    await versions.refresh([ui]);
    expect(versions.of(ui)).toBeUndefined();
    expect(calls).toBe(1);

    held.resolve("<p/>");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(versions.of(ui)).toBe(viewVersion("<p/>", null, null));
  });

  /**
   * @case A loader that never answers does not freeze its view's version
   * @preconditions A loader whose first run never settles and whose later runs answer, a 5 ms wait, refreshed again after ten waits
   * @expectedResult The later refresh starts a second run and the version is known; the first run answering after that changes nothing
   */
  test("a hung loader is started again", async () => {
    const hung = Promise.withResolvers<string>();
    let calls = 0;
    const ui: McpUiOptions = {
      html: () => (++calls === 1 ? hung.promise : "<p>now</p>"),
    };
    const versions = new ViewVersions(5);
    await versions.refresh([ui]);
    expect(versions.of(ui)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await versions.refresh([ui]);
    expect(calls).toBe(2);
    const now = viewVersion("<p>now</p>", null, null);
    expect(versions.of(ui)).toBe(now);

    hung.resolve("<p>old</p>");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(versions.of(ui)).toBe(now);
  });

  /**
   * @case A loader that breaks keeps the version its view last had
   * @preconditions A loader that answers once and throws after that
   * @expectedResult The version after the failure is the one before it
   */
  test("a loader that starts failing keeps the last version", async () => {
    let broken = false;
    const ui: McpUiOptions = {
      html: () => {
        if (broken) throw new Error("gone");
        return "<p/>";
      },
    };
    const versions = new ViewVersions();
    await versions.refresh([ui]);
    const before = versions.of(ui);
    expect(before).toBeDefined();
    broken = true;
    await versions.refresh([ui]);
    expect(versions.of(ui)).toBe(before);
  });

  /**
   * @case A view with no csp or prefersBorder carries no _meta
   * @preconditions ui with only html
   * @expectedResult One content entry with the MCP App MIME type and no _meta key
   */
  test("uiReadResult omits _meta when there is nothing to carry", () => {
    expect(uiReadResult("ui://s/t", { html: "<p/>" }, "<p/>")).toEqual({
      contents: [
        { uri: "ui://s/t", mimeType: MCP_APP_MIME_TYPE, text: "<p/>" },
      ],
    });
  });

  /**
   * @case csp and prefersBorder are carried under _meta.ui
   * @preconditions ui with csp.connectDomains and prefersBorder false
   * @expectedResult _meta.ui holds both, prefersBorder kept even though false
   */
  test("uiReadResult carries csp and prefersBorder", () => {
    const csp = { connectDomains: ["https://api.example.com"] };
    const result = uiReadResult(
      "ui://s/t",
      { html: "<p/>", csp, prefersBorder: false },
      "<p/>",
    );
    expect(result.contents[0]!._meta).toEqual({
      ui: { csp, prefersBorder: false },
    });
  });

  /**
   * @case A loader that resolves to a non-string is refused
   * @preconditions ui.html is a function returning a number, cast past the type
   * @expectedResult loadUiHtml rejects with a TypeError naming the resolved type
   */
  test("loadUiHtml rejects a non-string loader result", async () => {
    const ui = { html: () => 42 as unknown as string };
    await expect(loadUiHtml(ui)).rejects.toThrow(/resolved to number/);
    expect(await loadUiHtml({ html: async () => "<p/>" })).toBe("<p/>");
  });
});

describe("fromFile as a view loader", () => {
  /**
   * @case fromFile() serves both a ui.html loader and a direct block-resolver call
   * @preconditions A temp file; the resolver typed as McpUiOptions["html"] and called with no arguments, then called with the four block-resolver arguments
   * @expectedResult Both compile and both resolve to the file's contents
   */
  test("fits ui.html and keeps the four-argument call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "from-file-"));
    try {
      const path = join(dir, "view.html");
      await writeFile(path, "<p>view</p>");
      const resolver = fromFile(path);
      const html: McpUiOptions["html"] = resolver;

      expect(await loadUiHtml({ html })).toBe("<p>view</p>");
      expect(
        await resolver(
          {} as Exchange<unknown>,
          {} as CraftContext,
          [],
          {} as BlockClient,
        ),
      ).toBe("<p>view</p>");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
