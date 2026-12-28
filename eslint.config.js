// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import core from "./tools/eslint/core.js";
import sdk from "./tools/eslint/sdk.js";

export default tseslint.config(
  { ignores: ["dist/", "node_modules/", "bin/"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: { projectService: { allowDefaultProject: ["eslint.config.js", ".dependency-cruiser.cjs"] }, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      // Generic signatures like ctx.wait.event<P>() exist to type the caller's result.
      "@typescript-eslint/no-unnecessary-type-parameters": "off",
      // Records deliberately use `null` vs `undefined` loosely in comparisons such as `x == null`.
      "@typescript-eslint/no-unnecessary-condition": ["error", { allowConstantLoopConditions: true }],
      "no-restricted-syntax": [
        "error",
        { selector: "TSEnumDeclaration", message: "Use a union of string literals; enums are not erasable syntax." },
        { selector: "CallExpression[callee.name='eval']", message: "No eval: code enters only through modules on disk." },
        { selector: "NewExpression[callee.name='Function']", message: "No new Function: code enters only through modules on disk." },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    plugins: { core },
    rules: { "core/single-session-launch": "error" },
  },
  {
    files: ["src/**/*.ts", "examples/**/*.ts"],
    plugins: { sdk },
    rules: { "sdk/prefer-handles": "error" },
  },
  {
    files: ["src/core/**/*.ts"],
    rules: { "core/small-core-module": "error" },
  },
  {
    files: ["ui/**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ["test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      // Pinning tests exercise the deprecated forms on purpose.
      "@typescript-eslint/no-deprecated": "off",
    },
  },
  { files: ["**/*.js", "**/*.cjs"], ...tseslint.configs.disableTypeChecked },
);
