import type { Effect } from "effect";
import { describe, expectTypeOf, it } from "vitest";
import type * as D1 from "../../src";
import type * as Pg from "../../src/pg";

// The Postgres implementation replaces the D1 one under code that must not change: every method takes and returns the same types and fails with the same errors. Only `R` differs (each side has its own `DbClient`), so it is left out of the comparison.

type Signatures<S> = {
  [Domain in keyof S]: {
    [Method in keyof S[Domain]]: S[Domain][Method] extends (
      ...args: infer P
    ) => Effect.Effect<infer A, infer E, infer _R>
      ? { args: P; success: A; failure: E }
      : never;
  };
};

describe("public surface is the D1 one", () => {
  it("Database, GlobalDatabase and DatabaseForOracle: same domains, methods, parameters, results and errors", () => {
    expectTypeOf<Signatures<Pg.Database["Service"]>>().toEqualTypeOf<
      Signatures<D1.Database["Service"]>
    >();
    expectTypeOf<Signatures<Pg.GlobalDatabase["Service"]>>().toEqualTypeOf<
      Signatures<D1.GlobalDatabase["Service"]>
    >();
    expectTypeOf<Signatures<Pg.DatabaseForOracle["Service"]>>().toEqualTypeOf<
      Signatures<D1.DatabaseForOracle["Service"]>
    >();
  });

  it("row and input types", () => {
    expectTypeOf<Pg.Account>().toEqualTypeOf<D1.Account>();
    expectTypeOf<Pg.AccountSafe>().toEqualTypeOf<D1.AccountSafe>();
    expectTypeOf<Pg.Snapshot>().toEqualTypeOf<D1.Snapshot>();
    expectTypeOf<Pg.SnapshotBalance>().toEqualTypeOf<D1.SnapshotBalance>();
    expectTypeOf<Pg.TabPin>().toEqualTypeOf<D1.TabPin>();
    expectTypeOf<Pg.Tag>().toEqualTypeOf<D1.Tag>();
    expectTypeOf<Pg.UserSettings>().toEqualTypeOf<D1.UserSettings>();
    expectTypeOf<Pg.ManualActivity>().toEqualTypeOf<D1.ManualActivity>();
    expectTypeOf<Pg.SnapshotRawRows>().toEqualTypeOf<D1.SnapshotRawRows>();
    expectTypeOf<Pg.SyncRoundRecord>().toEqualTypeOf<D1.SyncRoundRecord>();
    expectTypeOf<Pg.WriteSnapshotInput>().toEqualTypeOf<D1.WriteSnapshotInput>();
  });

  it("errors and the current user are the same classes, not look-alikes", () => {
    expectTypeOf<Pg.NotFound>().toEqualTypeOf<D1.NotFound>();
    expectTypeOf<Pg.InvalidInput>().toEqualTypeOf<D1.InvalidInput>();
    expectTypeOf<Pg.CurrentUser>().toEqualTypeOf<D1.CurrentUser>();
  });
});
