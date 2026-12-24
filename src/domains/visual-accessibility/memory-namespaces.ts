/**
 * Memory namespaces for the visual-accessibility domain (#1716).
 *
 * HybridMemoryBackend reads from its default namespace unless a namespace is
 * given, so every get, delete and search must pass the same namespace its
 * matching write used. These constants keep the two sides in step.
 */

import type { RetrieveOptions } from '../../kernel/interfaces.js';

/** Baselines, diffs and screenshots written by VisualRegressionService. */
export const VISUAL_REGRESSION_NAMESPACE = 'visual-regression';

/** Everything else this domain stores: tester baselines, caches, reports, state. */
export const VISUAL_ACCESSIBILITY_NAMESPACE = 'visual-accessibility';

/** Read options for VISUAL_REGRESSION_NAMESPACE. */
export const VISUAL_REGRESSION_READ: RetrieveOptions = { namespace: VISUAL_REGRESSION_NAMESPACE };

/** Read options for VISUAL_ACCESSIBILITY_NAMESPACE. */
export const VISUAL_ACCESSIBILITY_READ: RetrieveOptions = { namespace: VISUAL_ACCESSIBILITY_NAMESPACE };
