import { currentConversionBudget } from './budget.ts';
import {
  findChild,
  findChildren,
  getAttr,
  type XmlElement,
} from './guards/xml-safe.ts';

const MAX_LIST_INDENT = 6;

interface DiagramLink {
  readonly childId: string;
  readonly order: number;
  readonly transitionIds: readonly string[];
}

/**
 * Renders the text of a SmartArt data model (`ppt/diagrams/dataN.xml`) as a nested Markdown list.
 * `parOf` connections give the hierarchy and sibling order; a point no connection reaches is still
 * listed, so no text is lost to an unusual model. Text typed on an arrow follows its item. Returns
 * undefined when the part holds no point list and so is no data model.
 */
export function renderSmartArtLines(
  dataModel: XmlElement,
  readTextLines: (textBody: XmlElement) => string[],
): string[] | undefined {
  const ptLst = findChild(dataModel, 'ptLst');
  if (!ptLst) return undefined;

  const textByPoint = new Map<string, string[]>();
  const itemIds: string[] = [];
  const documentIds: string[] = [];
  findChildren(ptLst, 'pt').forEach((pt, i) => {
    const id = getAttr(pt, 'modelId') ?? `#${i}`;
    const type = getAttr(pt, 'type') ?? 'node';
    if (type === 'doc') documentIds.push(id);
    // `pres` points only describe layout; `node` and `asst` (org-chart assistant) are the items.
    if (type === 'pres' || type === 'doc') return;
    const textBody = findChild(pt, 't');
    textByPoint.set(id, textBody ? readTextLines(textBody) : []);
    if (type === 'node' || type === 'asst') itemIds.push(id);
  });

  const childrenOf = new Map<string, DiagramLink[]>();
  const linkedChildren = new Set<string>();
  const cxnLst = findChild(dataModel, 'cxnLst');
  for (const cxn of cxnLst ? findChildren(cxnLst, 'cxn') : []) {
    if ((getAttr(cxn, 'type') ?? 'parOf') !== 'parOf') continue;
    const parentId = getAttr(cxn, 'srcId');
    const childId = getAttr(cxn, 'destId');
    if (parentId === undefined || childId === undefined) continue;
    const links = childrenOf.get(parentId) ?? [];
    links.push({
      childId,
      order: Number(getAttr(cxn, 'srcOrd') ?? 0) || 0,
      transitionIds: [getAttr(cxn, 'parTransId'), getAttr(cxn, 'sibTransId')].filter(
        (id): id is string => id !== undefined,
      ),
    });
    childrenOf.set(parentId, links);
    linkedChildren.add(childId);
  }
  for (const links of childrenOf.values()) links.sort((a, b) => a.order - b.order);

  const lines: string[] = [];
  const emitted = new Set<string>();
  const emit = (id: string, depth: number): void => {
    if (emitted.has(id)) return;
    emitted.add(id);
    const indent = '  '.repeat(Math.max(0, Math.min(depth, MAX_LIST_INDENT)));
    for (const line of textByPoint.get(id) ?? []) lines.push(`${indent}- ${line.replace(/^\s*- /, '')}`);
  };

  const visited = new Set<string>();
  const walk = (rootId: string, rootDepth: number): void => {
    const pending = [{ id: rootId, depth: rootDepth, transitionIds: [] as readonly string[] }];
    while (pending.length > 0) {
      currentConversionBudget()?.check();
      const { id, depth, transitionIds } = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      emit(id, depth);
      for (const transitionId of transitionIds) emit(transitionId, depth);
      const links = childrenOf.get(id) ?? [];
      for (let i = links.length - 1; i >= 0; i--) {
        pending.push({ id: links[i]!.childId, depth: depth + 1, transitionIds: links[i]!.transitionIds });
      }
    }
  };
  for (const id of documentIds) walk(id, -1);
  for (const id of itemIds) if (!linkedChildren.has(id)) walk(id, 0);
  for (const id of itemIds) walk(id, 0);
  for (const id of textByPoint.keys()) emit(id, 0);
  return lines;
}
