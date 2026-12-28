// Minimal type declarations for bun:test to satisfy tsc.
// Only the subset used by our test files is declared.

declare module "bun:test" {
  export function describe(name: string, fn: () => void): void;
  type TestFn = (name: string, fn: () => void | Promise<void>, timeout?: number) => void;
  export const test: TestFn & {
    /** One test per row. A row that is a list is spread over the arguments. */
    each<Row extends readonly unknown[] | [unknown]>(
      rows: readonly Row[],
    ): (name: string, fn: (...row: [...Row]) => void | Promise<void>, timeout?: number) => void;
    each<Row>(
      rows: readonly Row[],
    ): (name: string, fn: (row: Row) => void | Promise<void>, timeout?: number) => void;
  };
  export namespace expect {
    function arrayContaining(items: readonly unknown[]): unknown;
    function objectContaining(part: object): unknown;
    function stringMatching(pattern: string | RegExp): unknown;
  }
  export function expect(value: unknown): {
    toEqual(expected: unknown): void;
    toBe(expected: unknown): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toMatchObject(expected: unknown): void;
    toThrow(expected?: string | RegExp | (new (...args: never[]) => unknown)): void;
    toContain(expected: unknown): void;
    toMatch(expected: RegExp | string): void;
    toContainEqual(expected: unknown): void;
    toBeDefined(): void;
    rejects: {
      toBeInstanceOf(expected: unknown): Promise<void>;
      toThrow(expected?: string | RegExp | (new (...args: never[]) => unknown)): Promise<void>;
    };
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toHaveLength(expected: number): void;
    toBeInstanceOf(expected: unknown): void;
    not: {
      toEqual(expected: unknown): void;
      toBe(expected: unknown): void;
      toContain(expected: unknown): void;
      toMatch(expected: RegExp | string): void;
      toBeNull(): void;
      toBeUndefined(): void;
      toThrow(expected?: string | RegExp | (new (...args: never[]) => unknown)): void;
    };
  };
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;
  export function setSystemTime(now?: Date | number): void;
  interface Spy<F> {
    mockImplementation(fn: F): Spy<F>;
    mockRestore(): void;
  }
  export function spyOn<T extends object, K extends keyof T>(target: T, method: K): Spy<T[K]>;
  export function mock<T extends (...args: never[]) => unknown>(fn?: T): T;
  export namespace mock {
    function module(moduleName: string, factory: () => Record<string, unknown>): void;
  }
}
