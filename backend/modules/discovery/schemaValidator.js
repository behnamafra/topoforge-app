/**
 * Minimal JSON Schema validator for the subset pydantic v2 emits
 * (type, properties, required, items, $ref to #/$defs, anyOf, enum, const,
 *  additionalProperties:false, minimum/maximum, minLength/maxLength).
 * Keeps the backend free of new npm dependencies (offline installs).
 */
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function matchesType(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Unsupported $ref ${ref}`);
  return ref
    .slice(2)
    .split('/')
    .reduce((node, key) => (node ? node[key] : undefined), root);
}

function validate(schema, value, root = schema, path = '$', errors = [], maxErrors = 20) {
  if (errors.length >= maxErrors) return errors;
  if (schema.$ref) return validate(resolveRef(root, schema.$ref), value, root, path, errors, maxErrors);

  if (schema.anyOf) {
    const ok = schema.anyOf.some((s) => validate(s, value, root, path, [], 1).length === 0);
    if (!ok) errors.push(`${path}: does not match any allowed shape`);
    return errors;
  }
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: must be ${JSON.stringify(schema.const)}`);
    return errors;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: must be one of ${schema.enum.join(', ')}`);
    return errors;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${path}: expected ${types.join('|')}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: too short`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: too long`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: < ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: > ${schema.maximum}`);
  }
  if (typeOf(value) === 'object') {
    const props = schema.properties || {};
    for (const req of schema.required || []) {
      if (!(req in value)) errors.push(`${path}.${req}: required`);
    }
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) validate(props[k], v, root, `${path}.${k}`, errors, maxErrors);
      else if (schema.additionalProperties === false) errors.push(`${path}.${k}: unexpected property`);
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => validate(schema.items, item, root, `${path}[${i}]`, errors, maxErrors));
  }
  return errors;
}

module.exports = { validate };
