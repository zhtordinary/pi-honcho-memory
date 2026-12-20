export const MEMORY_CONTEXT_MESSAGE_TYPE = "honcho-memory-context";
export const MEMORY_CONTEXT_SOURCE = "long-term-preferences";
export const MEMORY_CONTEXT_POLICY = "preference-only";
export const MEMORY_CONTEXT_VERSION = 1;

export const INJECTABLE_MEMORY_LEVEL = "inductive";
export const INJECTABLE_MEMORY_PATTERN_TYPE = "preference";
export const INJECTABLE_MEMORY_LEVEL_SET = new Set([INJECTABLE_MEMORY_LEVEL]);

export const injectableMemoryFilters = () => ({
  level: INJECTABLE_MEMORY_LEVEL,
  metadata: { pattern_type: INJECTABLE_MEMORY_PATTERN_TYPE },
});

export const isCurrentMemoryContext = (message) => {
  if (message.customType !== MEMORY_CONTEXT_MESSAGE_TYPE) return false;
  if (!message.details || typeof message.details !== "object") return false;
  const details = message.details;
  return details.source === MEMORY_CONTEXT_SOURCE
    && details.policy === MEMORY_CONTEXT_POLICY
    && details.version === MEMORY_CONTEXT_VERSION;
};
