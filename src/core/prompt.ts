/** A value a prompt template can take. Absent (`undefined`) is an error where it is used, `null` is empty. */
export type PromptValue = string | number | boolean | null | undefined;

/**
 * Fill a prompt template:
 *
 * - `{{name}}` is the value of `name` (numbers and booleans as text, `null` as nothing).
 * - `{{#name}}…{{/name}}` keeps its text when `name` is truthy, `{{^name}}…{{/name}}` when it is not.
 *
 * A placeholder or section with no entry in `vars` is an error, so a typo
 * shows at once instead of reaching an agent as `{{nmae}}`.
 */
export function renderPrompt(template: string, vars: Record<string, PromptValue>): string {
  const need = (k: string): PromptValue => {
    if (!(k in vars) || vars[k] === undefined) throw new Error(`prompt: no value for {{${k}}}`);
    return vars[k];
  };
  const sections = template.replace(/\{\{([#^])\s*([\w.-]+)\s*\}\}([\s\S]*?)\{\{\/\s*\2\s*\}\}/g, (_m, kind: string, k: string, body: string) => {
    const on = Boolean(need(k));
    return (kind === "#") === on ? body : "";
  });
  const stray = /\{\{\s*[#^/]\s*([\w.-]+)\s*\}\}/.exec(sections);
  if (stray) throw new Error(`prompt: section {{${stray[0].slice(2, -2).trim()}}} is not closed (or closed without being opened)`);
  return sections.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, k: string) => {
    const v = need(k);
    return v === null ? "" : String(v);
  });
}
