/**
 * Minimal self-contained type surface for the single Node builtin used by src/node.ts.
 * Avoids pulling `@types/node` (zero install) while keeping `src/index.ts` DOM/browser-only.
 */
declare module 'node:crypto' {
  interface HashLike {
    update(data: string, inputEncoding?: string): HashLike
    digest(outputEncoding: 'hex'): string
  }
  export function createHash(algorithm: string): HashLike
}
