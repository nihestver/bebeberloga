// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: GPL-3.0-or-later WITH LicenseRef-Bebeberloga-AppStore-exception

import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import storybook from "eslint-plugin-storybook";
import globals from "globals";
import tseslint from "typescript-eslint";

/**
 * Граница src/ui: дизайн-система не знает об экранах и функциях, которые на ней построены. Наружу
 * разрешено только `allowed` (каталоги от src/), сторонние пакеты и @design; импорты внутри src/ui
 * свободны. `depth` — сколько каталогов между src/ui и файлом: столько же шагов вверх остаются внутри.
 */
function uiBoundary(depth, suffix, allowed) {
  const files = [`src/ui/${"*/".repeat(depth)}*${suffix}.{ts,tsx}`];
  const outside = [
    `^(\\./)*(\\.\\./){${depth}}\\.\\.($|/(?!(${allowed})/))`, // ../../screens/… и ../.. (src/index)
    "[^./]/\\.\\.(/|$)", // обход через вложенный путь: ../../locales/../screens/…
    "/\\.(/|$)", // лишнее «./» внутри пути: .././../screens/…
    `^/(?!src/(ui|${allowed})/)`, // import.meta.glob от корня проекта: /src/screens/…
    `^@/(?!(ui|${allowed})/)`, // алиас на src/, если появится
  ];
  const message = "src/ui не импортирует код экранов и функций: передай нужное через props.";
  const matching = outside.map((regex) => regex.replaceAll("/", "\\/"));
  const dynamic =
    ":matches(ImportExpression, TSImportType, CallExpression[callee.object.type='MetaProperty'])";
  return {
    files,
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: outside.map((regex) => ({ regex, message })) },
      ],
      // import(), типы import("…") и import.meta.glob правило выше не видит.
      "no-restricted-syntax": [
        "error",
        ...matching.map((regex) => ({
          selector: `${dynamic} :matches(Literal[value=/${regex}/], TemplateElement[value.raw=/${regex}/])`,
          message,
        })),
      ],
    },
  };
}

const UI_DEPTHS = [0, 1, 2, 3, 4, 5];
const UI_ALLOWED = "locales";
const UI_TEST_ALLOWED = "locales|test|\\.\\./\\.storybook|\\.\\./scripts";

export default defineConfig(
  {
    // src/gen — код из buf generate, src/ui/tokens.ts — из pnpm gen (design/tokens).
    ignores: ["src/gen/**", "src/ui/tokens.ts", "storybook-static/**", "dist/**", "coverage/**"],
  },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  jsxA11y.flatConfigs.recommended,
  reactHooks.configs.flat.recommended,
  storybook.configs["flat/recommended"],
  {
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Числа в шаблонных строках — обычное дело для размеров и подписей.
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        { allowNumber: true, allowBoolean: true },
      ],
      "@typescript-eslint/consistent-type-definitions": "off",
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // `flag || undefined` — принятый способ не выводить data-атрибут для false.
      "@typescript-eslint/prefer-nullish-coalescing": [
        "error",
        { ignorePrimitives: { boolean: true, string: true } },
      ],
      // Автофокус ставят примитивы доступности (модальные окна, меню) — по правилам WAI-ARIA.
      "jsx-a11y/no-autofocus": "off",
    },
  },
  {
    // Лимит длины функции: 70 строк кода, в тестах тоже (для describe — вся группа). Длинную функцию
    // делят по смыслу, а не обходят через eslint-disable. Истории Storybook — разметка примеров.
    files: ["**/*.{ts,tsx}"],
    ignores: ["**/*.stories.tsx"],
    rules: {
      "max-lines-per-function": [
        "error",
        { max: 70, skipBlankLines: true, skipComments: true, IIFEs: true },
      ],
    },
  },
  UI_DEPTHS.map((depth) => uiBoundary(depth, "", UI_ALLOWED)),
  // Тестам нужны ещё помощники src/test, настройки Storybook и генератор токенов.
  UI_DEPTHS.map((depth) => uiBoundary(depth, ".test", UI_TEST_ALLOWED)),
  {
    files: ["scripts/**/*.mjs", "eslint.config.js", "vite.config.ts", ".storybook/**"],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    // Конфигурация и скрипты сборки — обычный JavaScript без проверки типов.
    files: ["scripts/**/*.mjs", "eslint.config.js"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
