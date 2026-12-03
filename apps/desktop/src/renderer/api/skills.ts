import {
  API_ROUTES,
  SkillRevisionSchema,
  SkillWithSourceSchema,
  type Skill,
  type SkillRevision,
  type UpdateSkillBody,
} from '@crewaid/shared';
import type { ApiClient } from './apiClient';
import { ApiRequestError, normalizeApiFailure } from './apiError';

/**
 * REST skill review routes.
 *
 * Five calls, and each answers the skill as it stands after the call:
 *
 * - the read is what the review surface opens on;
 * - the write answers the edited skill, whose `version` the orchestrator
 * has already bumped — adopting the response keeps the surface honest
 * without a second read that could race the next edit;
 * - revise takes a plain-language change and answers the NEW version the
 * compiler wrote from it — the path an edit takes when the person does
 * not want to (or should not have to) read the script (the server runs it as
 * a job since D-252; this call waits on the job);
 * - the discard answers nothing: the draft is gone, and the id the caller
 * sent is the only fact there was to learn;
 * - approve answers the same shape with `status` moved to `APPROVED` (a
 * skill can only be run once approved, so this is the transition the
 * whole review flow exists to make).
 *
 * The three that answer a skill parse through the same shared schema the read
 * does: the response to a write is a wire shape like any other, and letting it
 * skip validation would make an edit the one route where the renderer renders
 * what it did not verify (the rule, applied to REST).
 */

/** `GET /skills/:id` — the skill with its source, as stored. */
export function getSkill(client: ApiClient, skillId: string): Promise<Skill> {
  return client.request(API_ROUTES.skills.get, {
    params: { id: skillId },
    schema: SkillWithSourceSchema,
  });
}

/** `PATCH /skills/:id` — edit script, description, paramsSchema; bumps `version`. */
export function updateSkill(
  client: ApiClient,
  skillId: string,
  body: UpdateSkillBody,
): Promise<Skill> {
  return client.request(API_ROUTES.skills.update, {
    params: { id: skillId },
    body,
    schema: SkillWithSourceSchema,
  });
}

/** How often a revision in flight is asked about. */
const REVISION_POLL_MS = 1_500;
/**
 * How long the dialog waits for one. Two bounded compiler attempts are six
 * minutes; the server reports a revision that outlived fifteen as FAILED.
 */
const REVISION_WAIT_MS = 16 * 60_000;

/**
 * `POST /skills/:id/revise` — a change in plain language, compiled.
 *
 * Since D-252 the route answers 202 with a revision and the compile runs as a
 * job, so this polls the revision until it settles and then reads the version
 * it wrote — the next version row, back to `DRAFT` like every other
 * model-written version. The caller still sees one call that resolves to the
 * new skill, so the dialog waits exactly as it did. A revision the compiler
 * refused is a 400-shaped failure, which the dialog already words as "say it
 * differently".
 */
export async function reviseSkill(
  client: ApiClient,
  skillId: string,
  instruction: string,
): Promise<Skill> {
  let revision: SkillRevision = await client.request(API_ROUTES.skills.revise, {
    params: { id: skillId },
    body: { instruction },
    schema: SkillRevisionSchema,
  });
  const deadline = Date.now() + REVISION_WAIT_MS;
  while (revision.status === 'PENDING' || revision.status === 'RUNNING') {
    if (Date.now() > deadline) throw new ApiRequestError(normalizeApiFailure(undefined));
    await new Promise((resolve) => setTimeout(resolve, REVISION_POLL_MS));
    revision = await client.request(API_ROUTES.skills.getRevision, {
      params: { id: skillId, revisionId: revision.id },
      schema: SkillRevisionSchema,
    });
  }
  if (revision.status !== 'SUCCEEDED' || revision.resultSkillId === null) {
    // The sentence is the server's, for logs; the dialog renders its own copy.
    throw new ApiRequestError(normalizeApiFailure(400, revision.error ?? undefined));
  }
  return getSkill(client, revision.resultSkillId);
}

/** `DELETE /skills/:id` — throw a DRAFT away; 204, so there is nothing to parse. */
export function deleteSkill(client: ApiClient, skillId: string): Promise<void> {
  return client.request(API_ROUTES.skills.remove, { params: { id: skillId } });
}

/** `POST /skills/:id/approve` — `DRAFT` → `APPROVED`. */
export function approveSkill(client: ApiClient, skillId: string): Promise<Skill> {
  return client.request(API_ROUTES.skills.approve, {
    params: { id: skillId },
    schema: SkillWithSourceSchema,
  });
}
