import Ajv, { type AnySchema, type ValidateFunction } from 'ajv';

const ajv = new Ajv({ allErrors: true, strict: false });
const compiledSchemas = new Map<string, ValidateFunction>();

/**
 * Validate every provider result against the same task schema.
 * Workbuddy's structuredOutput and its text-JSON fallback must have identical guarantees;
 * OpenCode must also satisfy the contract even though its CLI path does not send json_schema.
 */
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
