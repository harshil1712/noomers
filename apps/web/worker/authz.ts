import { createAuth } from "./auth";

export type SessionUser = {
  id: string;
  role?: string | null;
};

export type AuthzResult =
  | { ok: true; user: SessionUser }
  | { ok: false; status: 401 | 403; message: "Unauthorized" | "Forbidden" };

export async function getSessionUser(request: Request, env: Env): Promise<SessionUser | null> {
  const session = await createAuth(env).api.getSession({ headers: request.headers });
  return session?.user ?? null;
}

export function authorizeDashboard(user: SessionUser | null): AuthzResult {
  if (!user) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }
  if (user.role !== "admin") {
    return { ok: false, status: 403, message: "Forbidden" };
  }
  return { ok: true, user };
}

export function authorizeSite(user: SessionUser | null, _siteKey: string): AuthzResult {
  return authorizeDashboard(user);
}
