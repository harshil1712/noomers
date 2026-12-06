import { SitesRepository } from "./sites/repository";

function logCheckFailure(check: string, message: string) {
  console.error(JSON.stringify({ level: "error", check, message }));
}

export async function handleReadiness(_request: Request, env: Env): Promise<Response> {
  const checks: Record<string, { ok: boolean }> = {};

  try {
    await new SitesRepository(env.DB).list();
    checks.d1 = { ok: true };
  } catch (e) {
    checks.d1 = { ok: false };
    logCheckFailure("d1", String(e));
  }

  if (env.R2_SQL_TOKEN && env.R2_SQL_BUCKET) {
    try {
      const account = env.CF_ACCOUNT_ID;
      const res = await fetch(
        `https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${env.R2_SQL_BUCKET}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.R2_SQL_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            warehouse: `${account}_${env.R2_SQL_BUCKET}`,
            query: "SHOW TABLES IN noomers",
          }),
        },
      );
      checks.basin = { ok: res.ok };
      if (!res.ok) logCheckFailure("basin", `status ${res.status}`);
    } catch (e) {
      checks.basin = { ok: false };
      logCheckFailure("basin", String(e));
    }
  }

  const ok = Object.values(checks).every((c) => c.ok);
  return Response.json(
    { status: ok ? "ready" : "degraded", checks },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
