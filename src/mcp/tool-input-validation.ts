/**
 * Agentic QE v3 - MCP tool input validation (#1682)
 *
 * One validator for the inputSchema a tool advertises. It is used by
 * MCPToolBase.invoke (the qe/* tools) and by the protocol server before any
 * tools/call handler runs, so every tool rejects a call that violates its own
 * advertised `required` / `type` / `enum` constraints with the same message.
 *
 * Deliberately permissive where the schema is silent: properties the schema
 * does not declare are allowed (no advertised schema sets
 * additionalProperties: false), an optional property sent as null is treated
 * as absent because many clients send null for "not set", and a property
 * without a `type` accepts any JSON value.
 */

/** The subset of a JSON Schema property this validator understands. */
export interface InputPropertySchema {
  type?: string;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

/** The subset of a tool's object inputSchema this validator understands. */
export interface ToolInputSchema {
  properties?: Record<string, InputPropertySchema | undefined>;
  required?: readonly string[];
}

export interface ToolInputValidation {
  valid: boolean;
  errors: string[];
}

function jsonTypeOf(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
    case 'boolean':
      return typeof value === type;
    default:
      // A type this validator does not model is not enforced.
      return true;
  }
}

/**
 * Check one present (non-null) value against its property schema.
 * Returns the first problem, or null.
 */
export function validatePropertyValue(
  key: string,
  value: unknown,
  schema: InputPropertySchema,
): string | null {
  if (value === undefined || value === null) return null;

  if (schema.type && !matchesType(value, schema.type)) {
    if (schema.type === 'array') return `${key} must be an array`;
    return `${key} must be of type ${schema.type}, got ${jsonTypeOf(value)}`;
  }

  if (schema.enum && schema.enum.length > 0 && !schema.enum.includes(value)) {
    return `${key} must be one of: ${schema.enum.join(', ')}`;
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${key} must be >= ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${key} must be <= ${schema.maximum}`;
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      return `${key} must be at least ${schema.minLength} characters`;
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      return `${key} must be at most ${schema.maxLength} characters`;
    }
  }

  return null;
}

/**
 * Validate tool arguments against the tool's advertised inputSchema.
 * Errors are listed required-first (schema order), then per argument.
 */
export function validateToolInput(params: unknown, schema: ToolInputSchema): ToolInputValidation {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return { valid: false, errors: ['Parameters must be an object'] };
  }

  const args = params as Record<string, unknown>;
  const properties = schema.properties ?? {};
  const errors: string[] = [];

  const required = new Set(schema.required ?? []);
  for (const field of required) {
    if (args[field] === undefined) errors.push(`Missing required field: ${field}`);
  }

  for (const [key, value] of Object.entries(args)) {
    const propertySchema = properties[key];
    if (!propertySchema) continue;
    // null stands for "not set" on an optional property; a required, typed
    // property must carry a value of its type.
    if (value === null && required.has(key) && propertySchema.type) {
      errors.push(`${key} must be of type ${propertySchema.type}, got null`);
      continue;
    }
    const problem = validatePropertyValue(key, value, propertySchema);
    if (problem) errors.push(problem);
  }

  return { valid: errors.length === 0, errors };
}

/** The caller-error message shared by every MCP tool. */
export function formatToolInputErrors(errors: readonly string[]): string {
  return `Validation failed: ${errors.join('; ')}`;
}
