function integer(name: string, min: number, max: number): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

const seed = integer("FAST_CHECK_SEED", -2147483648, 2147483647);
const path = process.env.FAST_CHECK_PATH;
if (path !== undefined && (seed === undefined || !/^\d+(?::\d+)*$/.test(path))) {
  throw new Error("FAST_CHECK_PATH requires FAST_CHECK_SEED and a shrink path such as 12:2:0.");
}

export const parameters = {
  numRuns: integer("FAST_CHECK_NUM_RUNS", 1, Number.MAX_SAFE_INTEGER) ?? 500,
  ...(seed === undefined ? {} : { seed }),
  ...(path === undefined ? {} : { path, endOnFailure: true }),
};
