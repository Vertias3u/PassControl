import { describe, expect, it } from "vitest";
import { databaseEnvironment } from "../../scripts/run-db-tests.mjs";

describe("database CI lane target selection", () => {
  it("maps every legacy container and scratch DB selector to the discovered migrated stack", () => {
    const env = databaseEnvironment(["supabase_db_project-ci-723"], {});
    expect(env.TEST_DB_CONTAINER).toBe("supabase_db_project-ci-723");
    expect(env.TEST_REST_CONTAINER).toBe("supabase_rest_project-ci-723");
    expect([env.SCRATCH_DB, env.SCRATCH_SPINE_DB, env.SCRATCH_WORKSPACES_DB]).toEqual(["postgres", "postgres", "postgres"]);
    expect(env.PASSCONTROL_TEST_LANE).toBe("database");
    expect(env.PASSCONTROL_RELEASE_GATE).toBe("1");
  });
  it("fails clearly when the local migrated database is missing or ambiguous", () => {
    expect(() => databaseEnvironment([], {})).toThrow(/No.*database container/);
    expect(() => databaseEnvironment(["supabase_db_a", "supabase_db_b"], {})).toThrow(/Multiple/);
  });
  it("honors an explicit target for developers with more than one stack", () => {
    expect(databaseEnvironment(["supabase_db_a", "supabase_db_b"], { TEST_DB_CONTAINER: "supabase_db_b" }).TEST_DB_CONTAINER).toBe("supabase_db_b");
  });
});
