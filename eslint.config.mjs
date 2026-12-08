import js from '@eslint/js';
import obsidianmd from 'eslint-plugin-obsidianmd';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'main.js'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: {
        window: 'readonly',
        document: 'readonly',
        navigator: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        requestAnimationFrame: 'readonly',
        cancelAnimationFrame: 'readonly',
        atob: 'readonly',
        btoa: 'readonly',
        crypto: 'readonly',
      },
    },
  },
  {
    // Tests and Node scripts run outside Obsidian: Node globals apply, and
    // Obsidian DOM/popout rules (meaningful only for src/) do not.
    files: ['test/**/*.ts', 'scripts/**/*.mjs'],
    languageOptions: {
      parserOptions: {
        projectService: true,
      },
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        URL: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
      },
    },
    rules: {
      'obsidianmd/no-global-this': 'off',
      'obsidianmd/no-forbidden-elements': 'off',
      'obsidianmd/no-global-style': 'off',
      'obsidianmd/prefer-active-doc': 'off',
      'obsidianmd/prefer-window-timers': 'off',
      'obsidianmd/commands/no-default-hotkeys': 'off',
      'obsidianmd/commands/no-plugin-name-in-command-name': 'off',
      'obsidianmd/settings/no-settings-restored': 'off',
      'obsidianmd/no-instanceof-component': 'off',
      'obsidianmd/no-static-styles-in-inline-js': 'off',
      'obsidianmd/no-same-name-vault-file': 'off',
      'obsidianmd/no-file-operations-in-then': 'off',
      'obsidianmd/no-namespace': 'off',
      'obsidianmd/no-unsafe-assign': 'off',
      'obsidianmd/no-unsafe-call': 'off',
      'obsidianmd/no-unsafe-declaration-merging': 'off',
      'obsidianmd/no-unsafe-enum-comparison': 'off',
      'obsidianmd/no-unsafe-member-access': 'off',
      'obsidianmd/no-unsafe-return': 'off',
      'obsidianmd/no-unsafe-type-assertion': 'off',
      'obsidianmd/no-unsafe-unary-minus': 'off',
      'obsidianmd/prefer-async-foreach': 'off',
      // Type-checked rules that are impractical for any-heavy test doubles
      // and node:test's promise-returning registration calls. Test code is
      // still fully typechecked by `tsc --noEmit` (tsconfig includes test/).
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-misused-promises': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/require-await': 'off',
      '@microsoft/sdl/no-inner-html': 'off',
    },
  },
  {
    // Plain Node scripts are not part of the TypeScript project, so lint
    // them without type information. Tests ARE in tsconfig (typed linting).
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      parserOptions: {
        projectService: false,
      },
    },
  },
);
