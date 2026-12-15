/**
 * Locating: one read of the page's documents, as the reader lists every
 * element, and the expression resolved over it by core's resolver. The
 * engine's own `selector` nodes answer with what each document matched for
 * them; a `frame` node resolves its source inside the one iframe its
 * selector matches, same-process or out-of-process, at any depth.
 */

import {
  EngineError,
  resolveExpression,
  TestError,
  type CustomLocatorExpression,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
  type TextPattern,
} from '@e2e-dev/core/engine';
import type { AllCandidateFilter } from '@e2e-dev/dom';
import { CLOSED_SHADOW_ROOTS_KEY, REGISTRY_KEY } from '@e2e-dev/dom';
import { stale, unsupported } from './errors.ts';
import { querySelectorAllDeep, queryXPath } from './in-page/node-ops.ts';
import type { CdpPage } from './page.ts';
import { readDocument, readThroughNavigation, ROOT_NODE_ID, walkFrames, type CdpRefRegistry, type ReadSettings, type RefHome, type WalkStep } from './read.ts';

/** The most elements one locate reads, across its documents. */
const MAX_LOCATE_NODES = 50_000;

/** A selector name no page selector can be: it stands for one part's matches, already resolved. */
const MARK = '\u0000mark:';

/** A node type no locator can name: it keeps the matches of its `source` that pass one filter's text, as the page read it. */
const TEXT_FILTER = '\u0000text';

/** A `custom` node as this engine reads it: a page selector (within a scope), or a frame and the expression inside it. */
type WebNode = { readonly kind: 'selector'; readonly selector: string; readonly scope?: LocatorExpression } | { readonly kind: 'frame'; readonly selector: string; readonly source: LocatorExpression };

/**
 * What a `custom` node says. A type this engine does not define, a value
 * that is no selector, or a frame with no expression inside it or a scope
 * around it is refused, since core passes the node through unread.
 */
function webNode(expression: CustomLocatorExpression): WebNode {
  const { type, value } = expression;
  if (type !== 'selector' && type !== 'frame') throw unsupported(`the web engine has no locator node of type ${JSON.stringify(type)}`);
  if (typeof value !== 'string' || value === '') throw new TestError('INVALID_LOCATOR', `a ${type} locator node takes a nonempty selector string`);
  if (type === 'selector') {
    if (expression.source !== undefined) throw new TestError('INVALID_LOCATOR', 'a selector locator node wraps no source expression');
    return { kind: 'selector', selector: value, ...(expression.scope === undefined ? {} : { scope: expression.scope }) };
  }
  if (expression.source === undefined) throw new TestError('INVALID_LOCATOR', 'a frame locator node needs the source expression it resolves inside the frame');
  if (expression.scope !== undefined) throw unsupported('a frame locator node runs from the page, never within a scope');
  return { kind: 'frame', selector: value, source: expression.source };
}

/** A `selector` node for `selector`. */
function selectorNode(selector: string): CustomLocatorExpression {
  return { kind: 'custom', type: 'selector', value: selector };
}

/** The pattern a text filter matches, as the page reads it: a string always as a case-insensitive substring, as Playwright's `hasText` does. */
function pagePattern(pattern: TextPattern): PagePattern {
  return pattern.kind === 'regexp' ? { kind: 'regexp', source: pattern.source, flags: pattern.flags } : { kind: 'string', value: pattern.value };
}

type PagePattern = { readonly kind: 'regexp'; readonly source: string; readonly flags: string } | { readonly kind: 'string'; readonly value: string };

/** The expressions directly inside a part: a frame's source or a selector's scope, a query's scope, a filter's source and `has` locators, an index's source, a union's sides. */
function partsOf(expression: LocatorExpression): readonly LocatorExpression[] {
  switch (expression.kind) {
    case 'custom': {
      const node = webNode(expression);
      if (node.kind === 'frame') return [node.source];
      return node.scope === undefined ? [] : [node.scope];
    }
    case 'query':
      return expression.scope === undefined ? [] : [expression.scope];
    case 'filter':
      return [expression.source, ...(expression.has === undefined ? [] : [expression.has]), ...(expression.hasNot === undefined ? [] : [expression.hasNot])];
    case 'index':
      return [expression.source];
    case 'union':
      return [expression.left, expression.right];
  }
}

/** Every part of an expression, itself first, depth-first. Checks every `custom` node it passes. */
function allParts(expression: LocatorExpression): LocatorExpression[] {
  return [expression, ...partsOf(expression).flatMap(allParts)];
}

/** The engine nodes of an expression, depth-first. */
function webNodesOf(expression: LocatorExpression): WebNode[] {
  return allParts(expression).flatMap((part) => (part.kind === 'custom' ? [webNode(part)] : []));
}

/**
 * Every pattern a `filter`'s `hasText` or `hasNotText` names in the
 * expression, by its key: each is read from the page before the expression
 * resolves.
 */
function textPatternsOf(expression: LocatorExpression): Map<string, PagePattern> {
  const patterns = new Map<string, PagePattern>();
  for (const part of allParts(expression)) {
    if (part.kind !== 'filter') continue;
    for (const pattern of [part.hasText, part.hasNotText]) {
      if (pattern === undefined) continue;
      const read = pagePattern(pattern);
      patterns.set(JSON.stringify(read), read);
    }
  }
  return patterns;
}

/** Whether an expression has a `frame` part anywhere. */
function hasFrame(expression: LocatorExpression): boolean {
  return webNodesOf(expression).some((node) => node.kind === 'frame');
}

/**
 * Every selector the expression names, a `frame` part's own and those of the
 * parts inside it: a locate queries them all in one read of each document.
 * `frameInto` collects the frame parts' selectors alone.
 */
function selectorsOf(expression: LocatorExpression, into: Set<string>, frameInto?: Set<string>): Set<string> {
  for (const node of webNodesOf(expression)) {
    into.add(node.selector);
    if (node.kind === 'frame') frameInto?.add(node.selector);
  }
  return into;
}

/**
 * The frame selectors along an expression, outermost first: an `or()` whose
 * sides go through different frames is refused before anything is read,
 * since no document holds both.
 */
function framesAlong(expression: LocatorExpression): readonly string[] {
  switch (expression.kind) {
    case 'union': {
      const left = framesAlong(expression.left);
      const right = framesAlong(expression.right);
      if (left.length !== right.length || left.some((selector, index) => selector !== right[index])) throw unsupported('locator.or requires both branches in the same document');
      return left;
    }
    case 'query':
      return expression.scope === undefined ? [] : framesAlong(expression.scope);
    case 'filter':
    case 'index':
      return framesAlong(expression.source);
    case 'custom': {
      const node = webNode(expression);
      return node.kind === 'selector' ? (node.scope === undefined ? [] : framesAlong(node.scope)) : [node.selector, ...framesAlong(node.source)];
    }
  }
}

/**
 * Page-side: the ids the read stamped on every element `selector` reaches
 * from the elements a read listed under `ids` (a scope's matches), each
 * searched from itself, in the order Playwright answers a scoped locator:
 * scope match by scope match, each element once.
 */
const SCOPED_QUERY = `function (ids, selector) {
  const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
  const queryXPath = ${queryXPath.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
  const scopes = [];
  for (const id of ids) {
    const element = registry?.get(id)?.deref();
    if (element !== undefined && element.isConnected) scopes.push(element);
  }
  if (scopes.length === 0) return [];
  return querySelectorAllDeep(scopes, selector, queryXPath).map((element) => element[REF_KEY]).filter((id) => typeof id === 'string');
}`;

/**
 * Page-side: for each pattern, the ids the read stamped on every element
 * whose text matches it, as Playwright's `hasText` reads an element's text:
 * its text nodes and its descendants' in tree order, an open shadow root's
 * after its light children, a button input's value, nothing from a script,
 * a style, or the head. A closed root's text does not count toward its host,
 * though elements inside one are read. A RegExp tests the text as it is; a
 * string is a case-insensitive substring of the whitespace-normalized text.
 */
const TEXT_MATCH = `function (patterns) {
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const closedRoots = globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})];
  const normalize = (text) => text.replace(/[\\u200b\\u00ad]/g, '').trim().replace(/\\s+/g, ' ');
  const texts = new Map();
  const textOf = (root) => {
    let full = texts.get(root);
    if (full !== undefined) return full;
    full = '';
    const name = root.nodeName;
    const head = root.ownerDocument.head;
    if (name === 'SCRIPT' || name === 'NOSCRIPT' || name === 'STYLE' || (head !== null && head.contains(root))) {
      texts.set(root, full);
      return full;
    }
    if (name === 'INPUT' && (root.type === 'submit' || root.type === 'button' || root.type === 'reset')) {
      full = root.value;
    } else {
      for (let child = root.firstChild; child !== null; child = child.nextSibling) {
        if (child.nodeType === 3) full += child.nodeValue || '';
        else if (child.nodeType === 1) full += textOf(child);
      }
      if (root.shadowRoot) full += textOf(root.shadowRoot);
    }
    texts.set(root, full);
    return full;
  };
  const tests = patterns.map((pattern) => {
    if (pattern.kind === 'regexp') {
      const re = new RegExp(pattern.source, pattern.flags);
      return (full) => {
        re.lastIndex = 0;
        return re.test(full);
      };
    }
    const needle = normalize(pattern.value).toLowerCase();
    return (full) => normalize(full).toLowerCase().includes(needle);
  });
  const found = patterns.map(() => []);
  const visit = (root) => {
    for (const element of root.querySelectorAll('*')) {
      const id = element[REF_KEY];
      if (typeof id === 'string') {
        const full = textOf(element);
        for (let index = 0; index < tests.length; index += 1) if (tests[index](full)) found[index].push(id);
      }
      const shadow = element.shadowRoot ?? closedRoots?.get(element) ?? null;
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);
  return found;
}`;

/** Whether an expression has a `selector` part with a scope anywhere: one the page answers from each scope match. */
function hasScopedSelector(expression: LocatorExpression): boolean {
  return webNodesOf(expression).some((node) => node.kind === 'selector' && node.scope !== undefined);
}

/** Unwraps outer `index` nodes (`first`, `last`, `nth`), which pick among matches in document order without changing candidates. */
function unwrapIndex(expression: LocatorExpression): LocatorExpression {
  let current = expression;
  while (current.kind === 'index') current = current.source;
  return current;
}

/**
 * The filter the page applies before it lists anything, for an expression
 * that judges each element on its own in one document; undefined when the
 * resolver needs the whole tree (a scope, a filter, a union, a text query).
 */
function directFilter(expression: LocatorExpression): AllCandidateFilter | undefined {
  const core = unwrapIndex(expression);
  if (core.kind === 'query' && core.scope === undefined) {
    switch (core.query.kind) {
      case 'role':
        return core.query.value.kind === 'string' ? { kind: 'role', role: core.query.value.value } : undefined;
      case 'label':
        return { kind: 'label' };
      case 'testId':
        return { kind: 'testId' };
      case 'placeholder':
        return { kind: 'placeholder' };
      default:
        return undefined;
    }
  }
  if (core.kind === 'custom') {
    const node = webNode(core);
    if (node.kind === 'selector' && node.scope === undefined) return { kind: 'keep' };
  }
  return undefined;
}

/**
 * Per-depth reads for an expression that is a chain of `frame` parts around
 * one inner expression: each outer depth lists only its frame selector's
 * matches, and the innermost applies `directFilter` when it can.
 */
function frameChainSteps(expression: LocatorExpression): readonly WalkStep[] | undefined {
  const steps: WalkStep[] = [];
  let current = unwrapIndex(expression);
  while (current.kind === 'custom') {
    const node = webNode(current);
    if (node.kind !== 'frame') break;
    steps.push({ selectors: [node.selector], filter: { kind: 'keep' }, enterFrames: true, frameSelectors: [node.selector] });
    current = unwrapIndex(node.source);
  }
  if (steps.length === 0 || hasFrame(current)) return undefined;
  const innerFilter = directFilter(current);
  steps.push({ selectors: [...selectorsOf(current, new Set())], ...(innerFilter === undefined ? {} : { filter: innerFilter }), enterFrames: false });
  return steps;
}

/** What a locate found, and the screen it matched against when it read every element (for the trace). */
export interface Located {
  readonly nodes: readonly SemanticNode[];
  readonly screen?: EngineSnapshot;
  /** The resolved homes of each match, populated when `store` is false. */
  readonly homes?: readonly (RefHome | undefined)[];
}

/** What a locate needs beside the page. */
export interface LocateOptions {
  readonly registry: CdpRefRegistry;
  readonly settings: ReadSettings;
  /** Absolute time (epoch ms) by which the locate must be done. */
  readonly deadline: number;
  readonly signal: AbortSignal;
  /** Whether to allocate and store new located refs in `registry` (default: true). */
  readonly store?: boolean;
}

/**
 * Resolves an expression in the page, once. Each match comes back without
 * its children, its box in the page's viewport, its ref kept in the
 * registry so `perform` acts on that very element. A read the page replaced
 * a document under starts over; a read cut short that matched nothing is
 * stale, since no match then does not show the element is absent.
 */
export async function locate(page: CdpPage, expression: LocatorExpression, options: LocateOptions): Promise<Located> {
  const { registry, settings, deadline, signal } = options;
  const framed = hasFrame(expression);
  if (framed) framesAlong(expression);
  const scopedSelector = hasScopedSelector(expression);
  const patterns = textPatternsOf(expression);
  const steps = framed ? frameChainSteps(expression) : undefined;
  const filter = framed ? undefined : directFilter(expression);
  const filtered = filter !== undefined || steps !== undefined;
  const frameSelectors = framed && steps === undefined ? new Set<string>() : undefined;
  const selectors = steps === undefined ? [...selectorsOf(expression, new Set(), frameSelectors)] : [];
  return readThroughNavigation(page, deadline, signal, async () => {
    const main = page.mainFrame;
    const read = await walkFrames(
      {
        page,
        registry,
        settings,
        mode: 'all',
        enterFrames: framed,
        ...(frameSelectors === undefined ? {} : { frameSelectors: [...frameSelectors] }),
        selectors,
        ...(filter === undefined ? {} : { filter }),
        ...(steps === undefined ? {} : { steps }),
        deadline,
        signal,
      },
      main,
      [],
      MAX_LOCATE_NODES,
    );
    const order = new Map<string, number>();
    const byId = new Map<string, SemanticNode>();
    const index = (node: SemanticNode): void => {
      order.set(node.ref.id, order.size);
      byId.set(node.ref.id, node);
      for (const child of node.children ?? []) index(child);
    };
    index(read.tree);
    const offTree = (node: SemanticNode): boolean => read.ariaHidden.has(node.ref.id);
    const mixed = (node: SemanticNode): boolean => read.mixed.has(node.ref.id);
    const labels = (node: SemanticNode): readonly string[] | undefined => read.labels.get(node.ref.id);
    const answers = new Map<string, ReadonlySet<string>>(read.selected);
    const position = (node: SemanticNode): number => order.get(node.ref.id) ?? Number.MAX_SAFE_INTEGER;
    /**
     * A selector's matches among `candidates`, in document order. A selector
     * the test wrote answers within one document, `scope`, as a page query
     * does: never in a frame's document inside it. A mark carries matches
     * already resolved where they are.
     */
    const answerIn = (scope: string) => (part: CustomLocatorExpression, candidates: readonly SemanticNode[], resolve: (expression: LocatorExpression) => readonly SemanticNode[]): readonly SemanticNode[] => {
      if (part.type === TEXT_FILTER) {
        const passes = textFilters.get(part.value as string);
        return part.source === undefined || passes === undefined ? [] : resolve(part.source).filter((node) => passes(node.ref.id));
      }
      const node = webNode(part);
      // Every frame part was rewritten into a mark before the resolver runs.
      if (node.kind === 'frame') throw unsupported('a frame locator resolves only through the frames it names');
      const ids = answers.get(node.selector);
      if (ids === undefined) return [];
      const marked = node.selector.startsWith(MARK);
      const found = candidates.filter((each) => ids.has(each.ref.id) && (marked || read.documentOf.get(each.ref.id) === scope));
      // A mark keeps the order its matches were resolved in: a scoped selector's is the page's, scope match by scope match.
      const placed = marked ? markOrder.get(node.selector) : undefined;
      return placed === undefined
        ? found.toSorted((a, b) => position(a) - position(b))
        : found.toSorted((a, b) => (placed.get(a.ref.id) ?? 0) - (placed.get(b.ref.id) ?? 0));
    };
    const markOrder = new Map<string, ReadonlyMap<string, number>>();
    /** Matches in the order a locator counts them: those outside a closed shadow root first, then each closed root's, in order. */
    const locatorOrder = (nodes: readonly SemanticNode[]): SemanticNode[] => {
      if (read.closedRoots.size === 0) return [...nodes];
      const rank = (node: SemanticNode): number => read.closedRoots.get(node.ref.id) ?? 0;
      return nodes.map((node, at) => ({ node, at })).toSorted((a, b) => rank(a.node) - rank(b.node) || a.at - b.at).map(({ node }) => node);
    };
    let marks = 0;
    const pruned = new Map<string, readonly SemanticNode[]>();
    /** The nodes of one document only: its tree with every frame's document inside it cut away, as a query of that document sees it. */
    const documentRoots = (scope: string, roots: readonly SemanticNode[]): readonly SemanticNode[] => {
      const known = pruned.get(scope);
      if (known !== undefined) return known;
      const prune = (node: SemanticNode): SemanticNode => {
        const children = node.children?.filter((child) => read.documentOf.get(child.ref.id) === scope).map(prune);
        return children === undefined ? node : { ...node, children };
      };
      const made = roots.map(prune);
      pruned.set(scope, made);
      return made;
    };
    const markDocuments = new Map<string, string>();
    /** Replaces a part by a mark carrying its matches, which are in `document`. */
    const markOf = (matched: readonly SemanticNode[], document: string): LocatorExpression => {
      marks += 1;
      const mark = `${MARK}${marks}`;
      answers.set(mark, new Set(matched.map((node) => node.ref.id)));
      markOrder.set(mark, new Map(matched.map((node, at) => [node.ref.id, at])));
      markDocuments.set(mark, document);
      return selectorNode(mark);
    };
    /**
     * What `selector` reaches from each scope match, asked of the page from
     * those very elements (so `:scope`, a relative XPath, `..`, and `>>` read
     * from each, as Playwright reads a scoped locator), in the page's order.
     * Matches the read did not list are not answered.
     */
    const scopedMatches = async (selector: string, scopes: readonly SemanticNode[], document: string): Promise<SemanticNode[]> => {
      const ids: string[] = [];
      for (const each of scopes) {
        const home = each.ref.id === ROOT_NODE_ID ? registry.lookup(each.ref) : read.homes.get(each.ref.id);
        if (home !== undefined && home.frameId === document) ids.push(home.registryId);
      }
      if (ids.length === 0) return [];
      const rootRegistryId = registry.lookup(read.tree.ref).registryId;
      const answer = await page.callFunction(document, SCOPED_QUERY, [{ value: ids }, { value: selector }]);
      const found = Array.isArray(answer.value) ? (answer.value as unknown[]) : [];
      return found
        .map((id) => (id === rootRegistryId ? ROOT_NODE_ID : id))
        .flatMap((id) => {
          const node = typeof id === 'string' ? byId.get(id) : undefined;
          return node === undefined || read.documentOf.get(node.ref.id) !== document ? [] : [node];
        });
    };
    /** The document a rewritten part's matches are in, when a mark at its base says; undefined for the document it sits in, or a union across two. */
    const documentIn = (part: LocatorExpression): string | undefined => {
      switch (part.kind) {
        case 'custom':
          if (part.type === TEXT_FILTER) return part.source === undefined ? undefined : documentIn(part.source);
          return typeof part.value === 'string' ? markDocuments.get(part.value) : undefined;
        case 'filter':
        case 'index':
          return documentIn(part.source);
        case 'union': {
          const left = documentIn(part.left);
          return left === documentIn(part.right) ? left : undefined;
        }
        default:
          return undefined;
      }
    };
    /** Whether a rewritten part joins matches of two documents: no one document can answer a query or filter built on it. */
    const spansDocuments = (part: LocatorExpression, scope: string): boolean => {
      switch (part.kind) {
        case 'union':
          return (documentIn(part.left) ?? scope) !== (documentIn(part.right) ?? scope) || spansDocuments(part.left, scope) || spansDocuments(part.right, scope);
        case 'filter':
        case 'index':
          return spansDocuments(part.source, scope);
        case 'custom':
          return part.type === TEXT_FILTER && part.source !== undefined && spansDocuments(part.source, scope);
        default:
          return false;
      }
    };
    const oneDocument = (part: LocatorExpression, scope: string): void => {
      if (spansDocuments(part, scope)) throw unsupported('a locator chained from or() of locators in different frames cannot be resolved: build it in each frame');
    };
    const resolveOptions = (document: string) => ({ textQuery: 'text' as const, offTree, mixed, labels, custom: answerIn(document) });
    /** The ids whose text matches each pattern, by its key, as each document's page read it. */
    const textMatches = new Map<string, Set<string>>();
    const readTexts = async (): Promise<void> => {
      const keys = [...patterns.keys()];
      for (const key of keys) textMatches.set(key, new Set());
      const rootRegistryId = registry.lookup(read.tree.ref).registryId;
      await Promise.all([...new Set(read.documentOf.values())].map(async (document) => {
        const answer = await page.callFunction(document, TEXT_MATCH, [{ value: keys.map((key) => patterns.get(key)) }]);
        const found = Array.isArray(answer.value) ? (answer.value as unknown[]) : [];
        for (const [at, key] of keys.entries()) {
          const ids = found[at];
          if (!Array.isArray(ids)) continue;
          const into = textMatches.get(key)!;
          for (const raw of ids) {
            const id = document === main && raw === rootRegistryId ? ROOT_NODE_ID : raw;
            if (typeof id === 'string' && read.documentOf.get(id) === document) into.add(id);
          }
        }
      }));
    };
    const textFilters = new Map<string, (id: string) => boolean>();
    /** A part that keeps the matches of `source` whose text passes `hasText` and `hasNotText`. */
    const textFilterOf = (source: LocatorExpression, hasText: TextPattern | undefined, hasNotText: TextPattern | undefined): LocatorExpression => {
      const has = hasText === undefined ? undefined : textMatches.get(JSON.stringify(pagePattern(hasText)));
      const hasNot = hasNotText === undefined ? undefined : textMatches.get(JSON.stringify(pagePattern(hasNotText)));
      const key = String(textFilters.size);
      textFilters.set(key, (id) => (hasText === undefined || has?.has(id) === true) && hasNot?.has(id) !== true);
      return { kind: 'custom', type: TEXT_FILTER, value: key, source };
    };
    const scopeRoots = new Map<string, readonly SemanticNode[]>([[main, [read.tree]]]);
    /**
     * Rewrites each `frame` part into a mark whose matches are its source's,
     * resolved in the iframe's document, and each scoped selector into a mark
     * whose matches the page found from its scope's.
     */
    const rewrite = async (part: LocatorExpression, scope: string, nested = false): Promise<LocatorExpression> => {
      switch (part.kind) {
        case 'custom': {
          const node = webNode(part);
          if (node.kind === 'selector') {
            if (node.scope === undefined) return part;
            if (node.scope.kind === 'query' && node.scope.query.kind === 'displayValue') throw unsupported('a selector cannot be scoped under a display-value query: the page has no element query for a field\'s current value');
            // Scoped, a selector answers from its scope's matches, in the document they are in.
            const within = await rewrite(node.scope, scope);
            oneDocument(within, scope);
            const document = documentIn(within) ?? scope;
            const scopes = resolveExpression(within, documentRoots(document, scopeRoots.get(document) ?? []), resolveOptions(document));
            return markOf(await scopedMatches(node.selector, scopes, document), document);
          }
          const iframes = [...(answers.get(node.selector) ?? [])].filter((id) => read.documentOf.get(id) === scope && byId.get(id)?.role !== 'document');
          if (iframes.length === 0) throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${JSON.stringify(node.selector)}`, { retryable: true });
          if (iframes.length > 1) throw new EngineError('FRAME_AMBIGUOUS', `${iframes.length} frames match ${JSON.stringify(node.selector)}`, { retryable: false });
          const iframe = byId.get(iframes[0]!);
          const inner = read.frameDocuments.get(iframes[0]!);
          const documents = (iframe?.children ?? []).filter((child) => inner !== undefined && read.documentOf.get(child.ref.id) === inner);
          if (inner === undefined || documents.length === 0) throw new EngineError('FRAME_NOT_FOUND', `the frame ${JSON.stringify(node.selector)} has no document to read yet`, { retryable: true });
          scopeRoots.set(inner, documents);
          const source = await rewrite(node.source, inner);
          const within = documentIn(source) ?? inner;
          return markOf(resolveExpression(source, documents, resolveOptions(within)), within);
        }
        case 'query': {
          // A query reads one document, as a selector does: never into a frame inside it. Scoped to a frame's matches, it reads that frame's.
          const within = part.scope === undefined ? undefined : await rewrite(part.scope, scope);
          if (within !== undefined) oneDocument(within, scope);
          const document = (within === undefined ? undefined : documentIn(within)) ?? scope;
          const query = within === undefined ? part : { ...part, scope: within };
          return markOf(resolveExpression(query, documentRoots(document, scopeRoots.get(document) ?? []), resolveOptions(document)), document);
        }
        case 'filter': {
          const source = await rewrite(part.source, scope, nested);
          if (part.has !== undefined || part.hasNot !== undefined) oneDocument(source, scope);
          // `has` and `hasNot` look inside each match, so in the document the matches are in.
          const inside = documentIn(source) ?? scope;
          const inner = async (each: LocatorExpression): Promise<LocatorExpression> => {
            const rewritten = await rewrite(each, inside, true);
            // A frame's document is never inside an element of the document around it.
            if ((documentIn(rewritten) ?? inside) !== inside || spansDocuments(rewritten, inside)) throw unsupported('a filter\'s has or hasNot locator must be in the same frame as the locator it filters');
            return rewritten;
          };
          const { hasText, hasNotText, ...rest } = part;
          const kept = hasText === undefined && hasNotText === undefined ? source : textFilterOf(source, hasText, hasNotText);
          if (part.has === undefined && part.hasNot === undefined) return kept;
          return {
            ...rest,
            source: kept,
            ...(part.has === undefined ? {} : { has: await inner(part.has) }),
            ...(part.hasNot === undefined ? {} : { hasNot: await inner(part.hasNot) }),
          };
        }
        case 'index': {
          const source = await rewrite(part.source, scope, nested);
          // Under a `has`, a position picks within each candidate, which the resolver does; elsewhere it picks here, in locator order.
          if (nested || read.closedRoots.size === 0) return { ...part, source };
          const document = documentIn(source) ?? scope;
          const roots = documentRoots(document, scopeRoots.get(document) ?? []);
          const ordered = markOf(locatorOrder(resolveExpression(source, roots, resolveOptions(document))), document);
          return markOf(resolveExpression({ ...part, source: ordered }, roots, resolveOptions(document)), document);
        }
        case 'union':
          return { ...part, left: await rewrite(part.left, scope, nested), right: await rewrite(part.right, scope, nested) };
      }
    };
    let resolved: LocatorExpression;
    try {
      if (patterns.size > 0) await readTexts();
      resolved = framed || scopedSelector || read.closedRoots.size > 0 || patterns.size > 0 ? await rewrite(expression, main) : expression;
    } catch (cause) {
      // A frame chain reads only each depth's selector, so a broken inner selector would hide behind a frame that is not there yet.
      if (steps !== undefined && cause instanceof EngineError && (cause.code === 'FRAME_NOT_FOUND' || cause.code === 'FRAME_AMBIGUOUS')) await validateSelectors(page, settings, registry, steps);
      throw cause;
    }
    const matched = locatorOrder(resolveExpression(resolved, [read.tree], resolveOptions(documentIn(resolved) ?? main)));
    if (read.truncated && matched.length === 0) {
      throw stale(`the page was read only in part (more than ${MAX_LOCATE_NODES} elements, or a frame that changed under the read), so no match does not show the element is absent`);
    }
    if (options.store === false) {
      return { nodes: [], homes: matched.map((node) => (node.ref.id === ROOT_NODE_ID ? registry.lookup(node.ref) : read.homes.get(node.ref.id))) };
    }
    // Each match gets an id of its own, apart from the ids the reader stamped: an observation that reads the same
    // element later lists it under its stamp, and a ref one locate returned never names a node another read lists.
    const unique = matched.length === 1 ? { expression, settings } : undefined;
    const nodes = matched.map((node) => {
      const { children: _children, ...rest } = node;
      if (node.ref.id === ROOT_NODE_ID) return rest;
      const home = read.homes.get(node.ref.id);
      if (home === undefined) return rest;
      const id = `n${registry.reserveIds(1)}`;
      registry.storeLocated(id, unique === undefined ? home : { ...home, unique });
      return { ...rest, ref: { ...node.ref, id } };
    });
    if (filtered) return { nodes };
    const screen: EngineSnapshot = { location: read.location, root: read.tree, viewport: read.main.viewport, ...(read.truncated ? { truncated: true } : {}) };
    return { nodes, screen };
  });
}

/** Checks the inner selectors of a frame chain against the main document, so a broken one fails as `INVALID_LOCATOR` rather than as a missing frame. */
async function validateSelectors(page: CdpPage, settings: ReadSettings, registry: CdpRefRegistry, steps: readonly WalkStep[]): Promise<void> {
  const unvalidated = [...new Set(steps.slice(1).flatMap((step) => step.selectors))];
  if (unvalidated.length === 0) return;
  const check = await readDocument(page, page.mainFrame, { ...settings }, {
    mode: { kind: 'all', maxNodes: 1, idSeed: registry.reserveIds(1), filter: { kind: 'role', role: '' } },
    selectors: unvalidated,
  });
  const invalid = Object.entries(check.invalid)[0];
  if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a selector the page can read: ${invalid[1]}`);
}
