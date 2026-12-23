import { existsSync, readFileSync, readdirSync } from 'fs';
import { join, relative } from 'path';

const root = process.cwd();
const failures: string[] = [];

const maxSourceLines = 500;
const maxFocusedTestLines = 650;
const sourceRoot = join(root, 'packages/plugin/src');
const testRoot = join(root, 'packages/plugin/test');
const requiredSourceModules = [
  'source/types.ts',
  'source/parse.ts',
  'source/redaction.ts',
  'source/validation.ts',
  'source/identity.ts',
  'source/path.ts',
];

for (const file of listTypeScriptFiles(sourceRoot)) {
  const rel = relative(root, file).replace(/\\/g, '/');
  const lines = lineCount(file);
  if (lines > maxSourceLines) {
    failures.push(`${rel} has ${lines} lines; keep source files at or below ${maxSourceLines} lines`);
  }
}

for (const file of listTypeScriptFiles(testRoot)) {
  const rel = relative(root, file).replace(/\\/g, '/');
  const lines = lineCount(file);
  if (lines > maxFocusedTestLines) {
    failures.push(`${rel} has ${lines} lines; split focused plugin tests at or below ${maxFocusedTestLines} lines`);
  }
}

for (const modulePath of requiredSourceModules) {
  const absolute = join(sourceRoot, modulePath);
  if (!existsSync(absolute)) failures.push(`Missing focused plugin source module: packages/plugin/src/${modulePath}`);
}

const sourceBarrel = join(sourceRoot, 'source.ts');
if (lineCount(sourceBarrel) > 80) {
  failures.push('packages/plugin/src/source.ts should remain a small compatibility barrel');
}
if (readFileSync(sourceBarrel, 'utf8').includes('function parsePluginSource')) {
  failures.push('packages/plugin/src/source.ts reintroduced parser implementation; keep it in source/parse.ts');
}

if (failures.length > 0) {
  console.error('Maintainability check failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log('Maintainability check passed');

function listTypeScriptFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue;
    const absolute = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTypeScriptFiles(absolute));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(absolute);
    }
  }
  return files;
}

function lineCount(file: string): number {
  return readFileSync(file, 'utf8').split(/\r?\n/).length;
}
