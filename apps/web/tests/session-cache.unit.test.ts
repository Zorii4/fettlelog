import { QueryClient } from "@tanstack/vue-query";
import { describe, expect, it } from "vitest";
import { clearProtectedCache } from "../app/utils/clearProtectedCache";

describe("session cache cleanup", () => {
  it("removes protected queries and mutations while retaining the empty session observer", () => {
    const client = new QueryClient();
    client.setQueryData(["session"], null);
    client.setQueryData(["session", "private"], { secret: "fixture" });
    client.setQueryData(["products"], [{ name: "fixture" }]);
    client.getMutationCache().build(client, { mutationFn: async () => null });
    clearProtectedCache(client);
    expect(client.getQueryData(["session"])).toBeNull();
    expect(client.getQueryData(["session", "private"])).toBeUndefined();
    expect(client.getQueryData(["products"])).toBeUndefined();
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });
});
