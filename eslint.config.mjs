import eslint from '@eslint/js';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import { importX } from 'eslint-plugin-import-x';
import { jsdoc } from 'eslint-plugin-jsdoc';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import promise from 'eslint-plugin-promise';
import globals from 'globals';
import { configs as tsConfigs, parser as tsParser } from 'typescript-eslint';

export default [
    eslint.configs.recommended,
    jsdoc({ config: 'flat/recommended' }),
    eslintPluginPrettierRecommended,
    ...tsConfigs.strictTypeChecked,
    ...tsConfigs.stylisticTypeChecked,
    promise.configs['flat/recommended'],
    importX.flatConfigs.recommended,
    importX.flatConfigs.typescript,
    {
        ignores: [
            'dist/*',
            'coverage/*',
            'test-results/*',
            'playwright-report/*'
        ]
    },
    {
        settings: {
            'import-x/resolver-next': [
                createTypeScriptImportResolver({
                    alwaysTryTypes: true
                })
            ]
        }
    },
    {
        files: ['eslint.config.mjs'],
        ...tsConfigs.disableTypeChecked
    },
    {
        files: ['**/*.ts'],
        languageOptions: {
            globals: {
                ...globals.browser,
                ...globals.es2022
            },
            parser: tsParser,
            parserOptions: {
                projectService: true,
                tsconfigRootDir: import.meta.dirname
            }
        },
        rules: {
            '@typescript-eslint/consistent-type-imports': 'error',
            '@typescript-eslint/explicit-function-return-type': 'error',
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-unnecessary-type-assertion': 'error',
            '@typescript-eslint/no-unused-expressions': 'error',
            '@typescript-eslint/no-unused-vars': [
                'error',
                { argsIgnorePattern: '^_' }
            ],
            '@typescript-eslint/restrict-template-expressions': [
                'error',
                { allowBoolean: true, allowNumber: true }
            ],
            curly: 'error',
            'import-x/newline-after-import': 'error',
            'import-x/no-cycle': 'error',
            'import-x/order': 'error',
            'jsdoc/check-indentation': 'error',
            'jsdoc/check-param-names': 'error',
            'jsdoc/check-property-names': 'error',
            'jsdoc/check-syntax': 'error',
            'jsdoc/check-tag-names': 'error',
            'jsdoc/no-types': 'error',
            'jsdoc/require-description': 'error',
            'jsdoc/require-hyphen-before-param-description': 'error',
            'jsdoc/require-jsdoc': 'error',
            'jsdoc/require-param-description': 'error',
            'jsdoc/require-param-type': 'off',
            'jsdoc/require-returns-type': 'off',
            'jsdoc/valid-types': 'off',
            'padding-line-between-statements': [
                'error',
                { blankLine: 'always', next: '*', prev: 'directive' },
                { blankLine: 'any', next: 'directive', prev: 'directive' },
                { blankLine: 'always', next: '*', prev: 'import' },
                { blankLine: 'any', next: 'import', prev: 'import' },
                {
                    blankLine: 'always',
                    next: ['const', 'let', 'var', 'export'],
                    prev: '*'
                },
                {
                    blankLine: 'always',
                    next: '*',
                    prev: ['const', 'let', 'var', 'export']
                },
                {
                    blankLine: 'any',
                    next: ['const', 'let', 'var', 'export'],
                    prev: ['const', 'let', 'var', 'export']
                },
                {
                    blankLine: 'always',
                    next: [
                        'if',
                        'class',
                        'for',
                        'do',
                        'while',
                        'switch',
                        'try'
                    ],
                    prev: '*'
                },
                {
                    blankLine: 'always',
                    next: '*',
                    prev: ['if', 'class', 'for', 'do', 'while', 'switch', 'try']
                },
                { blankLine: 'always', next: 'return', prev: '*' }
            ],
            'prefer-arrow-callback': 'error',
            'prefer-template': 'error',
            'promise/no-nesting': 'error',
            'promise/no-return-in-finally': 'error',
            'promise/prefer-await-to-callbacks': 'error',
            'promise/prefer-await-to-then': 'error',
            'sort-keys': [
                'error',
                'asc',
                { caseSensitive: false, minKeys: 2, natural: true }
            ],
            'sort-vars': 'error'
        }
    }
];
