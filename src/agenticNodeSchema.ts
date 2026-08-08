/**
 * CHANTER Agent Runtime — exact structured output schema for agentic plan nodes.
 *
 * A bounded worker may only return data that matches its node's declared output
 * schema, exactly. That check has to be total and closed-world: a worker is the
 * least trusted participant in the fabric, and "roughly the right shape" is how
 * an unverified claim reaches a synthesis step.
 *
 * So this is a deliberately small, closed schema language rather than a general
 * JSON Schema subset. Every constructor below is one of a fixed set of node
 * kinds, validation is exhaustive over that set, and there is no `unknown`
 * escape hatch, no `additionalProperties: true`, and no coercion — an object
 * carrying a field the schema does not declare is rejected, because that field
 * is exactly where an unbounded worker would smuggle an unverified claim.
 *
 * The validator returns typed paths (`architectureFindings[2].claimId`) so a
 * refusal names the precise field that failed rather than the whole payload.
 */
import type { JsonValue } from './types.js';

// ---------------------------------------------------------------------------
// Schema language
// ---------------------------------------------------------------------------

export interface AgenticStringSchema {
  readonly kind: 'string';
  readonly minLength?: number;
  readonly maxLength?: number;
}

export interface AgenticNumberSchema {
  readonly kind: 'number';
  readonly minimum?: number;
  readonly maximum?: number;
  readonly integer?: boolean;
}

export interface AgenticBooleanSchema {
  readonly kind: 'boolean';
}

export interface AgenticEnumSchema {
  readonly kind: 'enum';
  readonly values: readonly string[];
}

export interface AgenticArraySchema {
  readonly kind: 'array';
  readonly items: AgenticOutputSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface AgenticObjectSchema {
  readonly kind: 'object';
  readonly fields: Readonly<Record<string, AgenticOutputSchema>>;
  /** Declared fields that may be absent. Every other declared field is required. */
  readonly optional?: readonly string[];
}

export type AgenticOutputSchema =
  | AgenticStringSchema
  | AgenticNumberSchema
  | AgenticBooleanSchema
  | AgenticEnumSchema
  | AgenticArraySchema
  | AgenticObjectSchema;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type AgenticSchemaIssueCode =
  | 'TYPE_MISMATCH'
  | 'MISSING_FIELD'
  | 'UNDECLARED_FIELD'
  | 'VALUE_OUT_OF_RANGE'
  | 'LENGTH_OUT_OF_RANGE'
  | 'ENUM_VALUE_UNKNOWN'
  | 'DEPTH_EXCEEDED';

export interface AgenticSchemaIssue {
  readonly code: AgenticSchemaIssueCode;
  /** Dotted/indexed path to the offending value; `$` is the document root. */
  readonly path: string;
  readonly message: string;
}

export type AgenticSchemaValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly issues: readonly AgenticSchemaIssue[] };

/**
 * Hard structural bound. A worker output deeper than this is refused rather
 * than walked: unbounded nesting is a denial-of-service surface, and no
 * capability in the registry needs it.
 */
export const AGENTIC_SCHEMA_MAX_DEPTH = 12;

/** Refusals are capped so one malformed payload cannot produce an unbounded error. */
export const AGENTIC_SCHEMA_MAX_ISSUES = 25;

function describe(value: JsonValue): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function validateInto(
  value: JsonValue,
  schema: AgenticOutputSchema,
  path: string,
  depth: number,
  issues: AgenticSchemaIssue[],
): void {
  if (issues.length >= AGENTIC_SCHEMA_MAX_ISSUES) return;
  if (depth > AGENTIC_SCHEMA_MAX_DEPTH) {
    issues.push({
      code: 'DEPTH_EXCEEDED',
      path,
      message: `Value nests deeper than the permitted ${AGENTIC_SCHEMA_MAX_DEPTH} levels.`,
    });
    return;
  }

  switch (schema.kind) {
    case 'string': {
      if (typeof value !== 'string') {
        issues.push({ code: 'TYPE_MISMATCH', path, message: `Expected string, received ${describe(value)}.` });
        return;
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        issues.push({
          code: 'LENGTH_OUT_OF_RANGE',
          path,
          message: `Expected at least ${schema.minLength} characters, received ${value.length}.`,
        });
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        issues.push({
          code: 'LENGTH_OUT_OF_RANGE',
          path,
          message: `Expected at most ${schema.maxLength} characters, received ${value.length}.`,
        });
      }
      return;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        issues.push({ code: 'TYPE_MISMATCH', path, message: `Expected a finite number, received ${describe(value)}.` });
        return;
      }
      if (schema.integer === true && !Number.isInteger(value)) {
        issues.push({ code: 'TYPE_MISMATCH', path, message: `Expected an integer, received ${value}.` });
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        issues.push({ code: 'VALUE_OUT_OF_RANGE', path, message: `Expected >= ${schema.minimum}, received ${value}.` });
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        issues.push({ code: 'VALUE_OUT_OF_RANGE', path, message: `Expected <= ${schema.maximum}, received ${value}.` });
      }
      return;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') {
        issues.push({ code: 'TYPE_MISMATCH', path, message: `Expected boolean, received ${describe(value)}.` });
      }
      return;
    }
    case 'enum': {
      if (typeof value !== 'string') {
        issues.push({ code: 'TYPE_MISMATCH', path, message: `Expected string, received ${describe(value)}.` });
        return;
      }
      if (!schema.values.includes(value)) {
        issues.push({
          code: 'ENUM_VALUE_UNKNOWN',
          path,
          message: `Value is not one of the ${schema.values.length} permitted values.`,
        });
      }
      return;
    }
    case 'array': {
      if (!Array.isArray(value)) {
        issues.push({ code: 'TYPE_MISMATCH', path, message: `Expected array, received ${describe(value)}.` });
        return;
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        issues.push({
          code: 'LENGTH_OUT_OF_RANGE',
          path,
          message: `Expected at least ${schema.minItems} items, received ${value.length}.`,
        });
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        issues.push({
          code: 'LENGTH_OUT_OF_RANGE',
          path,
          message: `Expected at most ${schema.maxItems} items, received ${value.length}.`,
        });
      }
      for (let index = 0; index < value.length; index += 1) {
        validateInto(value[index] as JsonValue, schema.items, `${path}[${index}]`, depth + 1, issues);
        if (issues.length >= AGENTIC_SCHEMA_MAX_ISSUES) return;
      }
      return;
    }
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ code: 'TYPE_MISMATCH', path, message: `Expected object, received ${describe(value)}.` });
        return;
      }
      const optional = new Set(schema.optional ?? []);
      const present = new Set(Object.keys(value));
      for (const [field, fieldSchema] of Object.entries(schema.fields)) {
        const child = `${path}.${field}`;
        if (!present.has(field)) {
          if (!optional.has(field)) {
            issues.push({ code: 'MISSING_FIELD', path: child, message: 'Required field is absent.' });
          }
          continue;
        }
        validateInto(value[field] as JsonValue, fieldSchema, child, depth + 1, issues);
        if (issues.length >= AGENTIC_SCHEMA_MAX_ISSUES) return;
      }
      // A field the schema never declared is refused rather than ignored: an
      // undeclared field is precisely where an unbounded worker would attach a
      // claim nothing downstream will ever verify.
      for (const field of present) {
        if (field in schema.fields) continue;
        issues.push({
          code: 'UNDECLARED_FIELD',
          path: `${path}.${field}`,
          message: 'Field is not declared by the node output schema.',
        });
        if (issues.length >= AGENTIC_SCHEMA_MAX_ISSUES) return;
      }
    }
  }
}

/** Validates one worker output against its node's exact declared output schema. */
export function validateAgenticOutput(
  value: JsonValue,
  schema: AgenticOutputSchema,
): AgenticSchemaValidation {
  const issues: AgenticSchemaIssue[] = [];
  validateInto(value, schema, '$', 0, issues);
  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}

/**
 * Projects the closed schema into the JSON Schema dialect model providers accept
 * for constrained decoding.
 *
 * This is a *projection*, never a replacement. The provider is asked to decode
 * within these bounds as an optimization; the returned document is still
 * validated by `validateAgenticOutput` against the closed schema above, because
 * a provider's constrained-decoding implementation is not something this fabric
 * can verify. Notably `additionalProperties: false` is emitted on every object —
 * an undeclared field is refused either way, but saying so up front stops most
 * providers from generating one at all.
 */
export function agenticSchemaToJsonSchema(schema: AgenticOutputSchema): JsonValue {
  switch (schema.kind) {
    case 'string': {
      const node: Record<string, JsonValue> = { type: 'string' };
      if (schema.minLength !== undefined) node.minLength = schema.minLength;
      if (schema.maxLength !== undefined) node.maxLength = schema.maxLength;
      return node;
    }
    case 'number': {
      const node: Record<string, JsonValue> = { type: schema.integer === true ? 'integer' : 'number' };
      if (schema.minimum !== undefined) node.minimum = schema.minimum;
      if (schema.maximum !== undefined) node.maximum = schema.maximum;
      return node;
    }
    case 'boolean':
      return { type: 'boolean' };
    case 'enum':
      return { type: 'string', enum: [...schema.values] };
    case 'array': {
      const node: Record<string, JsonValue> = {
        type: 'array',
        items: agenticSchemaToJsonSchema(schema.items),
      };
      if (schema.minItems !== undefined) node.minItems = schema.minItems;
      if (schema.maxItems !== undefined) node.maxItems = schema.maxItems;
      return node;
    }
    case 'object': {
      const optional = new Set(schema.optional ?? []);
      const properties: Record<string, JsonValue> = {};
      const required: string[] = [];
      for (const field of Object.keys(schema.fields).sort()) {
        const child = schema.fields[field];
        /* c8 ignore next -- unreachable: `field` comes from Object.keys of the same record. */
        if (!child) continue;
        properties[field] = agenticSchemaToJsonSchema(child);
        if (!optional.has(field)) required.push(field);
      }
      return { type: 'object', properties, required, additionalProperties: false };
    }
  }
}

/**
 * Stable textual identity of a schema, for binding a node payload hash to the
 * exact contract its output was validated against. Field order is normalized so
 * two structurally identical schemas always produce identical bytes.
 */
export function canonicalizeAgenticSchema(schema: AgenticOutputSchema): string {
  switch (schema.kind) {
    case 'string':
      return `string(${schema.minLength ?? ''},${schema.maxLength ?? ''})`;
    case 'number':
      return `number(${schema.minimum ?? ''},${schema.maximum ?? ''},${schema.integer === true ? 'int' : ''})`;
    case 'boolean':
      return 'boolean';
    case 'enum':
      return `enum(${[...schema.values].sort().join('|')})`;
    case 'array':
      return `array(${canonicalizeAgenticSchema(schema.items)},${schema.minItems ?? ''},${schema.maxItems ?? ''})`;
    case 'object': {
      const optional = new Set(schema.optional ?? []);
      const fields = Object.keys(schema.fields)
        .sort()
        .map((field) => {
          const child = schema.fields[field];
          /* c8 ignore next -- unreachable: `field` comes from Object.keys of the same record. */
          if (!child) return `${field}?:never`;
          return `${field}${optional.has(field) ? '?' : ''}:${canonicalizeAgenticSchema(child)}`;
        });
      return `object{${fields.join(',')}}`;
    }
  }
}
