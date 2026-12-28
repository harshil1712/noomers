import { betterAuth } from "better-auth";
import { captcha } from "better-auth/plugins/captcha";
import { oAuthProxy } from "better-auth/plugins/oauth-proxy";
import { APIError } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as authSchema from "../src/auth-schema";
import { PRODUCT } from "../src/config";
import { sendAuthEmail, verifyEmailTemplate, resetPasswordTemplate } from "./email";
import { assertTurnstileConfig } from "./turnstile-guard";
import { signupOpen } from "./signup";
import { revokeAllUserOAuthGrants } from "./oauth";
import { isSuspended, sessionFields, userFields } from "./auth-fields";

export function createAuth(env: Env) {
  assertTurnstileConfig(env.TURNSTILE_SECRET_KEY, env.BETTER_AUTH_URL);
  const db = drizzle(env.DB, { schema: authSchema });

  // Register Google only when real credentials exist — an empty provider
  // breaks sign-in otherwise.
  const googleEnabled = Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
  // Per-deployment switch: close NEW sign-ups, keep sign-in working.
  const signupDisabled = env.SIGNUP_DISABLED === "true";
  const socialProviders = googleEnabled
    ? {
        google: {
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
          disableSignUp: signupDisabled,
        },
      }
    : {};

  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    database: drizzleAdapter(db, { provider: "sqlite" }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      disableSignUp: signupDisabled,
      sendResetPassword: async ({ user, url }) => {
        const t = resetPasswordTemplate(url);
        await sendAuthEmail(env, { to: user.email, ...t });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        const t = verifyEmailTemplate(url);
        await sendAuthEmail(env, { to: user.email, ...t });
      },
    },
    socialProviders,
    // Self-service account deletion (Settings → Delete account). Better Auth
    // requires the password for credential users, or a fresh session.
    user: {
      additionalFields: userFields,
      deleteUser: {
        enabled: true,
        afterDelete: async (deletedUser) => {
          if (!env.OAUTH_KV) return;
          try {
            await revokeAllUserOAuthGrants(env, deletedUser.id);
          } catch {
            console.error(JSON.stringify({ level: "error", event: "oauth_grant_cleanup_failed" }));
          }
        },
      },
    },
    session: { additionalFields: sessionFields },
    databaseHooks: {
      user: {
        create: {
          before: async () => {
            // `false` aborts creation — better-auth answers FAILED_TO_CREATE_USER.
            if (!(await signupOpen(env))) return false;
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const user = await db
              .select({ banned: authSchema.user.banned, banExpires: authSchema.user.banExpires })
              .from(authSchema.user)
              .where(eq(authSchema.user.id, session.userId))
              .get();
            if (!user || isSuspended(user)) {
              throw APIError.from("FORBIDDEN", {
                code: "BANNED_USER",
                message: "This account has been suspended.",
              });
            }
          },
        },
      },
    },
    plugins: [
      captcha({
        provider: "cloudflare-turnstile",
        secretKey: env.TURNSTILE_SECRET_KEY ?? "",
        endpoints: [
          "/sign-up/email",
          "/sign-in/email",
          "/forget-password",
          "/request-password-reset",
        ],
      }),
      // Google sign-in on preview deployments: proxies OAuth through
      // production's registered redirect URI. No-op on the production URL.
      oAuthProxy({
        productionURL: `https://${PRODUCT.appDomain}`,
        currentURL: env.OAUTH_PROXY_URL || env.BETTER_AUTH_URL,
        secret: env.OAUTH_PROXY_SECRET || undefined,
      }),
    ],
  });
}
