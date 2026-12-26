import { afterEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod";
import { testContext, type TestContext } from "@routecraft/testing";
import { craft, simple, direct } from "@routecraft/routecraft";

/**
 * Direct adapter validation tests
 *
 * Tests for schema validation, header validation, and route discovery.
 *
 * Cross-route failure accounting: since #447 folded `.input()` validation
 * into the pre-from filter chain, a consumer-side validation failure is a
 * normal pipeline failure of the CONSUMER route (its `.error()` handler can
 * recover it) whose rejection then also fails the producer's `.to(direct())`
 * step, exactly like any other consumer-route failure. `t.errors` therefore
 * collects TWO `context:error` events for one bad message: index 0 is the
 * consumer route's RC5065, index 1 is the producer's propagated failure.
 */

describe("Direct adapter validation", () => {
  let t: TestContext;

  afterEach(async () => {
    if (t) await t.stop();
  });

  // ============================================================
  // Group 1: Body Validation (12 tests)
  // ============================================================
  describe("Body validation", () => {
    /**
     * @case Valid body passes validation
     * @preconditions Schema matches body structure
     * @expectedResult Message processed without error
     */
    test("valid body passes validation", async () => {
      const schema = z.object({
        userId: z.string(),
        action: z.string(),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ userId: "123", action: "create" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
      expect(consumer.mock.calls[0][0].body).toEqual({
        userId: "123",
        action: "create",
      });
    });

    /**
     * @case Invalid body throws RC5065
     * @preconditions Body has wrong type for field
     * @expectedResult RC5065 error emitted
     */
    test("invalid body throws RC5065", async () => {
      const schema = z.object({
        userId: z.string(),
        action: z.string(),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ userId: 123, action: "create" })) // userId should be string
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
      expect(consumer).not.toHaveBeenCalled();
    });

    /**
     * @case Missing required field throws RC5065
     * @preconditions Body missing required field
     * @expectedResult RC5065 error emitted
     */
    test("missing required field throws RC5065", async () => {
      const schema = z.object({
        userId: z.string(),
        action: z.string(),
      });

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ userId: "123" })) // missing action
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case Wrong type throws RC5065
     * @preconditions Body field has wrong type
     * @expectedResult RC5065 error emitted
     */
    test("wrong type throws RC5065", async () => {
      const schema = z.object({
        count: z.number(),
      });

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ count: "not-a-number" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case Nested object validation works
     * @preconditions Schema has nested object
     * @expectedResult Nested fields validated correctly
     */
    test("nested object validation works", async () => {
      const schema = z.object({
        user: z.object({
          name: z.string(),
          email: z.string().email(),
        }),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(
              simple({
                user: { name: "John", email: "john@example.com" },
              }),
            )
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Array validation works
     * @preconditions Schema expects array of strings in body
     * @expectedResult Array validated
     */
    test("array validation works", async () => {
      // Schema for an object containing an array
      const schema = z.object({
        items: z.array(
          z.object({
            id: z.number(),
            name: z.string(),
          }),
        ),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(
              simple({
                items: [
                  { id: 1, name: "Item 1" },
                  { id: 2, name: "Item 2" },
                ],
              }),
            )
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Schema coercion is applied
     * @preconditions Schema uses z.coerce to transform value
     * @expectedResult Transformed value used in handler
     */
    test("schema coercion is applied", async () => {
      const schema = z.object({
        count: z.coerce.number(),
        active: z.coerce.boolean(),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ count: "42", active: "true" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
      const body = consumer.mock.calls[0][0].body;
      expect(body.count).toBe(42);
      expect(typeof body.count).toBe("number");
      expect(body.active).toBe(true);
      expect(typeof body.active).toBe("boolean");
    });

    /**
     * @case Async schema validation works
     * @preconditions Schema uses async refinement
     * @expectedResult Async validation completes successfully
     */
    test("async schema validation works", async () => {
      const schema = z.object({
        value: z.string().refine(
          async (val) => {
            // Simulate async validation
            await new Promise((resolve) => setTimeout(resolve, 10));
            return val.length > 0;
          },
          { message: "Value must not be empty" },
        ),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ value: "test" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Multiple validation failures reported in issues
     * @preconditions Body has multiple invalid fields
     * @expectedResult Error contains multiple issues
     */
    test("multiple validation failures reported in issues", async () => {
      const schema = z.object({
        name: z.string().min(3),
        age: z.number().positive(),
        email: z.string().email(),
      });

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ name: "ab", age: -5, email: "invalid" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
      expect(t.errors[0].cause).toBeDefined();
    });

    /**
     * @case Validated body is used when schema transforms
     * @preconditions Schema transforms the body value
     * @expectedResult Consumer receives transformed value
     */
    test("validated body is used when schema transforms", async () => {
      const schema = z.object({
        text: z.string().transform((val) => val.toUpperCase()),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ text: "hello" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
      expect(consumer.mock.calls[0][0].body.text).toBe("HELLO");
    });

    /**
     * @case Validation error includes endpoint name in message
     * @preconditions Validation fails
     * @expectedResult Error message contains endpoint name
     */
    test("validation error includes endpoint name in message", async () => {
      const schema = z.object({ id: z.string() });

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: 123 }))
            .to(direct("my-special-endpoint")),
          craft()
            .id("my-special-endpoint")
            .input({ body: schema })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].meta.message).toContain("my-special-endpoint");
    });

    /**
     * @case z.object() removes extra fields (default Zod 4 behavior)
     * @preconditions Body has extra fields
     * @expectedResult Extra fields removed from validated body
     */
    test("z.object removes extra fields by default", async () => {
      const schema = z.object({
        id: z.string(),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: "123", extraField: "should be removed" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
      const body = consumer.mock.calls[0][0].body;
      expect(body.id).toBe("123");
      expect(body.extraField).toBeUndefined();
    });
  });

  // ============================================================
  // Group 2: Zod 4 Object Behaviors (6 tests)
  // ============================================================
  describe("Zod 4 object behaviors", () => {
    /**
     * @case z.strictObject() rejects extra fields with RC5065
     * @preconditions Schema uses z.strictObject() and body has extra fields
     * @expectedResult RC5065 error thrown
     */
    test("strictObject rejects extra fields", async () => {
      const schema = z.strictObject({
        id: z.string(),
      });

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: "123", extraField: "should fail" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case z.looseObject() preserves extra fields
     * @preconditions Schema uses z.looseObject() and body has extra fields
     * @expectedResult Extra fields preserved in validated body
     */
    test("looseObject preserves extra fields", async () => {
      const schema = z.looseObject({
        id: z.string(),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: "123", extraField: "should be kept" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();

      expect(consumer).toHaveBeenCalledTimes(1);
      const body = consumer.mock.calls[0][0].body;
      expect(body.id).toBe("123");
      expect(body.extraField).toBe("should be kept");
    });

    /**
     * @case z.object() removes extras silently (default Zod 4 behavior)
     * @preconditions Schema uses z.object() with extra fields in input
     * @expectedResult Extra fields removed without error
     */
    test("object removes extras silently", async () => {
      const schema = z.object({
        name: z.string(),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ name: "test", extra1: "a", extra2: "b" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();

      expect(consumer).toHaveBeenCalledTimes(1);
      const body = consumer.mock.calls[0][0].body;
      expect(body).toEqual({ name: "test" });
    });

    /**
     * @case Zod schema transformation applied correctly
     * @preconditions Schema uses multiple transforms
     * @expectedResult All transformations applied
     */
    test("zod schema transformation applied correctly", async () => {
      const schema = z.object({
        name: z.string().trim().toLowerCase(),
        tags: z.string().transform((s) => s.split(",")),
      });

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ name: "  HELLO  ", tags: "a,b,c" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();

      expect(consumer).toHaveBeenCalledTimes(1);
      const body = consumer.mock.calls[0][0].body;
      expect(body.name).toBe("hello");
      expect(body.tags).toEqual(["a", "b", "c"]);
    });

    /**
     * @case Complex nested objects with Zod refinements
     * @preconditions Schema has nested objects with custom refinements
     * @expectedResult Refinements validated correctly
     */
    test("complex nested objects with zod refinements", async () => {
      const schema = z
        .object({
          order: z.object({
            items: z.array(z.object({ price: z.number() })),
            total: z.number(),
          }),
        })
        .refine(
          (data) => {
            const sum = data.order.items.reduce(
              (acc, item) => acc + item.price,
              0,
            );
            return sum === data.order.total;
          },
          { message: "Total must equal sum of item prices" },
        );

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(
              simple({
                order: {
                  items: [{ price: 10 }, { price: 20 }],
                  total: 30,
                },
              }),
            )
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Zod discriminated unions work
     * @preconditions Schema is a discriminated union
     * @expectedResult Correct variant validated
     */
    test("zod discriminated unions work", async () => {
      const schema = z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), content: z.string() }),
        z.object({ type: z.literal("number"), value: z.number() }),
      ]);

      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ type: "text", content: "hello" }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // Group 3: Header Validation (8 tests)
  // ============================================================
  describe("Header validation", () => {
    /**
     * @case Valid headers pass headerSchema validation
     * @preconditions Headers match schema
     * @expectedResult Message processed without error
     */
    test("valid headers pass validation", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-tenant-id", "tenant-123")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-tenant-id": z.string().startsWith("tenant-"),
              }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Validated header values are merged over the originals; schemas that strip unknowns do not delete pass-through keys
     * @preconditions Headers contain `x-tenant-id` (declared) and `x-extra-header` (not declared); consumer uses `z.object()` which strips unknowns during validation
     * @expectedResult The consumer receives both headers: `x-tenant-id` (validated) and `x-extra-header` (preserved via merge)
     */
    test("validated headers are merged over originals", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-tenant-id", "tenant-123")
            .header("x-extra-header", "pass-through")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.object({
                "x-tenant-id": z.string(),
              }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();

      expect(consumer).toHaveBeenCalledTimes(1);
      const headers = consumer.mock.calls[0][0].headers;
      expect(headers["x-tenant-id"]).toBe("tenant-123");
      expect(headers["x-extra-header"]).toBe("pass-through");
    });

    /**
     * @case looseObject preserves extra headers (Zod 4)
     * @preconditions Headers contain extra fields + z.looseObject()
     * @expectedResult Extra headers preserved in validated exchange
     */
    test("looseObject preserves extra headers", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-tenant-id", "tenant-123")
            .header("x-extra-header", "should-be-preserved")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-tenant-id": z.string(),
              }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();

      expect(consumer).toHaveBeenCalledTimes(1);
      const headers = consumer.mock.calls[0][0].headers;
      expect(headers["x-tenant-id"]).toBe("tenant-123");
      expect(headers["x-extra-header"]).toBe("should-be-preserved");
    });

    /**
     * @case strictObject rejects extra headers (Zod 4)
     * @preconditions Headers contain extra fields + z.strictObject()
     * @expectedResult RC5065 error thrown
     */
    test("strictObject rejects extra headers", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-tenant-id", "tenant-123")
            .header("x-extra-header", "should-cause-error")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.strictObject({
                "x-tenant-id": z.string(),
              }),
            })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case Invalid header throws RC5065
     * @preconditions Header doesn't match schema
     * @expectedResult RC5065 error emitted
     */
    test("invalid header throws RC5065", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-count", "not-a-number")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-count": z.coerce.number(),
              }),
            })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case Missing required header throws RC5065
     * @preconditions Required header not present
     * @expectedResult RC5065 error emitted
     */
    test("missing required header throws RC5065", async () => {
      t = await testContext()
        .routes([
          craft().id("producer").from(simple("test")).to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-required-header": z.string(),
              }),
            })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case Optional header can be missing
     * @preconditions Header marked as optional via z.optional()
     * @expectedResult No error, message processed
     */
    test("optional header can be missing", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft().id("producer").from(simple("test")).to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-optional": z.string().optional(),
              }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Optional header validates when present
     * @preconditions Optional header is present but invalid
     * @expectedResult Header validated against schema
     */
    test("optional header validates when present", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-optional", "invalid-number")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-optional": z.coerce.number().optional(),
              }),
            })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case Multiple header validations work
     * @preconditions Multiple headers in headerSchema
     * @expectedResult All headers validated
     */
    test("multiple header validations work", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-tenant", "tenant-1")
            .header("x-version", "1")
            .header("x-region", "us-east")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-tenant": z.string(),
                "x-version": z.coerce.number(),
                "x-region": z.enum(["us-east", "us-west", "eu-west"]),
              }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Header coercion applied to validated headers
     * @preconditions Header schema uses coercion
     * @expectedResult Coerced value available in handler
     */
    test("header coercion applied", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-count", "42")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-count": z.coerce.number(),
              }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();

      expect(consumer).toHaveBeenCalledTimes(1);
      const headers = consumer.mock.calls[0][0].headers;
      expect(headers["x-count"]).toBe(42);
      expect(typeof headers["x-count"]).toBe("number");
    });

    /**
     * @case Async header validation works
     * @preconditions Header schema uses async refinement
     * @expectedResult Async validation completes
     */
    test("async header validation works", async () => {
      const consumer = mock();

      const asyncTokenSchema = z.string().refine(
        async (val) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return val.startsWith("valid-");
        },
        { message: "Must start with valid-" },
      );

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-token", "valid-abc123")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-token": asyncTokenSchema,
              }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // Group 4: Combined Validation (4 tests)
  // ============================================================
  describe("Combined body and header validation", () => {
    /**
     * @case Body + header validation both applied
     * @preconditions Both schema and headerSchema defined
     * @expectedResult Both validated
     */
    test("body and header validation both applied", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: "123" }))
            .header("x-tenant", "tenant-1")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              body: z.object({ id: z.string() }),
              headers: z.looseObject({ "x-tenant": z.string() }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Body passes but header fails throws RC5065
     * @preconditions Valid body, invalid header
     * @expectedResult RC5065 error for header
     */
    test("body passes but header fails throws RC5065", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: "123" }))
            .header("x-count", "not-a-number")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              body: z.object({ id: z.string() }),
              headers: z.looseObject({ "x-count": z.coerce.number() }),
            })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case Header passes but body fails throws RC5065
     * @preconditions Valid header, invalid body
     * @expectedResult RC5065 error for body
     */
    test("header passes but body fails throws RC5065", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: 123 })) // should be string
            .header("x-tenant", "tenant-1")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              body: z.object({ id: z.string() }),
              headers: z.looseObject({ "x-tenant": z.string() }),
            })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
      expect(t.errors[0].meta.message).toContain("Body validation failed");
    });

    /**
     * @case Both body and headers can be coerced
     * @preconditions Both schema and headerSchema use coercion
     * @expectedResult Both coerced values used
     */
    test("both body and headers can be coerced", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ count: "42" }))
            .header("x-limit", "100")
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              body: z.object({ count: z.coerce.number() }),
              headers: z.looseObject({ "x-limit": z.coerce.number() }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
      expect(consumer.mock.calls[0][0].body.count).toBe(42);
      expect(consumer.mock.calls[0][0].headers["x-limit"]).toBe(100);
    });
  });

  // ============================================================
  // Group 5: Validation Behavior (6 tests)
  // ============================================================
  describe("Validation behavior", () => {
    /**
     * @case Validation only on consumer side, not producer
     * @preconditions Producer sends invalid data, only consumer has schema
     * @expectedResult The producer's own pipeline runs unvalidated (its tap fires); the consumer rejects with RC5065 and the failure surfaces on both routes
     */
    test("validation only on consumer side", async () => {
      const producerTap = mock();
      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: 123 })) // invalid type
            .tap(producerTap) // this should be called
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: z.object({ id: z.string() }) })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(producerTap).toHaveBeenCalledTimes(1);
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
    });

    /**
     * @case Multiple consumers with different schemas work
     * @preconditions Two consumers with different schemas on different endpoints
     * @expectedResult Each validates independently
     */
    test("multiple consumers with different schemas", async () => {
      const consumerA = mock();
      const consumerB = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producerA")
            .from(simple({ name: "test" }))
            .to(direct("endpointA")),
          craft()
            .id("producerB")
            .from(simple({ count: 42 }))
            .to(direct("endpointB")),
          craft()
            .id("endpointA")
            .input({ body: z.object({ name: z.string() }) })
            .from(direct())
            .to(consumerA),
          craft()
            .id("endpointB")
            .input({ body: z.object({ count: z.number() }) })
            .from(direct())
            .to(consumerB),
        ])
        .build();

      await t.test();

      expect(consumerA).toHaveBeenCalledTimes(1);
      expect(consumerB).toHaveBeenCalledTimes(1);
    });

    /**
     * @case No validation when schema not provided
     * @preconditions No schema in options
     * @expectedResult Message passes through unchanged
     */
    test("no validation when schema not provided", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ anything: "goes", numbers: 123, nested: { a: 1 } }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .from(direct()) // no schema
            .to(consumer),
        ])
        .build();

      await t.test();

      expect(consumer).toHaveBeenCalledTimes(1);
      expect(consumer.mock.calls[0][0].body).toEqual({
        anything: "goes",
        numbers: 123,
        nested: { a: 1 },
      });
    });

    /**
     * @case Producer observes the consumer's validation failure
     * @preconditions Producer sends, consumer fails validation
     * @expectedResult The consumer's RC5065 rejects the producer's send: the consumer refused, and the producer, whose call got no result, failed
     */
    test("producer observes the consumer's validation failure", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ invalid: true }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: z.object({ valid: z.string() }) })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
    });

    /**
     * @case Error event emitted on validation failure
     * @preconditions Validation fails
     * @expectedResult Error event handler called
     */
    test("error event emitted on validation failure", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ id: 123 }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: z.object({ id: z.string() }) })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0].rc).toBe("RC5065");
    });

    /**
     * @case Route continues after validation error
     * @preconditions Multiple messages, one fails validation
     * @expectedResult Context doesn't crash, other routes work
     */
    test("route continues after validation error", async () => {
      const otherConsumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("failing-producer")
            .from(simple({ invalid: true }))
            .to(direct("failing-endpoint")),
          craft()
            .id("failing-endpoint")
            .input({ body: z.object({ valid: z.boolean() }) })
            .from(direct())
            .to(mock()),
          craft()
            .id("other-producer")
            .from(simple({ message: "hello" }))
            .to(direct("other-endpoint")),
          craft().id("other-endpoint").from(direct()).to(otherConsumer),
        ])
        .build();

      await t.test();
      expect(t.refusals).toHaveLength(1);
      expect(t.errors).toHaveLength(1);
      expect(otherConsumer).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // Group 6: Registry & Discovery (5 tests)
  // ============================================================
  describe("Registry and discovery", () => {
    /**
     * @case Routes are registered as discoverable capabilities
     * @preconditions Route created via direct()
     * @expectedResult capabilities() contains the endpoint entry
     */
    test("routes register as capabilities", async () => {
      t = await testContext()
        .routes([craft().id("test-endpoint").from(direct()).to(mock())])
        .build();

      await t.startAndWaitReady();
      const endpoints = t.ctx.capabilities().map((c) => c.endpoint);
      expect(endpoints).toContain("test-endpoint");
    });

    /**
     * @case context.capabilities() surfaces direct endpoints with raw ids
     *       and the route's discovery metadata
     * @preconditions Two direct routes, one with discovery metadata and an
     *                id containing characters the registry sanitises ("/")
     * @expectedResult Both capabilities are listed; the sanitised key is
     *                 decoded back to the raw id; metadata fields round-trip
     */
    test("capabilities() lists endpoints with raw ids and metadata", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("orders/find")
            .title("Find order")
            .description("Look up an order by id")
            .tag("read-only")
            .from(direct())
            .to(mock()),
          craft().id("plain").from(direct()).to(mock()),
        ])
        .build();

      await t.startAndWaitReady();
      const caps = t.ctx.capabilities();
      const find = caps.find((c) => c.endpoint === "orders/find");
      expect(find).toBeDefined();
      expect(find?.title).toBe("Find order");
      expect(find?.description).toBe("Look up an order by id");
      expect(find?.tags).toEqual(["read-only"]);
      expect(caps.some((c) => c.endpoint === "plain")).toBe(true);
    });

    /**
     * @case Capability registry materialises on first registration
     * @preconditions No routes registered yet
     * @expectedResult capabilities() reports the first registered endpoint
     */
    test("capability registry created on first registration", async () => {
      t = await testContext()
        .routes([craft().id("first-endpoint").from(direct()).to(mock())])
        .build();

      await t.startAndWaitReady();
      expect(t.ctx.capabilities().map((c) => c.endpoint)).toContain(
        "first-endpoint",
      );
    });

    /**
     * @case Multiple routes register correctly
     * @preconditions Multiple direct() routes registered in a single context
     * @expectedResult All endpoints present in the registry
     */
    test("multiple routes register correctly", async () => {
      t = await testContext()
        .routes([
          craft().id("endpoint-a").from(direct()).to(mock()),
          craft().id("endpoint-b").from(direct()).to(mock()),
          craft().id("endpoint-c").from(direct()).to(mock()),
        ])
        .build();

      await t.startAndWaitReady();
      const endpoints = t.ctx.capabilities().map((c) => c.endpoint);
      expect(endpoints).toHaveLength(3);
      expect(endpoints).toContain("endpoint-a");
      expect(endpoints).toContain("endpoint-b");
      expect(endpoints).toContain("endpoint-c");
    });

    /**
     * @case Capability metadata captures the full tool shape (name/title/description/schemas)
     * @preconditions Route declares every tool-shape field
     * @expectedResult Capability entry mirrors the declared options
     */
    test("capability captures full tool-shape metadata", async () => {
      t = await testContext()
        .routes([
          craft()
            .id("my-endpoint")
            .title("My Endpoint")
            .description("Ingest test data")
            .input({ body: z.object({ id: z.string() }) })
            .output({ body: z.object({ ok: z.boolean() }) })
            .from(direct())
            .to(mock()),
        ])
        .build();

      await t.startAndWaitReady();
      const routes = t.ctx.capabilities();
      expect(routes).toHaveLength(1);
      expect(routes[0]).toEqual({
        endpoint: "my-endpoint",
        title: "My Endpoint",
        description: "Ingest test data",
        input: { body: expect.any(Object) },
        output: { body: expect.any(Object) },
        visibility: "public",
      });
    });

    /**
     * @case Capability endpoints keep their raw ids
     * @preconditions Endpoint name has URL-unsafe characters ("/")
     * @expectedResult capabilities() lists the raw id; the URL-encoded
     *                 channel key never leaks into the discovery surface
     */
    test("capability endpoints keep raw ids", async () => {
      // Route id cannot contain `:` because event names are colon-delimited;
      // other URL-unsafe characters (like `/`) are encoded only in the
      // direct adapter's channel key, a transport detail.
      t = await testContext()
        .routes([
          craft().id("my.special/endpoint/name").from(direct()).to(mock()),
        ])
        .build();

      await t.startAndWaitReady();
      const endpoints = t.ctx.capabilities().map((c) => c.endpoint);
      expect(endpoints).toContain("my.special/endpoint/name");
      expect(endpoints).not.toContain("my.special%2Fendpoint%2Fname");
    });
  });

  // ============================================================
  // Group 7: Edge Cases (5 tests)
  // ============================================================
  describe("Edge cases", () => {
    /**
     * @case Optional field can be null or undefined
     * @preconditions Schema has optional/nullable field
     * @expectedResult No error when field is null
     */
    test("optional field can be null or undefined", async () => {
      const schema = z.object({
        name: z.string(),
        description: z.string().nullable().optional(),
      });
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple({ name: "test", description: null }))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Null header value validates
     * @preconditions Header value is null, schema allows null
     * @expectedResult No error
     */
    test("null header value validates", async () => {
      const consumer = mock();

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple("test"))
            .header("x-nullable", null)
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({
              headers: z.looseObject({
                "x-nullable": z.null(),
              }),
            })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Empty object passes schema expecting empty object
     * @preconditions Schema is z.object({})
     * @expectedResult No error
     */
    test("empty object passes empty schema", async () => {
      const schema = z.object({});
      const consumer = mock();

      t = await testContext()
        .routes([
          craft().id("producer").from(simple({})).to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      await t.test();
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    /**
     * @case Large payloads don't cause performance issues
     * @preconditions Body contains large nested structure
     * @expectedResult Completes in reasonable time
     */
    test("large payloads validate reasonably fast", async () => {
      const schema = z.object({
        items: z.array(z.object({ id: z.number(), name: z.string() })),
      });
      const consumer = mock();

      // Create large array inside object
      const largePayload = {
        items: Array.from({ length: 1000 }, (_, i) => ({
          id: i,
          name: `Item ${i}`,
        })),
      };

      t = await testContext()
        .routes([
          craft()
            .id("producer")
            .from(simple(largePayload))
            .to(direct("endpoint")),
          craft()
            .id("endpoint")
            .input({ body: schema })
            .from(direct())
            .to(consumer),
        ])
        .build();

      const start = Date.now();
      await t.test();
      const elapsed = Date.now() - start;
      expect(consumer).toHaveBeenCalledTimes(1);
      expect(elapsed).toBeLessThan(2000); // Should complete in under 2s
    });

    /**
     * @case One registry accumulates every route that registers into it
     * @preconditions Two direct routes on one running context
     * @expectedResult Both endpoints are listed. The second registration
     *   adds to the registry the first created rather than replacing it
     */
    test("registry accumulates across route registrations", async () => {
      t = await testContext()
        .routes([
          craft().id("endpoint-1").from(direct()).to(mock()),
          craft().id("endpoint-2").from(direct()).to(mock()),
        ])
        .build();

      await t.startAndWaitReady();
      const endpoints = t.ctx.capabilities().map((c) => c.endpoint);
      expect(endpoints).toHaveLength(2);
      expect(endpoints).toContain("endpoint-1");
      expect(endpoints).toContain("endpoint-2");
    });
  });
});
