/**
 * #1756: with `npm install --omit=optional` the @ruvector/attention platform
 * binary is missing and require('@ruvector/attention') throws. The fleet must
 * still start: every coordinator that wants flash attention continues without
 * it, and health reports native attention as unavailable with the reason.
 *
 * The native load is simulated with __reloadNativeAttentionForTests; the real
 * loader is restored after each test, so a normal install keeps using native
 * attention (asserted below).
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  __reloadNativeAttentionForTests,
  createQEFlashAttention,
  getNativeAttentionStatus,
  isAttentionAvailable,
  NativeAttentionUnavailableError,
  QEFlashAttention,
  tryCreateQEFlashAttention,
} from '../../../../src/integrations/ruvector/attention-wrapper';
import { initializeFlashAttention } from '../../../../src/domains/quality-assessment/coordinator-rl-integration';
import { QualityAssessmentCoordinator } from '../../../../src/domains/quality-assessment/coordinator';
import { SecurityComplianceCoordinator } from '../../../../src/domains/security-compliance/coordinator';
import { VisualAccessibilityCoordinator } from '../../../../src/domains/visual-accessibility/coordinator';
import { RuVectorServiceProvider } from '../../../../src/integrations/ruvector/provider';
import { handleAQEHealth } from '../../../../src/mcp/handlers/core-handlers';
import { PatternLearnerService } from '../../../../src/domains/defect-intelligence/services/pattern-learner';
import { CodeIntelligenceCoordinator } from '../../../../src/domains/code-intelligence/coordinator';
import {
  __reloadNativeGnnForTests,
  getNativeGnnStatus,
  isGNNAvailable,
} from '../../../../src/integrations/ruvector/gnn-wrapper';
import { createCoordinatorTestContext, resetTestContext } from '../../domains/coordinator-test-utils';

const MISSING_BINARY = "Cannot find module '@ruvector/attention-linux-x64-gnu'";

function simulateOmitOptional(): void {
  __reloadNativeAttentionForTests(() => {
    throw new Error(`${MISSING_BINARY}\nRequire stack:\n- /somewhere/node_modules/@ruvector/attention/index.js`);
  });
}

const MISSING_GNN = "Cannot find module '@ruvector/gnn-linux-x64-gnu'";

afterEach(() => {
  __reloadNativeAttentionForTests(); // real loaders
  __reloadNativeGnnForTests();
});

describe('#1756 native attention status', () => {
  it('uses the native module on a normal install', async () => {
    expect(isAttentionAvailable()).toBe(true);
    expect(getNativeAttentionStatus()).toEqual({ available: true, reason: null });
    const attn = await tryCreateQEFlashAttention('test-similarity');
    expect(attn).toBeInstanceOf(QEFlashAttention);
    attn?.dispose();
  });

  it('reports unavailable with the first line of the load error when the binary is missing', () => {
    simulateOmitOptional();
    expect(isAttentionAvailable()).toBe(false);
    expect(getNativeAttentionStatus()).toEqual({ available: false, reason: MISSING_BINARY });
  });

  it('treats a module without FlashAttention as unavailable', () => {
    __reloadNativeAttentionForTests(() => ({}));
    expect(getNativeAttentionStatus()).toEqual({
      available: false,
      reason: '@ruvector/attention loaded but does not export FlashAttention',
    });
  });

  it('createQEFlashAttention still throws a typed error; tryCreate returns null', async () => {
    simulateOmitOptional();
    await expect(createQEFlashAttention('test-similarity')).rejects.toBeInstanceOf(NativeAttentionUnavailableError);
    await expect(createQEFlashAttention('test-similarity')).rejects.toThrow(MISSING_BINARY);
    await expect(tryCreateQEFlashAttention('test-similarity')).resolves.toBeNull();
  });

  it('quality-assessment initializeFlashAttention returns undefined instead of throwing', async () => {
    simulateOmitOptional();
    await expect(initializeFlashAttention()).resolves.toBeUndefined();
  });

  it('provider.getFlashAttention returns null when the module is missing', async () => {
    simulateOmitOptional();
    RuVectorServiceProvider.resetInstance();
    const provider = RuVectorServiceProvider.getInstance({ flashAttentionEnabled: true });
    try {
      await expect(provider.getFlashAttention('test-similarity')).resolves.toBeNull();
    } finally {
      RuVectorServiceProvider.resetInstance();
    }
  });
});

describe('#1756 coordinators start without native attention', () => {
  const off = {
    enableMinCutAwareness: false,
    enableConsensus: false,
  };

  it('quality-assessment initializes with flash attention enabled', async () => {
    simulateOmitOptional();
    const ctx = createCoordinatorTestContext();
    const coord = new QualityAssessmentCoordinator(ctx.eventBus, ctx.memory, ctx.agentCoordinator, {
      ...off,
      enableRLThresholdTuning: false,
      enableSONAPatternLearning: false,
      enableClaimVerification: false,
      enableFlashAttention: true,
    });
    await expect(coord.initialize()).resolves.toBeUndefined();
    await coord.dispose();
    resetTestContext(ctx);
  });

  it('security-compliance initializes with flash attention enabled', async () => {
    simulateOmitOptional();
    const ctx = createCoordinatorTestContext();
    const coord = new SecurityComplianceCoordinator(ctx.eventBus, ctx.memory, ctx.agentCoordinator, {
      ...off,
      enableDQN: false,
      enableFlashAttention: true,
    });
    await expect(coord.initialize()).resolves.toBeUndefined();
    await coord.dispose();
    resetTestContext(ctx);
  });

  it('visual-accessibility initializes with flash attention enabled', async () => {
    simulateOmitOptional();
    const ctx = createCoordinatorTestContext();
    const coord = new VisualAccessibilityCoordinator(ctx.eventBus, ctx.memory, ctx.agentCoordinator, {
      ...off,
      enableA2C: false,
      enableFlashAttention: true,
    });
    await expect(coord.initialize()).resolves.toBeUndefined();
    await coord.dispose();
    resetTestContext(ctx);
  });
});

describe('#1756 defect pattern learner without native attention', () => {
  const defects = [
    { id: 'd1', title: 'null deref in parser', description: 'crash on empty input', tags: ['parser'] },
    { id: 'd2', title: 'null deref in lexer', description: 'crash on empty input', tags: ['parser'] },
  ];
  const embedder = { embed: async () => Array.from({ length: 8 }, (_, i) => i / 8) };

  it('constructs without an unhandled rejection and reports attention unavailable', async () => {
    simulateOmitOptional();
    const ctx = createCoordinatorTestContext();
    const learner = new PatternLearnerService(ctx.memory, { enableFlashAttention: true, embedder } as never);
    await new Promise((r) => setTimeout(r, 0));
    expect(learner.getFlashAttentionStatus().available).toBe(false);

    // Semantic clustering needs attention: an explicit error, not a fake cluster.
    const semantic = await learner.clusterDefects({ defects, method: 'semantic' });
    expect(semantic.success).toBe(false);
    if (!semantic.success) expect(semantic.error.message).toContain(MISSING_BINARY);

    // Clustering that does not use attention still works.
    const behavioral = await learner.clusterDefects({ defects, method: 'behavioral' });
    expect(behavioral.success).toBe(true);
    resetTestContext(ctx);
  });
});

describe('#1756 code-intelligence without native GNN', () => {
  it('uses native GNN on a normal install', () => {
    expect(isGNNAvailable()).toBe(true);
    expect(getNativeGnnStatus()).toEqual({ available: true, reason: null });
  });

  it('initializes with GNN enabled and reports GNN unavailable with the reason', async () => {
    __reloadNativeGnnForTests(() => {
      throw new Error(`${MISSING_GNN}\nRequire stack:\n- x`);
    });
    expect(getNativeGnnStatus()).toEqual({ available: false, reason: MISSING_GNN });
    const ctx = createCoordinatorTestContext();
    const coord = new CodeIntelligenceCoordinator(ctx.eventBus, ctx.memory, ctx.agentCoordinator, {
      enableLearning: false,
      publishEvents: false,
      enableSONA: false,
      enableHypergraph: false,
      enableMinCutAwareness: false,
      enableConsensus: false,
      enableMetricCollector: false,
      enableGNN: true,
    } as never);
    await expect(coord.initialize()).resolves.toBeUndefined();
    await coord.dispose();
    resetTestContext(ctx);
  });
});

describe('#1756 aqe_health reports native module status', () => {
  it('states that native attention is unavailable, with the reason', async () => {
    simulateOmitOptional();
    const result = await handleAQEHealth();
    expect(result.success).toBe(true);
    expect(result.data?.nativeAttention).toEqual({ available: false, reason: MISSING_BINARY });
    expect(result.data?.nativeGnn).toEqual({ available: true, reason: null });
  });

  it('states that native GNN is unavailable, with the reason', async () => {
    __reloadNativeGnnForTests(() => {
      throw new Error(MISSING_GNN);
    });
    const result = await handleAQEHealth();
    expect(result.data?.nativeGnn).toEqual({ available: false, reason: MISSING_GNN });
  });

  it('states that native attention is available on a normal install', async () => {
    const result = await handleAQEHealth();
    expect(result.data?.nativeAttention).toEqual({ available: true, reason: null });
  });
});
