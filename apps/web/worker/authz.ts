import { isSuspended, type Suspension } from "./auth-fields";

export type SessionUser = { id: string; emailVerified: boolean } & Suspension;

export type AuthzResult =
  | { ok: true; user: SessionUser }
  | { ok: false; status: 401 | 403; message: "Unauthorized" | "Forbidden" };

export async function getSessionUser(request: Request, env: Env): Promise<SessionUser | null> {
  const { createAuth } = await import("./auth");
  const session = await createAuth(env).api.getSession({ headers: request.headers });
  if (session?.session.impersonatedBy) return null;
  return session?.user ?? null;
}

export function authorizeDashboard(user: SessionUser | null): AuthzResult {
  if (!user) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }
  if (user.emailVerified !== true || isSuspended(user)) {
    return { ok: false, status: 403, message: "Forbidden" };
  }
  return { ok: true, user };
}
