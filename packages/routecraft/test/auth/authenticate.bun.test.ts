import { afterEach, describe, expect, expectTypeOf, test } from "bun:test";
import { spy, testContext, type TestContext } from "@routecraft/testing";
import {
  authenticate,
  authorize,
  craft,
  defaultAuthority,
  simple,
  type EventName,
  type Principal,
  principalOf,
} from "../../src/index.ts";

type FailedEventDetails = { details: { error: unknown } };

describe("authenticate() helper and the authenticity brand", () => {
  /**
   * @case authenticate() mints a principal that is branded authentic and frozen
   * @preconditions Call authenticate() with a subject and roles
   * @expectedResult defaultAuthority.isAuthentic() is true, the object is frozen, defaults applied
   */
  test("mints an authentic, frozen principal with defaults", () => {
    const p = authenticate({ subject: "user-1", roles: ["internal"] });

    expect(defaultAuthority.isAuthentic(p)).toBe(true);
    expect(Object.isFrozen(p)).toBe(true);
    expect(p.kind).toBe("custom");
    expect(p.scheme).toBe("custom");
    expect(p.subject).toBe("user-1");
    expect(p.roles).toEqual(["internal"]);
  });

  /**
   * @case authenticate() preserves explicit kind, scheme, and claim fields
   * @preconditions Call authenticate() overriding kind and scheme and passing claims
   * @expectedResult The minted principal carries the provided values verbatim
   */
  test("preserves explicit fields", () => {
    const p = authenticate({
      kind: "jwt",
      scheme: "bearer",
      subject: "svc",
      scopes: ["read"],
      claims: { tenant: "acme" },
    });

    expect(p.kind).toBe("jwt");
    expect(p.scheme).toBe("bearer");
    expect(p.scopes).toEqual(["read"]);
    expect(p.claims).toEqual({ tenant: "acme" });
  });

  /**
   * @case authenticate() rejects a missing or empty subject
   * @preconditions Call authenticate() with an empty-string subject
   * @expectedResult Throws an RC5024-coded error (distinct from the RC5023
   *                 not-authentic case raised at authorize())
   */
  test("throws RC5024 without a subject", () => {
    let err: unknown;
    try {
      authenticate({ subject: "" });
    } catch (e) {
      err = e;
    }
    expect(String(err)).toContain("RC5024");
  });

  /**
   * @case defaultAuthority.brand() does not mutate or freeze the caller's object
   * @preconditions Pass a plain unfrozen principal to defaultAuthority.brand()
   * @expectedResult A distinct frozen authentic object is returned; the input
   *                 is left untouched and unfrozen
   */
  test("defaultAuthority.brand() returns a copy and leaves the input untouched", () => {
    const input: Principal = { kind: "custom", scheme: "bearer", subject: "x" };
    const out = defaultAuthority.brand(input);

    expect(out).not.toBe(input);
    expect(defaultAuthority.isAuthentic(input)).toBe(false);
    expect(Object.isFrozen(input)).toBe(false);
    expect(defaultAuthority.isAuthentic(out)).toBe(true);
    expect(Object.isFrozen(out)).toBe(true);
  });

  /**
   * @case defaultAuthority.isAuthentic() is false for self-asserted plain objects and non-objects
   * @preconditions Pass a plain principal-shaped object, null, and undefined
   * @expectedResult All return false; only defaultAuthority.brand() output is trusted
   */
  test("defaultAuthority.isAuthentic() rejects plain objects and non-objects", () => {
    const plain: Principal = {
      kind: "custom",
      scheme: "bearer",
      subject: "x",
      roles: ["admin"],
    };
    expect(defaultAuthority.isAuthentic(plain)).toBe(false);
    expect(defaultAuthority.isAuthentic(null)).toBe(false);
    expect(defaultAuthority.isAuthentic(undefined)).toBe(false);
    expect(defaultAuthority.isAuthentic(defaultAuthority.brand(plain))).toBe(
      true,
    );
  });

  /**
   * @case Spreading an authentic principal drops the brand (anti-forge)
   * @preconditions Mint an authentic principal, then spread it into a new object
   *                with elevated roles
   * @expectedResult The spread copy is NOT authentic, so it cannot be trusted
   */
  test("spread copy of an authentic principal loses the brand", () => {
    const real = authenticate({ subject: "user-1", roles: ["user"] });
    const forged = { ...real, roles: ["admin"] };

    expect(defaultAuthority.isAuthentic(real)).toBe(true);
    expect(defaultAuthority.isAuthentic(forged)).toBe(false);
  });

  /**
   * @case defaultAuthority.brand() is idempotent
   * @preconditions Brand a principal twice
   * @expectedResult The second call returns the same already-branded reference
   */
  test("defaultAuthority.brand() is idempotent", () => {
    const once = defaultAuthority.brand({
      kind: "custom",
      scheme: "bearer",
      subject: "x",
    });
    const twice = defaultAuthority.brand(once);
    expect(twice).toBe(once);
  });
});

describe(".authenticate() operation and authorize() authenticity gate", () => {
  let t: TestContext;

  afterEach(async () => {
    if (t) await t.stop();
  });

  /**
   * @case .authenticate() mints an identity that authorize() then accepts
   * @preconditions Route mints a principal with role "internal" then requires it
   * @expectedResult The destination receives the body; the gate passes
   */
  test(".authenticate() then authorize() passes", async () => {
    const s = spy<string>();

    t = await testContext()
      .routes(
        craft()
          .id("mint-ok")
          .from(simple("hello"))
          .authenticate(() => ({ subject: "user-1", roles: ["internal"] }))
          .validate(authorize({ roles: ["internal"] }))
          .to(s),
      )
      .build();
    await t.test();

    expect(s.receivedBodies()).toEqual(["hello"]);
    expect(principalOf(s.lastReceived())?.subject).toBe("user-1");
    expect(defaultAuthority.isAuthentic(principalOf(s.lastReceived()))).toBe(
      true,
    );
  });

  /**
   * @case .authenticate() returning undefined leaves the caller anonymous
   * @preconditions Resolver returns undefined; a later authorize() requires a principal
   * @expectedResult exchange:refused fires RC5012 (no principal attached)
   */
  test(".authenticate() returning undefined attaches no principal", async () => {
    const s = spy<string>();

    t = await testContext()
      .routes(
        craft()
          .id("mint-none")
          .from(simple("hello"))
          .authenticate(() => undefined)
          .validate(authorize())
          .to(s),
      )
      .build();

    const failures: unknown[] = [];
    t.ctx.on(
      "route:exchange:refused" as EventName,
      ((payload: FailedEventDetails) => {
        failures.push(payload.details.error);
      }) as Parameters<typeof t.ctx.on>[1],
    );

    await t.test();

    expect(s.received).toHaveLength(0);
    expect(String(failures[0])).toContain("RC5012");
  });

  /**
   * @case authorize() rejects a self-asserted principal written to headers
   * @preconditions A .process() step writes a plain principal object onto the
   *                principal header (no authenticate()), then authorize() runs
   * @expectedResult exchange:refused fires RC5023; the destination is skipped
   */
  test("authorize() rejects a raw principal with RC5023", async () => {
    const s = spy<string>();

    t = await testContext()
      .routes(
        craft()
          .id("raw-principal")
          .from(simple("hello"))
          .process((ex) => ({
            ...ex,
            headers: {
              ...ex.headers,
              "routecraft.auth.principal": {
                kind: "custom",
                scheme: "bearer",
                subject: "attacker",
                roles: ["admin"],
              },
            },
          }))
          .validate(authorize({ roles: ["admin"] }))
          .to(s),
      )
      .build();

    const failures: unknown[] = [];
    t.ctx.on(
      "route:exchange:refused" as EventName,
      ((payload: FailedEventDetails) => {
        failures.push(payload.details.error);
      }) as Parameters<typeof t.ctx.on>[1],
    );

    await t.test();

    expect(s.received).toHaveLength(0);
    expect(String(failures[0])).toContain("RC5023");
  });

  /**
   * @case Spread-elevating an authentic principal is rejected (anti-forge end to end)
   * @preconditions Mint a principal with role "user", then a .process() spreads it
   *                into a new object with role "admin" (which drops the brand),
   *                then authorize() requires "admin"
   * @expectedResult exchange:refused fires RC5023, not RC5015: the elevated copy
   *                 is not trusted at all
   */
  test("authorize() rejects a spread-elevated principal with RC5023", async () => {
    const s = spy<string>();

    t = await testContext()
      .routes(
        craft()
          .id("forge")
          .from(simple("hello"))
          .authenticate(() => ({ subject: "user-1", roles: ["user"] }))
          .process((ex) => ({
            ...ex,
            headers: {
              ...ex.headers,
              "routecraft.auth.principal": {
                ...(ex.auth.principal as Principal),
                roles: ["admin"],
              },
            },
          }))
          .validate(authorize({ roles: ["admin"] }))
          .to(s),
      )
      .build();

    const failures: unknown[] = [];
    t.ctx.on(
      "route:exchange:refused" as EventName,
      ((payload: FailedEventDetails) => {
        failures.push(payload.details.error);
      }) as Parameters<typeof t.ctx.on>[1],
    );

    await t.test();

    expect(s.received).toHaveLength(0);
    expect(String(failures[0])).toContain("RC5023");
  });

  /**
   * @case A principal forged by copying brand symbols off a real one is rejected
   * @preconditions A .process() reads every own symbol from a genuine authentic
   *                principal and stamps them onto a forged, pre-frozen object
   *                with role "admin", then authorize() requires "admin"
   * @expectedResult exchange:refused fires RC5023. Authenticity is WeakSet
   *                 membership, not a reflectable property, so the copy is not
   *                 trusted. Guards against regressing to a property brand.
   */
  test("authorize() rejects a principal forged via symbol reflection", async () => {
    const s = spy<string>();

    t = await testContext()
      .routes(
        craft()
          .id("reflect-forge")
          .from(simple("hello"))
          .authenticate(() => ({ subject: "user-1", roles: ["user"] }))
          .process((ex) => {
            const real = ex.auth.principal as object;
            const forged: Record<string | symbol, unknown> = {
              kind: "custom",
              scheme: "x",
              subject: "attacker",
              roles: ["admin"],
            };
            for (const sym of Object.getOwnPropertySymbols(real)) {
              Object.defineProperty(forged, sym, {
                value: (real as Record<symbol, unknown>)[sym],
              });
            }
            Object.freeze(forged);
            return {
              ...ex,
              headers: {
                ...ex.headers,
                // Type-level masquerade only: the forged object is cast to
                // Principal exactly like an attacker bypassing the types;
                // authenticity is WeakSet membership, which it cannot fake.
                "routecraft.auth.principal": forged as unknown as Principal,
              },
            };
          })
          .validate(authorize({ roles: ["admin"] }))
          .to(s),
      )
      .build();

    const failures: unknown[] = [];
    t.ctx.on(
      "route:exchange:refused" as EventName,
      ((payload: FailedEventDetails) => {
        failures.push(payload.details.error);
      }) as Parameters<typeof t.ctx.on>[1],
    );

    await t.test();

    expect(s.received).toHaveLength(0);
    expect(String(failures[0])).toContain("RC5023");
  });

  /**
   * @case .authenticate() preserves the exchange body type
   * @preconditions A typed string-body route adds .authenticate() then inspects
   *                the body type in a later step
   * @expectedResult The body type is still `string`; the operation does not
   *                 widen `Current` (checked at compile time via expectTypeOf)
   */
  test("preserves the exchange body type through .authenticate()", () => {
    const builder = craft()
      .id("authn-type")
      .from(simple("hello"))
      .authenticate(() => ({ subject: "user-1" }))
      .process((ex) => {
        expectTypeOf(ex.body).toEqualTypeOf<string>();
        return ex;
      });

    expect(builder).toBeDefined();
  });
});
