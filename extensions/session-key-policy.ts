const RESERVED_PROJECT_SESSION_IDS = new Set(["global", "curated_global"]);

export const isReservedProjectSessionName = (value: string): boolean => {
  const normalized = value.trim().toLocaleLowerCase();
  return RESERVED_PROJECT_SESSION_IDS.has(normalized) || normalized.startsWith("curated_");
};

export const assertProjectSessionName = (value: string): void => {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || isReservedProjectSessionName(value)) {
    throw new Error("Reserved or invalid Honcho project session name");
  }
};
