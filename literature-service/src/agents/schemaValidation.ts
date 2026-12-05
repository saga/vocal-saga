import { Ajv, type AnySchema, type ValidateFunction } from 'ajv';

const ajv = new Ajv({ allErrors: true, strict: false });
const compiledSchemas = new Map<string, ValidateFunction>();

/**
 * Validate every provider result against the same task schema.
 * Workbuddy's structuredOutput and its text-JSON fallback must have identical guarantees;
 * OpenCode must also satisfy the contract even though its CLI path does not send json_schema.
 */
/**
 * Drop keys that the task schema does not declare before validation.
 *
 * Some providers add harmless extra keys to nested objects (observed: `observation`
 * inside `chapterSummaries[].evidence[]`). Keeping them would fail `additionalProperties: false`
 * and force a full stage retry. Required fields, types and bounds are still enforced by
 * validateStructuredOutput; callers opt in explicitly so other tasks stay strict.
 */
export function pruneExtraProperties<T>(value: T, schema: Record<string, unknown>): T {
  if (!value || typeof value !== 'object') return value;
  if (schema.type === 'array' && Array.isArray(value)) {
    const itemSchema = schema.items as Record<string, unknown> | undefined;
    if (!itemSchema || typeof itemSchema !== 'object') return value;
    return (value as unknown[]).map((item) => pruneExtraProperties(item, itemSchema)) as T;
  }
  if (schema.type === 'object' && !Array.isArray(value)) {
    const properties = schema.properties as Record<string, unknown> | undefined;
    if (!properties || typeof properties !== 'object') return value;
    const pruned: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) continue;
      const childSchema = properties[key];
      pruned[key] = childSchema && typeof childSchema === 'object'
        ? pruneExtraProperties(child, childSchema as Record<string, unknown>)
        : child;
    }
    return pruned as T;
  }
  return value;
}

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
