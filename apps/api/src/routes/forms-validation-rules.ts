import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  paginationMetadata,
  paginationQuerySchema,
} from "../lib/constants/pagination";
import { withDualFormAuth } from "../lib/dual-auth";
import {
  countValidationRules,
  createValidationRule,
  deleteValidationRule,
  getValidationRule,
  listValidationRules,
  reorderValidationRules,
  updateValidationRule,
  ValidationRuleConfigError,
  ValidationRuleNotFoundError,
} from "../lib/forms/validation-rule-repository";
import { createHonoApp } from "../lib/hono";
import { createRateLimit, getClientIp } from "../lib/rate-limit";
import { OkResponseSchema } from "../types/domain/form-row";
import { isoDate } from "../types/domain/iso-date";
import {
  CreateFormValidationRuleSchema,
  FormValidationRuleSchema,
  ReorderFormValidationRulesSchema,
  UpdateFormValidationRuleSchema,
} from "../types/domain/validation-rule";

const FormValidationRuleWireSchema = FormValidationRuleSchema.extend({
  referencedBlockIds: z.array(z.string().min(1)),
  createdAt: isoDate,
  updatedAt: isoDate,
});

export const PaginatedFormValidationRulesResponseSchema = z.object({
  rules: z.array(FormValidationRuleWireSchema),
  pagination: z.object({
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative(),
  }),
});
export type PaginatedFormValidationRulesResponse = z.infer<
  typeof PaginatedFormValidationRulesResponseSchema
>;

export const FormValidationRuleWireResponseSchema = z.object({
  rule: FormValidationRuleWireSchema,
});
export type FormValidationRuleWireResponse = z.infer<
  typeof FormValidationRuleWireResponseSchema
>;

/** Error response shape returned by form validation rule endpoints. */
export const FormValidationRuleErrorResponseSchema = z.object({
  error: z.string().min(1),
});
/** Inferred TypeScript type for `FormValidationRuleErrorResponseSchema`. */
export type FormValidationRuleErrorResponse = z.infer<
  typeof FormValidationRuleErrorResponseSchema
>;

const formValidationRuleError = (
  error: string,
): FormValidationRuleErrorResponse => {
  const result = FormValidationRuleErrorResponseSchema.safeParse({ error });
  return result.success ? result.data : { error };
};

const formValidationRulesMutationRateLimit = createRateLimit({
  windowMs: 60 * 1000,
  maxRequests: 30,
  keyGenerator: (c) => {
    const auth = c.get("dualAuthContext");
    const subject =
      auth?.user_id !== undefined
        ? `user:${auth.user_id}`
        : `ip:${getClientIp(c)}`;
    return `rate_limit:forms-validation-rules:${subject}:${c.req.path}`;
  },
});

function configErrorResponse(
  error: unknown,
): FormValidationRuleErrorResponse | null {
  if (error instanceof ValidationRuleConfigError) {
    return formValidationRuleError(error.message);
  }
  return null;
}

export const formsValidationRulesRouter = createHonoApp()
  .use("/:id/validation-rules/*", withDualFormAuth("VIEWER"))
  .get(
    "/:id/validation-rules",
    zValidator("query", paginationQuerySchema),
    async (c) => {
      const formId = c.req.param("id");
      const { page, pageSize } = c.req.valid("query");
      const offset = (page - 1) * pageSize;
      try {
        const [rules, total] = await Promise.all([
          listValidationRules(formId, { limit: pageSize, offset }),
          countValidationRules(formId),
        ]);
        return c.json(
          PaginatedFormValidationRulesResponseSchema.parse({
            rules,
            pagination: paginationMetadata(page, pageSize, total),
          }),
        );
      } catch (error) {
        const response = configErrorResponse(error);
        if (response) return c.json(response, 400);
        throw error;
      }
    },
  )
  .post(
    "/:id/validation-rules",
    withDualFormAuth("EDITOR"),
    formValidationRulesMutationRateLimit,
    zValidator("json", CreateFormValidationRuleSchema),
    async (c) => {
      const formId = c.req.param("id");
      const payload = c.req.valid("json");
      try {
        const rule = await createValidationRule({ formId, payload });
        return c.json(
          FormValidationRuleWireResponseSchema.parse({ rule }),
          201,
        );
      } catch (error) {
        const response = configErrorResponse(error);
        if (response) return c.json(response, 400);
        throw error;
      }
    },
  )
  .put(
    "/:id/validation-rules/reorder",
    withDualFormAuth("EDITOR"),
    formValidationRulesMutationRateLimit,
    zValidator("json", ReorderFormValidationRulesSchema),
    async (c) => {
      const formId = c.req.param("id");
      const { orderings } = c.req.valid("json");
      await reorderValidationRules({ formId, orderings });
      return c.json(OkResponseSchema.parse({ ok: true }));
    },
  )
  .get("/:id/validation-rules/:ruleId", async (c) => {
    const formId = c.req.param("id");
    const ruleId = c.req.param("ruleId");
    try {
      const rule = await getValidationRule(formId, ruleId);
      if (!rule) {
        return c.json(
          formValidationRuleError("Validation rule not found"),
          404,
        );
      }
      return c.json(FormValidationRuleWireResponseSchema.parse({ rule }));
    } catch (error) {
      const response = configErrorResponse(error);
      if (response) return c.json(response, 400);
      throw error;
    }
  })
  .put(
    "/:id/validation-rules/:ruleId",
    withDualFormAuth("EDITOR"),
    formValidationRulesMutationRateLimit,
    zValidator("json", UpdateFormValidationRuleSchema),
    async (c) => {
      const formId = c.req.param("id");
      const ruleId = c.req.param("ruleId");
      const payload = c.req.valid("json");
      try {
        const rule = await updateValidationRule({ formId, ruleId, payload });
        return c.json(FormValidationRuleWireResponseSchema.parse({ rule }));
      } catch (error) {
        if (error instanceof ValidationRuleNotFoundError) {
          return c.json(formValidationRuleError(error.message), 404);
        }
        const response = configErrorResponse(error);
        if (response) return c.json(response, 400);
        throw error;
      }
    },
  )
  .delete(
    "/:id/validation-rules/:ruleId",
    withDualFormAuth("EDITOR"),
    formValidationRulesMutationRateLimit,
    async (c) => {
      const formId = c.req.param("id");
      const ruleId = c.req.param("ruleId");
      const ok = await deleteValidationRule({ formId, ruleId });
      if (!ok) {
        return c.json(
          formValidationRuleError("Validation rule not found"),
          404,
        );
      }
      return c.json(OkResponseSchema.parse({ ok: true }));
    },
  );
