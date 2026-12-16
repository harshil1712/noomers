/** Sign-up gate: "true" always closed, "false" always open, unset closes
 * once any verified user, site, or API key exists. Pending registrations do
 * not close the gate and may finish verifying after it closes. */
export async function signupOpen(env: Env): Promise<boolean> {
  if (env.SIGNUP_DISABLED === "true") return false;
  if (env.SIGNUP_DISABLED === "false") return true;
  const row = await env.DB.prepare(
    `SELECT 1 AS x
     WHERE NOT EXISTS (SELECT 1 FROM user WHERE email_verified = 1)
       AND NOT EXISTS (SELECT 1 FROM sites)
       AND NOT EXISTS (SELECT 1 FROM api_keys)`,
  ).first();
  return row !== null;
}
