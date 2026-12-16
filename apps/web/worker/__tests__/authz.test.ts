import { describe, expect, test } from "vite-plus/test";
import { authorizeDashboard, type SessionUser } from "../authz";

describe("authorizeDashboard", () => {
  test("rejects null user with 401 Unauthorized", () => {
    expect(authorizeDashboard(null)).toEqual({
      ok: false,
      status: 401,
      message: "Unauthorized",
    });
  });

  test("rejects unverified and suspended users with 403 Forbidden", () => {
    const cases: SessionUser[] = [
      { id: "u1", emailVerified: false },
      { id: "u2", emailVerified: true, banned: true },
      { id: "u3", emailVerified: true, banned: true, banExpires: new Date(Date.now() + 60_000) },
    ];
    for (const user of cases) {
      expect(authorizeDashboard(user)).toEqual({
        ok: false,
        status: 403,
        message: "Forbidden",
      });
    }
  });

  test("allows verified users without a role", () => {
    const user: SessionUser = { id: "u-verified", emailVerified: true };
    expect(authorizeDashboard(user)).toEqual({ ok: true, user });
  });

  test("allows a verified user whose ban has expired", () => {
    const user: SessionUser = {
      id: "u-expired-ban",
      emailVerified: true,
      banned: true,
      banExpires: new Date(Date.now() - 1),
    };
    expect(authorizeDashboard(user)).toEqual({ ok: true, user });
  });
});
