import type { MigrationStep } from './migrate';
import { MIGRATION_STEPS } from './migrations';

/** The component chunk format version brs-js writes. */
export const COMPONENT_CHUNK_FORMAT_VERSION = 1;

/** The brick chunk format version brs-js writes. */
export const BRICK_CHUNK_FORMAT_VERSION = 1;

/** The wire chunk format version brs-js writes. */
export const WIRE_CHUNK_FORMAT_VERSION = 1;

/** The entity chunk format version brs-js writes. */
export const ENTITY_CHUNK_FORMAT_VERSION = 1;

/** The version of a component type in the current format: the version the
 * latest step that names the type brings it to, else 1. */
export function componentVersion(
  type: string,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): number {
  for (let i = steps.length - 1; i >= 0; i--) {
    const v = steps[i].componentVersions?.[type];
    if (v !== undefined) return v;
  }
  return 1;
}
