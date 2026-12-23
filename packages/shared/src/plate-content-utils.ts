/**
 * Utility functions for working with Plate.js document content.
 * Used by both the API server and frontend.
 */

import type { FormLogicRule } from "./forms/condition-evaluator";
import { evaluateRule } from "./forms/condition-evaluator";
import {
  type AnswerableBlockTypeValue,
  FORM_QUESTION_TYPES,
  fromPlateQuestionType,
  isAnswerableBlockType,
  isPlateQuestionType,
} from "./forms/form-block";

export { FORM_QUESTION_TYPES };

export interface ExtractedQuestion {
  blockId: string;
  type: string;
  title: string;
  validation: Record<string, unknown>;
}

export interface ExtractedAnswerableQuestion extends ExtractedQuestion {
  type: AnswerableBlockTypeValue;
}

const HEADING_TYPES = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/**
 * Recursively extract all text content from a Plate node's children.
 */
const MAX_DEPTH = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function createEmptyParagraphNode() {
  return {
    type: "p",
    children: [{ text: "" }],
  };
}

export function extractTextFromChildren(
  children: unknown[],
  depth = 0,
): string {
  if (depth > MAX_DEPTH) return "";
  const parts: string[] = [];

  for (const child of children) {
    if (child == null || typeof child !== "object") continue;
    const node = child as Record<string, unknown>;

    // Leaf text node
    if (typeof node.text === "string") {
      parts.push(node.text);
      continue;
    }

    // Element node with children
    if (Array.isArray(node.children)) {
      parts.push(extractTextFromChildren(node.children, depth + 1));
    }
  }

  return parts.join("");
}

/**
 * Extract a title from a Plate node's children, prioritizing heading blocks.
 * If no non-empty heading exists, fall back to all visible child text.
 */
export function extractTitleFromChildren(children: unknown[]): string {
  let bestHeading: {
    headingIndex: number;
    node: Record<string, unknown>;
  } | null = null;

  for (const child of children) {
    if (child == null || typeof child !== "object") continue;
    const node = child as Record<string, unknown>;
    const type = node.type;
    if (typeof type === "string") {
      const headingIndex = (HEADING_TYPES as readonly string[]).indexOf(type);
      if (headingIndex !== -1) {
        if (bestHeading === null || headingIndex < bestHeading.headingIndex) {
          bestHeading = { headingIndex, node };
        }
      }
    }
  }

  if (bestHeading !== null) {
    const headingText = Array.isArray(bestHeading.node.children)
      ? extractTextFromChildren(bestHeading.node.children as unknown[]).trim()
      : "";
    if (headingText) return headingText;
  }

  return extractTextFromChildren(children).trim();
}

/**
 * Extract form question nodes from a Plate Value JSON document.
 * Recursively walks the document tree to find all form question elements.
 */
export function extractQuestionsFromPlateContent(
  plateContent: unknown[],
): ExtractedQuestion[] {
  const questions: ExtractedQuestion[] = [];

  function walk(nodes: unknown[], depth = 0): void {
    if (depth > MAX_DEPTH) return;
    for (const node of nodes) {
      if (node == null || typeof node !== "object") continue;
      const el = node as Record<string, unknown>;

      if (isPlateQuestionType(el.type)) {
        const blockId = typeof el.blockId === "string" ? el.blockId : "";
        const title = Array.isArray(el.children)
          ? extractTitleFromChildren(el.children as unknown[])
          : "";
        const validation =
          el.validation != null && typeof el.validation === "object"
            ? (el.validation as Record<string, unknown>)
            : {};

        questions.push({
          blockId,
          type: fromPlateQuestionType(el.type),
          title,
          validation,
        });
      }

      // Recurse into children (e.g., columns, toggles may contain questions)
      if (Array.isArray(el.children)) {
        walk(el.children, depth + 1);
      }
    }
  }

  walk(plateContent);
  return questions;
}

/**
 * Extract only Plate form question nodes that accept user answers.
 */
export function extractAnswerableQuestionsFromPlateContent(
  plateContent: unknown[],
): ExtractedAnswerableQuestion[] {
  return extractQuestionsFromPlateContent(plateContent).flatMap((question) => {
    if (!isAnswerableBlockType(question.type)) return [];
    return [{ ...question, type: question.type }];
  });
}

/**
 * Deep-clone a Plate document and regenerate all blockId values
 * with new UUIDs. Used for form duplication.
 */
export function regenerateBlockIds(plateContent: unknown[]): unknown[] {
  function cloneAndRegenerate(nodes: unknown[], depth = 0): unknown[] {
    if (depth > MAX_DEPTH) return nodes;
    return nodes.map((node) => {
      if (node == null || typeof node !== "object") return node;
      // Deep clone via JSON round-trip to avoid shared nested objects
      // (e.g. validation). Safe because Plate content is pure JSON.
      const el = JSON.parse(JSON.stringify(node)) as Record<string, unknown>;

      if (isPlateQuestionType(el.type) && typeof el.blockId === "string") {
        el.blockId = crypto.randomUUID();
      }

      if (Array.isArray(el.children)) {
        el.children = cloneAndRegenerate(el.children, depth + 1);
      }

      return el;
    });
  }

  return cloneAndRegenerate(plateContent);
}

/**
 * Remove form question nodes that were inserted inside another form question.
 *
 * The outer question is preserved, while the nested question wrapper and its
 * structural data are removed so its visible title/description text remains
 * ordinary rich-text content.
 */
export function removeNestedQuestionsFromPlateContent(
  plateContent: unknown[],
): unknown[] {
  function sanitizeNodes(
    nodes: unknown[],
    insideQuestion: boolean,
    depth = 0,
  ): unknown[] {
    if (depth > MAX_DEPTH) return nodes;

    return nodes.flatMap((node) =>
      sanitizeNode(node, insideQuestion, depth + 1),
    );
  }

  function sanitizeNode(
    node: unknown,
    insideQuestion: boolean,
    depth: number,
  ): unknown[] {
    if (!isRecord(node)) return [node];

    const isQuestion = isPlateQuestionType(node.type);
    const clone = { ...node };

    if (Array.isArray(node.children)) {
      clone.children = sanitizeNodes(
        node.children,
        insideQuestion || isQuestion,
        depth,
      );
    }

    if (insideQuestion && isQuestion) {
      if (Array.isArray(clone.children) && clone.children.length > 0) {
        return clone.children;
      }
      return [createEmptyParagraphNode()];
    }

    return [clone];
  }

  return sanitizeNodes(plateContent, false);
}

// ===== Page splitting =====

export interface PlatePage {
  /** Page ID: blockId of the preceding form_section_separator, or "default" for the first page */
  pageId: string;
  /** Section title extracted from the separator's text children */
  title?: string;
  /** PlateJS nodes belonging to this page */
  nodes: unknown[];
  /** blockIds of form question elements in this page */
  questionIds: string[];
  /** Navigation rules attached to this page */
  navigationRules?: FormLogicRule[];
  /** Default action when no navigation rule matches */
  defaultAction?: {
    type: "jump_to_section" | "next" | "submit";
    target_id?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface ReachableFormContent {
  pageIndexes: number[];
  questionIds: string[];
}

export type CompletionTargetActionSource = "default_action" | "navigation_rule";

export interface CompletionTargetReference {
  /** Page whose submit action points at the completion target. */
  sourcePageId: string;
  /** Whether the target came from the page default action or a conditional rule. */
  actionSource: CompletionTargetActionSource;
  /** Conditional navigation rule ID when actionSource is "navigation_rule". */
  ruleId?: string;
  /** Conditional navigation rule name when actionSource is "navigation_rule". */
  ruleName?: string;
  /** Page ID referenced by submit.target_id. */
  targetPageId: string;
}

export interface CompletionTargetNotFoundIssue
  extends CompletionTargetReference {
  code: "completion_target_not_found";
}

export interface CompletionTargetHasAnswerableQuestionsIssue
  extends CompletionTargetReference {
  code: "completion_target_has_answerable_questions";
  answerableQuestionIds: string[];
}

export type CompletionTargetValidationIssue =
  | CompletionTargetNotFoundIssue
  | CompletionTargetHasAnswerableQuestionsIssue;

/**
 * Split a PlateJS document into pages delimited by form_section_separator nodes.
 * Each page contains the nodes between two separators (or document boundaries).
 * Navigation rules are read from section separator validation.
 */
export function splitPlateContentIntoPages(
  plateContent: unknown[],
): PlatePage[] {
  const pages: PlatePage[] = [];
  let currentNodes: unknown[] = [];
  let currentPageId = "default";
  let currentTitle: string | undefined;
  let currentNavigationRules: FormLogicRule[] | undefined;
  let currentDefaultAction: PlatePage["defaultAction"] | undefined;

  for (const node of plateContent) {
    if (node == null || typeof node !== "object") {
      currentNodes.push(node);
      continue;
    }

    const el = node as Record<string, unknown>;

    if (el.type === "form_section_separator") {
      const sepValidation = el.validation as
        | Record<string, unknown>
        | undefined;
      if (sepValidation && "navigation_rules" in sepValidation) {
        currentNavigationRules =
          Array.isArray(sepValidation.navigation_rules) &&
          sepValidation.navigation_rules.length > 0
            ? (sepValidation.navigation_rules as FormLogicRule[])
            : undefined;
      }
      if (sepValidation && "default_action" in sepValidation) {
        currentDefaultAction =
          sepValidation.default_action != null &&
          typeof sepValidation.default_action === "object"
            ? (sepValidation.default_action as PlatePage["defaultAction"])
            : undefined;
      }

      // Finalize the current page
      const questionIds = extractAnswerableQuestionsFromPlateContent(
        currentNodes,
      ).map((q) => q.blockId);

      pages.push({
        pageId: currentPageId,
        title: currentTitle,
        nodes: currentNodes,
        questionIds,
        navigationRules: currentNavigationRules,
        defaultAction: currentDefaultAction,
      });

      // Start a new page
      currentNodes = [];
      currentPageId =
        typeof el.blockId === "string" ? el.blockId : `page-${pages.length}`;
      currentTitle = Array.isArray(el.children)
        ? extractTextFromChildren(el.children)
        : undefined;
      currentNavigationRules = undefined;
      currentDefaultAction = undefined;
    } else {
      currentNodes.push(node);
    }
  }

  // Finalize the last page
  const lastQuestionIds = extractAnswerableQuestionsFromPlateContent(
    currentNodes,
  ).map((q) => q.blockId);

  pages.push({
    pageId: currentPageId,
    title: currentTitle,
    nodes: currentNodes,
    questionIds: lastQuestionIds,
    navigationRules: currentNavigationRules,
    defaultAction: currentDefaultAction,
  });

  return pages;
}

/**
 * Resolve a page index by page ID.
 * Returns -1 if not found.
 */
export function resolvePageIndexByPageId(
  pages: PlatePage[],
  targetPageId: string | undefined,
): number {
  if (!targetPageId) return -1;
  return pages.findIndex((p) => p.pageId === targetPageId);
}

/**
 * Evaluate the resolved navigation action for a page and response record.
 * The first matching navigation rule wins; otherwise the page default action
 * is used.
 */
export function resolvePlatePageAction(
  page: PlatePage,
  responses: Record<string, unknown>,
): PlatePage["defaultAction"] | undefined {
  if (page.navigationRules && page.navigationRules.length > 0) {
    for (const rule of page.navigationRules) {
      const matched = evaluateRule(rule, {
        responses,
        questionId: page.pageId,
      });
      if (matched && rule.action) {
        return {
          type: rule.action.type as "jump_to_section" | "next" | "submit",
          target_id: rule.action.target_id,
          metadata: rule.action.metadata,
        };
      }
    }
  }

  return page.defaultAction;
}

/**
 * Resolve the pages and answerable questions reachable through normal form
 * navigation from the first page for the supplied responses.
 */
export function resolveReachableFormContent(
  pages: PlatePage[],
  responses: Record<string, unknown>,
): ReachableFormContent {
  if (pages.length === 0) {
    return { pageIndexes: [], questionIds: [] };
  }

  const pageIndexes: number[] = [];
  const questionIds: string[] = [];
  const seen = new Set<number>();
  let pageIndex = 0;

  while (pageIndex >= 0 && pageIndex < pages.length && !seen.has(pageIndex)) {
    const page = pages[pageIndex];
    if (!page) break;

    pageIndexes.push(pageIndex);
    questionIds.push(...page.questionIds);
    seen.add(pageIndex);

    const action = resolvePlatePageAction(page, responses);
    if (action?.type === "submit") break;

    if (action?.type === "jump_to_section" && action.target_id) {
      const targetIndex = resolvePageIndexByPageId(pages, action.target_id);
      if (targetIndex !== -1) {
        pageIndex = targetIndex;
        continue;
      }
    }

    if (pageIndex >= pages.length - 1) break;
    pageIndex += 1;
  }

  return { pageIndexes, questionIds };
}

/**
 * Completion target pages render after submit and must not contain answerable
 * question blocks.
 */
export function isCompletionTargetPage(page: PlatePage): boolean {
  return page.questionIds.length === 0;
}

function getSubmitTargetPageId(action: unknown): string | undefined {
  if (!isRecord(action)) return undefined;
  if (action.type !== "submit") return undefined;
  return typeof action.target_id === "string" && action.target_id.length > 0
    ? action.target_id
    : undefined;
}

/**
 * Find submit actions that explicitly point at completion target pages.
 * Submit actions without target_id are kept valid for legacy confirmation flow.
 */
export function getCompletionTargetReferences(
  pages: PlatePage[],
): CompletionTargetReference[] {
  const references: CompletionTargetReference[] = [];

  for (const page of pages) {
    const defaultTargetPageId = getSubmitTargetPageId(page.defaultAction);
    if (defaultTargetPageId) {
      references.push({
        sourcePageId: page.pageId,
        actionSource: "default_action",
        targetPageId: defaultTargetPageId,
      });
    }

    for (const rule of page.navigationRules ?? []) {
      if (!isRecord(rule)) continue;
      const targetPageId = getSubmitTargetPageId(rule.action);
      if (!targetPageId) continue;
      references.push({
        sourcePageId: page.pageId,
        actionSource: "navigation_rule",
        ruleId: typeof rule.id === "string" ? rule.id : undefined,
        ruleName: typeof rule.name === "string" ? rule.name : undefined,
        targetPageId,
      });
    }
  }

  return references;
}

/**
 * Validate that submit.target_id references point at existing inputless pages.
 */
export function validateCompletionTargetPages(
  pages: PlatePage[],
): CompletionTargetValidationIssue[] {
  const issues: CompletionTargetValidationIssue[] = [];

  for (const reference of getCompletionTargetReferences(pages)) {
    const targetIndex = resolvePageIndexByPageId(pages, reference.targetPageId);
    if (targetIndex === -1) {
      issues.push({
        ...reference,
        code: "completion_target_not_found",
      });
      continue;
    }

    const targetPage = pages[targetIndex];
    if (targetPage && !isCompletionTargetPage(targetPage)) {
      issues.push({
        ...reference,
        code: "completion_target_has_answerable_questions",
        answerableQuestionIds: targetPage.questionIds,
      });
    }
  }

  return issues;
}

/**
 * Split Plate content and validate submit.target_id completion targets.
 */
export function validateCompletionTargetsInPlateContent(
  plateContent: unknown[],
): CompletionTargetValidationIssue[] {
  return validateCompletionTargetPages(
    splitPlateContentIntoPages(plateContent),
  );
}

/**
 * Basic validation of Plate Value JSON structure.
 * Checks that the content is an array of objects with children.
 * Empty and slash-only paragraph nodes are valid Plate content and must be
 * preserved as authored text.
 */
export function validatePlateContent(content: unknown): content is unknown[] {
  if (!Array.isArray(content)) return false;

  for (const node of content) {
    if (node == null || typeof node !== "object") return false;
    const el = node as Record<string, unknown>;

    // Every top-level node must have children array
    if (!Array.isArray(el.children)) return false;
    if (!validatePlateNodeTree(el, false)) return false;
  }

  return true;
}

function validatePlateNodeTree(
  node: Record<string, unknown>,
  insideQuestion: boolean,
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH) return false;
  const isQuestion = isPlateQuestionType(node.type);
  if (insideQuestion && isQuestion) return false;

  const children = node.children;
  if (!Array.isArray(children)) return true;

  for (const child of children) {
    if (child == null || typeof child !== "object") continue;
    if (
      !validatePlateNodeTree(
        child as Record<string, unknown>,
        insideQuestion || isQuestion,
        depth + 1,
      )
    ) {
      return false;
    }
  }

  return true;
}

function getNodeIdString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function getQuotedBlock(
  node: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (node.type !== "blockquote" || !Array.isArray(node.children)) {
    return undefined;
  }

  const child: unknown = node.children[0];
  // Legacy quotes hold text directly and have no block to share an ID with.
  return isRecord(child) && Array.isArray(child.children) ? child : undefined;
}

// The same duplicate must get the same ID in every copy of a document, or
// merging would take one block for several different ones.
function numberDuplicateId(id: string, usedIds: Set<string>): string {
  // Splitting a numbered block again must not make its ID ever longer.
  const source = id.replace(/~\d+$/, "");
  let occurrence = 2;
  while (usedIds.has(`${source}~${occurrence}`)) occurrence++;
  return `${source}~${occurrence}`;
}

/**
 * Ensure every top-level node has a stable, unique `nodeId` for merge tracking.
 *
 * - Form question nodes: copies `blockId` to `nodeId` (if nodeId is absent).
 * - Blockquotes: take over the `nodeId` of their first child, so quoting a
 *   block is merged as a change to that block and not as a delete plus an add.
 *   The first child keeps the same ID, so that removing the quote by any means
 *   is a change to that block too.
 * - Other nodes: generates a new UUID as `nodeId`.
 * - Nodes that already have a `nodeId` are left untouched, unless an earlier
 *   node has the same one (splitting a block copies its ID). Later ones are
 *   numbered in document order.
 *
 * Mutates the array in-place and returns it for convenience.
 */
export function ensureNodeIds(nodes: unknown[]): unknown[] {
  const records = nodes.filter(isRecord);
  // Merging keys nodes by ID, so each ID must have exactly one owner.
  const usedIds = new Set<string>();
  for (const node of records) {
    const nodeId = getNodeIdString(node.nodeId);
    if (nodeId !== undefined) usedIds.add(nodeId);
  }

  const ownedIds = new Set<string>();

  for (const node of records) {
    let nodeId = getNodeIdString(node.nodeId);

    if (nodeId !== undefined && ownedIds.has(nodeId)) {
      nodeId = numberDuplicateId(nodeId, usedIds);
      node.nodeId = nodeId;
      usedIds.add(nodeId);
    }

    if (nodeId === undefined) {
      const inherited = getNodeIdString(
        isPlateQuestionType(node.type)
          ? node.blockId
          : getQuotedBlock(node)?.nodeId,
      );
      nodeId =
        inherited !== undefined && !usedIds.has(inherited)
          ? inherited
          : crypto.randomUUID();
      node.nodeId = nodeId;
      usedIds.add(nodeId);
    }

    ownedIds.add(nodeId);

    // Quotes can be nested, and all their levels stand for the same block.
    let quoted = getQuotedBlock(node);
    while (quoted) {
      quoted.nodeId = nodeId;
      quoted = getQuotedBlock(quoted);
    }
  }
  return nodes;
}
