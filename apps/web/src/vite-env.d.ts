/// <reference types="vite/client" />

/**
 * `vite/client` is what declares `*.module.css` and the `import.meta.env` shape.
 * Without it every CSS Module import is a TypeScript error, and a typecheck that
 * cannot see the stylesheet boundary cannot see that the boundary is the only
 * thing carrying class names.
 */
