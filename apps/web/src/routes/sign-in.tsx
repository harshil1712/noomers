import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { Banner, Button, Input, Text } from "@cloudflare/kumo";
import { CheckCircle } from "@phosphor-icons/react";
import { authClient } from "../lib/auth-client";
import { usePublicConfig } from "../lib/public-config";
import { authErrorFields } from "../lib/auth-errors";
import { safeConnectNext } from "../lib/safe-next";
import { useCaptchaForm } from "../lib/use-captcha-form";
import AuthCard from "../components/auth-card";
import { AuthLink } from "../components/auth-link";
import { FormError } from "../components/form-error";
import { GoogleSignInButton } from "../components/google-sign-in";
import { PasswordInput } from "../components/password-input";

type Notice = "password-reset" | "account-deleted";

const NOTICES: Record<Notice, string> = {
  "password-reset": "Password updated. Sign in with your new password.",
  "account-deleted": "Your account has been deleted.",
};

interface SignInSearch {
  notice?: Notice;
  next?: string;
}

export const Route = createFileRoute("/sign-in")({
  validateSearch: (search: { notice?: string; next?: string }): SignInSearch => ({
    notice:
      search.notice === "password-reset" || search.notice === "account-deleted"
        ? search.notice
        : undefined,
    next: safeConnectNext(search.next),
  }),
  component: SignIn,
  beforeLoad: async ({ search }) => {
    const { data: session } = await authClient.getSession();
    if (session?.user) {
      if (search.next) throw redirect({ href: search.next });
      throw redirect({ to: "/dashboard" });
    }
  },
});

function SignIn() {
  const navigate = useNavigate();
  const { notice, next } = Route.useSearch();
  const { signupEnabled } = usePublicConfig();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const form = useCaptchaForm(
    (headers) => authClient.signIn.email({ email, password }, { headers }),
    {
      onSuccess: () => (next ? navigate({ href: next }) : navigate({ to: "/dashboard" })),
    },
  );
  const invalid = authErrorFields(form.error);
  const unverified = form.error?.code === "EMAIL_NOT_VERIFIED";

  return (
    <AuthCard
      title="Sign in"
      footer={
        <Text variant="secondary" size="sm">
          {signupEnabled && (
            <>
              New here? <AuthLink to="/sign-up">Create an account</AuthLink>
            </>
          )}
        </Text>
      }
    >
      {notice && (
        <Banner
          role="status"
          size="sm"
          variant="secondary"
          icon={<CheckCircle weight="fill" size={16} aria-hidden />}
          description={NOTICES[notice as Notice]}
        />
      )}
      <form onSubmit={form.onSubmit} className="flex w-full flex-col gap-4">
        <Input
          label="Email"
          type="email"
          variant={invalid.has("email") ? "error" : undefined}
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="email"
          aria-invalid={invalid.has("email") || undefined}
        />
        <div className="flex flex-col gap-1.5">
          <PasswordInput
            label="Password"
            invalid={invalid.has("password")}
            value={password}
            onValueChange={setPassword}
            autoComplete="current-password"
          />
          <Text variant="secondary" size="sm">
            <AuthLink to="/forgot-password">Forgot password?</AuthLink>
          </Text>
        </div>
        {form.captcha}
        <FormError
          message={form.message}
          attempt={form.attempt}
          action={
            unverified ? (
              <Banner.Action
                variant="secondary"
                onClick={() =>
                  void navigate({ to: "/check-email", search: { email, reason: "unverified" } })
                }
              >
                Verify email
              </Banner.Action>
            ) : undefined
          }
        />
        <Button
          variant="primary"
          type="submit"
          className="w-full justify-center"
          loading={form.loading}
        >
          Sign in
        </Button>
      </form>
      <GoogleSignInButton callbackURL={next ?? "/dashboard"} />
    </AuthCard>
  );
}
