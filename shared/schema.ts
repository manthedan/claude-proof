export const str = { type: 'string' };
export const int = { type: 'integer' };
export const requiredObject = <P extends Record<string, object>>(properties: P) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const arrayOf = <T extends object>(items: T) => ({ type: 'array', items });
