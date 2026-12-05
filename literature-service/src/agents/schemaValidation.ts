import { Ajv, type AnySchema, type ValidateFunction } from 'ajv';

const ajv = new Ajv({ allErrors: true, strict: false });
const compiledSchemas = new Map<string, ValidateFunction>();

/**
 * Validate every provider result against the same task schema.
 * Workbuddy's structuredOutput and its text-JSON fallback must have identical guarantees;
 * OpenCode must also satisfy the contract even though its CLI path does not send json_schema.
 */
const PRIMARY_TEXT_KEYS = [
  'rule', 'risk', 'question', 'text', 'value', 'observation', 'description',
  'title', 'name', 'statement', 'advice', 'summary',
];
const SUPPORT_TEXT_KEYS: Record<string, string> = {
  rationale: '依据', mitigation: '建议', reason: '依据', suggestion: '建议', detail: '补充',
};

function coercedText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(coercedText).filter((part): part is string => !!part);
    return parts.length ? parts.join('；') : null;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const primary = PRIMARY_TEXT_KEYS.find((key) => typeof obj[key] === 'string' && String(obj[key]).trim());
    if (primary) {
      let text = String(obj[primary]);
      for (const [key, label] of Object.entries(SUPPORT_TEXT_KEYS)) {
        const support = obj[key];
        if (key !== primary && typeof support === 'string' && support.trim()) {
          text += '（' + label + '：' + support + '）';
        }
      }
      return text;
    }
    const first = Object.values(obj).find((item) => typeof item === 'string' && item.trim());
    return typeof first === 'string' ? first : JSON.stringify(obj);
  }
  return null;
}

/**
 * Coerce provider output into the task schema's shape before validation.
 *
 * Workbuddy models drift in predictable ways: a `string[]` field arrives as objects
 * (`styleRules: [{rule, rationale}]`), an array arrives as `""`, nested `evidence`
 * arrives as one object, and collection caps are ignored. These are shape issues,
 * not semantic failures: the content is still there. Required fields, enum values,
 * types that cannot be coerced and remaining bounds are still enforced by
 * validateStructuredOutput. Callers opt in explicitly so other tasks stay strict.
 */
export function normalizeToSchema<T>(value: T, schema: Record<string, unknown>): T {
  if (value === null || value === undefined) return value;
  if (schema.type === 'array') {
    let list: unknown[];
    if (Array.isArray(value)) list = value;
    else if (typeof value === 'string') list = value.trim() ? [value] : [];
    else list = [value];
    const itemSchema = schema.items as Record<string, unknown> | undefined;
    if (itemSchema && typeof itemSchema === 'object') {
      list = list.map((item) => normalizeToSchema(item, itemSchema));
    }
    const maxItems = Number(schema.maxItems);
    if (Number.isFinite(maxItems) && maxItems >= 0 && list.length > maxItems) {
      list = list.slice(0, maxItems);
    }
    return list as T;
  }
  if (schema.type === 'object' && typeof value === 'object' && !Array.isArray(value)) {
    const properties = schema.properties as Record<string, unknown> | undefined;
    if (!properties || typeof properties !== 'object') return value;
    const normalized: Record<string, unknown> = {};
    for (const [key, childValue] of Object.entries(value as Record<string, unknown>)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) continue;
      const declared = properties[key];
      const childSchema = declared && typeof declared === 'object'
        ? declared as Record<string, unknown>
        : undefined;
      normalized[key] = childSchema ? normalizeToSchema(childValue, childSchema) : childValue;
    }
    // 模型会整字段漏掉 aliases/traits 这类必填数组。空数组是它们的合法语义，
    // 但 evidence 有 minItems=1，仍留给 Ajv 拒绝，不能靠空数组蒙混过关。
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (Object.prototype.hasOwnProperty.call(normalized, key)) continue;
      const declared = properties[key];
      if (declared && typeof declared === 'object' && (declared as Record<string, unknown>).type === 'array'
        && !Number((declared as Record<string, unknown>).minItems)) {
        normalized[key] = [];
      }
    }
    return normalized as T;
  }
  if (schema.type === 'string') {
    const text = coercedText(value);
    if (text !== null) {
      const maxLength = Number(schema.maxLength);
      const normalizedText = Number.isFinite(maxLength) && maxLength > 0 ? text.slice(0, maxLength) : text;
      const allowed = schema.enum;
      if (Array.isArray(allowed) && !allowed.includes(normalizedText) && allowed.includes('other')) {
        // 模型偶发给出 schema 外的 kind（如 event）；归入 other 保留实体，
        // 具体含义仍由 significance/evidence 承载。
        return 'other' as T;
      }
      return normalizedText as T;
    }
  }
  return value;
}

/** 旧调用名保留：现在同时负责删多余键和纠正数组/字符串形状漂移。 */
export const pruneExtraProperties = normalizeToSchema;

export function validateStructuredOutput<T>(
  value: T,
  schema: Record<string, unknown>,
  taskLabel = '模型输出',
): T {
  const schemaKey = JSON.stringify(schema);
  let validate = compiledSchemas.get(schemaKey);
  if (!validate) {
    let compiled: ValidateFunction;
    try {
      compiled = ajv.compile(schema as AnySchema);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(taskLabel + ' 的 JSON Schema 无法编译：' + message);
    }
    compiledSchemas.set(schemaKey, compiled);
    validate = compiled;
  }

  if (!validate(value)) {
    const details = (validate.errors || []).slice(0, 8).map((error) => {
      const path = error.instancePath || '/';
      return path + ' ' + (error.message || '不符合 Schema');
    }).join('；');
    throw new Error(taskLabel + ' 不符合 JSON Schema：' + details);
  }
  return value;
}
