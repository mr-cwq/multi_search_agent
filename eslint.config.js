import tseslint from "typescript-eslint";

/**
 * The six modules of `packages/core` plus the cross-cutting `observability`
 * layer. Each entry lists the layers above it and the npm packages it may not
 * import; see docs/adr/0003-module-boundaries.md.
 */
const LAYERS = [
  {
    layer: "domain",
    forbiddenLayers: ["contracts", "application", "ports", "adapters", "pipeline", "observability"],
    allowedPackages: [],
  },
  {
    layer: "contracts",
    forbiddenLayers: ["application", "ports", "adapters", "pipeline", "observability"],
    allowedPackages: ["zod"],
  },
  {
    layer: "application",
    // Ports sit below the use cases: an adapter is what varies, so the case
    // names the interface it needs and the wiring happens outside.
    forbiddenLayers: ["adapters", "pipeline", "observability"],
    allowedPackages: [],
  },
  {
    layer: "observability",
    forbiddenLayers: ["application", "ports", "adapters", "pipeline"],
    allowedPackages: [],
  },
  {
    layer: "ports",
    forbiddenLayers: ["application", "adapters", "pipeline", "observability"],
    allowedPackages: [],
  },
  {
    layer: "adapters",
    forbiddenLayers: ["pipeline"],
    allowedPackages: ["@mozilla/readability", "better-sqlite3", "jsonc-parser", "linkedom", "pino", "robots-parser", "undici", "zod"],
  },
  {
    layer: "pipeline",
    forbiddenLayers: [],
    allowedPackages: ["jsonc-parser", "pino", "zod"],
  },
];

const KNOWN_PACKAGES = ["@mozilla/readability", "better-sqlite3", "fastify", "jsonc-parser", "linkedom", "pino", "robots-parser", "undici", "zod"];

function restrictedFor(layer) {
  const imports = layer.forbiddenLayers.flatMap((forbidden) => [
    `**/${forbidden}/*`,
    `**/${forbidden}/**`,
    `@msa/core/${forbidden}`,
    `@msa/core/${forbidden}/*`,
  ]);

  return [
    {
      group: imports,
      message: `${layer.layer} may only depend on the layers below it`,
    },
    {
      group: KNOWN_PACKAGES.filter((name) => !layer.allowedPackages.includes(name)),
      message: `${layer.layer} may only depend on ${layer.allowedPackages.join(", ") || "no npm package"}`,
    },
  ];
}

const layerRules = LAYERS.map((layer) => ({
  files: [`packages/core/src/${layer.layer}/**/*.ts`],
  rules: {
    "no-restricted-imports": ["error", { patterns: restrictedFor(layer) }],
  },
}));

export default tseslint.config(
  {
    // `run-child.mjs` is JavaScript because nothing transpiles a child process
    // between `spawn` and `SIGKILL`; the run suite exercises it end to end, and a
    // type-aware config cannot parse a file that belongs to no tsconfig project.
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "coverage/**",
      "eslint.config.js",
      "run/support/run-child.mjs",
      // The e2e fixture scripts are JavaScript for the same reason: nothing transpiles
      // them — Playwright spawns `node` on them, and `serve.mjs` builds the database the
      // suite reads. A type-aware config cannot parse a file that belongs to no tsconfig
      // project, so they are linted by nobody and proved by `pnpm web:e2e`.
      "apps/web/e2e/fixtures/*.mjs",
      // A Playwright browser install is ~500 MB of third-party JavaScript. CI keeps
      // it outside the workspace (`runner.temp`), but the path is an environment
      // variable, so a developer who points it in-tree must not discover that by way
      // of a lint failure about a file that belongs to no tsconfig project.
      ".pw-browsers/**",
      "scripts/**",
    ],
  },
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        // No `allowDefaultProject`: the root `tsconfig.json` includes `*.config.ts`,
        // so every vitest config is a real project member. A default project is a
        // file that belongs to no tsconfig, and a file lint could only read half of
        // is exactly what this repository tries not to keep.
        projectService: {},
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  ...layerRules,
  {
    // Callers reach core through its published entries, never through a deep path.
    // The web app is allowed one of those entries and only one — `./browser` — which
    // is what keeps `better-sqlite3` out of a bundle that cannot load it.
    files: ["apps/*/src/**/*.{ts,tsx}", "apps/*/test/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@msa/core/*", "**/packages/core/src/**", "**/packages/core/dist/**"],
              message: "import @msa/core or @msa/core/browser, not a path inside it",
            },
          ],
        },
      ],
    },
  },
  {
    // The one entry web is allowed: the browser sub-export (ADR-0025).
    files: ["apps/web/src/**/*.{ts,tsx}", "apps/web/test/**/*.{ts,tsx}", "apps/web/e2e/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@msa/core/*",
                "!@msa/core/browser",
                "**/packages/core/src/**",
                "**/packages/core/dist/**",
              ],
              message: "the web face reads contracts through @msa/core/browser",
            },
          ],
        },
      ],
    },
  },
  {
    // The e2e cases judge the page from a browser: a URL, a click, a frame. Reaching
    // into `src` would replace that with a helper call, and the suite would then be
    // asserting on the code under test's own internals — the one thing a smoke test
    // may not do. The fixture scripts are `.mjs` and belong to no tsconfig project, so
    // they are outside this rule; `test/guards/package-contract.test.ts` reads them.
    files: ["apps/web/e2e/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/src/**"],
              message: "an e2e case reads the page through the browser, not through src",
            },
          ],
        },
      ],
    },
  },
  {
    // `browser.ts` is core's second public door, and what stands behind it must be
    // loadable in a page: no adapter, no port, no use case that reached for one, and
    // no `node:`. Only three of the folders under `src` are allowed, and only the
    // named files below inside `application` — each a pure function over domain types.
    //
    // The glob also covers `browser-probe.ts`, which `test/guards/boundaries.test.ts`
    // writes and deletes: a rule whose only proof is that nobody has broken it yet is
    // a comment, and the probe has to be a real file for eslint to judge it.
    files: ["packages/core/src/browser*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*"],
              message: "the browser door must not reach a node built-in",
            },
            {
              group: ["./adapters/*", "./ports/*", "./observability/*", "./pipeline/*"],
              message: "the browser door re-exports domain, contracts and two use cases, nothing else",
            },
            {
              group: [
                "./application/*",
                "!./application/describe-event.js",
                "!./application/run-usage.js",
                "!./application/step-failures.js",
                "!./application/step-summary.js",
              ],
              message:
                "only describe-event, run-usage, step-failures and step-summary may cross the browser door",
            },
          ],
        },
      ],
    },
  },
);
