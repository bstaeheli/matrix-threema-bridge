import js from "@eslint/js";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";

export default tseslint.config(
  {
    // Generated output, third-party sources, the package store, and generated JS are never linted.
    // ".pnpm-store/" matters in CI, where pnpm's store lands inside the workspace and its package
    // extraction temp dirs (e.g. better-sqlite3 test files) would otherwise be linted by `eslint .`.
    ignores: [
      "dist/",
      "**/dist/",
      "node_modules/",
      "**/node_modules/",
      ".pnpm-store/",
      "**/.pnpm-store/",
      "vendor/",
      "apps/bridge/dist/",
      // Headless runtime *source text* (vendor "~/common/*" imports, bundled by esbuild — not
      // part of the bridge TS program, so typed linting cannot resolve it). See its file header.
      "apps/bridge/src/threema/runtime/"
    ]
  },
  js.configs.recommended,
  {
    // Typed linting for the bridge's first-party TypeScript (src + test).
    files: ["apps/bridge/src/**/*.ts", "apps/bridge/test/**/*.ts"],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        // Use a dedicated tsconfig that includes both src/** and test/** so typed linting
        // covers tests (the build tsconfig only includes src/**). projectService picks the
        // nearest tsconfig per file, which would exclude test/**, so we point at the eslint
        // tsconfig explicitly via `project`.
        project: ["apps/bridge/tsconfig.eslint.json"],
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      // `require-await` is deliberately OFF. Its autofix strips `async` from Promise-returning
      // interface methods that have no `await` but DO `throw` (e.g. store `createPortal`/
      // `createUserLogin`, the SQLite executor). Without `async`, the throw surfaces
      // synchronously instead of as a rejected promise, silently breaking the `Promise<…>`
      // contract for `.catch()`/`Promise.all` callers — so we keep the uniform `async` style.
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "error",
      // The bridge wires up several deferred closures (intent provider, reconnect callback) that
      // read a `let` binding before it is assigned exactly once. That is a legitimate forward
      // reference that cannot be expressed with `const`, so only flag truly-reassignable lets.
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }]
    }
  },
  {
    // Test files exercise upstream/mocked surfaces and intentionally use `any` for fakes and
    // protocol doubles. Keep the high-value typed rules (floating/misused promises) but relax
    // the no-unsafe / no-explicit-any family that only makes sense for production types.
    files: ["apps/bridge/test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unnecessary-type-assertion": "off"
    }
  },
  {
    // Config and helper JS/MJS scripts are not part of a TypeScript project; lint them
    // with plain (non-type-aware) rules only.
    files: ["**/*.js", "**/*.mjs", "**/*.cjs"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly"
      }
    }
  },
  eslintConfigPrettier
);
