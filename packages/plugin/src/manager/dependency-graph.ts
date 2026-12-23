import { satisfiesRange } from '../compatibility';
import type { DesiredPluginState } from '../supply/state-store';
import { stableSerialize } from './desired-state';

export type DependencyEdge =
  | { from: string; to: string; kind: 'manifest'; range: string }
  | { from: string; to: string; kind: 'service'; serviceId: string };

export interface DependencyCycle {
  nodes: string[];
  edges: DependencyEdge[];
}

export interface DependencyBlocker {
  kind: 'manifest-missing' | 'manifest-disabled' | 'manifest-version' | 'service-missing' | 'service-conflict';
  dependencyId?: string;
  serviceId?: string;
  expectedRange?: string;
  actualVersion?: string;
  providers?: string[];
}

export interface DependencyNode {
  id: string;
  desired: DesiredPluginState;
  edges: DependencyEdge[];
  blockers: DependencyBlocker[];
  cycle?: DependencyCycle;
}

export interface DependencyGraph {
  nodes: Map<string, DependencyNode>;
  edges: DependencyEdge[];
  cycles: DependencyCycle[];
  activationOrder: string[];
  dependencyRevision(pluginId: string): string;
  dependentsOf(pluginIds: Iterable<string>): Set<string>;
  closureForProviders(pluginIds: Iterable<string>): Set<string>;
}

export function buildDependencyGraph(records: Record<string, DesiredPluginState>): DependencyGraph {
  const enabled = Object.values(records).filter((record) => record.enabled);
  const providers = new Map<string, string[]>();
  for (const record of enabled) {
    for (const serviceId of record.manifest.services?.provided ?? []) mapArray(providers, serviceId).push(record.id);
  }
  for (const ids of providers.values()) ids.sort();

  const nodes = new Map<string, DependencyNode>();
  const edges: DependencyEdge[] = [];
  for (const desired of Object.values(records).sort((left, right) => left.id.localeCompare(right.id))) {
    const node: DependencyNode = { id: desired.id, desired, edges: [], blockers: [] };
    nodes.set(desired.id, node);
    if (!desired.enabled) continue;
    for (const [dependencyId, range] of dependencies(desired.manifest.dependencies)) {
      const dependency = records[dependencyId];
      if (!dependency) node.blockers.push({ kind: 'manifest-missing', dependencyId, expectedRange: range });
      else if (!dependency.enabled)
        node.blockers.push({ kind: 'manifest-disabled', dependencyId, expectedRange: range });
      else if (!satisfiesRange(dependency.version, range)) {
        node.blockers.push({
          kind: 'manifest-version',
          dependencyId,
          expectedRange: range,
          actualVersion: dependency.version,
        });
      } else addEdge(node, edges, { from: desired.id, to: dependencyId, kind: 'manifest', range });
    }
    for (const serviceId of desired.manifest.services?.required ?? []) {
      const candidates = providers.get(serviceId) ?? [];
      if (candidates.length === 0) node.blockers.push({ kind: 'service-missing', serviceId });
      else if (candidates.length > 1)
        node.blockers.push({ kind: 'service-conflict', serviceId, providers: candidates });
      else addEdge(node, edges, { from: desired.id, to: candidates[0]!, kind: 'service', serviceId });
    }
  }

  const cycles = findCycles(nodes);
  for (const cycle of cycles) for (const id of cycle.nodes.slice(0, -1)) nodes.get(id)!.cycle ??= cycle;
  const activationOrder = topologicalOrder(nodes);
  const reverse = reverseEdges(edges);
  return {
    nodes,
    edges,
    cycles,
    activationOrder,
    dependencyRevision(pluginId) {
      const node = nodes.get(pluginId);
      return stableSerialize({
        blockers: node?.blockers ?? [],
        cycle: node?.cycle,
        dependencies: node?.edges.map((edge) => ({ edge, desired: records[edge.to]?.updatedAt })) ?? [],
      });
    },
    dependentsOf(pluginIds) {
      return traverseReverse(reverse, pluginIds, false);
    },
    closureForProviders(pluginIds) {
      return traverseReverse(reverse, pluginIds, true);
    },
  };
}

function dependencies(value: Record<string, string> | string[] | undefined): [string, string][] {
  if (!value) return [];
  return (Array.isArray(value) ? value.map((id) => [id, '*'] as [string, string]) : Object.entries(value)).sort(
    ([left], [right]) => left.localeCompare(right),
  );
}

function addEdge(node: DependencyNode, all: DependencyEdge[], edge: DependencyEdge): void {
  if (
    node.edges.some(
      (existing) => existing.to === edge.to && existing.kind === edge.kind && edgeLabel(existing) === edgeLabel(edge),
    )
  )
    return;
  node.edges.push(edge);
  all.push(edge);
}

function findCycles(nodes: Map<string, DependencyNode>): DependencyCycle[] {
  const cycles: DependencyCycle[] = [];
  const seen = new Set<string>();
  const active = new Map<string, number>();
  const nodePath: string[] = [];
  const edgePath: DependencyEdge[] = [];
  const visit = (id: string) => {
    const cycleStart = active.get(id);
    if (cycleStart !== undefined) {
      const cycleEdges = edgePath.slice(cycleStart);
      const cycleNodes = [...nodePath.slice(cycleStart), id];
      const normalized = normalizeCycle(cycleNodes, cycleEdges);
      const key = stableSerialize(normalized);
      if (!cycles.some((entry) => stableSerialize(entry) === key)) cycles.push(normalized);
      return;
    }
    if (seen.has(id)) return;
    active.set(id, nodePath.length);
    nodePath.push(id);
    for (const edge of [...(nodes.get(id)?.edges ?? [])].sort(compareEdges)) {
      edgePath.push(edge);
      visit(edge.to);
      edgePath.pop();
    }
    nodePath.pop();
    active.delete(id);
    seen.add(id);
  };
  for (const id of [...nodes.keys()].sort()) visit(id);
  return cycles.sort((left, right) => left.nodes.join('\0').localeCompare(right.nodes.join('\0')));
}

function normalizeCycle(nodes: string[], edges: DependencyEdge[]): DependencyCycle {
  const body = nodes.slice(0, -1);
  let best = 0;
  for (let index = 1; index < body.length; index++) if (body[index]!.localeCompare(body[best]!) < 0) best = index;
  const rotatedNodes = [...body.slice(best), ...body.slice(0, best)];
  const rotatedEdges = [...edges.slice(best), ...edges.slice(0, best)];
  return { nodes: [...rotatedNodes, rotatedNodes[0]!], edges: rotatedEdges };
}

function topologicalOrder(nodes: Map<string, DependencyNode>): string[] {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const order: string[] = [];
  const visit = (id: string) => {
    if (visited.has(id) || visiting.has(id)) return;
    visiting.add(id);
    for (const edge of [...(nodes.get(id)?.edges ?? [])].sort(compareEdges)) visit(edge.to);
    visiting.delete(id);
    visited.add(id);
    order.push(id);
  };
  for (const id of [...nodes.keys()].sort()) visit(id);
  return order;
}

function reverseEdges(edges: DependencyEdge[]): Map<string, Set<string>> {
  const reverse = new Map<string, Set<string>>();
  for (const edge of edges) mapSet(reverse, edge.to).add(edge.from);
  return reverse;
}

function traverseReverse(
  reverse: Map<string, Set<string>>,
  roots: Iterable<string>,
  includeRoots: boolean,
): Set<string> {
  const result = new Set<string>();
  const queue = [...roots].sort();
  if (includeRoots) for (const id of queue) result.add(id);
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index]!;
    for (const dependent of [...(reverse.get(id) ?? [])].sort()) {
      if (result.has(dependent)) continue;
      result.add(dependent);
      queue.push(dependent);
    }
  }
  return result;
}

function compareEdges(left: DependencyEdge, right: DependencyEdge): number {
  return (
    left.to.localeCompare(right.to) ||
    left.kind.localeCompare(right.kind) ||
    edgeLabel(left).localeCompare(edgeLabel(right))
  );
}

function edgeLabel(edge: DependencyEdge): string {
  return edge.kind === 'service' ? edge.serviceId : edge.range;
}

function mapArray<K, V>(map: Map<K, V[]>, key: K): V[] {
  let values = map.get(key);
  if (!values) {
    values = [];
    map.set(key, values);
  }
  return values;
}

function mapSet<K, V>(map: Map<K, Set<V>>, key: K): Set<V> {
  let values = map.get(key);
  if (!values) {
    values = new Set();
    map.set(key, values);
  }
  return values;
}
