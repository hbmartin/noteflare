import { renderToString } from "katex";

/**
 * Renders a TeX formula as MathML for HTML exports, shares and publications. MathML needs no
 * stylesheet or font files, so the markup stays readable offline. A formula KaTeX rejects returns
 * null and the caller keeps the escaped source instead.
 */
export function renderMathMl(formula: string, displayMode: boolean): string | null {
  if (!formula.trim()) return null;
  try {
    return renderToString(formula, {
      output: "mathml",
      displayMode,
      throwOnError: true,
      trust: false,
      strict: "ignore",
      maxSize: 20,
      maxExpand: 500,
    });
  } catch {
    return null;
  }
}
