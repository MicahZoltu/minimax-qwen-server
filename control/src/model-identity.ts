export const TELA_MODEL = "tela" as const;

export type ModelId = typeof TELA_MODEL;

export const MODEL_IDS: readonly ModelId[] = [TELA_MODEL];

export type TunnelName = ModelId;
