export interface ImportSpecifier {
  specifier: string;
  /** `import type` / `export type` statement. */
  typeOnly: boolean;
  /** `import()` call rather than a statement or `require()`. */
  dynamic: boolean;
}

/**
 * Extract import/export specifiers, including multi-line clauses, side-effect
 * imports, literal dynamic imports, and literal `require()` calls.
 */
export function extractSpecifiers(source: string): ImportSpecifier[] {
  const specifiers: ImportSpecifier[] = [];
  // Each comment can match only one way, which keeps backtracking linear.
  const comment = String.raw`\/\/[^\n]*(?=\n)|\/\*(?:[^*]|\*(?!\/))*\*\/`;
  const gap = `(?:\\s|${comment})*`;
  const start = String.raw`(?:^|\n)${gap}`;
  // A clause runs over newlines and whole comments, but never past a quote or semicolon.
  const clause = String.raw`(?:${comment}|\/(?![/*])|[^'";/])*?`;
  const statementRe = new RegExp(
    String.raw`${start}(?:import|export)\b(${clause})from${gap}['"]([^'"]+)['"]`,
    'g'
  );
  for (const match of source.matchAll(statementRe)) {
    const typeOnly = /^\s*type\b/.test(match[1]!);
    specifiers.push({ specifier: match[2]!, typeOnly, dynamic: false });
  }
  const sideEffectRe = new RegExp(`${start}import${gap}['"]([^'"]+)['"]`, 'g');
  for (const match of source.matchAll(sideEffectRe)) {
    specifiers.push({ specifier: match[1]!, typeOnly: false, dynamic: false });
  }
  const callRe = new RegExp(
    `\\b(import|require)\\s*\\(${gap}(['"\`])([^'"\`$]+)\\2${gap},?${gap}\\)`,
    'g'
  );
  for (const match of source.matchAll(callRe)) {
    specifiers.push({ specifier: match[3]!, typeOnly: false, dynamic: match[1] === 'import' });
  }
  return specifiers;
}
