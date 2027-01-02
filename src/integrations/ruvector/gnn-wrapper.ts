/**
 * QE Wrapper for @ruvector/gnn
 *
 * This wrapper provides QE-specific interface on top of @ruvector/gnn (Rust/NAPI).
 * Maintains backward compatibility with existing QE HNSW code while leveraging
 * the high-performance Rust implementation with differentiable search and GNN layers.
 *
 * @module integrations/ruvector/gnn-wrapper
 */

import type {
  IEmbedding,
  IHNSWConfig,
  EmbeddingNamespace,
  ISearchOptions,
} from '../embeddings/base/types';
import { safeJsonParse } from '../../shared/safe-json.js';
import { isDeterministicDitherEnabled } from './feature-flags.js';
import { applyDither } from './dither-adapter.js';
import type { DitheredResult, DitherOptions } from './dither-adapter.js';
import type { NativeModuleStatus } from './attention-wrapper.js';

// Lazy-load @ruvector/gnn native bindings (may not be available on all platforms)
// Follows the pattern in kernel/unified-memory-hnsw.ts (lines 22-35)
let _RuvectorLayer: any = null;
let _TensorCompress: any = null;
let _differentiableSearch: any = null;
let _hierarchicalForward: any = null;
let _getCompressionLevel: any = null;
let _init: any = null;
let _gnnAvailable = false;
let _gnnLoadError: string | null = null;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const defaultGnnLoader = (): any => require('@ruvector/gnn');

function loadNativeGnn(loader: () => any): void {
  _RuvectorLayer = _TensorCompress = _differentiableSearch = null;
  _hierarchicalForward = _getCompressionLevel = _init = null;
  _gnnAvailable = false;
  _gnnLoadError = null;
  try {
    const gnn = loader();
    _RuvectorLayer = gnn.RuvectorLayer;
    _TensorCompress = gnn.TensorCompress;
    _differentiableSearch = gnn.differentiableSearch;
    _hierarchicalForward = gnn.hierarchicalForward;
    _getCompressionLevel = gnn.getCompressionLevel;
    _init = gnn.init;
    _gnnAvailable = true;
  } catch (error) {
    // @ruvector/gnn not available — wrapper methods will throw clear errors.
    // Keep the first line of the reason for health reports (#1756).
    const msg = error instanceof Error ? error.message : String(error);
    _gnnLoadError = (msg.split('\n')[0] || 'unknown error').slice(0, 300);
  }
}

loadNativeGnn(defaultGnnLoader);

/**
 * Test hook: re-run the native load with a custom loader (or the real one).
 * @internal
 */
export function __reloadNativeGnnForTests(loader?: () => unknown): void {
  loadNativeGnn((loader as () => any) ?? defaultGnnLoader);
}

/** Check if native GNN module is available */
export function isGNNAvailable(): boolean {
  return _gnnAvailable;
}

/** Native GNN availability plus the load failure reason, for health reports. */
export function getNativeGnnStatus(): NativeModuleStatus {
  return { available: _gnnAvailable, reason: _gnnAvailable ? null : _gnnLoadError };
}

function requireGNN(): void {
  if (!_gnnAvailable) {
    throw new Error(
      '@ruvector/gnn native module is not available on this platform. ' +
      'Install the appropriate optional dependency for your platform, ' +
      'or use a platform where pre-built binaries are available.'
    );
  }
}

/** CompressionLevelConfig type compatible with @ruvector/gnn */
export interface CompressionLevelConfig {
  levelType: string;
  scale?: number;
  subvectors?: number;
  centroids?: number;
  outlierThreshold?: number;
  threshold?: number;
}

/** SearchResult type compatible with @ruvector/gnn */
export interface SearchResult {
  indices: number[];
  weights: number[];
}

// ============================================================================
// Initialize @ruvector/gnn
// ============================================================================

let gnnInitialized = false;

/**
 * Initialize @ruvector/gnn (call once at startup)
 */
export function initGNN(): string {
  if (!gnnInitialized) {
    requireGNN();
    const result = _init();
    gnnInitialized = true;
    return result;
  }
  return '@ruvector/gnn already initialized';
}

// ============================================================================
// QE-Specific Types
// ============================================================================

/**
 * Differentiable search result with soft weights
 */
export interface QEDifferentiableResult {
  /** Indices of top-k candidates */
  indices: number[];
  /** Soft weights for top-k candidates (sums to 1) */
  weights: number[];
}

/**
 * GNN layer configuration
 */
export interface QEGNNLayerConfig {
  /** Input dimension */
  inputDim: number;
  /** Hidden dimension */
  hiddenDim: number;
  /** Number of attention heads */
  heads: number;
  /** Dropout rate */
  dropout: number;
}

/**
 * Compression level for adaptive embedding compression
 */
export type QECompressionLevel =
  | 'none'
  | 'half'
  | 'pq8'
  | 'pq4'
  | 'binary';

/**
 * Compressed tensor metadata
 */
export interface QECompressedTensor {
  /** Original dimension */
  dimension: number;
  /** Compression level */
  level: QECompressionLevel;
  /** Compressed data (JSON string from @ruvector/gnn) */
  data: string;
  /** Access frequency (0-1) */
  accessFreq: number;
}

// ============================================================================
// HNSW Index Wrapper using @ruvector/gnn
// ============================================================================

/**
 * QE HNSW Index wrapper for @ruvector/gnn
 *
 * Provides backward-compatible interface while using @ruvector/gnn's
 * differentiable search and GNN capabilities.
 */
export class QEGNNEmbeddingIndex {
  private indexes: Map<EmbeddingNamespace, Map<number, IEmbedding>>;
  private config: IHNSWConfig;
  private nextId: Map<EmbeddingNamespace, number>;
  private gnnLayers: Map<string, any>;
  private compressor: any;

  constructor(config: Partial<IHNSWConfig> = {}) {
    this.config = {
      M: config.M || 16,
      efConstruction: config.efConstruction || 200,
      efSearch: config.efSearch || 50,
      dimension: config.dimension || 384,
      metric: config.metric || 'cosine',
      quantization: config.quantization || 'none',
    };

    this.indexes = new Map();
    this.nextId = new Map();
    this.gnnLayers = new Map();

    requireGNN();
    this.compressor = new _TensorCompress();

    // Initialize @ruvector/gnn if not already done
    initGNN();
  }

  /**
   * Initialize index for a namespace
   */
  initializeIndex(namespace: EmbeddingNamespace): void {
    if (!this.indexes.has(namespace)) {
      this.indexes.set(namespace, new Map());
      this.nextId.set(namespace, 0);
    }
  }

  /**
   * Add embedding to index
   */
  addEmbedding(embedding: IEmbedding, id?: number): number {
    const namespace = embedding.namespace;

    if (!this.indexes.has(namespace)) {
      this.initializeIndex(namespace);
    }

    const index = this.indexes.get(namespace)!;
    const actualId = id ?? this.nextId.get(namespace)!;
    if (id === undefined) {
      this.nextId.set(namespace, actualId + 1);
    }

    index.set(actualId, embedding);
    return actualId;
  }

  /**
   * Add multiple embeddings to index
   */
  addEmbeddingsBatch(
    embeddings: Array<{ embedding: IEmbedding; id?: number }>
  ): number[] {
    const ids: number[] = [];

    for (const item of embeddings) {
      const id = this.addEmbedding(item.embedding, item.id);
      ids.push(id);
    }

    return ids;
  }

  /**
   * Search for similar embeddings using @ruvector/gnn's differentiable search
   */
  search(
    query: IEmbedding,
    options: ISearchOptions = {}
  ): Array<{ id: number; distance: number }> {
    const namespace = options.namespace || query.namespace;

    if (!this.indexes.has(namespace)) {
      return [];
    }

    const index = this.indexes.get(namespace)!;
    const k = options.limit || 10;

    // Convert embeddings to vectors for differentiable search
    const candidates: Array<{ id: number; vector: number[] }> = [];
    for (const [id, embedding] of index.entries()) {
      candidates.push({
        id,
        vector: Array.from(embedding.vector),
      });
    }

    if (candidates.length === 0) {
      return [];
    }

    // Use @ruvector/gnn's differentiable search
    // IMPORTANT: Native bindings require Float32Array, not plain arrays
    // Type assertions needed because TypeScript types say number[] but runtime requires Float32Array
    const queryFloat32 = new Float32Array(query.vector);
    const candidateFloat32s = candidates.map((c) => new Float32Array(c.vector));

    const result = _differentiableSearch(
      queryFloat32 as unknown as number[],
      candidateFloat32s as unknown as number[][],
      Math.min(k, candidates.length),
      1.0 // temperature
    );

    // Map indices back to IDs and convert weights to distances
    return result.indices.map((idx: number, i: number) => ({
      id: candidates[idx]?.id ?? idx,
      // Convert soft weight to distance (higher weight = lower distance)
      distance: 1 - result.weights[i],
    }));
  }

  /**
   * Differentiable search with soft weights (gradient-friendly)
   *
   * Returns soft weights instead of hard distances, useful for RL gradients.
   */
  differentiableSearchWithWeights(
    query: IEmbedding,
    candidates: Array<{ id: number; embedding: IEmbedding }>,
    k: number,
    temperature: number = 1.0
  ): QEDifferentiableResult {
    // IMPORTANT: Native bindings require Float32Array, not plain arrays
    // Type assertions needed because TypeScript types say number[] but runtime requires Float32Array
    const queryVector = new Float32Array(query.vector);
    const candidateVectors = candidates.map((c) =>
      new Float32Array(c.embedding.vector)
    );

    const result = _differentiableSearch(
      queryVector as unknown as number[],
      candidateVectors as unknown as number[][],
      Math.min(k, candidates.length),
      temperature
    );

    return {
      indices: result.indices.map((idx: number) => candidates[idx]?.id ?? idx),
      weights: result.weights,
    };
  }

  /**
   * Hierarchical forward pass through GNN layers
   *
   * Processes embeddings through multiple GNN layers for hierarchical feature extraction.
   */
  hierarchicalForward(
    query: number[],
    layerEmbeddings: Array<Array<number[]>>,
    layerConfigs: QEGNNLayerConfig[]
  ): number[] {
    // Create GNN layers if not exist
    const layerKey = layerConfigs.map((c) => `${c.inputDim}-${c.hiddenDim}`).join(',');

    if (!this.gnnLayers.has(layerKey)) {
      const layers: any[] = [];
      for (const config of layerConfigs) {
        const layer = new _RuvectorLayer(
          config.inputDim,
          config.hiddenDim,
          config.heads,
          config.dropout
        );
        layers.push(layer);
      }
      // Store first layer for now (can extend to multiple layers)
      this.gnnLayers.set(layerKey, layers[0]);
    }

    const layer = this.gnnLayers.get(layerKey)!;

    // Convert to format expected by @ruvector/gnn
    const gnnLayerJson = layer.toJson();

    // IMPORTANT: Native bindings require Float32Array, not plain arrays
    // Type assertions needed because TypeScript types say number[] but runtime requires Float32Array
    const queryFloat32 = new Float32Array(query);
    const layerEmbeddingsFloat32 = layerEmbeddings.map((layer) =>
      layer.map((emb) => new Float32Array(emb))
    );

    return Array.from(_hierarchicalForward(
      queryFloat32 as unknown as number[],
      layerEmbeddingsFloat32 as unknown as number[][][],
      [gnnLayerJson]
    ));
  }

  /**
   * Compress embedding based on access frequency
   *
   * Uses adaptive compression to optimize memory usage:
   * - Hot data (high access): no compression
   * - Warm data (medium access): half precision
   * - Cold data (low access): product quantization
   */
  compressEmbedding(
    embedding: IEmbedding,
    accessFreq: number
  ): QECompressedTensor {
    const rawLevel = _getCompressionLevel(accessFreq);
    // Map @ruvector/gnn compression levels to our QE type
    const levelMap: Record<string, QECompressionLevel> = {
      'none': 'none',
      'half': 'half',
      'pq8': 'pq8',
      'pq4': 'pq4',
      'binary': 'binary',
    };
    const level = levelMap[rawLevel] ?? 'none';

    // IMPORTANT: Native bindings require Float32Array, not plain arrays
    // Type assertions needed because TypeScript types say number[] but runtime requires Float32Array
    const vectorFloat32 = new Float32Array(embedding.vector);
    const compressed = this.compressor.compress(
      vectorFloat32 as unknown as number[],
      accessFreq
    );

    return {
      dimension: Array.from(embedding.vector).length,
      level,
      data: compressed,
      accessFreq,
    };
  }

  /**
   * Decompress embedding
   */
  decompressEmbedding(compressed: QECompressedTensor): IEmbedding {
    const vector = this.compressor.decompress(compressed.data);

    // Map @ruvector/gnn compression levels to IEmbedding quantization type
    const quantizationMap: Record<QECompressionLevel, 'none' | 'fp16' | 'int8' | 'binary'> = {
      'none': 'none',
      'half': 'fp16',
      'pq8': 'int8',
      'pq4': 'int8',
      'binary': 'binary',
    };

    return {
      vector,
      dimension: compressed.dimension as 256 | 384 | 512 | 768 | 1024 | 1536,
      namespace: 'code',
      text: '',
      timestamp: Date.now(),
      quantization: quantizationMap[compressed.level] ?? 'none',
    };
  }

  /**
   * Get compression level for access frequency
   */
  getCompressionLevelForFrequency(accessFreq: number): QECompressionLevel {
    requireGNN();
    return _getCompressionLevel(accessFreq) as QECompressionLevel;
  }

  /**
   * Get index statistics
   */
  getIndexStats(namespace: EmbeddingNamespace): {
    size: number;
    maxElements: number;
    dimension: number;
    metric: string;
  } | null {
    if (!this.indexes.has(namespace)) {
      return null;
    }

    const index = this.indexes.get(namespace)!;

    return {
      size: index.size,
      maxElements: 10000,
      dimension: this.config.dimension,
      metric: this.config.metric,
    };
  }

  /**
   * Clear index for namespace
   */
  clearIndex(namespace: EmbeddingNamespace): void {
    this.indexes.delete(namespace);
    this.nextId.delete(namespace);
  }

  /**
   * Clear all indexes
   */
  clearAll(): void {
    this.indexes.clear();
    this.nextId.clear();
  }

  /**
   * Resize index
   */
  resizeIndex(namespace: EmbeddingNamespace): void {
    // @ruvector/gnn doesn't require explicit resizing
    // This is a no-op for backward compatibility
  }

  /**
   * Set search parameter
   */
  setEfSearch(ef: number): void {
    this.config.efSearch = ef;
  }

  /**
   * Get current configuration
   */
  getConfig(): IHNSWConfig {
    return { ...this.config };
  }

  /**
   * Check if namespace is initialized
   */
  isInitialized(namespace: EmbeddingNamespace): boolean {
    return this.indexes.has(namespace);
  }

  /**
   * Get all initialized namespaces
   */
  getInitializedNamespaces(): EmbeddingNamespace[] {
    return Array.from(this.indexes.keys());
  }

  /**
   * Get number of elements in index
   */
  getSize(namespace: EmbeddingNamespace): number {
    return this.indexes.get(namespace)?.size ?? 0;
  }

  /**
   * Save index to file
   * Note: @ruvector/gnn uses JSON serialization for layers
   */
  async saveIndex(namespace: EmbeddingNamespace, path: string): Promise<void> {
    // Export embeddings as JSON
    const index = this.indexes.get(namespace);
    if (!index) {
      throw new Error(`Namespace ${namespace} not initialized`);
    }

    const data = Array.from(index.entries()).map(([id, emb]) => ({
      id,
      vector: Array.from(emb.vector),
      metadata: emb.metadata,
    }));

    const fs = await import('fs/promises');
    await fs.writeFile(path, JSON.stringify(data, null, 2));
  }

  /**
   * Load index from file
   */
  async loadIndex(namespace: EmbeddingNamespace, path: string): Promise<void> {
    const fs = await import('fs/promises');
    const content = await fs.readFile(path, 'utf-8');
    const data = safeJsonParse(content) as Array<{
      id: number;
      vector: number[];
      metadata?: unknown;
    }>;

    this.initializeIndex(namespace);

    for (const item of data) {
      const embedding: IEmbedding = {
        vector: item.vector,
        dimension: item.vector.length as 256 | 384 | 512 | 768 | 1024 | 1536,
        namespace,
        text: '',
        timestamp: Date.now(),
        quantization: 'none',
        metadata: item.metadata as Record<string, unknown> | undefined,
      };
      this.addEmbedding(embedding, item.id);
    }
  }
}

/**
 * HNSW index factory for managing multiple indexes
 */
export class QEGNNIndexFactory {
  private static instances: Map<string, QEGNNEmbeddingIndex> = new Map();

  /**
   * Get or create an index instance
   */
  static getInstance(
    name: string,
    config?: Partial<IHNSWConfig>
  ): QEGNNEmbeddingIndex {
    if (!this.instances.has(name)) {
      this.instances.set(name, new QEGNNEmbeddingIndex(config));
    }
    return this.instances.get(name)!;
  }

  /**
   * Close an index instance
   */
  static closeInstance(name: string): void {
    const instance = this.instances.get(name);
    if (instance) {
      instance.clearAll();
      this.instances.delete(name);
    }
  }

  /**
   * Close all instances
   */
  static closeAll(): void {
    for (const instance of this.instances.values()) {
      instance.clearAll();
    }
    this.instances.clear();
  }
}

// ============================================================================
// GNN Layer Factory
// ============================================================================

/**
 * Factory for creating GNN layers
 */
export class GNNLayerFactory {
  private static layers: Map<string, any> = new Map();

  /**
   * Get or create a GNN layer
   */
  static getLayer(config: QEGNNLayerConfig): any {
    const key = `${config.inputDim}-${config.hiddenDim}-${config.heads}-${config.dropout}`;

    if (!this.layers.has(key)) {
      requireGNN();
      const layer = new _RuvectorLayer(
        config.inputDim,
        config.hiddenDim,
        config.heads,
        config.dropout
      );
      this.layers.set(key, layer);
    }

    return this.layers.get(key)!;
  }

  /**
   * Create layer from JSON
   */
  static layerFromJson(json: string): any {
    requireGNN();
    return _RuvectorLayer.fromJson(json);
  }

  /**
   * Clear cached layers
   */
  static clearCache(): void {
    this.layers.clear();
  }
}

// ============================================================================
// Tensor Compression Factory
// ============================================================================

/**
 * Factory for tensor compression operations
 */
export class TensorCompressionFactory {
  private static _compressor: any = null;
  private static get compressor(): any {
    if (!this._compressor) {
      requireGNN();
      this._compressor = new _TensorCompress();
    }
    return this._compressor;
  }

  /**
   * Compress tensor with specific level
   */
  static compressWithLevel(
    embedding: number[] | Float32Array,
    level: QECompressionLevel
  ): string {
    const config: CompressionLevelConfig = {
      levelType: level,
      scale: 1.0,
      subvectors: level === 'pq8' ? 8 : level === 'pq4' ? 16 : undefined,
      centroids: level === 'pq8' ? 256 : undefined,
      outlierThreshold: level === 'pq4' ? 3.0 : undefined,
      threshold: level === 'binary' ? 0.0 : undefined,
    };

    // IMPORTANT: Native bindings require Float32Array, not plain arrays
    // Type assertions needed because TypeScript types say number[] but runtime requires Float32Array
    const embeddingFloat32 = embedding instanceof Float32Array
      ? embedding
      : new Float32Array(embedding);

    return this.compressor.compressWithLevel(embeddingFloat32 as unknown as number[], config);
  }

  /**
   * Decompress tensor
   */
  static decompress(compressedJson: string): number[] {
    return this.compressor.decompress(compressedJson);
  }

  /**
   * Get compression level for frequency
   */
  static getLevel(accessFreq: number): QECompressionLevel {
    requireGNN();
    return _getCompressionLevel(accessFreq) as QECompressionLevel;
  }

  /**
   * Compress tensor with optional deterministic dithering (Task 1.4)
   *
   * When the `useDeterministicDither` feature flag is enabled, applies
   * golden-ratio dithered quantization as a post-processing step before
   * passing to the native compressor. This improves reconstruction quality
   * at low bit depths while guaranteeing cross-platform reproducibility.
   *
   * When the flag is disabled, behaves identically to `compressWithLevel`.
   *
   * @param embedding - Raw embedding vector
   * @param level - Compression level
   * @param ditherOptions - Optional dither configuration (seed, bitDepth override)
   * @returns Compressed data string, optionally with dither metadata
   */
  static compressWithDither(
    embedding: number[] | Float32Array,
    level: QECompressionLevel,
    ditherOptions?: Partial<DitherOptions>
  ): { compressed: string; ditherResult?: DitheredResult } {
    const embeddingFloat32 = embedding instanceof Float32Array
      ? embedding
      : new Float32Array(embedding);

    // Apply dithering if feature flag is enabled
    let ditherResult: DitheredResult | undefined;
    if (isDeterministicDitherEnabled()) {
      // Map compression level to a default bit depth
      const bitDepthMap: Record<QECompressionLevel, number> = {
        'none': 32,
        'half': 16,
        'pq8': 8,
        'pq4': 4,
        'binary': 1,
      };
      const bitDepth = ditherOptions?.bitDepth ?? bitDepthMap[level] ?? 8;
      const seed = ditherOptions?.seed ?? 0;

      ditherResult = applyDither(embeddingFloat32, bitDepth, seed);
    }

    // Compress using the standard path (native compressor)
    const compressed = this.compressWithLevel(
      ditherResult ? ditherResult.dequantized : embedding,
      level
    );

    return { compressed, ditherResult };
  }
}

// ============================================================================
// Re-exports from @ruvector/gnn for advanced users
// ============================================================================

// Lazy re-exports from @ruvector/gnn for advanced users
// These are getters so importing this module doesn't crash when the native binary is missing.
export function getRuvectorLayer() { requireGNN(); return _RuvectorLayer; }
export function getTensorCompress() { requireGNN(); return _TensorCompress; }
export function getDifferentiableSearch() { requireGNN(); return _differentiableSearch; }
export function getHierarchicalForward() { requireGNN(); return _hierarchicalForward; }
export function getGetCompressionLevel() { requireGNN(); return _getCompressionLevel; }
export function getInit() { requireGNN(); return _init; }

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Convert to Float32Array for @ruvector/gnn native bindings
 *
 * IMPORTANT: @ruvector/gnn native functions require Float32Array, not plain arrays.
 * This helper ensures proper type conversion.
 */
export function toFloat32Array(
  input: number[] | Float32Array | IEmbedding
): Float32Array {
  if (input instanceof Float32Array) {
    return input;
  }
  if ('vector' in input) {
    // IEmbedding
    if (input.vector instanceof Float32Array) {
      return input.vector;
    }
    return new Float32Array(input.vector);
  }
  // Plain number array
  return new Float32Array(input);
}

/**
 * Convert embedding to plain number array for @ruvector/gnn
 */
export function toNumberArray(
  embedding: IEmbedding | Float32Array | Int8Array | Uint8Array
): number[] {
  if ('vector' in embedding) {
    return Array.from(embedding.vector);
  }
  return Array.from(embedding);
}

/**
 * Convert plain number array to IEmbedding
 */
export function toIEmbedding(
  vector: number[],
  namespace: EmbeddingNamespace = 'code'
): IEmbedding {
  return {
    vector,
    dimension: vector.length as 256 | 384 | 512 | 768 | 1024 | 1536,
    namespace,
    text: '',
    timestamp: Date.now(),
    quantization: 'none',
  };
}

/**
 * Batch differentiable search for multiple queries
 */
export function batchDifferentiableSearch(
  queries: Array<number[] | Float32Array>,
  candidateEmbeddings: Array<number[] | Float32Array>,
  k: number,
  temperature: number = 1.0
): QEDifferentiableResult[] {
  const results: QEDifferentiableResult[] = [];

  // IMPORTANT: Native bindings require Float32Array, not plain arrays
  // Pre-convert candidates once for efficiency
  // Type assertions needed because TypeScript types say number[] but runtime requires Float32Array
  const candidatesFloat32 = candidateEmbeddings.map((c) =>
    c instanceof Float32Array ? c : new Float32Array(c)
  );

  for (const query of queries) {
    const queryFloat32 = query instanceof Float32Array ? query : new Float32Array(query);
    const result = _differentiableSearch(
      queryFloat32 as unknown as number[],
      candidatesFloat32 as unknown as number[][],
      k,
      temperature
    );
    results.push({
      indices: result.indices,
      weights: result.weights,
    });
  }

  return results;
}
