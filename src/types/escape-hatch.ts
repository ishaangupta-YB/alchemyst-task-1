/**
 * Escape hatch for the rare case where TypeScript cannot express a value.
 * The assignment permits one documented "any" escape hatch. This module is
 * intentionally the only place that exports `any`; all other modules import
 * `UnknownValue` here when absolutely necessary. Currently no code uses it.
 */
export type UnknownValue = unknown;
