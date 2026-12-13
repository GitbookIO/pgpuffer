export type Obj = Record<string, unknown>;
export type Row = Obj & { id: string | number };
export type Schema = Record<string, Obj & { type: string }>;

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function bad(message: string): never {
  throw new ApiError(400, message);
}

export function object(value: unknown, label: string): Obj {
  if (!value || typeof value !== "object" || Array.isArray(value))
    bad(`${label} must be an object`);
  return value as Obj;
}

export function checkKeys(obj: Obj, allowed: string[]) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) bad(`Unsupported parameter '${key}'`);
  }
}

export function vectorInfo(field: Obj | undefined) {
  const match = typeof field?.type === "string" && /^\[(\d+)\](?:f32|f16|i8)$/.exec(field.type);
  if (!match) return;
  const ann = field.ann as Obj;
  return { dimensions: Number(match[1]), metric: String(ann.distance_metric) };
}

/** The wire format for encoded dense vectors is little-endian float32. */
export function decodeVector(input: unknown): number[] {
  let values = input;
  if (typeof input === "string") {
    const bytes = Buffer.from(input, "base64");
    if (bytes.length % 4 || bytes.toString("base64") !== input) bad("Invalid base64 vector");
    values = Array.from({ length: bytes.length / 4 }, (_, i) => bytes.readFloatLE(i * 4));
  }
  if (
    !Array.isArray(values) ||
    !values.length ||
    values.length > 10752 ||
    !values.every((v) => typeof v === "number" && Number.isFinite(Math.fround(v)))
  ) {
    bad("Expected a non-empty dense vector of finite numbers");
  }
  return values.map(Math.fround);
}
