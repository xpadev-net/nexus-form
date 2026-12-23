import { describe, expect, it } from "vitest";
import {
  ensureNodeIds,
  extractAnswerableQuestionsFromPlateContent,
  extractQuestionsFromPlateContent,
  extractTitleFromChildren,
  getCompletionTargetReferences,
  removeNestedQuestionsFromPlateContent,
  resolveReachableFormContent,
  splitPlateContentIntoPages,
  validateCompletionTargetPages,
  validateCompletionTargetsInPlateContent,
  validatePlateContent,
} from "../plate-content-utils";

function wrapNode(node: Record<string, unknown>, wrapperCount: number) {
  let current = node;

  for (let index = 0; index < wrapperCount; index += 1) {
    current = {
      type: "container",
      children: [current],
    };
  }

  return current;
}

function paragraph(text: string) {
  return { type: "p", children: [{ text }] };
}

function questionNode(type: string, blockId: string, title: string) {
  return {
    type: `form_${type}`,
    blockId,
    validation: { type },
    children: [paragraph(title)],
  };
}

function sectionNode(
  blockId: string,
  title: string,
  validation?: Record<string, unknown>,
) {
  return {
    type: "form_section_separator",
    blockId,
    validation: { type: "section_separator", ...validation },
    children: [paragraph(title)],
  };
}

describe("extractTitleFromChildren", () => {
  it("uses heading text before paragraph fallback", () => {
    expect(
      extractTitleFromChildren([
        { type: "p", children: [{ text: "Description" }] },
        { type: "h2", children: [{ text: "Question title" }] },
      ]),
    ).toBe("Question title");
  });

  it("falls back to paragraph text when no heading exists", () => {
    expect(
      extractTitleFromChildren([
        { type: "p", children: [{ text: "Paragraph title" }] },
      ]),
    ).toBe("Paragraph title");
  });
});

describe("extractQuestionsFromPlateContent", () => {
  it("extracts paragraph-only question titles", () => {
    const questions = extractQuestionsFromPlateContent([
      {
        type: "form_short_text",
        blockId: "question-1",
        children: [{ type: "p", children: [{ text: "氏名" }] }],
      },
    ]);

    expect(questions[0]?.title).toBe("氏名");
  });

  it("stops walking unsupported depth without extracting hidden questions", () => {
    const questions = extractQuestionsFromPlateContent([
      wrapNode(
        {
          type: "form_short_text",
          blockId: "question-1",
          children: [{ type: "p", children: [{ text: "氏名" }] }],
        },
        101,
      ),
    ]);

    expect(questions).toEqual([]);
  });
});

describe("extractAnswerableQuestionsFromPlateContent", () => {
  it("excludes section separators from answerable question extraction", () => {
    const questions = extractAnswerableQuestionsFromPlateContent([
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-1", "完了画面"),
    ]);

    expect(questions).toEqual([
      expect.objectContaining({ blockId: "question-1", type: "short_text" }),
    ]);
  });
});

describe("completion target validation", () => {
  it("allows submit actions without target_id for legacy confirmation screens", () => {
    const pages = splitPlateContentIntoPages([
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-complete", "完了", {
        default_action: { type: "submit" },
      }),
      paragraph("Thanks"),
    ]);

    expect(getCompletionTargetReferences(pages)).toEqual([]);
    expect(validateCompletionTargetPages(pages)).toEqual([]);
  });

  it("allows submit target pages that contain no answerable questions", () => {
    const issues = validateCompletionTargetsInPlateContent([
      sectionNode("section-form", "入力"),
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-complete", "完了", {
        default_action: { type: "submit", target_id: "section-complete" },
      }),
      paragraph("送信ありがとうございました。"),
    ]);

    expect(issues).toEqual([]);
  });

  it("reports submit target pages that still contain answerable questions", () => {
    const issues = validateCompletionTargetsInPlateContent([
      sectionNode("section-form", "入力"),
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-complete", "完了", {
        default_action: { type: "submit", target_id: "section-complete" },
      }),
      questionNode("radio", "question-after-submit", "満足度"),
    ]);

    expect(issues).toEqual([
      {
        code: "completion_target_has_answerable_questions",
        sourcePageId: "section-form",
        actionSource: "default_action",
        targetPageId: "section-complete",
        answerableQuestionIds: ["question-after-submit"],
      },
    ]);
  });

  it("reports submit targets that reference missing pages", () => {
    const issues = validateCompletionTargetsInPlateContent([
      sectionNode("section-form", "入力"),
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-next", "次", {
        default_action: { type: "submit", target_id: "missing-section" },
      }),
    ]);

    expect(issues).toEqual([
      {
        code: "completion_target_not_found",
        sourcePageId: "section-form",
        actionSource: "default_action",
        targetPageId: "missing-section",
      },
    ]);
  });

  it("reports navigation rule submit targets with rule context", () => {
    const issues = validateCompletionTargetsInPlateContent([
      sectionNode("section-form", "入力"),
      questionNode("short_text", "question-1", "区分"),
      sectionNode("section-complete", "完了", {
        navigation_rules: [
          {
            id: "rule-submit-vip",
            name: "VIP 完了",
            conditions: [
              {
                question_id: "question-1",
                operator: "equals",
                value: "vip",
              },
            ],
            condition_match: "all",
            action: { type: "submit", target_id: "section-complete" },
          },
        ],
      }),
      questionNode("long_text", "question-after-submit", "追加入力"),
    ]);

    expect(issues).toEqual([
      {
        code: "completion_target_has_answerable_questions",
        sourcePageId: "section-form",
        actionSource: "navigation_rule",
        ruleId: "rule-submit-vip",
        ruleName: "VIP 完了",
        targetPageId: "section-complete",
        answerableQuestionIds: ["question-after-submit"],
      },
    ]);
  });

  it("ignores malformed navigation rules instead of throwing", () => {
    const issues = validateCompletionTargetsInPlateContent([
      sectionNode("section-form", "入力"),
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-complete", "完了", {
        navigation_rules: [
          {},
          { action: null },
          { action: { type: "submit" } },
          { action: { type: "submit", target_id: 42 } },
        ],
      }),
      paragraph("送信ありがとうございました。"),
    ]);

    expect(issues).toEqual([]);
  });
});

describe("resolveReachableFormContent", () => {
  it("follows next/default navigation and returns reachable question ids", () => {
    const pages = splitPlateContentIntoPages([
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-2", "詳細", {
        default_action: { type: "next" },
      }),
      questionNode("long_text", "question-2", "詳細"),
    ]);

    expect(resolveReachableFormContent(pages, {}).pageIndexes).toEqual([0, 1]);
    expect(resolveReachableFormContent(pages, {}).questionIds).toEqual([
      "question-1",
      "question-2",
    ]);
  });

  it("follows matching jump_to_section rules and skips unreachable pages", () => {
    const pages = splitPlateContentIntoPages([
      questionNode("radio", "question-kind", "種別"),
      sectionNode("section-a", "A", {
        navigation_rules: [
          {
            id: "rule-jump-b",
            name: "B へ移動",
            conditions: [
              {
                question_id: "question-kind",
                operator: "equals",
                value: "b",
              },
            ],
            condition_match: "all",
            action: { type: "jump_to_section", target_id: "section-b" },
          },
        ],
        default_action: { type: "next" },
      }),
      questionNode("short_text", "question-a", "A の質問"),
      sectionNode("section-b", "B", {
        default_action: { type: "submit" },
      }),
      questionNode("short_text", "question-b", "B の質問"),
    ]);

    expect(
      resolveReachableFormContent(pages, { "question-kind": "b" }),
    ).toEqual({
      pageIndexes: [0, 2],
      questionIds: ["question-kind", "question-b"],
    });
  });

  it("stops at submit actions and does not include completion target questions", () => {
    const pages = splitPlateContentIntoPages([
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-complete", "完了", {
        default_action: { type: "submit", target_id: "section-complete" },
      }),
      paragraph("送信ありがとうございました。"),
    ]);

    expect(resolveReachableFormContent(pages, {})).toEqual({
      pageIndexes: [0],
      questionIds: ["question-1"],
    });
  });

  it("keeps cycle protection when navigation loops between pages", () => {
    const pages = splitPlateContentIntoPages([
      questionNode("short_text", "question-1", "氏名"),
      sectionNode("section-2", "2", {
        default_action: { type: "jump_to_section", target_id: "section-2" },
      }),
      questionNode("short_text", "question-2", "2 の質問"),
      sectionNode("section-3", "3", {
        default_action: { type: "jump_to_section", target_id: "section-2" },
      }),
      questionNode("short_text", "question-3", "3 の質問"),
    ]);

    expect(resolveReachableFormContent(pages, {})).toEqual({
      pageIndexes: [0, 1],
      questionIds: ["question-1", "question-2"],
    });
  });

  it("does not match includes_any or includes_all rules for unanswered values", () => {
    const pages = splitPlateContentIntoPages([
      questionNode("checkbox", "question-options", "選択"),
      sectionNode("section-any", "Any", {
        navigation_rules: [
          {
            id: "rule-any",
            name: "未回答 any",
            conditions: [
              {
                question_id: "question-options",
                operator: "includes_any",
              },
            ],
            condition_match: "all",
            action: { type: "jump_to_section", target_id: "section-all" },
          },
        ],
        default_action: { type: "next" },
      }),
      questionNode("short_text", "question-any", "Any の質問"),
      sectionNode("section-all", "All", {
        navigation_rules: [
          {
            id: "rule-all",
            name: "未回答 all",
            conditions: [
              {
                question_id: "question-options",
                operator: "includes_all",
              },
            ],
            condition_match: "all",
            action: { type: "submit" },
          },
        ],
        default_action: { type: "next" },
      }),
      questionNode("short_text", "question-all", "All の質問"),
    ]);

    expect(resolveReachableFormContent(pages, {})).toEqual({
      pageIndexes: [0, 1, 2],
      questionIds: ["question-options", "question-any", "question-all"],
    });
  });

  it("matches branch-dependent reachability when includes_all is answered", () => {
    const pages = splitPlateContentIntoPages([
      questionNode("checkbox", "question-options", "選択"),
      sectionNode("section-regular", "通常", {
        navigation_rules: [
          {
            id: "rule-premium",
            name: "プレミアム",
            conditions: [
              {
                question_id: "question-options",
                operator: "includes_all",
                value: ["premium", "support"],
              },
            ],
            condition_match: "all",
            action: { type: "jump_to_section", target_id: "section-premium" },
          },
        ],
        default_action: { type: "next" },
      }),
      questionNode("short_text", "question-regular", "通常質問"),
      sectionNode("section-premium", "プレミアム", {
        default_action: { type: "submit" },
      }),
      questionNode("short_text", "question-premium", "追加質問"),
    ]);

    expect(
      resolveReachableFormContent(pages, {
        "question-options": ["premium", "support"],
      }),
    ).toEqual({
      pageIndexes: [0, 2],
      questionIds: ["question-options", "question-premium"],
    });
  });
});

describe("validatePlateContent", () => {
  it("allows empty and slash-only paragraphs so authored text survives save", () => {
    expect(
      validatePlateContent([
        { type: "p", children: [{ text: "" }] },
        { type: "p", children: [] },
        { type: "p", children: [{ text: "/" }] },
      ]),
    ).toBe(true);
  });

  it("rejects a form question nested inside another form question", () => {
    expect(
      validatePlateContent([
        {
          type: "form_short_text",
          blockId: "question-1",
          children: [
            { type: "p", children: [{ text: "説明文" }] },
            {
              type: "form_long_text",
              blockId: "question-2",
              children: [{ type: "p", children: [{ text: "混入質問" }] }],
            },
          ],
        },
      ]),
    ).toBe(false);
  });

  it("rejects a form question nested through a non-question container inside another form question", () => {
    expect(
      validatePlateContent([
        {
          type: "form_short_text",
          blockId: "question-1",
          children: [
            {
              type: "column",
              children: [
                {
                  type: "form_long_text",
                  blockId: "question-2",
                  children: [{ type: "p", children: [{ text: "混入質問" }] }],
                },
              ],
            },
          ],
        },
      ]),
    ).toBe(false);
  });

  it("allows form questions inside non-question container nodes", () => {
    expect(
      validatePlateContent([
        {
          type: "column_group",
          children: [
            {
              type: "column",
              children: [
                {
                  type: "form_short_text",
                  blockId: "question-1",
                  children: [{ type: "p", children: [{ text: "氏名" }] }],
                },
              ],
            },
          ],
        },
      ]),
    ).toBe(true);
  });

  it("rejects a nested form question hidden past the max validation depth", () => {
    expect(
      validatePlateContent([
        {
          type: "form_short_text",
          blockId: "question-1",
          children: [
            wrapNode(
              {
                type: "form_long_text",
                blockId: "question-2",
                children: [{ type: "p", children: [{ text: "混入質問" }] }],
              },
              101,
            ),
          ],
        },
      ]),
    ).toBe(false);
  });

  it("allows content up to the supported validation depth", () => {
    expect(
      validatePlateContent([
        wrapNode(
          {
            type: "form_short_text",
            blockId: "question-1",
            children: [{ type: "p", children: [{ text: "氏名" }] }],
          },
          98,
        ),
      ]),
    ).toBe(true);
  });

  it("keeps existing malformed child handling inside valid top-level nodes", () => {
    expect(
      validatePlateContent([
        {
          type: "p",
          children: [
            "plain text child",
            null,
            { type: "span-without-children" },
          ],
        },
      ]),
    ).toBe(true);
  });
});

describe("removeNestedQuestionsFromPlateContent", () => {
  it("unwraps a question inserted into another question description", () => {
    const sanitized = removeNestedQuestionsFromPlateContent([
      {
        type: "form_short_text",
        blockId: "question-1",
        validation: { type: "short_text" },
        children: [
          { type: "p", children: [{ text: "説明文" }] },
          {
            type: "form_long_text",
            blockId: "question-2",
            validation: { type: "long_text" },
            children: [{ type: "p", children: [{ text: "混入質問" }] }],
          },
        ],
      },
    ]);

    expect(sanitized).toEqual([
      {
        type: "form_short_text",
        blockId: "question-1",
        validation: { type: "short_text" },
        children: [
          { type: "p", children: [{ text: "説明文" }] },
          { type: "p", children: [{ text: "混入質問" }] },
        ],
      },
    ]);
    expect(validatePlateContent(sanitized)).toBe(true);
    expect(extractQuestionsFromPlateContent(sanitized)).toHaveLength(1);
  });

  it("keeps form questions inside non-question containers", () => {
    const sanitized = removeNestedQuestionsFromPlateContent([
      {
        type: "column_group",
        children: [
          {
            type: "column",
            children: [
              {
                type: "form_short_text",
                blockId: "question-1",
                children: [{ type: "p", children: [{ text: "氏名" }] }],
              },
            ],
          },
        ],
      },
    ]);

    expect(sanitized).toEqual([
      {
        type: "column_group",
        children: [
          {
            type: "column",
            children: [
              {
                type: "form_short_text",
                blockId: "question-1",
                children: [{ type: "p", children: [{ text: "氏名" }] }],
              },
            ],
          },
        ],
      },
    ]);
  });

  it("unwraps a question nested through containers inside another question", () => {
    const sanitized = removeNestedQuestionsFromPlateContent([
      {
        type: "form_short_text",
        blockId: "question-1",
        children: [
          {
            type: "column_group",
            children: [
              {
                type: "column",
                children: [
                  {
                    type: "form_long_text",
                    blockId: "question-2",
                    validation: { type: "long_text" },
                    children: [{ type: "p", children: [{ text: "混入質問" }] }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);

    expect(sanitized).toEqual([
      {
        type: "form_short_text",
        blockId: "question-1",
        children: [
          {
            type: "column_group",
            children: [
              {
                type: "column",
                children: [{ type: "p", children: [{ text: "混入質問" }] }],
              },
            ],
          },
        ],
      },
    ]);
    expect(validatePlateContent(sanitized)).toBe(true);
    expect(extractQuestionsFromPlateContent(sanitized)).toHaveLength(1);
  });
});

type Children = Array<Record<string, unknown>>;

function p(nodeId: string, text: string) {
  return { type: "p", nodeId, children: [{ text }] };
}

describe("ensureNodeIds", () => {
  it("should add nodeId to nodes without one", () => {
    const nodes: Array<Record<string, unknown>> = [
      { type: "p", children: [{ text: "hello" }] },
      { type: "form_short_text", blockId: "b1", children: [{ text: "q1" }] },
    ];
    ensureNodeIds(nodes);
    expect(typeof nodes[0]?.nodeId).toBe("string");
    expect((nodes[0]?.nodeId as string).length).toBeGreaterThan(0);
    expect(nodes[1]?.nodeId).toBe("b1");
  });

  it("should not overwrite existing nodeId", () => {
    const nodes: Array<Record<string, unknown>> = [
      { type: "p", nodeId: "existing", children: [{ text: "" }] },
    ];
    ensureNodeIds(nodes);
    expect(nodes[0]?.nodeId).toBe("existing");
  });

  it("gives a new quote the ID of the block it wraps", () => {
    const nodes: Array<Record<string, unknown>> = [
      { type: "blockquote", children: [p("n1", "a"), p("n2", "b")] },
    ];
    ensureNodeIds(nodes);
    expect(nodes[0]?.nodeId).toBe("n1");
    expect((nodes[0]?.children as Children)[0]).toHaveProperty("nodeId", "n1");
  });

  it("shares the ID of a saved quote with its first block", () => {
    const nodes: Array<Record<string, unknown>> = [
      { type: "blockquote", nodeId: "n1", children: [p("x", "a")] },
    ];
    ensureNodeIds(nodes);
    expect((nodes[0]?.children as Children)[0]).toHaveProperty("nodeId", "n1");
  });

  it("gives a new ID to a block that repeats an earlier one", () => {
    const nodes: Array<Record<string, unknown>> = [p("n1", "a"), p("n1", "b")];
    ensureNodeIds(nodes);
    expect(nodes[0]?.nodeId).toBe("n1");
    expect(nodes[1]?.nodeId).toBe("n1~2");
  });

  it("numbers repeats of different IDs apart", () => {
    const nodes: Array<Record<string, unknown>> = [
      p("n1", "a"),
      p("n1~2", "b"),
      p("n1~2", "c"),
      p("n1", "d"),
    ];
    ensureNodeIds(nodes);
    expect(new Set(nodes.map((node) => node.nodeId)).size).toBe(4);
    expect(nodes[2]?.nodeId).toBe("n1~2~2");
  });

  it("shares the ID of a quote with every level nested inside it", () => {
    const nodes: Array<Record<string, unknown>> = [
      {
        type: "blockquote",
        nodeId: "n1",
        children: [{ type: "blockquote", children: [p("x", "a")] }],
      },
    ];
    ensureNodeIds(nodes);
    const inner = (nodes[0]?.children as Children)[0];
    expect(inner).toHaveProperty("nodeId", "n1");
    expect((inner?.children as Children)[0]).toHaveProperty("nodeId", "n1");
  });

  it("does not reuse an ID that another top-level node already has", () => {
    const nodes: Array<Record<string, unknown>> = [
      { type: "blockquote", children: [p("n1", "a")] },
      p("n1", "b"),
    ];
    ensureNodeIds(nodes);
    expect(nodes[0]?.nodeId).not.toBe("n1");
    expect(nodes[1]?.nodeId).toBe("n1");
  });
});
