export const mutationTargets = [
  "block-diff",
  "bytes",
  "document-validation",
  "retry",
  "table-calendar",
  "table-computed",
  "table-coverage",
  "table-protocol",
  "table-relations",
  "title-search",
  "tree-model",
].map((name) => ({ source: `src/shared/${name}.ts`, test: `src/shared/${name}.test.ts` }));
