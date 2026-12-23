import { readFileSync, existsSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_CONFIG, DEFAULT_POLICY, DEFAULT_PROFILES, SYNTHETIC_MODEL_MAP } from './defaults.js';
import { CAPABILITIES } from '../types/index.js';
import type { EmberSynthConfig, NodeDefinition, NodeAuth, RoutingPolicy, RoutingProfile } from '../types/index.js';
import { log } from '../logger/index.js';

/** Parse a numeric value, using fallback only when the raw value is null/undefined/NaN/empty-string */
function num(raw: unknown, fallback: number): number {
  if (raw == null) return fallback;
  if (typeof raw === 'string' && raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isNaN(n) ? fallback : n;
}

/** #34: true/'true' give true and false/'false' give false; any other value keeps the fallback. */
function bool(raw: unknown, fallback: boolean): boolean {
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  return fallback;
}

const CONFIG_PATHS = [
  './embersynth.yaml',
  './embersynth.yml',
  './config/embersynth.yaml',
  './config/embersynth.yml',
];

/** Resolve env var references like ${VAR_NAME} or ${VAR_NAME:-default} */
function interpolateEnv(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, expr: string) => {
    // #21: like POSIX `:-`, use the fallback when the variable is unset OR
    // empty. Split on the first `:-` only, so the fallback may contain `:-`.
    const sep = expr.indexOf(':-');
    if (sep < 0) return process.env[expr.trim()] ?? '';
    const name = expr.slice(0, sep).trim();
    const fallback = expr.slice(sep + 2).trim();
    const envValue = process.env[name];
    return envValue === undefined || envValue === '' ? fallback : envValue;
  });
}

/** Deep-walk an object and interpolate all string values */
function interpolateDeep<T>(obj: T): T {
  if (typeof obj === 'string') return interpolateEnv(obj) as T;
  if (Array.isArray(obj)) return obj.map(interpolateDeep) as T;
  if (obj && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      result[k] = interpolateDeep(v);
    }
    return result as T;
  }
  return obj;
}

function normalizeAuth(raw: unknown): NodeAuth {
  if (!raw || typeof raw !== 'object') return { type: 'none' };
  const auth = raw as Record<string, unknown>;
  return {
    type: (auth.type as NodeAuth['type']) ?? 'none',
    token: auth.token as string | undefined,
    headerName: auth.headerName as string | undefined,
    headerValue: auth.headerValue as string | undefined,
  };
}

function normalizeNode(raw: Record<string, unknown>, index: number): NodeDefinition {
  return {
    id: (raw.id as string) ?? `node-${index}`,
    label: (raw.label as string) ?? `Node ${index}`,
    endpoint: (raw.endpoint as string) ?? 'http://localhost:8080',
    transport: (raw.transport as 'http' | 'https') ?? 'http',
    enabled: raw.enabled !== false,
    capabilities: ((raw.capabilities ?? []) as string[]) as NodeDefinition['capabilities'],
    tags: (raw.tags as string[]) ?? [],
    auth: normalizeAuth(raw.auth),
    health: {
      endpoint: (raw.health as Record<string, unknown>)?.endpoint as string ?? '/health',
      intervalMs: num((raw.health as Record<string, unknown>)?.intervalMs, 30_000),
      timeoutMs: num((raw.health as Record<string, unknown>)?.timeoutMs, 5_000),
      unhealthyAfter: num((raw.health as Record<string, unknown>)?.unhealthyAfter, 3),
    },
    timeout: {
      requestMs: num((raw.timeout as Record<string, unknown>)?.requestMs, 120_000),
      connectMs: num((raw.timeout as Record<string, unknown>)?.connectMs, 5_000),
    },
    priority: num(raw.priority, 10),
    modelId: raw.modelId as string | undefined,
    providerType: (raw.providerType as string) ?? 'openai-compatible',
    optimization: raw.optimization as NodeDefinition['optimization'],
  };
}

type ProfileBooleanKey = 'preferLowerPriority' | 'allowDegradedNodes' | 'synthesisRequired';
type ProfileNumberKey = 'maxLatencyMs' | 'maxStages';

/** A key that is absent, null or an empty string (an unset ${VAR}) stays unset so the routing default applies. */
function isUnsetValue(value: unknown): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

function describeValue(value: unknown): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value);
}

/**
 * #45: unlike the policy block, an invalid profile value throws instead of
 * falling back. A silently ignored allowDegradedNodes or maxLatencyMs changes
 * which nodes a synthetic model reaches, so the load (or hot reload) fails.
 */
function profileBoolean(raw: Record<string, unknown>, key: ProfileBooleanKey, name: string): boolean | undefined {
  const value = raw[key];
  if (isUnsetValue(value)) return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`${name}: ${key} must be true or false, got ${describeValue(value)}`);
}

function profileNumber(raw: Record<string, unknown>, key: ProfileNumberKey, name: string): number | undefined {
  const value = raw[key];
  if (isUnsetValue(value)) return undefined;
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;
  if (Number.isNaN(n)) throw new Error(`${name}: ${key} must be a number, got ${describeValue(value)}`);
  return n;
}

function normalizeProfile(raw: Record<string, unknown>, index: number): RoutingProfile {
  const name = raw.id != null ? `Profile "${String(raw.id)}"` : `Profile at index ${index}`;
  return {
    id: raw.id as string,
    label: (raw.label as string) ?? raw.id as string,
    description: raw.description as string | undefined,
    preferredCapabilities: raw.preferredCapabilities as RoutingProfile['preferredCapabilities'],
    requiredTags: raw.requiredTags as string[] | undefined,
    excludedTags: raw.excludedTags as string[] | undefined,
    maxLatencyMs: profileNumber(raw, 'maxLatencyMs', name),
    preferLowerPriority: profileBoolean(raw, 'preferLowerPriority', name),
    allowDegradedNodes: profileBoolean(raw, 'allowDegradedNodes', name),
    maxStages: profileNumber(raw, 'maxStages', name),
    synthesisRequired: profileBoolean(raw, 'synthesisRequired', name),
  };
}

/**
 * #34: coerce the YAML policy. ${VAR} interpolation always yields strings, so
 * maxRetries "2" would make `maxRetries + 1` the string "21" and "false" would
 * be truthy. Unknown keys are dropped; evidenceMaxLength stays absent unless numeric.
 */
function normalizePolicy(rawPolicy: unknown): RoutingPolicy {
  const raw = rawPolicy && typeof rawPolicy === 'object' ? (rawPolicy as Record<string, unknown>) : {};
  const retries = num(raw.maxRetries, DEFAULT_POLICY.maxRetries);
  const policy: RoutingPolicy = {
    fallbackEnabled: bool(raw.fallbackEnabled, DEFAULT_POLICY.fallbackEnabled),
    maxRetries: Number.isFinite(retries) ? Math.max(0, Math.floor(retries)) : DEFAULT_POLICY.maxRetries,
    retryDelayMs: num(raw.retryDelayMs, DEFAULT_POLICY.retryDelayMs),
    requireHealthy: bool(raw.requireHealthy, DEFAULT_POLICY.requireHealthy),
    evidenceCompression: bool(raw.evidenceCompression, DEFAULT_POLICY.evidenceCompression),
  };
  const evidenceMaxLength = num(raw.evidenceMaxLength, Number.NaN);
  if (!Number.isNaN(evidenceMaxLength)) policy.evidenceMaxLength = evidenceMaxLength;
  return policy;
}

function validateConfig(config: EmberSynthConfig): string[] {
  const warnings: string[] = [];
  const validCapabilities = new Set(CAPABILITIES);
  const seenIds = new Set<string>();

  for (const node of config.nodes) {
    if (seenIds.has(node.id)) {
      warnings.push(`Duplicate node ID: "${node.id}" — later definition will be dropped`);
    }
    seenIds.add(node.id);

    for (const cap of node.capabilities) {
      if (!validCapabilities.has(cap)) {
        warnings.push(`Node "${node.id}": unknown capability "${cap}"`);
      }
    }
    if (!['http', 'https'].includes(node.transport)) {
      warnings.push(`Node "${node.id}": unknown transport "${node.transport}"`);
    }
    if (!['none', 'bearer', 'header'].includes(node.auth.type)) {
      warnings.push(`Node "${node.id}": unknown auth type "${node.auth.type}"`);
    }
  }
  
  const profileIds = new Set(config.profiles.map(p => p.id));
  for (const [model, profileId] of Object.entries(config.syntheticModels)) {
    if (!profileIds.has(profileId)) {
      warnings.push(`Synthetic model "${model}": references unknown profile "${profileId}"`);
    }
  }
  
  return warnings;
}

/** Return the first config file path that exists, or undefined */
export function resolveConfigPath(configPath?: string): string | undefined {
  if (configPath) return existsSync(configPath) ? configPath : undefined;
  return CONFIG_PATHS.find((p) => existsSync(p));
}

/**
 * #13: carry the optional server.logLevel and server.watch keys across from
 * the YAML file. A key that is absent (or has an unusable value) stays absent.
 * watch also accepts the string 'true' that ${VAR:-true} interpolation yields.
 */
function optionalServerFields(
  serverRaw: Record<string, unknown>,
): Pick<EmberSynthConfig['server'], 'logLevel' | 'watch'> {
  const fields: Pick<EmberSynthConfig['server'], 'logLevel' | 'watch'> = {};
  const logLevel = serverRaw.logLevel;
  if (typeof logLevel === 'string') fields.logLevel = logLevel;
  if (serverRaw.watch === true || serverRaw.watch === 'true') fields.watch = true;
  return fields;
}

/**
 * The built-in fusion-* models whose target profile the config defines. A
 * YAML profile list replaces the defaults, and a built-in model pointing at a
 * profile it dropped could never route: it would be listed by /v1/models and
 * fail check-config. Mappings written in the YAML are kept as they are.
 */
function builtInSyntheticModels(profiles: RoutingProfile[]): Record<string, string> {
  const profileIds = new Set(profiles.map((p) => p.id));
  return Object.fromEntries(Object.entries(SYNTHETIC_MODEL_MAP).filter(([, profileId]) => profileIds.has(profileId)));
}

export interface ConfigLoadReport {
  /** The config exactly as loadConfig returns it, with later duplicate node definitions dropped. */
  config: EmberSynthConfig;
  /** The id of every dropped node definition, in file order (an id defined three times appears twice). */
  duplicateNodeIds: string[];
}

export function loadConfig(configPath?: string): EmberSynthConfig {
  return loadConfigWithReport(configPath).config;
}

/**
 * Load the config and also report what the load silently fixed up, so
 * check-config can fail on it while the server keeps loading such a config
 * with only a warning.
 */
export function loadConfigWithReport(configPath?: string): ConfigLoadReport {
  if (configPath && !existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  let rawConfig: Record<string, unknown> | null = null;

  // Try explicit path first, then search defaults
  const paths = configPath ? [configPath] : CONFIG_PATHS;

  for (const p of paths) {
    if (existsSync(p)) {
      const content = readFileSync(p, 'utf-8');
      rawConfig = interpolateDeep(parseYaml(content)) as Record<string, unknown>;
      break;
    }
  }

  // Apply env var overrides
  // #21: an empty or whitespace-only EMBERSYNTH_HOST counts as unset, like EMBERSYNTH_PORT.
  const envHost = process.env.EMBERSYNTH_HOST?.trim() || undefined;
  const envPort = process.env.EMBERSYNTH_PORT;

  const serverRaw = (rawConfig?.server as Record<string, unknown>) ?? {};

  const profiles = rawConfig?.profiles
    ? (rawConfig.profiles as Record<string, unknown>[]).map(normalizeProfile)
    : DEFAULT_PROFILES;

  const config: EmberSynthConfig = {
    server: {
      // #21: an empty YAML host falls back too; Bun.serve binds every interface for ''.
      host: envHost ?? ((serverRaw.host as string) || DEFAULT_CONFIG.server.host),
      port: envPort ? num(parseInt(envPort, 10), DEFAULT_CONFIG.server.port) : num(serverRaw.port, DEFAULT_CONFIG.server.port),
      ...optionalServerFields(serverRaw),
    },
    nodes: rawConfig?.nodes
      ? (rawConfig.nodes as Record<string, unknown>[]).map(normalizeNode)
      : DEFAULT_CONFIG.nodes,
    profiles,
    policy: normalizePolicy(rawConfig?.policy),
    syntheticModels: {
      ...builtInSyntheticModels(profiles),
      ...((rawConfig?.syntheticModels as Record<string, string>) ?? {}),
    },
  };

  const warnings = validateConfig(config);
  for (const w of warnings) {
    log.warn('config validation', { warning: w });
  }

  // Deduplicate nodes — keep first occurrence of each ID
  const seenNodeIds = new Set<string>();
  const duplicateNodeIds: string[] = [];
  config.nodes = config.nodes.filter((node) => {
    if (seenNodeIds.has(node.id)) {
      duplicateNodeIds.push(node.id);
      return false;
    }
    seenNodeIds.add(node.id);
    return true;
  });

  return { config, duplicateNodeIds };
}

export function resolveProfileFromModel(
  modelId: string,
  config: EmberSynthConfig,
): RoutingProfile | null {
  const profileId = config.syntheticModels[modelId];
  if (!profileId) return null;
  return config.profiles.find((p) => p.id === profileId) ?? null;
}

