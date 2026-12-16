import { describe, test, expect, afterAll, afterEach } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { TestContext } from "@routecraft/testing";
import { craft, site, type SiteOptions } from "@routecraft/routecraft";
import {
  bootSite,
  NAVIGATE,
  removeTempDirs,
  tempDir,
  writeSite,
} from "./site/fixture";

afterAll(removeTempDirs);

function assetsOnly(): string {
  const folder = tempDir("rc-site-assets-");
  writeFileSync(join(folder, "brand.css"), "a{}");
  return folder;
}

describe("site() at start", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  const boot = async (options: SiteOptions) => {
    const bound = await bootSite({
      routes: craft().id("web").from(site(options)),
    });
    t = bound.ctx;
    return bound;
  };

  /**
   * @case Each unusable directory fails the boot with RC5073
   * @preconditions a missing dir; a dir without index.html; a missing spa file; a missing notFound file; files above maxBytes
   * @expectedResult each start rejects with RC5073 and a message naming the cause
   */
  test("refuses an unusable directory with RC5073", async () => {
    const cases: Array<[SiteOptions, RegExp]> = [
      [
        { dir: join(tempDir("rc-site-missing-"), "absent") },
        /missing or unreadable/,
      ],
      [{ dir: assetsOnly() }, /index file "index.html"/],
      [{ dir: writeSite(), spa: "app.html" }, /spa file "app.html"/],
      [{ dir: writeSite(), notFound: "missing.html" }, /notFound file/],
      [{ dir: writeSite(), maxBytes: 10 }, /above maxBytes 10\. Largest: /],
    ];
    for (const [options, message] of cases) {
      const failure = await boot(options).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ rc: "RC5073" });
      expect(String((failure as Error).message)).toMatch(message);
    }
  });

  /**
   * @case An asset-only directory boots with index false, under both load modes
   * @preconditions a dir with only brand.css; index false; spa left unset
   * @expectedResult the route starts, serves brand.css, and a document request to a missing path answers 404 (spa follows index)
   */
  test("boots an asset-only site with index false", async () => {
    for (const load of ["start", "request"] as const) {
      const bound = await boot({ dir: assetsOnly(), index: false, load });
      expect((await fetch(bound.url("/brand.css"))).status).toBe(200);
      expect(
        (await fetch(bound.url("/live"), { headers: NAVIGATE })).status,
      ).toBe(404);
      await t!.stop();
      t = undefined;
    }
  });

  /**
   * @case index false does not waive a named spa file
   * @preconditions index false and spa "app.html" over a dir without app.html
   * @expectedResult RC5073 naming the spa file
   */
  test("still requires a named spa file with index false", async () => {
    await expect(
      boot({ dir: assetsOnly(), index: false, spa: "app.html" }),
    ).rejects.toMatchObject({ rc: "RC5073" });
  });

  /**
   * @case A file: URL locates the directory
   * @preconditions dir given as a file: URL
   * @expectedResult the site serves its index
   */
  test("accepts a file: URL for dir", async () => {
    const bound = await boot({ dir: pathToFileURL(writeSite() + "/") });
    expect((await fetch(bound.url("/"))).status).toBe(200);
  });

  /**
   * @case load request reads each request from disk
   * @preconditions load "request"; app.js rewritten after the first request
   * @expectedResult the second request gets the new bytes and a different weak ETag
   */
  test("sees a rewritten file under load request", async () => {
    const folder = writeSite();
    const bound = await boot({ dir: folder, load: "request" });
    const first = await fetch(bound.url("/app.js"));
    expect(await first.text()).toBe("console.log('app');");
    expect(first.headers.get("etag")).toStartWith('W/"');
    writeFileSync(join(folder, "app.js"), "console.log('rebuilt, longer');");
    const second = await fetch(bound.url("/app.js"));
    expect(await second.text()).toBe("console.log('rebuilt, longer');");
    expect(second.headers.get("etag")).not.toBe(first.headers.get("etag"));
  });

  /**
   * @case load start serves what it read, whatever happens on disk later
   * @preconditions load "start"; app.js rewritten after start
   * @expectedResult the request still gets the bytes read at start
   */
  test("serves from memory under load start", async () => {
    const folder = writeSite();
    const bound = await boot({ dir: folder });
    writeFileSync(join(folder, "app.js"), "changed");
    expect(await (await fetch(bound.url("/app.js"))).text()).toBe(
      "console.log('app');",
    );
  });

  /**
   * @case Invalid options fail at the call
   * @preconditions a path with a parameter, an http dir URL, a negative maxAge, a zero maxBytes, a glob with .., and a respond option
   * @expectedResult each throws RC5003
   */
  test("refuses invalid options with RC5003", () => {
    const dir = writeSite();
    const bad: unknown[] = [
      { dir, path: "/docs/:id" },
      { dir, path: "/docs/*rest" },
      { dir: new URL("https://example.com/dist/") },
      { dir, cache: { maxAge: -1 } },
      { dir, maxBytes: 0 },
      { dir, exclude: ["../secret"] },
      { dir, mount: "" },
      { dir, respond: () => ({ status: 200 }) },
    ];
    for (const options of bad) {
      expect(() => site(options as SiteOptions)).toThrow(
        expect.objectContaining({ rc: "RC5003" }),
      );
    }
  });
});
