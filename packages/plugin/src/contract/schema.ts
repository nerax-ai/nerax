export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface SchemaEnumOption {
  value: string;
  label?: string;
  description?: string;
}

export interface BaseSchemaField {
  name: string;
  label?: string;
  description?: string;
  required?: boolean;
  default?: JsonValue;
  placeholder?: string;
}

export interface StringField extends BaseSchemaField {
  type: 'string';
  secret?: boolean;
  multiline?: boolean;
  minLength?: number;
  maxLength?: number;
  enum?: string[] | SchemaEnumOption[];
}

export interface NumberField extends BaseSchemaField {
  type: 'number';
  minimum?: number;
  maximum?: number;
  step?: number;
}

export interface BooleanField extends BaseSchemaField {
  type: 'boolean';
  default?: boolean;
}

export type SchemaField = StringField | NumberField | BooleanField;

export interface Schema {
  fields?: SchemaField[];
}

export type SchemaIssueCode =
  | 'invalid_schema'
  | 'unsupported_schema_field'
  | 'duplicate_field'
  | 'invalid_field'
  | 'non_json_value'
  | 'required'
  | 'unknown_option'
  | 'type'
  | 'min_length'
  | 'max_length'
  | 'minimum'
  | 'maximum'
  | 'enum';

export interface SchemaIssue {
  code: SchemaIssueCode;
  field: string;
  message: string;
}

export interface SchemaValidationResult {
  ok: boolean;
  schema?: Schema;
  issues: SchemaIssue[];
}

export interface OptionsValidationResult {
  ok: boolean;
  value?: JsonObject;
  issues: SchemaIssue[];
  secretFields: string[];
}

const commonFieldKeys = new Set(['name', 'type', 'label', 'description', 'required', 'default', 'placeholder']);
const typeFieldKeys = {
  string: new Set(['secret', 'multiline', 'minLength', 'maxLength', 'enum']),
  number: new Set(['minimum', 'maximum', 'step']),
  boolean: new Set<string>(),
};

export function validateSchemaDefinition(raw: unknown, path = 'schema'): SchemaValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [schemaIssue('invalid_schema', path, 'Schema must be a plain object')] };
  }
  const issues: SchemaIssue[] = [];
  for (const key of Object.keys(raw)) {
    if (key !== 'fields') issues.push(schemaIssue('unsupported_schema_field', `${path}.${key}`, `Unsupported schema field: ${key}`));
  }
  if (raw.fields !== undefined && !Array.isArray(raw.fields)) {
    issues.push(schemaIssue('invalid_schema', `${path}.fields`, 'Schema fields must be an array'));
    return { ok: false, issues };
  }

  const fields: SchemaField[] = [];
  const names = new Set<string>();
  for (const [index, value] of (raw.fields ?? []).entries()) {
    const fieldPath = `${path}.fields[${index}]`;
    if (!isPlainObject(value)) {
      issues.push(schemaIssue('invalid_field', fieldPath, 'Schema field must be a plain object'));
      continue;
    }
    if (typeof value.name !== 'string' || value.name.trim().length === 0) {
      issues.push(schemaIssue('invalid_field', `${fieldPath}.name`, 'Schema field name is required'));
    } else if (names.has(value.name)) {
      issues.push(schemaIssue('duplicate_field', `${fieldPath}.name`, `Duplicate schema field: ${value.name}`));
    } else {
      names.add(value.name);
    }
    if (value.type !== 'string' && value.type !== 'number' && value.type !== 'boolean') {
      issues.push(schemaIssue('invalid_field', `${fieldPath}.type`, 'Schema field type must be string, number, or boolean'));
      continue;
    }
    for (const key of Object.keys(value)) {
      if (key === 'condition' || key === 'validate') {
        issues.push(schemaIssue('unsupported_schema_field', `${fieldPath}.${key}`, `${key} is not part of the serialized schema contract`));
      } else if (!commonFieldKeys.has(key) && !typeFieldKeys[value.type].has(key)) {
        issues.push(schemaIssue('unsupported_schema_field', `${fieldPath}.${key}`, `Unsupported ${value.type} field option: ${key}`));
      }
    }
    validateFieldDefinition(value, fieldPath, issues);
    fields.push({ ...value } as unknown as SchemaField);
  }

  return issues.length === 0 ? { ok: true, schema: { fields }, issues } : { ok: false, issues };
}

export function validateOptions(
  schema: Schema | undefined,
  input: unknown = {},
  defaultOptions: JsonObject | undefined = undefined,
): OptionsValidationResult {
  if (!schema) {
    if (
      !isPlainObject(input) ||
      !isJsonValue(input) ||
      (defaultOptions !== undefined && (!isPlainObject(defaultOptions) || !isJsonValue(defaultOptions)))
    ) {
      return { ok: false, issues: [schemaIssue('non_json_value', 'options', 'Options must be a JSON object')], secretFields: [] };
    }
    return {
      ok: true,
      value: { ...(defaultOptions ? cloneJson(defaultOptions) : {}), ...cloneJson(input) },
      issues: [],
      secretFields: [],
    };
  }
  const definition = validateSchemaDefinition(schema);
  if (!definition.ok || !definition.schema) return { ok: false, issues: definition.issues, secretFields: [] };
  if (!isPlainObject(input) || !isJsonValue(input)) {
    return { ok: false, issues: [schemaIssue('non_json_value', 'options', 'Options must be a JSON object')], secretFields: [] };
  }
  if (defaultOptions !== undefined && (!isPlainObject(defaultOptions) || !isJsonValue(defaultOptions))) {
    return {
      ok: false,
      issues: [schemaIssue('non_json_value', 'defaultOptions', 'Default options must be a JSON object')],
      secretFields: [],
    };
  }

  const fields = definition.schema.fields ?? [];
  const known = new Map(fields.map((field) => [field.name, field]));
  const merged: JsonObject = {};
  for (const field of fields) {
    if (field.default !== undefined) merged[field.name] = cloneJson(field.default);
  }
  Object.assign(merged, defaultOptions ? cloneJson(defaultOptions) : {}, cloneJson(input));

  const issues: SchemaIssue[] = [];
  for (const name of Object.keys(merged)) {
    if (!known.has(name)) issues.push(schemaIssue('unknown_option', `options.${name}`, `Unknown option: ${name}`));
  }
  for (const field of fields) {
    const value = merged[field.name];
    if (value === undefined) {
      if (field.required) issues.push(schemaIssue('required', `options.${field.name}`, `Required option is missing: ${field.name}`));
      continue;
    }
    validateFieldValue(field, value, `options.${field.name}`, issues);
  }
  const secretFields = fields.filter((field): field is StringField => field.type === 'string' && field.secret === true).map((field) => field.name);
  return issues.length === 0 ? { ok: true, value: merged, issues, secretFields } : { ok: false, issues, secretFields };
}

export function isJsonValue(value: unknown, seen = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const valid = Array.isArray(value)
    ? value.every((entry) => isJsonValue(entry, seen))
    : isPlainObject(value) && Object.values(value).every((entry) => isJsonValue(entry, seen));
  seen.delete(value);
  return valid;
}

function validateFieldDefinition(field: Record<string, unknown>, path: string, issues: SchemaIssue[]): void {
  for (const key of ['label', 'description', 'placeholder']) {
    if (field[key] !== undefined && typeof field[key] !== 'string') {
      issues.push(schemaIssue('invalid_field', `${path}.${key}`, `${key} must be a string`));
    }
  }
  if (field.required !== undefined && typeof field.required !== 'boolean') {
    issues.push(schemaIssue('invalid_field', `${path}.required`, 'required must be a boolean'));
  }
  if (field.default !== undefined && !isJsonValue(field.default)) {
    issues.push(schemaIssue('non_json_value', `${path}.default`, 'Field default must be JSON-serializable'));
  }
  if (field.type === 'string') validateStringDefinition(field, path, issues);
  if (field.type === 'number') validateNumberDefinition(field, path, issues);
  if (
    field.default !== undefined &&
    isJsonValue(field.default) &&
    (field.type === 'string' || field.type === 'number' || field.type === 'boolean')
  ) {
    validateFieldValue(field as unknown as SchemaField, field.default, `${path}.default`, issues);
  }
}

function validateStringDefinition(field: Record<string, unknown>, path: string, issues: SchemaIssue[]): void {
  for (const key of ['secret', 'multiline']) {
    if (field[key] !== undefined && typeof field[key] !== 'boolean') issues.push(schemaIssue('invalid_field', `${path}.${key}`, `${key} must be a boolean`));
  }
  for (const key of ['minLength', 'maxLength']) {
    if (field[key] !== undefined && (!Number.isInteger(field[key]) || (field[key] as number) < 0)) {
      issues.push(schemaIssue('invalid_field', `${path}.${key}`, `${key} must be a non-negative integer`));
    }
  }
  if (typeof field.minLength === 'number' && typeof field.maxLength === 'number' && field.minLength > field.maxLength) {
    issues.push(schemaIssue('invalid_field', path, 'minLength must not exceed maxLength'));
  }
  if (field.enum !== undefined && !normalizeEnum(field.enum)) {
    issues.push(schemaIssue('invalid_field', `${path}.enum`, 'enum must contain strings or data-only enum options'));
  }
}

function validateNumberDefinition(field: Record<string, unknown>, path: string, issues: SchemaIssue[]): void {
  for (const key of ['minimum', 'maximum', 'step']) {
    if (field[key] !== undefined && (typeof field[key] !== 'number' || !Number.isFinite(field[key]))) {
      issues.push(schemaIssue('invalid_field', `${path}.${key}`, `${key} must be a finite number`));
    }
  }
  if (typeof field.minimum === 'number' && typeof field.maximum === 'number' && field.minimum > field.maximum) {
    issues.push(schemaIssue('invalid_field', path, 'minimum must not exceed maximum'));
  }
  if (typeof field.step === 'number' && field.step <= 0) issues.push(schemaIssue('invalid_field', `${path}.step`, 'step must be positive'));
}

function validateFieldValue(field: SchemaField, value: JsonValue, path: string, issues: SchemaIssue[]): void {
  if (field.type === 'string') {
    if (typeof value !== 'string') return void issues.push(schemaIssue('type', path, `${field.name} must be a string`));
    if (field.minLength !== undefined && value.length < field.minLength) issues.push(schemaIssue('min_length', path, `${field.name} is too short`));
    if (field.maxLength !== undefined && value.length > field.maxLength) issues.push(schemaIssue('max_length', path, `${field.name} is too long`));
    const allowed = normalizeEnum(field.enum);
    if (allowed && !allowed.includes(value)) issues.push(schemaIssue('enum', path, `${field.name} must be one of: ${allowed.join(', ')}`));
  } else if (field.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return void issues.push(schemaIssue('type', path, `${field.name} must be a finite number`));
    if (field.minimum !== undefined && value < field.minimum) issues.push(schemaIssue('minimum', path, `${field.name} must be at least ${field.minimum}`));
    if (field.maximum !== undefined && value > field.maximum) issues.push(schemaIssue('maximum', path, `${field.name} must be at most ${field.maximum}`));
  } else if (typeof value !== 'boolean') {
    issues.push(schemaIssue('type', path, `${field.name} must be a boolean`));
  }
}

function normalizeEnum(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const normalized: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') normalized.push(entry);
    else if (isPlainObject(entry) && typeof entry.value === 'string' && isJsonValue(entry)) normalized.push(entry.value);
    else return undefined;
  }
  return normalized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneJson<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function schemaIssue(code: SchemaIssueCode, field: string, message: string): SchemaIssue {
  return { code, field, message };
}
