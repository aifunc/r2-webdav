import { DEFAULT_SIDECAR_PREFIX, resolveSidecarPrefix } from './sidecar-format.js';
import type { Env, SidecarConfig } from './types';

export { DEFAULT_SIDECAR_PREFIX };
export const DEFAULT_SIDECAR_CONFIG = { sidecarPrefix: DEFAULT_SIDECAR_PREFIX };

export function getSidecarPrefix(sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG): string {
	return sidecarConfig.sidecarPrefix;
}

export function resolveSidecarConfig(env: Pick<Env, 'SIDECAR_PREFIX'> | { SIDECAR_PREFIX?: string }): SidecarConfig {
	return { sidecarPrefix: resolveSidecarPrefix(env.SIDECAR_PREFIX) };
}
