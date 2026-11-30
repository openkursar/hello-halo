import express, { type RequestHandler } from 'express'

/** Skill packages carry bounded binary resources as base64; other JSON endpoints keep their existing limit. */
export function isSkillRequest(path: string): boolean {
  return path.startsWith('/api/skills/')
}

export const SKILL_BODY_LIMIT = '48mb'

export const parseSkillBody: RequestHandler = express.json({ limit: SKILL_BODY_LIMIT })
