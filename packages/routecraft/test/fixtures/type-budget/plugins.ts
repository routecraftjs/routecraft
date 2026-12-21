import { definePlugin, step, wrapper, type Body } from "../../../src/index.ts";

interface Order {
  readonly id: string;
  readonly total: number;
}

/** Ten plugins with two steps each: the shape a mid-sized project installs. */
function stepsFor<const N extends string>(name: N) {
  return definePlugin({
    id: `budget.${name}`,
    steps: {
      [`${name}Keep`]: (key: (body: Body) => string) =>
        step<Body, Body>((exchange) => {
          key(exchange.body);
          return exchange.body;
        }),
      [`${name}Order`]: (rate: number) =>
        step<Order, Order & { readonly rate: number }>((exchange) => ({
          ...exchange.body,
          rate,
        })),
    } as {
      [K in `${N}Keep`]: (
        key: (body: Body) => string,
      ) => ReturnType<typeof step<Body, Body>>;
    } & {
      [K in `${N}Order`]: (
        rate: number,
      ) => ReturnType<typeof step<Order, Order & { readonly rate: number }>>;
    },
    facet: () => ({ name }),
  });
}

/**
 * One of those plugins with every kind of method that applies to other
 * steps as well: a dual-mode wrapper and route option, and a step option.
 */
function scopedFor<const N extends string>(name: N) {
  return definePlugin({
    ...stepsFor(name),
    wrappers: {
      [`${name}Guard`]: (key: (body: Body) => string) =>
        wrapper(
          async (next, exchange) => {
            key(exchange.body as never);
            return next();
          },
          { kind: `budget.${name}.guard`, options: {} },
        ),
    } as {
      [K in `${N}Guard`]: (
        key: (body: Body) => string,
      ) => ReturnType<typeof wrapper>;
    },
    routeOptions: {
      [`${name}Guard`]: (limit: number) => limit,
    } as { [K in `${N}Guard`]: (limit: number) => number },
    stepOptions: {
      [`${name}Mark`]: (label: string) => label,
    } as { [K in `${N}Mark`]: (label: string) => string },
  });
}

export const plugins = [
  scopedFor("alpha"),
  scopedFor("bravo"),
  stepsFor("charlie"),
  stepsFor("delta"),
  stepsFor("echo"),
  stepsFor("foxtrot"),
  stepsFor("golf"),
  stepsFor("hotel"),
  stepsFor("india"),
  stepsFor("juliet"),
] as const;

export type { Order };
