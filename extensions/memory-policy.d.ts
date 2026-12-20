export declare const MEMORY_CONTEXT_MESSAGE_TYPE: string;
export declare const MEMORY_CONTEXT_SOURCE: string;
export declare const MEMORY_CONTEXT_POLICY: string;
export declare const MEMORY_CONTEXT_VERSION: number;

export declare const INJECTABLE_MEMORY_LEVEL: "inductive";
export declare const INJECTABLE_MEMORY_PATTERN_TYPE: "preference";
export declare const INJECTABLE_MEMORY_LEVEL_SET: ReadonlySet<string>;

export declare const injectableMemoryFilters: () => Record<string, unknown>;

export declare const isCurrentMemoryContext: (message: {
  customType?: string;
  details?: unknown;
}) => boolean;
