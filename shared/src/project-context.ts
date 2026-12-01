import { z } from "zod";
import { IsoDateTimeSchema } from "./common.js";
import { InitAnswersSchema } from "./init-answers.js";

/** Repo-local config memory, not workflow state or a second editable memory store. */
export const ProjectContextSchema = InitAnswersSchema.omit({ locale: true }).extend({
  detected_at: IsoDateTimeSchema,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/, { message: "expected a SHA-256 hex digest" }),
});
export type ProjectContext = z.infer<typeof ProjectContextSchema>;
