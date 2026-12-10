import { describe, expect, test } from "vite-plus/test";
import { authorizeDashboard, authorizeSite, type SessionUser } from "../authz";

describe("authorizeDashboard", () => {
  test("rejects null user with 401 Unauthorized", () => {
    expect(authorizeDashboard(null)).toEqual({
      ok: false,
      status: 401,
      message: "Unauthorized",
    });
  });

  test("rejects non-admin user with 403 Forbidden", () => {
    const cases: SessionUser[] = [
      { id: "u1", role: "user" },
      { id: "u2", role: null },
      { id: "u3" },
    ];
    for (const user of cases) {
      expect(authorizeDashboard(user)).toEqual({
        ok: false,
        status: 403,
        message: "Forbidden",
      });
    }
  });

  test("allows admin user", () => {
    const admin: SessionUser = { id: "u-admin", role: "admin" };
    expect(authorizeDashboard(admin)).toEqual({ ok: true, user: admin });
  });
});

describe("authorizeSite", () => {
  test("rejects null user with 401 Unauthorized", () => {
    expect(authorizeSite(null, "site-key-1")).toEqual({
      ok: false,
      status: 401,
      message: "Unauthorized",
    });
  });

  test("rejects non-admin user with 403 Forbidden", () => {
    expect(authorizeSite({ id: "u1", role: "user" }, "site-key-1")).toEqual({
      ok: false,
      status: 403,
      message: "Forbidden",
    });
  });

  test("allows admin user", () => {
    const admin: SessionUser = { id: "u-admin", role: "admin" };
    expect(authorizeSite(admin, "site-key-1")).toEqual({ ok: true, user: admin });
  });
});
