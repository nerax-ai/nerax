const pluginIdPattern = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isValidPluginId(value: string): boolean {
  if (value !== value.trim()) return false;
  if (!pluginIdPattern.test(value)) return false;
  if (value.includes('..') || value.includes('\\') || value.includes(':')) return false;
  return true;
}
