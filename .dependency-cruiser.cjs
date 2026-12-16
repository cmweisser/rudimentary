/**
 * The hexagon, enforced. Dependencies point inward:
 *
 *   app (composition root) ─► adapters ─► ports ─► core
 *                         └─► modules ─► sdk ─► core/ports
 *
 * core knows no I/O; ports are interfaces; adapters implement ports; modules
 * (workflows, jobs, triggers) see only the sdk; only app wires concrete
 * adapters together. The UI talks to the server over HTTP only.
 */
module.exports = {
  forbidden: [
    { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
    { name: "engine-ctx-below-driver", severity: "error", from: { path: "^src/core/engine/ctx/" }, to: { path: "^src/core/engine/(driver|lifecycle)\\.ts$" } },
    { name: "engine-lower-layers-stay-low", severity: "error", from: { path: "^src/core/engine/(kit|writers|waits|sessions)\\.ts$" }, to: { path: "^src/core/engine/((driver|lifecycle|admission)\\.ts$|ctx/)" } },
    { name: "engine-parts-do-not-know-the-facade", severity: "error", from: { path: "^src/core/engine/" }, to: { path: "^src/core/engine\\.ts$" } },
    {
      name: "core-is-pure",
      comment: "core must not do I/O or know about adapters, modules or the app",
      severity: "error",
      from: { path: "^src/core/" },
      to: { path: ["^src/(adapters|app|modules|sdk)/", "^node:", "^(fs|child_process|net|http|os|path)$"], dependencyTypesNot: ["type-only"] },
    },
    {
      name: "core-runtime-deps",
      comment: "core may only use zod and croner at runtime",
      severity: "error",
      from: { path: "^src/core/" },
      to: { dependencyTypes: ["npm"], pathNot: ["node_modules/(zod|croner)/"] },
    },
    {
      name: "ports-are-interfaces",
      severity: "error",
      from: { path: "^src/ports/" },
      to: { pathNot: ["^src/(ports|core)/"], dependencyTypesNot: ["type-only"] },
    },
    {
      name: "adapters-do-not-know-the-app-or-modules",
      severity: "error",
      from: { path: "^src/adapters/" },
      to: { path: ["^src/(app|modules|sdk)/"] },
    },
    {
      name: "adapters-are-independent",
      comment: "one adapter must not reach into another",
      severity: "error",
      from: { path: "^src/adapters/([^/]+)/" },
      to: { path: "^src/adapters/", pathNot: "^src/adapters/$1/" },
    },
    {
      name: "modules-use-the-sdk-only",
      comment: "modules (built-in and user ones) depend on the public sdk, never on internals",
      severity: "error",
      from: { path: ["^src/modules/", "^examples/"] },
      to: { path: "^src/", pathNot: ["^src/sdk/", "^src/modules/"] },
    },
    {
      name: "sdk-is-a-facade",
      severity: "error",
      from: { path: "^src/sdk/" },
      to: { path: ["^src/(adapters|app|modules)/"] },
    },
    {
      name: "ui-talks-http-only",
      severity: "error",
      from: { path: "^ui/" },
      to: { path: "^src/" },
    },
    {
      name: "no-orphans",
      severity: "warn",
      from: { orphan: true, pathNot: ["\\.d\\.ts$", "(^|/)\\.[^/]+\\.(js|cjs|mjs|ts)$", "\\.config\\.(js|ts)$"] },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: { exportsFields: ["exports"], conditionNames: ["import", "require", "node", "default"] },
  },
};
