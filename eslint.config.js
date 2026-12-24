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
    // Callers reach core through its published entry, never through a deep path.
    files: ["apps/*/src/**/*.ts", "apps/*/test/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@msa/core/*", "**/packages/core/src/**", "**/packages/core/dist/**"],
              message: "import @msa/core, not a path inside it",
            },
          ],
        },
      ],
    },
  },
);
