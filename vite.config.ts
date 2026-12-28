import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    ignorePatterns: [
      "tooling/**",
      ".devin/**",
      ".agents/**",
      ".claude/**",
      "**/routeTree.gen.ts",
      "apps/web/tests/__port__/**",
      "packages/tracker/**",
    ],
  },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [
      ...cloudflare.ignorePatterns,
      "tooling/**",
      ".devin/**",
      ".agents/**",
      ".claude/**",
      "**/routeTree.gen.ts",
      "apps/web/tests/__port__/**",
      "packages/tracker/**",
      // noomers analytics core — vendored code migrated unchanged;
      // exempt from anti-slop (raw SQL repositories are a documented
      // exception to the Drizzle rule too).
      "apps/web/worker/analytics/**",
      "apps/web/worker/sites/**",
      "apps/web/worker/goals/**",
      "apps/web/worker/custom-properties/**",
      "apps/web/worker/lib/**",
      "apps/web/worker/__testutils__/**",
      "apps/web/worker/site-events.ts",
      "apps/web/worker/realtime.ts",
      "apps/web/worker/readiness.ts",
      "apps/web/migrations/**",
      // Route-level and integration tests (cloudflare:test env).
      "apps/web/tests/**",
    ],
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "anti-slop", specifier: "./tooling/anti-slop/index.ts" },
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "anti-slop/no-array-filter-map": "error",
      "anti-slop/no-reduce-accumulator-copy": "error",
      "anti-slop/no-chained-type-assertions": "error",
      "anti-slop/no-conditional-empty-object-spread": "error",
      "anti-slop/no-known-value-widening": "error",
      "anti-slop/no-module-mocking": "error",
      "anti-slop/no-object-parameters": "error",
      "anti-slop/no-reflect-apply": "error",
      "anti-slop/no-reflect-get": "error",
      "anti-slop/no-runtime-typeof": "error",
      "anti-slop/no-shape-in-symbol-names": "error",
      "anti-slop/no-unknown-parameters": "error",
      "anti-slop/no-unknown-returns": "error",
      "anti-slop/no-unknown-type-aliases": "error",
      "anti-slop/no-unsafe-dictionary-type": "error",
      "anti-slop/no-widen-then-assert": "error",

      // Cloudflare preset rules that existing code doesn't meet yet. To adopt
      // one, delete its line and fix what `vp lint` reports.
      // Style:
      curly: "off",
      "import/consistent-type-specifier-style": "off",
      "import/no-namespace": "off",
      "react/no-unescaped-entities": "off",
      "typescript/array-type": "off",
      "typescript/consistent-type-imports": "off",
      "unicorn/catch-error-name": "off",
      "unicorn/consistent-function-scoping": "off",
      "unicorn/numeric-separators-style": "off",
      "unicorn/prefer-at": "off",
      "unicorn/prefer-dom-node-append": "off",
      "unicorn/prefer-string-raw": "off",
      "unicorn/prefer-string-replace-all": "off",
      // Correctness, each needs a review of the code it flags:
      "@nkzw/no-instanceof": "off",
      eqeqeq: "off",
      "react/exhaustive-deps": "off",
      "react/set-state-in-effect": "off",
      "typescript/no-non-null-assertion": "off",
      "typescript/no-unnecessary-type-assertion": "off",
      "typescript/no-unsafe-argument": "off",
      "typescript/no-unsafe-assignment": "off",
      "typescript/no-unsafe-call": "off",
      "typescript/no-unsafe-member-access": "off",
      "typescript/no-unsafe-type-assertion": "off",
      // By design: the Worker logs through console.
      "no-console": "off",
    },
    overrides: [
      // By design: TanStack Router redirects by throwing.
      { files: ["**/*.{ts,tsx}"], rules: { "typescript/only-throw-error": "off" } },
      { files: ["**/*.astro"], globals: { Astro: "readonly" } },
    ],
    options: { typeAware: true, typeCheck: true },
  },
});
