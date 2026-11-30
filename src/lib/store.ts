import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { getDb } from "./db";
import { checkAnswer, formatHelp, type AnswerKind, type Question } from "./curriculum/answers";
import { SKILLS, getSkill, type Strand } from "./curriculum/skills";
import { addDays, detectFlags, masteryProgress, reviewOutcome, REVIEW_INTERVALS, REVIEW_QUESTIONS } from "./engine/mastery";
import {
  nextPlacementSkill,
  placedSkills,
  placementFinished,
  placementProgress,
  recordPlacementAnswer,
  startPlacement,
  type PlacementState,
} from "./engine/placement";
import { buildPlan, gradeProgress, isAvailable, DAILY_QUESTION_CAP, type PlanItem, type SkillState } from "./engine/planner";
import { schoolYearStart, summarize, type DayMinutes } from "./compliance";
import { clampProfile, defaultProfile, parseProfile, type FocusProfile } from "./focus";
import { badges, levelInfo, type BadgeStats } from "./game";
import { pickQuest, type Quest, type QuestKind } from "@/content/quests";
import { allCourses, allQuests, blockById, courseById, drillSettings, focusPresets, questById, scheduleBlocks, teacherFor } from "./content";
import { bandFor } from "./pixel/world";
import { ideaFor, type Block } from "@/content/schedule";
import { accuracyBand, factsPerMinute, forecast, GRADE_DONE, isStruggling, knowledgeGrade, wasteMeter } from "./engine/learningPlan";
import type { Visual } from "./curriculum/answers";
import { checkActivity, coachingFor, interactiveDone, LADDER, parseState, supportSummary, type SegmentState, type TeachState } from "./teaching";
import { expectedSeconds, gradeProbe, probeSolution } from "./probes";
import { adapt, buildProfile, conceptMastery, whatHelps, type Adaptation, type LearningEvent, type Profile } from "./learner";
import { angleOf, applyEvidence, blockers, conceptOf, emptyMeter, legacyConcept, lessonMastered, type Evidence, type Meter } from "./masteryMeter";
import type { Lesson, Probe } from "@/content/courses/types";
import { MIA_COURSE_PLANS, MIA_MINUTES, MIA_OVERTIME_ALERT_MINUTES, MIA_PAY, MIA_RINGS, MIA_SUBJECTS, MIA_TRANSFER_FIRST_DAY, MIA_TRANSFER_FIRST_DAYS, miaCoursePlan, miaIsCoreCourse, miaLessonWeight, type MiaCoursePlan, type MiaSettings } from "@/content/miacademy";
import { applyMia, clampMiaSettings, isOpen, isRunning, MiaRuleError, newTimer, parseMiaSettings, parseMiaState, remaining, type MiaAction, type MiaTimerState } from "./miaTimer";
import {
  guessStudentPdf,
  lessonDone,
  lessonTitleFromTask,
  nextNumberedPdfs,
  onlineTaskTitle,
  remainingItems,
  needsMaterials,
  isPacketPart,
  weekStart,
  type ItemState,
  type LessonItem,
  type ParsedActivity,
} from "./miaLessons";
import { planLessonItems, planLessons, type PlanTask } from "./miaPlan";

export type Mode = "learn" | "review" | "placement";

const TIMEZONE = process.env.APP_TIMEZONE ?? "America/Denver";
/** Time on one question beyond this doesn't count toward minutes (they walked away). */
const MAX_COUNTED_MS = 3 * 60 * 1000;

export const AVATARS = ["🦊", "🐼", "🦁", "🐙", "🦉", "🐢", "🚀", "⚡", "🌵", "🐉"];

export function today(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE }).format(new Date());
}

// ---------------- Families, parents, kids ----------------

/**
 * Parent: remove a kid and everything saved for them, from every table with a
 * kid_id. It can't be undone; the parent confirms by typing the kid's name.
 */
export function removeKid(familyId: number, kidId: number): void {
  const kid = getKid(kidId);
  if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  const db = getDb();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
    .map((t) => t.name)
    .filter((t) => t !== "kids" && (db.prepare(`PRAGMA table_info("${t}")`).all() as { name: string }[]).some((c) => c.name === "kid_id"));
  db.transaction(() => {
    // Rows can point at each other; check the links once everything is gone.
    db.pragma("defer_foreign_keys = ON");
    for (const t of tables) db.prepare(`DELETE FROM "${t}" WHERE kid_id = ?`).run(kidId);
    db.prepare("DELETE FROM kids WHERE id = ?").run(kidId);
  })();
}

export interface Kid {
  id: number;
  family_id: number;
  name: string;
  avatar: string;
  grade: number;
  daily_goal_minutes: number;
  xp: number;
  placement_done: number;
}

const KID_COLUMNS = "id, family_id, name, avatar, grade, daily_goal_minutes, xp, placement_done";

export function hasAnyParent(): boolean {
  return !!getDb().prepare("SELECT 1 FROM parents LIMIT 1").get();
}

export function createFamily(input: { familyName: string; parentName: string; email: string; password: string }): number {
  const db = getDb();
  const hash = bcrypt.hashSync(input.password, 10);
  return db.transaction(() => {
    const fam = db.prepare("INSERT INTO families (name) VALUES (?)").run(input.familyName);
    db.prepare("INSERT INTO parents (family_id, name, email, password_hash) VALUES (?, ?, ?, ?)").run(
      fam.lastInsertRowid,
      input.parentName,
      input.email.toLowerCase().trim(),
      hash,
    );
    return Number(fam.lastInsertRowid);
  })();
}

export function verifyParent(email: string, password: string): { id: number; family_id: number } | null {
  const row = getDb()
    .prepare("SELECT id, family_id, password_hash FROM parents WHERE email = ?")
    .get(email.toLowerCase().trim()) as { id: number; family_id: number; password_hash: string } | undefined;
  if (!row || !bcrypt.compareSync(password, row.password_hash)) return null;
  return { id: row.id, family_id: row.family_id };
}

export function getFamily(id: number): { id: number; name: string; school_year_start: string } | undefined {
  return getDb().prepare("SELECT id, name, school_year_start FROM families WHERE id = ?").get(id) as never;
}

export function setSchoolYearStart(familyId: number, monthDay: string): void {
  getDb().prepare("UPDATE families SET school_year_start = ? WHERE id = ?").run(monthDay, familyId);
}

export function addKid(
  familyId: number,
  input: { name: string; avatar: string; grade: number; pin: string; dailyGoal: number; focus?: FocusProfile },
): number {
  const res = getDb()
    .prepare("INSERT INTO kids (family_id, name, avatar, grade, pin_hash, daily_goal_minutes, focus) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(
      familyId,
      input.name,
      input.avatar,
      input.grade,
      bcrypt.hashSync(input.pin, 10),
      input.dailyGoal,
      JSON.stringify(clampProfile(input.focus ?? defaultProfile("unsure", focusPresets()))),
    );
  return Number(res.lastInsertRowid);
}

export function getFocus(kidId: number): FocusProfile {
  const row = getDb().prepare("SELECT focus FROM kids WHERE id = ?").get(kidId) as { focus: string | null } | undefined;
  return parseProfile(row?.focus, focusPresets());
}

export function setFocus(kidId: number, profile: FocusProfile): void {
  getDb().prepare("UPDATE kids SET focus = ? WHERE id = ?").run(JSON.stringify(clampProfile(profile)), kidId);
}

export function updateKid(kidId: number, input: { grade: number; dailyGoal: number; pin?: string }): void {
  const db = getDb();
  db.prepare("UPDATE kids SET grade = ?, daily_goal_minutes = ? WHERE id = ?").run(input.grade, input.dailyGoal, kidId);
  if (input.pin) db.prepare("UPDATE kids SET pin_hash = ? WHERE id = ?").run(bcrypt.hashSync(input.pin, 10), kidId);
}

export function resetPlacement(kidId: number): void {
  getDb().prepare("UPDATE kids SET placement_state = NULL, placement_done = 0 WHERE id = ?").run(kidId);
}

export function listKids(familyId?: number): Kid[] {
  const db = getDb();
  if (familyId === undefined) return db.prepare(`SELECT ${KID_COLUMNS} FROM kids ORDER BY id`).all() as Kid[];
  return db.prepare(`SELECT ${KID_COLUMNS} FROM kids WHERE family_id = ? ORDER BY id`).all(familyId) as Kid[];
}

export function getKid(id: number): Kid | undefined {
  return getDb().prepare(`SELECT ${KID_COLUMNS} FROM kids WHERE id = ?`).get(id) as Kid | undefined;
}

// Simple lockout so a sibling can't brute-force a 4-digit PIN.
const pinFailures = new Map<number, { count: number; until: number }>();

export function verifyKidPin(kidId: number, pin: string): "ok" | "wrong" | "locked" {
  const f = pinFailures.get(kidId);
  if (f && f.until > Date.now()) return "locked";
  const row = getDb().prepare("SELECT pin_hash FROM kids WHERE id = ?").get(kidId) as { pin_hash: string } | undefined;
  if (row && bcrypt.compareSync(pin, row.pin_hash)) {
    pinFailures.delete(kidId);
    return "ok";
  }
  const count = (f?.count ?? 0) + 1;
  pinFailures.set(kidId, { count, until: count >= 5 ? Date.now() + 5 * 60 * 1000 : 0 });
  return count >= 5 ? "locked" : "wrong";
}

// ---------------- Skill state ----------------

interface KidSkillRow {
  skill_id: string;
  status: "learning" | "mastered";
  source: string;
  mastered_at: string | null;
  review_stage: number;
  next_review: string | null;
  review_answered: number;
  review_correct: number;
  counting_after: number;
}

function kidSkillRows(kidId: number): KidSkillRow[] {
  return getDb().prepare("SELECT * FROM kid_skills WHERE kid_id = ?").all(kidId) as KidSkillRow[];
}

function kidSkill(kidId: number, skillId: string): KidSkillRow | undefined {
  return getDb().prepare("SELECT * FROM kid_skills WHERE kid_id = ? AND skill_id = ?").get(kidId, skillId) as
    | KidSkillRow
    | undefined;
}

export function skillStates(kidId: number): Map<string, SkillState> {
  return new Map(kidSkillRows(kidId).map((r) => [r.skill_id, { status: r.status, nextReview: r.next_review }]));
}

function learnAttempts(kidId: number, skillId: string, after: number): { correct: boolean; usedHint: boolean }[] {
  const rows = getDb()
    .prepare(
      "SELECT correct, used_hint FROM attempts WHERE kid_id = ? AND skill_id = ? AND mode = 'learn' AND id > ? ORDER BY id DESC LIMIT 10",
    )
    .all(kidId, skillId, after) as { correct: number; used_hint: number }[];
  return rows.reverse().map((r) => ({ correct: !!r.correct, usedHint: !!r.used_hint }));
}

export function skillProgress(kidId: number, skillId: string) {
  const row = kidSkill(kidId, skillId);
  return {
    status: row?.status ?? null,
    ...masteryProgress(learnAttempts(kidId, skillId, row?.counting_after ?? 0)),
  };
}

function questionsToday(kidId: number, skillId: string, mode: Mode): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM attempts WHERE kid_id = ? AND skill_id = ? AND mode = ? AND day = ?")
    .get(kidId, skillId, mode, today()) as { n: number };
  return row.n;
}

// ---------------- Daily plan ----------------

export interface PlanEntry extends PlanItem {
  title: string;
  grade: number;
  done: boolean;
  answeredToday: number;
}

export function todaysPlan(kidId: number): PlanEntry[] {
  const db = getDb();
  const day = today();
  const saved = db.prepare("SELECT plan FROM daily_plans WHERE kid_id = ? AND day = ?").get(kidId, day) as
    | { plan: string }
    | undefined;
  let items: PlanItem[];
  if (saved) {
    items = JSON.parse(saved.plan);
  } else {
    items = buildPlan(skillStates(kidId), day);
    db.prepare("INSERT INTO daily_plans (kid_id, day, plan) VALUES (?, ?, ?)").run(kidId, day, JSON.stringify(items));
  }

  return items.map((item) => {
    const skill = getSkill(item.skillId)!;
    const row = kidSkill(kidId, item.skillId);
    const answeredToday = questionsToday(kidId, item.skillId, item.type);
    const done =
      item.type === "review"
        ? !row || row.status === "learning" || (row.next_review !== null && row.next_review > day)
        : row?.status === "mastered" || answeredToday >= DAILY_QUESTION_CAP;
    return { ...item, title: skill.title, grade: skill.grade, done, answeredToday };
  });
}

/** If everything planned is done, add the next batch so a motivated kid can keep going. */
export function extendPlan(kidId: number): void {
  const db = getDb();
  const day = today();
  const current = todaysPlan(kidId);
  if (current.some((p) => !p.done)) return;
  const have = new Set(current.map((p) => `${p.type}:${p.skillId}`));
  const more = buildPlan(skillStates(kidId), day).filter((p) => {
    if (have.has(`${p.type}:${p.skillId}`)) return false;
    return p.type === "review" || questionsToday(kidId, p.skillId, "learn") < DAILY_QUESTION_CAP;
  });
  const items: PlanItem[] = [...current.map(({ type, skillId }) => ({ type, skillId })), ...more];
  db.prepare("UPDATE daily_plans SET plan = ? WHERE kid_id = ? AND day = ?").run(JSON.stringify(items), kidId, day);
}

// ---------------- Questions & answers ----------------

export interface PublicQuestion {
  id: string;
  skillId: string;
  skillTitle: string;
  mode: Mode;
  prompt: string;
  kind: AnswerKind;
  choices?: string[];
  visual?: Visual;
  teacher: { name: string; avatar: string; hue: number; greeting: string; inspiredBy: string };
  formatHelp: string;
}

export class PortalError extends Error {}

/** Thrown when today's screen-time cap is used up. */
export class CapReachedError extends PortalError {}

export function capStatus(kidId: number): { minutes: number; cap: number; reached: boolean } {
  const minutes = minutesOnDay(kidId, today());
  const cap = getFocus(kidId).dailyCapMinutes;
  return { minutes, cap, reached: minutes >= cap };
}

function getPlacementState(kidId: number): PlacementState {
  const row = getDb().prepare("SELECT placement_state FROM kids WHERE id = ?").get(kidId) as {
    placement_state: string | null;
  };
  return row.placement_state ? JSON.parse(row.placement_state) : startPlacement();
}

export function placementStatus(kidId: number) {
  const state = getPlacementState(kidId);
  return { finished: placementFinished(state), ...placementProgress(state) };
}

export function issueQuestion(kidId: number, mode: Mode, skillId?: string): PublicQuestion {
  if (mode === "placement") {
    const next = nextPlacementSkill(getPlacementState(kidId));
    if (!next) throw new PortalError("Placement is already finished.");
    skillId = next;
  }
  const skill = skillId ? getSkill(skillId) : undefined;
  if (!skill) throw new PortalError("Unknown skill.");
  if (capStatus(kidId).reached) {
    throw new CapReachedError("You've hit today's screen-time limit. Great work! Time for a real-world mission.");
  }

  const row = kidSkill(kidId, skill.id);
  if (mode === "learn" && !row && !isAvailable(skill, skillStates(kidId))) {
    throw new PortalError("This skill is still locked. Master the skills before it first.");
  }
  if (mode === "review" && row?.status !== "mastered") {
    throw new PortalError("Only mastered skills can be reviewed.");
  }

  const q = skill.generate(Math.random);
  const id = crypto.randomUUID();
  getDb()
    .prepare("INSERT INTO issued_questions (id, kid_id, skill_id, mode, payload, issued_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, kidId, skill.id, mode, JSON.stringify(q), Date.now());

  return {
    id,
    skillId: skill.id,
    skillTitle: skill.title,
    mode,
    prompt: q.prompt,
    kind: q.kind,
    choices: q.choices,
    visual: q.visual,
    teacher: (({ id, name, avatar, hue, greeting, inspiredBy }) => ({ id, name, avatar, hue, greeting, inspiredBy }))(teacherFor(skill.strand)),
    formatHelp: formatHelp(q.kind),
  };
}

/** A fully worked example for "watch one first". Not saved and not graded. */
export function workedExample(kidId: number, skillId: string) {
  const skill = getSkill(skillId);
  if (!skill) throw new PortalError("Unknown skill.");
  if (!kidSkill(kidId, skill.id) && !isAvailable(skill, skillStates(kidId))) {
    throw new PortalError("This skill is still locked.");
  }
  const q = skill.generate(Math.random);
  return { skillTitle: skill.title, prompt: q.prompt, visual: q.visual, hint: q.hint, answer: q.answer, explanation: q.explanation };
}

interface IssuedRow {
  id: string;
  kid_id: number;
  skill_id: string;
  mode: Mode;
  payload: string;
  issued_at: number;
  hint_used: number;
  answered: number;
}

function issued(kidId: number, questionId: string): IssuedRow & { question: Question } {
  const row = getDb().prepare("SELECT * FROM issued_questions WHERE id = ? AND kid_id = ?").get(questionId, kidId) as
    | IssuedRow
    | undefined;
  if (!row) throw new PortalError("Question not found.");
  return { ...row, question: JSON.parse(row.payload) };
}

/** Marks the hint as used and returns what a tutor needs to write one. */
export function takeHint(kidId: number, questionId: string): { question: Question; skillTitle: string; grade: number } {
  const row = issued(kidId, questionId);
  if (row.answered) throw new PortalError("That question is already answered.");
  getDb().prepare("UPDATE issued_questions SET hint_used = 1 WHERE id = ?").run(questionId);
  const skill = getSkill(row.skill_id)!;
  const kid = getKid(kidId)!;
  return { question: row.question, skillTitle: skill.title, grade: kid.grade };
}

export type AnswerResult =
  | { formatError: string }
  | {
      correct: boolean;
      correctAnswer: string;
      explanation: string;
      xpGained: number;
      mastery?: { correct: number; count: number; mastered: boolean; justMastered: boolean };
      review?: { answered: number; total: number; finished: boolean; passed?: boolean };
      placement?: { finished: boolean; done: number; total: number };
    };

export function submitAnswer(kidId: number, questionId: string, input: string): AnswerResult {
  const db = getDb();
  const row = issued(kidId, questionId);
  if (row.answered) throw new PortalError("That question is already answered.");

  const check = checkAnswer(row.question, input);
  if (!check.ok) return { formatError: check.formatError };

  const day = today();
  const usedHint = !!row.hint_used;
  const responseMs = Math.min(Date.now() - row.issued_at, MAX_COUNTED_MS);

  return db.transaction((): AnswerResult => {
    db.prepare("UPDATE issued_questions SET answered = 1, answered_at = ?, correct = ? WHERE id = ?").run(Date.now(), check.correct ? 1 : 0, questionId);
    const attempt = db
      .prepare(
        "INSERT INTO attempts (kid_id, skill_id, mode, correct, used_hint, response_ms, answer, day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(kidId, row.skill_id, row.mode, check.correct ? 1 : 0, usedHint ? 1 : 0, responseMs, input.slice(0, 100), day);

    const base = {
      correct: check.correct,
      correctAnswer: row.question.answer,
      explanation: row.question.explanation,
    };
    let xp = check.correct ? (usedHint ? 5 : 10) : 0;

    if (row.mode === "learn") {
      let ks = kidSkill(kidId, row.skill_id);
      if (!ks) {
        db.prepare("INSERT INTO kid_skills (kid_id, skill_id, status) VALUES (?, ?, 'learning')").run(kidId, row.skill_id);
        ks = kidSkill(kidId, row.skill_id)!;
      }
      const progress = masteryProgress(learnAttempts(kidId, row.skill_id, ks.counting_after));
      const justMastered = ks.status === "learning" && progress.mastered;
      if (justMastered) {
        db.prepare(
          "UPDATE kid_skills SET status = 'mastered', source = 'practice', mastered_at = ?, review_stage = 0, next_review = ? WHERE kid_id = ? AND skill_id = ?",
        ).run(day, addDays(day, REVIEW_INTERVALS[0]), kidId, row.skill_id);
        xp += 50;
      }
      addXp(kidId, xp);
      return { ...base, xpGained: xp, mastery: { ...progress, justMastered } };
    }

    if (row.mode === "review") {
      const ks = kidSkill(kidId, row.skill_id)!;
      const answered = ks.review_answered + 1;
      const correct = ks.review_correct + (check.correct ? 1 : 0);
      if (answered < REVIEW_QUESTIONS) {
        db.prepare("UPDATE kid_skills SET review_answered = ?, review_correct = ? WHERE kid_id = ? AND skill_id = ?").run(
          answered,
          correct,
          kidId,
          row.skill_id,
        );
        addXp(kidId, xp);
        return { ...base, xpGained: xp, review: { answered, total: REVIEW_QUESTIONS, finished: false } };
      }
      const outcome = reviewOutcome(ks.review_stage, correct, day);
      if (outcome.passed) {
        db.prepare(
          "UPDATE kid_skills SET review_stage = ?, next_review = ?, review_answered = 0, review_correct = 0 WHERE kid_id = ? AND skill_id = ?",
        ).run(outcome.stage, outcome.nextReview, kidId, row.skill_id);
        xp += 20;
      } else {
        db.prepare(
          "UPDATE kid_skills SET status = 'learning', review_stage = 0, next_review = NULL, review_answered = 0, review_correct = 0, counting_after = ? WHERE kid_id = ? AND skill_id = ?",
        ).run(Number(attempt.lastInsertRowid), kidId, row.skill_id);
      }
      addXp(kidId, xp);
      return {
        ...base,
        xpGained: xp,
        review: { answered, total: REVIEW_QUESTIONS, finished: true, passed: outcome.passed },
      };
    }

    // Placement
    const state = recordPlacementAnswer(getPlacementState(kidId), check.correct);
    const finished = placementFinished(state);
    db.prepare("UPDATE kids SET placement_state = ?, placement_done = ? WHERE id = ?").run(
      JSON.stringify(state),
      finished ? 1 : 0,
      kidId,
    );
    if (finished) applyPlacement(kidId, placedSkills(state), day);
    xp = check.correct ? 5 : 0;
    addXp(kidId, xp);
    return { ...base, xpGained: xp, placement: { finished, ...placementProgress(state) } };
  })();
}

/** For the game layer (mini-games): the same XP-and-coins award as learning. */
export function awardXp(kidId: number, xp: number): void {
  addXp(kidId, xp);
}

/** XP for learning; coins come with it (1 coin per 5 XP, at least 1) for the game's shop. */
function addXp(kidId: number, xp: number): void {
  if (xp) getDb().prepare("UPDATE kids SET xp = xp + ?, coins = coins + ? WHERE id = ?").run(xp, xp > 0 ? Math.max(1, Math.round(xp / 5)) : 0, kidId);
}

/** Marks placed skills as known. Reviews are spread out so they don't all land on one day. */
function applyPlacement(kidId: number, skills: string[], day: string): void {
  const db = getDb();
  const upsert = db.prepare(`
    INSERT INTO kid_skills (kid_id, skill_id, status, source, mastered_at, review_stage, next_review)
    VALUES (?, ?, 'mastered', 'placement', ?, 1, ?)
    ON CONFLICT (kid_id, skill_id) DO NOTHING`);
  skills.forEach((skillId, i) => upsert.run(kidId, skillId, day, addDays(day, 7 + (i % 21))));
  db.prepare("DELETE FROM daily_plans WHERE kid_id = ? AND day = ?").run(kidId, day);
}

// ---------------- Stats for kids and parents ----------------

export function minutesOnDay(kidId: number, day: string): number {
  const row = getDb()
    .prepare("SELECT COALESCE(SUM(response_ms), 0) AS ms FROM attempts WHERE kid_id = ? AND day = ?")
    .get(kidId, day) as { ms: number };
  return Math.round(row.ms / 60000);
}

export function streak(kidId: number): number {
  const days = new Set(
    (getDb().prepare("SELECT DISTINCT day FROM attempts WHERE kid_id = ? ORDER BY day DESC LIMIT 400").all(kidId) as {
      day: string;
    }[]).map((r) => r.day),
  );
  let d = today();
  if (!days.has(d)) d = addDays(d, -1); // today not started yet doesn't break the streak
  let n = 0;
  while (days.has(d)) {
    n++;
    d = addDays(d, -1);
  }
  return n;
}

export function kidFlags(kidId: number) {
  const db = getDb();
  const todays = (db
    // Placement misses are expected (it probes above their level), so they don't count as rushing.
    .prepare(
      "SELECT skill_id, correct, used_hint, response_ms FROM attempts WHERE kid_id = ? AND day = ? AND mode != 'placement' ORDER BY id",
    )
    .all(kidId, today()) as { skill_id: string; correct: number; used_hint: number; response_ms: number }[]).map((a) => ({
    skillId: a.skill_id,
    correct: !!a.correct,
    usedHint: !!a.used_hint,
    responseMs: a.response_ms,
  }));
  const learning = kidSkillRows(kidId)
    .filter((r) => r.status === "learning")
    .map((r) => {
      const n = (db
        .prepare("SELECT COUNT(*) AS n FROM attempts WHERE kid_id = ? AND skill_id = ? AND mode = 'learn' AND id > ?")
        .get(kidId, r.skill_id, r.counting_after) as { n: number }).n;
      const recent = learnAttempts(kidId, r.skill_id, r.counting_after);
      const acc = recent.length ? recent.filter((a) => a.correct).length / recent.length : 1;
      return { skillId: r.skill_id, attempts: n, recentAccuracy: acc };
    });
  return detectFlags(todays, learning).map((f) => ({
    ...f,
    skillTitle: f.skillId ? getSkill(f.skillId)?.title : undefined,
  }));
}

export function skillTable(kidId: number) {
  const rows = new Map(kidSkillRows(kidId).map((r) => [r.skill_id, r]));
  const states = skillStates(kidId);
  return SKILLS.map((s) => {
    const r = rows.get(s.id);
    const status = r?.status ?? (isAvailable(s, states) ? "ready" : "locked");
    return {
      id: s.id,
      title: s.title,
      grade: s.grade,
      strand: s.strand,
      code: s.code,
      status,
      source: r?.source ?? null,
      masteredAt: r?.mastered_at ?? null,
      nextReview: r?.next_review ?? null,
    };
  });
}

export function recentMastered(kidId: number, sinceDay: string) {
  return (getDb()
    .prepare(
      "SELECT skill_id, mastered_at FROM kid_skills WHERE kid_id = ? AND status = 'mastered' AND source = 'practice' AND mastered_at >= ? ORDER BY mastered_at DESC",
    )
    .all(kidId, sinceDay) as { skill_id: string; mastered_at: string }[]).map((r) => ({
    ...r,
    title: getSkill(r.skill_id)?.title ?? r.skill_id,
  }));
}

export function weekStats(kidId: number) {
  const since = addDays(today(), -6);
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) AS questions, COALESCE(SUM(correct), 0) AS correct, COALESCE(SUM(used_hint), 0) AS hints, COALESCE(SUM(response_ms), 0) AS ms FROM attempts WHERE kid_id = ? AND day >= ?",
    )
    .get(kidId, since) as { questions: number; correct: number; hints: number; ms: number };
  return { since, ...row, minutes: Math.round(row.ms / 60000) };
}

// ---------------- Activity log & compliance ----------------

export function logActivity(kidId: number, input: { day: string; subject: string; minutes: number; note: string }): void {
  getDb()
    .prepare("INSERT INTO activity_log (kid_id, day, subject, minutes, note) VALUES (?, ?, ?, ?, ?)")
    .run(kidId, input.day, input.subject, input.minutes, input.note);
}

export function deleteActivity(kidId: number, id: number): void {
  getDb().prepare("DELETE FROM activity_log WHERE id = ? AND kid_id = ?").run(id, kidId);
}

export function activities(kidId: number, sinceDay: string) {
  return getDb()
    .prepare("SELECT id, day, subject, minutes, note FROM activity_log WHERE kid_id = ? AND day >= ? ORDER BY day DESC, id DESC")
    .all(kidId, sinceDay) as { id: number; day: string; subject: string; minutes: number; note: string }[];
}

/** Portal math time plus everything the parent logged, since the school year started. */
export function complianceRows(kidId: number, sinceDay: string): DayMinutes[] {
  const portal = (getDb()
    .prepare("SELECT day, SUM(response_ms) AS ms FROM attempts WHERE kid_id = ? AND day >= ? GROUP BY day")
    .all(kidId, sinceDay) as { day: string; ms: number }[]).map((r) => ({
    date: r.day,
    subject: "Math",
    minutes: Math.round(r.ms / 60000),
  }));
  const logged = activities(kidId, sinceDay).map((a) => ({ date: a.day, subject: a.subject, minutes: a.minutes }));
  return [...portal, ...logged];
}

export function compliance(kidId: number, familyId: number) {
  const fam = getFamily(familyId);
  const start = schoolYearStart(today(), fam?.school_year_start ?? "08-01");
  return { start, ...summarize(complianceRows(kidId, start)) };
}

// ---------------- Side quests, missions & sprints ----------------

/** Quests turned in during the last 30 days (optionally not counting today). */
function recentQuestIds(kidId: number, includeToday = true): Set<string> {
  const rows = getDb()
    .prepare("SELECT quest_id FROM quest_log WHERE kid_id = ? AND day >= ? AND day <= ?")
    .all(kidId, addDays(today(), -30), includeToday ? today() : addDays(today(), -1)) as { quest_id: string }[];
  return new Set(rows.map((r) => r.quest_id));
}

export function nextSideQuest(kidId: number, kinds: QuestKind[]): Quest {
  return pickQuest(recentQuestIds(kidId), kinds, Math.random, allQuests());
}

/** Missions offered on the kid's home page. Same three all day, new ones tomorrow. */
export function missionBoard(kidId: number, count = 3): Quest[] {
  let state = [...`${kidId}:${today()}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const rand = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 2 ** 32;
  };
  // Today's turned-in missions stay on the board so the kid sees their status.
  const exclude = recentQuestIds(kidId, false);
  const picked: Quest[] = [];
  for (let i = 0; i < count; i++) {
    const q = pickQuest(exclude, ["mission"], rand, allQuests());
    if (picked.some((p) => p.id === q.id)) break;
    picked.push(q);
    exclude.add(q.id);
  }
  return picked;
}

export function completeQuest(kidId: number, questId: string, response = ""): { status: string; xpGained: number } {
  const quest = questById(questId);
  if (!quest) throw new PortalError("Unknown quest.");
  const db = getDb();
  const day = today();
  if (db.prepare("SELECT 1 FROM quest_log WHERE kid_id = ? AND quest_id = ? AND day = ?").get(kidId, questId, day)) {
    throw new PortalError("You already turned in that quest today.");
  }
  if (quest.kind === "create" && response.trim().length < 10) {
    throw new PortalError("Write a little more so a parent can see your thinking.");
  }
  const status = quest.kind === "mission" ? "pending" : "done";
  db.prepare("INSERT INTO quest_log (kid_id, quest_id, kind, status, response, day) VALUES (?, ?, ?, ?, ?, ?)").run(
    kidId,
    questId,
    quest.kind,
    status,
    response.trim().slice(0, 1000),
    day,
  );
  // Missions earn their XP when a parent approves them.
  const xp = quest.kind === "mission" ? 0 : quest.xp;
  addXp(kidId, xp);
  return { status, xpGained: xp };
}

type QuestLogBase = {
  id: number;
  kid_id: number;
  quest_id: string;
  kind: QuestKind;
  status: "done" | "pending" | "approved" | "declined";
  response: string;
  day: string;
};

export type QuestLogRow = QuestLogBase & { title: string; xp: number; minutes: number; subject: string };

function withQuest<T extends QuestLogBase>(r: T): T & QuestLogRow {
  const q = questById(r.quest_id);
  return { ...r, title: q?.title ?? r.quest_id, xp: q?.xp ?? 0, minutes: q?.minutes ?? 0, subject: q?.subject ?? "Other" };
}

export function questLog(kidId: number, sinceDay: string): QuestLogRow[] {
  return (getDb()
    .prepare("SELECT id, kid_id, quest_id, kind, status, response, day FROM quest_log WHERE kid_id = ? AND day >= ? ORDER BY id DESC")
    .all(kidId, sinceDay) as QuestLogBase[]).map(withQuest);
}

export function pendingMissions(familyId: number) {
  return (getDb()
    .prepare(
      `SELECT q.id, q.kid_id, q.quest_id, q.kind, q.status, q.response, q.day, k.name AS kidName, k.avatar
       FROM quest_log q JOIN kids k ON k.id = q.kid_id
       WHERE k.family_id = ? AND q.status = 'pending' ORDER BY q.id`,
    )
    .all(familyId) as (QuestLogBase & { kidName: string; avatar: string })[]).map(withQuest);
}

/** Approving a mission awards its XP and logs its minutes under its subject for records. */
export function reviewMission(familyId: number, logId: number, approve: boolean): void {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT q.kid_id, q.quest_id, q.day, q.status FROM quest_log q JOIN kids k ON k.id = q.kid_id WHERE q.id = ? AND k.family_id = ?",
    )
    .get(logId, familyId) as { kid_id: number; quest_id: string; day: string; status: string } | undefined;
  if (!row || row.status !== "pending") throw new PortalError("That mission isn't waiting for review.");
  const quest = questById(row.quest_id);
  db.transaction(() => {
    db.prepare("UPDATE quest_log SET status = ?, reviewed_at = datetime('now') WHERE id = ?").run(
      approve ? "approved" : "declined",
      logId,
    );
    if (approve && quest) {
      addXp(row.kid_id, quest.xp);
      if (quest.minutes && quest.subject) {
        logActivity(row.kid_id, { day: row.day, subject: quest.subject, minutes: quest.minutes, note: `Mission: ${quest.title}` });
      }
    }
  })();
}

export function recordSprint(kidId: number): void {
  getDb().prepare("INSERT INTO sprint_log (kid_id, day) VALUES (?, ?)").run(kidId, today());
}

export function sprintsToday(kidId: number): number {
  return (getDb().prepare("SELECT COUNT(*) AS n FROM sprint_log WHERE kid_id = ? AND day = ?").get(kidId, today()) as { n: number }).n;
}

export function gameStats(kid: Kid): BadgeStats {
  const db = getDb();
  const count = (sql: string) => (db.prepare(sql).get(kid.id) as { n: number }).n;
  const rows = kidSkillRows(kid.id);
  const mastered = new Set(rows.filter((r) => r.status === "mastered").map((r) => r.skill_id));
  const strands = [...new Set(SKILLS.map((s) => s.strand))];
  return {
    mastered: mastered.size,
    streak: streak(kid.id),
    // Each passed review moves a skill up one stage. Placement skills start at stage 1.
    reviewsPassed: rows.reduce((t, r) => t + Math.max(0, r.review_stage - (r.source === "placement" ? 1 : 0)), 0),
    questsDone: count("SELECT COUNT(*) AS n FROM quest_log WHERE kid_id = ? AND status IN ('done', 'approved')"),
    missionsApproved: count("SELECT COUNT(*) AS n FROM quest_log WHERE kid_id = ? AND status = 'approved'"),
    sprintsDone: count("SELECT COUNT(*) AS n FROM sprint_log WHERE kid_id = ?"),
    level: levelInfo(kid.xp).level,
    worldsComplete: strands.filter((st) => SKILLS.filter((s) => s.strand === st).every((s) => mastered.has(s.id))).length,
  };
}

export function kidBadges(kid: Kid) {
  return badges(gameStats(kid));
}

// ---------------- AI teachers ----------------

export interface TutorContext {
  question: Question;
  skillId: string;
  skillTitle: string;
  strand: Strand;
  grade: number;
  answered: boolean;
}

/** Everything a teacher needs to talk about one issued question. */
export function tutorContext(kidId: number, questionId: string): TutorContext {
  const row = issued(kidId, questionId);
  const skill = getSkill(row.skill_id)!;
  return {
    question: row.question,
    skillId: skill.id,
    skillTitle: skill.title,
    strand: skill.strand,
    grade: getKid(kidId)!.grade,
    answered: !!row.answered,
  };
}

/** Getting help before answering means the question won't count toward mastery (same as a hint). */
export function markHelped(kidId: number, questionId: string): void {
  getDb().prepare("UPDATE issued_questions SET hint_used = 1 WHERE id = ? AND kid_id = ? AND answered = 0").run(questionId, kidId);
}

export function tutorMessagesToday(kidId: number): number {
  return (getDb()
    .prepare("SELECT COUNT(*) AS n FROM tutor_messages WHERE kid_id = ? AND day = ? AND role = 'kid'")
    .get(kidId, today()) as { n: number }).n;
}

export function logTutor(
  kidId: number,
  m: { questionId: string | null; skillId: string; teacherId: string; kind: "chat" | "lesson" | "why"; role: "kid" | "teacher"; content: string },
): void {
  getDb()
    .prepare(
      "INSERT INTO tutor_messages (kid_id, question_id, skill_id, teacher_id, kind, role, content, day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(kidId, m.questionId, m.skillId, m.teacherId, m.kind, m.role, m.content, today());
}

/** The chat about one question so far, oldest first. */
export function tutorChat(kidId: number, questionId: string): { role: "kid" | "teacher"; content: string }[] {
  return getDb()
    .prepare("SELECT role, content FROM tutor_messages WHERE kid_id = ? AND question_id = ? AND kind = 'chat' ORDER BY id")
    .all(kidId, questionId) as { role: "kid" | "teacher"; content: string }[];
}

/** Recent teacher conversations for the parent, newest first. */
export function recentTutorMessages(kidId: number, sinceDay: string, limit = 200) {
  return (getDb()
    .prepare(
      "SELECT id, question_id, skill_id, teacher_id, kind, role, content, day, created_at FROM tutor_messages WHERE kid_id = ? AND day >= ? ORDER BY id DESC LIMIT ?",
    )
    .all(kidId, sinceDay, limit) as {
    id: number;
    question_id: string | null;
    skill_id: string;
    teacher_id: string;
    kind: string;
    role: "kid" | "teacher";
    content: string;
    day: string;
    created_at: string;
  }[]).map((r) => ({ ...r, skillTitle: getSkill(r.skill_id)?.title ?? r.skill_id }));
}

// ---------------- The 2-hour day (Phase 2b) ----------------

export interface BlockStatus {
  block: Block;
  minutes: number;
  pct: number;
  state: "open" | "pending" | "approved" | "declined" | "done";
  idea: string;
}

/** Today's blocks with progress. Portal math minutes fill the math block, then the booster. */
export function dayBlocks(kidId: number): BlockStatus[] {
  const day = today();
  let math = minutesOnDay(kidId, day) + drillMinutesOnDay(kidId, day);
  const logs = new Map(
    (getDb().prepare("SELECT block_id, minutes, status FROM block_log WHERE kid_id = ? AND day = ?").all(kidId, day) as {
      block_id: string;
      minutes: number;
      status: BlockStatus["state"];
    }[]).map((r) => [r.block_id, r]),
  );
  return scheduleBlocks().map((block) => {
    let minutes = 0;
    let state: BlockStatus["state"] = "open";
    if (block.kind === "portal") {
      minutes = Math.min(block.minutes, math);
      math -= minutes;
      if (minutes >= block.minutes) state = "done";
    } else {
      const log = logs.get(block.id);
      if (log) {
        minutes = log.status === "declined" ? 0 : log.minutes;
        state = log.status;
      }
      // Lessons finished today in this block's courses count too.
      const fromCourses = courseMinutesToday(kidId, block.courses ?? []);
      if (fromCourses) {
        minutes = Math.min(block.minutes * 2, minutes + fromCourses);
        if (state === "open" && minutes >= block.minutes) state = "done";
      }
    }
    return { block, minutes, pct: Math.min(100, Math.round((minutes / block.minutes) * 100)), state, idea: ideaFor(block, day) };
  });
}

/** The kid finished a guided block. It waits for a parent to approve. */
export function finishBlock(kidId: number, blockId: string, minutes: number, note: string): void {
  const block = blockById(blockId);
  if (!block || block.kind !== "guided") throw new PortalError("Unknown block.");
  const m = Math.max(1, Math.min(block.minutes * 2, Math.round(minutes)));
  const res = getDb()
    .prepare("INSERT INTO block_log (kid_id, block_id, day, minutes, note, status) VALUES (?, ?, ?, ?, ?, 'pending') ON CONFLICT DO NOTHING")
    .run(kidId, block.id, today(), m, note.trim().slice(0, 500));
  if (!res.changes) throw new PortalError("You already turned in that block today.");
}

export function pendingBlocks(familyId: number) {
  return (getDb()
    .prepare(
      `SELECT b.id, b.kid_id, b.block_id, b.day, b.minutes, b.note, k.name AS kidName, k.avatar
       FROM block_log b JOIN kids k ON k.id = b.kid_id WHERE k.family_id = ? AND b.status = 'pending' ORDER BY b.id`,
    )
    .all(familyId) as { id: number; kid_id: number; block_id: string; day: string; minutes: number; note: string; kidName: string; avatar: string }[]).map(
    (r) => ({ ...r, block: blockById(r.block_id) }),
  );
}

/** Approving a block logs its minutes under the block's subject for records. */
export function reviewBlock(familyId: number, logId: number, approve: boolean): void {
  const db = getDb();
  const row = db
    .prepare("SELECT b.kid_id, b.block_id, b.day, b.minutes, b.note, b.status FROM block_log b JOIN kids k ON k.id = b.kid_id WHERE b.id = ? AND k.family_id = ?")
    .get(logId, familyId) as { kid_id: number; block_id: string; day: string; minutes: number; note: string; status: string } | undefined;
  if (!row || row.status !== "pending") throw new PortalError("That block isn't waiting for review.");
  const block = blockById(row.block_id);
  db.transaction(() => {
    db.prepare("UPDATE block_log SET status = ? WHERE id = ?").run(approve ? "approved" : "declined", logId);
    if (approve && block) {
      logActivity(row.kid_id, {
        day: row.day,
        subject: block.subject,
        minutes: row.minutes,
        note: `${block.label} block${row.note ? `: ${row.note}` : ""}`.slice(0, 300),
      });
      addXp(row.kid_id, 25);
    }
  })();
}

// ---------------- Goals ----------------

export function getGoal(kidId: number): { grade: number; target_day: string } | undefined {
  return getDb().prepare("SELECT grade, target_day FROM goals WHERE kid_id = ?").get(kidId) as never;
}

export function setGoal(kidId: number, grade: number, targetDay: string): void {
  getDb()
    .prepare(
      "INSERT INTO goals (kid_id, grade, target_day) VALUES (?, ?, ?) ON CONFLICT (kid_id) DO UPDATE SET grade = excluded.grade, target_day = excluded.target_day",
    )
    .run(kidId, grade, targetDay);
}

// ---------------- Fact drills ----------------

export const DRILL_OPS = ["+", "−", "×", "÷"] as const;

export function saveDrill(kidId: number, op: string, correct: number, wrong: number, seconds: number): void {
  if (!(DRILL_OPS as readonly string[]).includes(op)) throw new PortalError("Unknown drill.");
  getDb()
    .prepare("INSERT INTO drill_results (kid_id, day, op, correct, wrong, seconds) VALUES (?, ?, ?, ?, ?, ?)")
    .run(kidId, today(), op, Math.max(0, Math.min(200, correct)), Math.max(0, Math.min(200, wrong)), Math.max(1, Math.min(300, seconds)));
}

function drillMinutesOnDay(kidId: number, day: string): number {
  const row = getDb().prepare("SELECT COALESCE(SUM(seconds), 0) AS s FROM drill_results WHERE kid_id = ? AND day = ?").get(kidId, day) as {
    s: number;
  };
  return Math.round(row.s / 60);
}

/** Best recent speed (facts per minute) for each operation. */
export function drillStats(kidId: number) {
  const rows = getDb()
    .prepare("SELECT op, correct, seconds, day FROM drill_results WHERE kid_id = ? AND day >= ? ORDER BY id DESC")
    .all(kidId, addDays(today(), -30)) as { op: string; correct: number; seconds: number; day: string }[];
  return DRILL_OPS.map((op) => {
    const mine = rows.filter((r) => r.op === op);
    const best = Math.max(0, ...mine.map((r) => factsPerMinute(r.correct, r.seconds)));
    return {
      op,
      best,
      runs: mine.length,
      last: mine[0] ? factsPerMinute(mine[0].correct, mine[0].seconds) : null,
      fluent: best >= drillSettings().fluentPerMinute,
    };
  });
}

// ---------------- Test scores ----------------

export function addTestScore(
  kidId: number,
  s: { testDay: string; test: string; subject: string; score: number; achievementPct: number | null; growthPct: number | null },
): void {
  getDb()
    .prepare("INSERT INTO test_scores (kid_id, test_day, test, subject, score, achievement_pct, growth_pct) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(kidId, s.testDay, s.test, s.subject, s.score, s.achievementPct, s.growthPct);
}

export function deleteTestScore(kidId: number, id: number): void {
  getDb().prepare("DELETE FROM test_scores WHERE id = ? AND kid_id = ?").run(id, kidId);
}

export function testScores(kidId: number) {
  return getDb()
    .prepare("SELECT id, test_day, test, subject, score, achievement_pct, growth_pct FROM test_scores WHERE kid_id = ? ORDER BY test_day, id")
    .all(kidId) as {
    id: number;
    test_day: string;
    test: string;
    subject: string;
    score: number;
    achievement_pct: number | null;
    growth_pct: number | null;
  }[];
}

// ---------------- Learning plan ----------------

const PACE_WEEKS = 4;

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
}

/** Everything on the parent's learning plan, computed from practice data. */
export function learningPlan(kid: Kid) {
  const db = getDb();
  const rows = gradeProgress(skillStates(kid.id));
  const since = addDays(today(), -PACE_WEEKS * 7);
  const masteredRecently = (db
    .prepare("SELECT COUNT(*) AS n FROM kid_skills WHERE kid_id = ? AND status = 'mastered' AND source = 'practice' AND mastered_at >= ?")
    .get(kid.id, since) as { n: number }).n;
  const minutesRecently = Math.round(
    (db.prepare("SELECT COALESCE(SUM(response_ms), 0) AS ms FROM attempts WHERE kid_id = ? AND day >= ?").get(kid.id, since) as { ms: number }).ms /
      60000,
  );
  // Observe at least a week, so a first busy day doesn't look like a huge pace.
  const firstDay = (db.prepare("SELECT MIN(day) AS d FROM attempts WHERE kid_id = ?").get(kid.id) as { d: string | null }).d;
  const daysActive = firstDay ? Math.max(7, Math.min(PACE_WEEKS * 7, daysBetween(firstDay, today()) + 1)) : PACE_WEEKS * 7;
  const weeksObserved = daysActive / 7;

  const grades = rows.map((r) => ({
    ...r,
    pct: Math.round((r.mastered / r.total) * 100),
    forecast: forecast(r, masteredRecently, minutesRecently, weeksObserved),
  }));

  const week = weekStats(kid.id);
  const recent = db
    .prepare("SELECT issued_at, answered_at, correct FROM issued_questions WHERE kid_id = ? AND mode != 'placement' AND issued_at >= ? ORDER BY issued_at")
    .all(kid.id, Date.now() - 7 * 864e5) as { issued_at: number; answered_at: number | null; correct: number | null }[];
  const waste = wasteMeter(
    recent
      .map((q, i) => ({ q, next: recent[i + 1] }))
      .filter(({ q }) => q.answered_at !== null)
      .map(({ q, next }) => {
        const gap = next ? next.issued_at - q.answered_at! : null;
        return { correct: !!q.correct, responseMs: q.answered_at! - q.issued_at, reviewMs: gap !== null && gap < 10 * 60_000 ? gap : null };
      }),
  );

  return {
    ageGrade: kid.grade,
    knowledgeGrade: Math.min(knowledgeGrade(rows), 9),
    grades,
    masteredRecently,
    minutesRecently,
    weeksObserved: Math.round(weeksObserved * 10) / 10,
    accuracy: { correct: week.correct, total: week.questions, band: accuracyBand(week.correct, week.questions) },
    waste,
  };
}

/** Progress toward the kid's goal: skills left and the pace needed to hit the date. */
export function goalProgress(kid: Kid) {
  const goal = getGoal(kid.id);
  if (!goal) return null;
  const row = gradeProgress(skillStates(kid.id)).find((r) => r.grade === goal.grade);
  if (!row) return null;
  const remaining = Math.max(0, Math.ceil(row.total * GRADE_DONE) - row.mastered);
  const days = Math.max(0, daysBetween(today(), goal.target_day));
  const schoolDays = Math.max(1, Math.round((days * 5) / 7));
  return {
    ...goal,
    mastered: row.mastered,
    total: row.total,
    remaining,
    days,
    perSchoolDay: Math.round((remaining / schoolDays) * 10) / 10,
    perWeek: Math.round((remaining / Math.max(1, days / 7)) * 10) / 10,
    done: remaining === 0,
  };
}

// ---------------- Struggle detector ----------------

/** Mastered prerequisites of a skill: where to go "back to basics" when stuck. */
export function masteredPrereqs(kidId: number, skillId: string): { id: string; title: string }[] {
  const states = skillStates(kidId);
  return (getSkill(skillId)?.prereqs ?? [])
    .filter((p) => states.get(p)?.status === "mastered")
    .map((p) => ({ id: p, title: getSkill(p)!.title }));
}

/** Skills the kid is stuck on right now (see isStruggling). */
export function strugglingSkills(kidId: number): string[] {
  return kidSkillRows(kidId)
    .filter((r) => r.status === "learning")
    .filter((r) => {
      const n = (getDb()
        .prepare("SELECT COUNT(*) AS n FROM attempts WHERE kid_id = ? AND skill_id = ? AND mode = 'learn' AND id > ?")
        .get(kidId, r.skill_id, r.counting_after) as { n: number }).n;
      return isStruggling(learnAttempts(kidId, r.skill_id, r.counting_after), n);
    })
    .map((r) => r.skill_id);
}

// ---------------- Courses (Phase 3) ----------------

/** Share of check questions needed to pass a lesson's check. */
export const CHECK_PASS = 0.8;

/**
 * Rounds of the mastery check a kid may have before we stop asking. Past this
 * the lesson is not landing, so they move on and it is flagged for a parent to
 * sit down with them, rather than leaving them to grind on one idea.
 */
export const STUCK_AFTER_ROUNDS = 4;

interface LessonRow {
  id: number;
  kid_id: number;
  course_id: string;
  lesson_id: string;
  check_best: number;
  check_total: number;
  check_passed: number;
  task_status: "none" | "done" | "pending" | "approved" | "declined";
  task_response: string;
  task_feedback: string;
  completed_day: string | null;
  minutes: number;
}

function lessonRow(kidId: number, courseId: string, lessonId: string): LessonRow | undefined {
  return getDb()
    .prepare("SELECT * FROM lesson_progress WHERE kid_id = ? AND course_id = ? AND lesson_id = ?")
    .get(kidId, courseId, lessonId) as LessonRow | undefined;
}

function ensureLessonRow(kidId: number, courseId: string, lessonId: string): LessonRow {
  getDb().prepare("INSERT INTO lesson_progress (kid_id, course_id, lesson_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(kidId, courseId, lessonId);
  return lessonRow(kidId, courseId, lessonId)!;
}

export type LessonStatus = "locked" | "open" | "started" | "waiting" | "done";

function statusOf(row: LessonRow | undefined, unlocked: boolean): LessonStatus {
  if (row?.completed_day) return "done";
  if (!unlocked) return "locked";
  if (row?.task_status === "pending") return "waiting";
  if (row && (row.check_best > 0 || row.task_status !== "none")) return "started";
  return "open";
}

/** Every course with each lesson's status. Lessons unlock in order. */
/** Courses written for this kid's grade band (4-5, 6-8 or 9-12). */
/** Electives a parent switched off for a kid (K-5 course subjects like "span"). */
export function electivesOff(kidId: number): string[] {
  const row = getDb().prepare("SELECT electives_off FROM kids WHERE id = ?").get(kidId) as { electives_off: string | null } | undefined;
  try {
    const v = JSON.parse(row?.electives_off ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function setElectivesOff(kidId: number, off: string[]): void {
  getDb().prepare("UPDATE kids SET electives_off = ? WHERE id = ?").run(JSON.stringify(off), kidId);
}

/**
 * The courses a kid can take. Grades K-5: their grade's courses and earlier
 * grades' (their explore worlds), minus switched-off electives, plus the
 * grades 4-5 band courses. Grades 6-12: their grade band's courses.
 */
function coursesForKid(kidId: number) {
  const grade = (getDb().prepare("SELECT grade FROM kids WHERE id = ?").get(kidId) as { grade: number } | undefined)?.grade ?? 7;
  const band = bandFor(grade);
  if (grade <= 5) {
    const off = new Set(electivesOff(kidId));
    return allCourses().filter((c) =>
      c.grade !== undefined ? c.grade <= grade && !off.has(c.id.replace(/-(k|[0-5])$/, "")) : grade >= 4 && c.band === "sprout",
    );
  }
  return allCourses().filter((c) => c.grade === undefined && (c.band ?? "adventurer") === band);
}

export function courseOverview(kidId: number) {
  const rows = getDb().prepare("SELECT * FROM lesson_progress WHERE kid_id = ?").all(kidId) as LessonRow[];
  const byKey = new Map(rows.map((r) => [`${r.course_id}:${r.lesson_id}`, r]));
  return coursesForKid(kidId).map((course) => {
    let prevDone = true;
    const lessons = course.lessons.map((lesson) => {
      const row = byKey.get(`${course.id}:${lesson.id}`);
      const status = statusOf(row, prevDone);
      prevDone = status === "done";
      return { lesson, status };
    });
    return { course, lessons, done: lessons.filter((l) => l.status === "done").length };
  });
}

/** Everything the lesson page needs, or null if the course or lesson doesn't exist. */
export function lessonView(kidId: number, courseId: string, lessonId: string) {
  const overview = courseOverview(kidId).find((c) => c.course.id === courseId);
  if (!overview) return null;
  const i = overview.lessons.findIndex((l) => l.lesson.id === lessonId);
  if (i < 0) return null;
  const row = lessonRow(kidId, courseId, lessonId);
  return {
    course: overview.course,
    lesson: overview.lessons[i].lesson,
    status: overview.lessons[i].status,
    index: i,
    next: overview.lessons[i + 1]?.lesson ?? null,
    checkPassed: !!row?.check_passed,
    checkBest: row?.check_best ?? 0,
    taskStatus: row?.task_status ?? "none",
    taskResponse: row?.task_response ?? "",
    taskFeedback: row?.task_feedback ?? "",
  };
}

function openLesson(kidId: number, courseId: string, lessonId: string) {
  const v = lessonView(kidId, courseId, lessonId);
  if (!v) throw new PortalError("Lesson not found.");
  if (v.status === "locked") throw new PortalError("Finish the lesson before this one first.");
  return v;
}

/** Finishes a lesson once its check is passed and its task is done or approved. Logs minutes and XP. */
function maybeCompleteLesson(kidId: number, courseId: string, lessonId: string): boolean {
  const course = courseById(courseId);
  const lesson = course?.lessons.find((l) => l.id === lessonId);
  const row = lessonRow(kidId, courseId, lessonId);
  if (!course || !lesson || !row || row.completed_day) return false;
  if (lesson.teach?.length) {
    const support = (getDb().prepare("SELECT support FROM lesson_progress WHERE id = ?").get(row.id) as { support: string | null }).support;
    const state = parseState(support, lesson.teach.length);
    if (!interactiveDone(lesson, state)) return false;
    // The real gate for a taught lesson: every idea has to be mastered - shown
    // from several angles, unaided, and taught back. The meter replaces the old
    // "80% on the check questions" pass mark rather than sitting alongside it.
    //
    // A kid who has had plenty of goes without the meter moving is let through
    // instead of grinding on one idea, and it is flagged for the parents
    // (teachProgress().stuck, and lessonBlockers for the detail).
    const meters = lessonMeters(kidId, courseId, lesson, lessonId);
    if (meters.length && !lessonMastered(meters)) {
      if ((state.masteryRounds ?? 0) < STUCK_AFTER_ROUNDS) return false;
      if (!state.stuck) {
        state.stuck = true;
        saveTeachState(row.id, state);
      }
    }
  } else if (lesson.check.length && !row.check_passed) {
    // Older lessons with no teaching parts still go by the check questions.
    return false;
  }
  if (lesson.task && row.task_status !== "done" && row.task_status !== "approved") return false;
  const day = today();
  const db = getDb();
  db.transaction(() => {
    db.prepare("UPDATE lesson_progress SET completed_day = ?, minutes = ?, updated_at = datetime('now') WHERE id = ?").run(day, lesson.minutes, row.id);
    logActivity(kidId, { day, subject: lesson.subject ?? course.subject, minutes: lesson.minutes, note: `Lesson: ${course.title} · ${lesson.title}`.slice(0, 300) });
    addXp(kidId, 50);
  })();
  return true;
}

/** Grades a lesson check. `answers` holds the chosen index for each question. */
export function submitCheck(kidId: number, courseId: string, lessonId: string, answers: number[]) {
  const { lesson } = openLesson(kidId, courseId, lessonId);
  const results = lesson.check.map((q, i) => ({ correct: answers[i] === q.answer, answer: q.answer, why: q.why }));
  const score = results.filter((r) => r.correct).length;
  const total = lesson.check.length;
  const passed = total === 0 || score / total >= CHECK_PASS;
  const row = ensureLessonRow(kidId, courseId, lessonId);
  getDb()
    .prepare("UPDATE lesson_progress SET check_best = MAX(check_best, ?), check_total = ?, check_passed = MAX(check_passed, ?), updated_at = datetime('now') WHERE id = ?")
    .run(score, total, passed ? 1 : 0, row.id);
  addXp(kidId, score * 5);
  const completed = maybeCompleteLesson(kidId, courseId, lessonId);
  return { score, total, passed, results, completed, xpGained: score * 5 + (completed ? 50 : 0) };
}

/**
 * Turns in a lesson task. Written work counts right away (and gets feedback);
 * projects, labs and speeches wait for a parent.
 */
export function submitTask(kidId: number, courseId: string, lessonId: string, response: string) {
  const { lesson } = openLesson(kidId, courseId, lessonId);
  if (!lesson.task) throw new PortalError("This lesson has no task.");
  const text = response.trim().slice(0, 6000);
  if (text.length < 20) throw new PortalError("Write a bit more so your work can be checked.");
  const row = ensureLessonRow(kidId, courseId, lessonId);
  if (row.task_status === "pending") throw new PortalError("This is already waiting for a parent to check.");
  const status = lesson.task.kind === "write" ? "done" : "pending";
  getDb()
    .prepare("UPDATE lesson_progress SET task_status = ?, task_response = ?, task_feedback = '', updated_at = datetime('now') WHERE id = ?")
    .run(status, text, row.id);
  const completed = maybeCompleteLesson(kidId, courseId, lessonId);
  return { status, completed, lesson };
}

export function saveTaskFeedback(kidId: number, courseId: string, lessonId: string, feedback: string): void {
  getDb()
    .prepare("UPDATE lesson_progress SET task_feedback = ? WHERE kid_id = ? AND course_id = ? AND lesson_id = ?")
    .run(feedback.slice(0, 6000), kidId, courseId, lessonId);
}

/** Projects, labs and speeches waiting for a parent. */
export function pendingCourseTasks(familyId: number) {
  return (getDb()
    .prepare(
      `SELECT p.id, p.kid_id, p.course_id, p.lesson_id, p.task_response, k.name AS kidName, k.avatar
       FROM lesson_progress p JOIN kids k ON k.id = p.kid_id
       WHERE k.family_id = ? AND p.task_status = 'pending' ORDER BY p.updated_at`,
    )
    .all(familyId) as { id: number; kid_id: number; course_id: string; lesson_id: string; task_response: string; kidName: string; avatar: string }[]).map((r) => {
    const course = courseById(r.course_id);
    const lesson = course?.lessons.find((l) => l.id === r.lesson_id);
    return { ...r, course, lesson };
  });
}

export function reviewCourseTask(familyId: number, progressId: number, approve: boolean): void {
  const row = getDb()
    .prepare("SELECT p.* FROM lesson_progress p JOIN kids k ON k.id = p.kid_id WHERE p.id = ? AND k.family_id = ?")
    .get(progressId, familyId) as LessonRow | undefined;
  if (!row || row.task_status !== "pending") throw new PortalError("That task isn't waiting for review.");
  getDb().prepare("UPDATE lesson_progress SET task_status = ?, updated_at = datetime('now') WHERE id = ?").run(approve ? "approved" : "declined", row.id);
  if (approve) maybeCompleteLesson(row.kid_id, row.course_id, row.lesson_id);
}

/** Minutes of lessons finished today in the given courses (fills 2-hour-day rings). */
export function courseMinutesToday(kidId: number, courseIds: string[]): number {
  if (!courseIds.length) return 0;
  const rows = getDb()
    .prepare("SELECT course_id, minutes FROM lesson_progress WHERE kid_id = ? AND completed_day = ?")
    .all(kidId, today()) as { course_id: string; minutes: number }[];
  return rows.filter((r) => courseIds.includes(r.course_id)).reduce((t, r) => t + r.minutes, 0);
}

/** Recent course work for the parent: written answers, feedback and status. */
export function recentCourseWork(kidId: number, limit = 30) {
  return (getDb()
    .prepare("SELECT * FROM lesson_progress WHERE kid_id = ? AND task_status != 'none' ORDER BY updated_at DESC LIMIT ?")
    .all(kidId, limit) as LessonRow[]).map((r) => {
    const course = courseById(r.course_id);
    return { ...r, course, lesson: course?.lessons.find((l) => l.id === r.lesson_id) };
  });
}

// ---------------- Teaching model: coaching and struggle tracking ----------------

function teachContext(kidId: number, courseId: string, lessonId: string) {
  const v = lessonView(kidId, courseId, lessonId);
  if (!v) throw new PortalError("Lesson not found.");
  if (v.status === "locked") throw new PortalError("Finish the lesson before this one first.");
  const row = ensureLessonRow(kidId, courseId, lessonId);
  const raw = (getDb().prepare("SELECT support FROM lesson_progress WHERE id = ?").get(row.id) as { support: string | null }).support;
  return { ...v, rowId: row.id, state: parseState(raw, v.lesson.teach?.length ?? 0) };
}

function saveTeachState(rowId: number, state: TeachState): void {
  getDb().prepare("UPDATE lesson_progress SET support = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(state), rowId);
}

/** Where a kid is in a lesson's teaching (for resuming). */
export function teachProgress(kidId: number, courseId: string, lessonId: string): TeachState {
  return teachContext(kidId, courseId, lessonId).state;
}

/**
 * A quick-think answer. Right: the segment is done. Wrong: climb the coaching
 * ladder (see lib/teaching.ts) and return the next kind of help.
 */
export function answerThink(kidId: number, courseId: string, lessonId: string, segIndex: number, choice: number) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const seg = ctx.lesson.teach?.[segIndex];
  if (!seg) throw new PortalError("Unknown part of the lesson.");
  const st = ctx.state.segments[segIndex];
  if (choice === seg.think.answer) {
    const first = !st.done;
    if (!st.done) st.done = "passed";
    saveTeachState(ctx.rowId, ctx.state);
    if (first) logThinkResolved(kidId, courseId, lessonId, segIndex, st, true);
    addXp(kidId, st.misses === 0 ? 10 : 5);
    return { correct: true, why: seg.think.why, state: st, coaching: null, needsAi: false };
  }
  st.misses++;
  st.rung = Math.max(st.rung, Math.min(LADDER.reveal, st.misses));
  if (st.rung >= LADDER.reveal && !st.done) {
    st.done = "supported";
    logThinkResolved(kidId, courseId, lessonId, segIndex, st, false);
  }
  saveTeachState(ctx.rowId, ctx.state);
  return {
    correct: false,
    why: null,
    state: st,
    coaching: coachingFor(seg, st, choice),
    // The AI coach steps in at the example rung with an explanation built around this kid's mistakes.
    needsAi: st.rung === LADDER.example,
    seg,
    lesson: ctx.lesson,
    course: ctx.course,
  };
}

/** The smaller first-step question shown when a kid is stuck. */
export function answerSimpler(kidId: number, courseId: string, lessonId: string, segIndex: number, choice: number) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const seg = ctx.lesson.teach?.[segIndex];
  if (!seg) throw new PortalError("Unknown part of the lesson.");
  const q = seg.approaches.simpler;
  const correct = choice === q.answer;
  if (correct) {
    ctx.state.segments[segIndex].simplerDone = true;
    saveTeachState(ctx.rowId, ctx.state);
  }
  return { correct, feedback: correct ? q.why : q.hints[choice] || "Not quite. Try another one." };
}

/** "I'm lost": climb one rung of help without counting a miss. */
export function imLost(kidId: number, courseId: string, lessonId: string, segIndex: number) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const seg = ctx.lesson.teach?.[segIndex];
  if (!seg) throw new PortalError("Unknown part of the lesson.");
  const st = ctx.state.segments[segIndex];
  st.lost++;
  st.rung = Math.min(LADDER.example, Math.max(st.rung + 1, LADDER.analogy));
  saveTeachState(ctx.rowId, ctx.state);
  const c = coachingFor(seg, st, seg.think.answer);
  return { state: st, coaching: { ...c, hint: "" }, needsAi: st.rung === LADDER.example, seg, lesson: ctx.lesson, course: ctx.course };
}

export function noteAiRescue(kidId: number, courseId: string, lessonId: string, segIndex: number): void {
  const ctx = teachContext(kidId, courseId, lessonId);
  if (!ctx.state.segments[segIndex]) return;
  ctx.state.segments[segIndex].aiRescues++;
  saveTeachState(ctx.rowId, ctx.state);
}

/** Checks the hands-on activity. */
export function answerActivity(kidId: number, courseId: string, lessonId: string, answer: number[]) {
  const ctx = teachContext(kidId, courseId, lessonId);
  if (!ctx.lesson.activity) throw new PortalError("This lesson has no activity.");
  const result = checkActivity(ctx.lesson.activity, answer);
  ctx.state.activity.tries++;
  // After 3 tries, show the solution and let them continue: practice, not a wall.
  const showSolution = !result.correct && ctx.state.activity.tries >= 3;
  if (result.correct || showSolution) ctx.state.activity.done = true;
  saveTeachState(ctx.rowId, ctx.state);
  if (result.correct) addXp(kidId, 15);
  const w = ctx.lesson.activity;
  const solution = !showSolution
    ? null
    : w.type === "sort"
      ? w.items.map((it) => it.bucket)
      : w.type === "sequence"
        ? w.steps.map((_, i) => i)
        : w.type === "highlight"
          ? w.correct
          : null;
  return { ...result, tries: ctx.state.activity.tries, done: ctx.state.activity.done, solution };
}

/** Records an "explain it back" attempt. Done when understood, or after three honest tries. */
export function recordExplain(kidId: number, courseId: string, lessonId: string, understood: boolean, feedback: string) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const e = ctx.state.explain;
  e.tries++;
  e.understood = e.understood || understood;
  e.feedback = feedback.slice(0, 2000);
  if (understood || e.tries >= 3) e.done = true;
  saveTeachState(ctx.rowId, ctx.state);
  if (understood) {
    addXp(kidId, 20);
    // Explaining it back is what satisfies the meter's teach-back. Running out
    // of tries is not: that is why e.done and understood are kept apart.
    markTaught(kidId, courseId, lessonConcepts(ctx.lesson, lessonId));
  }
  maybeCompleteLesson(kidId, courseId, lessonId);
  return { ...e };
}

export function explainContext(kidId: number, courseId: string, lessonId: string) {
  const ctx = teachContext(kidId, courseId, lessonId);
  if (!ctx.lesson.explain) throw new PortalError("This lesson has no explain-it-back step.");
  return ctx;
}

/** Context for a question a kid asks their teacher during one part of a lesson. */
export function askContext(kidId: number, courseId: string, lessonId: string, seg: number) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const segment = Number.isInteger(seg) && seg >= 0 ? ctx.lesson.teach?.[seg] : undefined;
  return { ...ctx, segment };
}

/**
 * What a kid has said to their teachers in this course before (questions they
 * asked, explanations they gave), newest first. Teachers use it to connect
 * ideas across lessons.
 */
export function kidVoiceMemory(kidId: number, courseId: string, limit = 8): string[] {
  return (getDb()
    .prepare("SELECT content FROM tutor_messages WHERE kid_id = ? AND teacher_id = ? AND role = 'kid' ORDER BY id DESC LIMIT ?")
    .all(kidId, `course:${courseId}`, limit) as { content: string }[]).map((r) => r.content.slice(0, 240));
}

/** Lessons where a kid needed extra help, for the parent's page. */
export function supportReport(kidId: number) {
  const rows = getDb()
    .prepare("SELECT course_id, lesson_id, support, completed_day FROM lesson_progress WHERE kid_id = ? AND support IS NOT NULL ORDER BY updated_at DESC")
    .all(kidId) as { course_id: string; lesson_id: string; support: string; completed_day: string | null }[];
  return rows
    .map((r) => {
      const course = courseById(r.course_id);
      const lesson = course?.lessons.find((l) => l.id === r.lesson_id);
      if (!course || !lesson) return null;
      const state = parseState(r.support, lesson.teach?.length ?? 0);
      return {
        course,
        lesson,
        completed: r.completed_day,
        segments: supportSummary(lesson, state),
        explain: state.explain,
        activityTries: state.activity.tries,
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x && (x.segments.length > 0 || x.explain.tries > 1 || !x.explain.understood && x.explain.done));
}

/** Checks an activity used as a teaching visual (practice only; it doesn't affect progress). */
export function checkSegmentVisual(kidId: number, courseId: string, lessonId: string, segIndex: number, answer: number[]) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const w = ctx.lesson.teach?.[segIndex]?.visual;
  if (!w) throw new PortalError("Nothing to check here.");
  return checkActivity(w, answer);
}

// ---------------- Learning events, probes and the learner model (Phase 3c) ----------------

const MAX_MS = 10 * 60_000;
const clampMs = (ms: unknown) => Math.max(0, Math.min(MAX_MS, Math.round(Number(ms) || 0)));

/** One row per answered item: what the learner model learns from. */
export function logLearningEvent(
  kidId: number,
  e: { subject: string; concept: string; firstTry: boolean; score: number; ms: number; expectedMs: number; helped: boolean; source: string },
): void {
  getDb()
    .prepare(
      "INSERT INTO learning_events (kid_id, subject, concept, first_try, score, ms, expected_ms, helped, source, day, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(kidId, e.subject, e.concept, e.firstTry ? 1 : 0, e.score, clampMs(e.ms), Math.round(e.expectedMs), e.helped ? 1 : 0, e.source, today(), Date.now());
}

// ---------------- The hidden mastery meter ----------------

interface MeterRow {
  p: number;
  angles: string;
  taught: number;
  last_seen: number;
}

const rowToMeter = (r: MeterRow | undefined): Meter => {
  if (!r) return emptyMeter();
  let angles: string[] = [];
  try {
    const parsed = JSON.parse(r.angles);
    if (Array.isArray(parsed)) angles = parsed.filter((a): a is string => typeof a === "string");
  } catch {
    angles = [];
  }
  return { p: r.p, angles, taught: !!r.taught, lastSeen: r.last_seen };
};

function saveMeter(kidId: number, subject: string, concept: string, m: Meter): void {
  getDb()
    .prepare(
      `INSERT INTO concept_mastery (kid_id, subject, concept, p, angles, taught, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (kid_id, concept) DO UPDATE SET subject = excluded.subject, p = excluded.p, angles = excluded.angles,
         taught = excluded.taught, last_seen = excluded.last_seen, updated_at = datetime('now')`,
    )
    .run(kidId, subject, concept, m.p, JSON.stringify(m.angles), m.taught ? 1 : 0, m.lastSeen);
}

/**
 * How to rebuild a meter from answers a kid gave before the meter existed:
 * which old learning_events rows belong to this idea, and what angle each was.
 */
interface MeterSeed {
  /** Old concept ids for this idea, mapped to the angle of the probe that sits there. */
  angleByLegacy: Map<string, string>;
}

/**
 * The meter for one idea. A kid part-way through a lesson before the meter
 * existed keeps their progress: the first read rebuilds it from the answers
 * already on record.
 */
export function meterFor(kidId: number, subject: string, concept: string, seed?: MeterSeed): Meter {
  const row = getDb().prepare("SELECT p, angles, taught, last_seen FROM concept_mastery WHERE kid_id = ? AND concept = ?").get(kidId, concept) as
    | MeterRow
    | undefined;
  if (row) return rowToMeter(row);
  if (!seed?.angleByLegacy.size) return emptyMeter();
  const ids = [...seed.angleByLegacy.keys()];
  const past = getDb()
    .prepare(
      `SELECT concept, first_try, score, ms, expected_ms, helped, at FROM learning_events
       WHERE kid_id = ? AND concept IN (${ids.map(() => "?").join(", ")}) ORDER BY at`,
    )
    .all(kidId, ...ids) as { concept: string; first_try: number; score: number; ms: number; expected_ms: number; helped: number; at: number }[];
  if (!past.length) return emptyMeter();
  const seeded = past.reduce(
    (m, r) =>
      applyEvidence(m, {
        concept,
        angle: seed.angleByLegacy.get(r.concept) ?? "other",
        correct: r.score >= 1,
        firstTry: !!r.first_try,
        // The old rows only recorded whether any help was used, so take the
        // middle of the ladder rather than crediting or penalising too much.
        rung: r.helped ? LADDER.analogy : 0,
        ms: r.ms,
        expectedMs: r.expected_ms,
        at: r.at,
      }),
    emptyMeter(),
  );
  saveMeter(kidId, subject, concept, seeded);
  return seeded;
}

/**
 * Folds one answer into the meter for its idea and saves it.
 * Call this *before* logging the learning event, so that rebuilding a meter
 * from history can never count the same answer twice.
 */
export function recordEvidence(kidId: number, subject: string, e: Evidence, seed?: MeterSeed): Meter {
  const next = applyEvidence(meterFor(kidId, subject, e.concept, seed), e);
  saveMeter(kidId, subject, e.concept, next);
  return next;
}

/** Marks an idea as taught back (the kid showed they can explain it). */
export function markTaught(kidId: number, subject: string, concepts: string[]): void {
  for (const c of concepts) {
    const m = meterFor(kidId, subject, c);
    if (!m.taught) saveMeter(kidId, subject, c, { ...m, taught: true });
  }
}

/** Every idea a lesson teaches, with the old event ids and angles that feed each one. */
export function lessonIdeas(lesson: Lesson, lessonId: string): Map<string, MeterSeed> {
  const out = new Map<string, MeterSeed>();
  const add = (probe: Probe, slot: string) => {
    const concept = conceptOf(lessonId, probe);
    const seed = out.get(concept) ?? { angleByLegacy: new Map<string, string>() };
    seed.angleByLegacy.set(legacyConcept(lessonId, slot), angleOf(probe));
    out.set(concept, seed);
  };
  (lesson.teach ?? []).forEach((s, i) => s.probe && add(s.probe, String(i)));
  (lesson.mastery ?? []).forEach((p, i) => add(p, `m${i}`));
  return out;
}

export const lessonConcepts = (lesson: Lesson, lessonId: string): string[] => [...lessonIdeas(lesson, lessonId).keys()];

/** The meters for every idea in a lesson. */
export function lessonMeters(kidId: number, courseId: string, lesson: Lesson, lessonId: string): Meter[] {
  return [...lessonIdeas(lesson, lessonId)].map(([concept, seed]) => meterFor(kidId, courseId, concept, seed));
}

/** What is still standing between a kid and finishing a lesson, idea by idea. */
export function lessonBlockers(kidId: number, courseId: string, lesson: Lesson, lessonId: string): { concept: string; blockers: string[] }[] {
  return [...lessonIdeas(lesson, lessonId)]
    .map(([concept, seed]) => ({ concept, blockers: blockers(meterFor(kidId, courseId, concept, seed)) }))
    .filter((x) => x.blockers.length);
}

function courseEvents(kidId: number, subject: string): LearningEvent[] {
  return (getDb()
    .prepare("SELECT concept, first_try, score, ms, expected_ms, helped, at FROM learning_events WHERE kid_id = ? AND subject = ? ORDER BY at DESC LIMIT 400")
    .all(kidId, subject) as { concept: string; first_try: number; score: number; ms: number; expected_ms: number; helped: number; at: number }[]).map(
    (r) => ({ concept: r.concept, firstTry: !!r.first_try, score: r.score, ms: r.ms, expectedMs: r.expected_ms, helped: !!r.helped, at: r.at }),
  );
}

/** Math practice already records every answer; it feeds the same model. */
function mathEvents(kidId: number): LearningEvent[] {
  return (getDb()
    .prepare("SELECT skill_id, correct, used_hint, response_ms, created_at FROM attempts WHERE kid_id = ? AND mode != 'placement' ORDER BY id DESC LIMIT 400")
    .all(kidId) as { skill_id: string; correct: number; used_hint: number; response_ms: number; created_at: string }[]).map((r) => ({
    concept: r.skill_id,
    firstTry: !!r.correct && !r.used_hint,
    score: r.correct ? 1 : 0,
    ms: r.response_ms,
    expectedMs: 45_000,
    helped: !!r.used_hint,
    at: Date.parse(`${r.created_at.replace(" ", "T")}Z`) || 0,
  }));
}

/** For each part a kid needed help on and then got, which rung of help was showing. */
function rescuesFor(kidId: number, courseId: string) {
  const rows = getDb().prepare("SELECT lesson_id, support FROM lesson_progress WHERE kid_id = ? AND course_id = ? AND support IS NOT NULL").all(kidId, courseId) as {
    lesson_id: string;
    support: string;
  }[];
  const out: { rungAtSuccess: number }[] = [];
  for (const r of rows) {
    const st = parseState(r.support, 12);
    for (const s of st.segments) if (s.done === "passed" && s.misses > 0) out.push({ rungAtSuccess: s.rung });
  }
  return out;
}

function conceptTitle(concept: string, courseId: string): string {
  if (courseId === "math") return getSkill(concept)?.title ?? concept;
  const [lessonId, part] = concept.split("#");
  const lesson = courseById(courseId)?.lessons.find((l) => l.id === lessonId);
  if (!lesson) return concept;
  if (part?.startsWith("m")) return `${lesson.title} (show what you know)`;
  const seg = lesson.teach?.[Number(part)];
  return seg ? `${lesson.title}: ${seg.title}` : lesson.title;
}

export interface SubjectProfile {
  key: string;
  title: string;
  icon: string;
  profile: Profile;
  helps: ReturnType<typeof whatHelps>;
  adaptation: Adaptation;
  weakest: { concept: string; title: string; p: number }[];
}

export function subjectProfile(kidId: number, key: string): SubjectProfile {
  const course = key === "math" ? null : courseById(key);
  const events = key === "math" ? mathEvents(kidId) : courseEvents(kidId, key);
  const profile = buildProfile(events);
  const helps = whatHelps(key === "math" ? [] : rescuesFor(kidId, key));
  return {
    key,
    title: course?.title ?? "Math",
    icon: course?.icon ?? "⚔️",
    profile,
    helps,
    adaptation: adapt(profile, helps),
    weakest: profile.weakest.map((w) => ({ ...w, title: conceptTitle(w.concept, key) })),
  };
}

/** Profiles for math and every course the kid has started. */
export function learnerProfiles(kidId: number): SubjectProfile[] {
  const started = (getDb().prepare("SELECT DISTINCT subject FROM learning_events WHERE kid_id = ?").all(kidId) as { subject: string }[]).map((r) => r.subject);
  const keys = ["math", ...allCourses().map((c) => c.id).filter((id) => started.includes(id))];
  return keys.map((k) => subjectProfile(kidId, k));
}

/** How the coach adapts a course for this kid right now. */
export function adaptationFor(kidId: number, courseId: string): Adaptation {
  return subjectProfile(kidId, courseId).adaptation;
}

function probeContext(kidId: number, courseId: string, lessonId: string, segIndex: number) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const seg = ctx.lesson.teach?.[segIndex];
  const st = ctx.state.segments[segIndex];
  // A part taught by methods practises whichever one the kid is on; each
  // method asks its own question, so a retry is never the same one.
  const method = seg?.methods?.[Math.min(st?.method ?? 0, seg.methods.length - 1)];
  const probe = method?.probe ?? seg?.probe;
  if (!seg || !probe) throw new PortalError("Unknown part of the lesson.");
  return { ctx, seg, probe, st, method };
}

/**
 * An interactive answer for a lesson part. Same coaching ladder as the
 * multiple-choice version, with coaching matched to the specific mistake.
 */
export function answerProbe(kidId: number, courseId: string, lessonId: string, segIndex: number, answer: unknown, ms: number) {
  const { ctx, seg, probe, st } = probeContext(kidId, courseId, lessonId, segIndex);
  if (st.done) return { correct: true, graded: null, state: st, coaching: null, needsAi: false, solution: null };
  const graded = gradeProbe(probe, answer);
  st.ms = (st.ms ?? 0) + clampMs(ms);
  const resolve = (finalScore: number, correct: boolean) => {
    const firstTry = st.misses === 0 && st.lost === 0 && graded.correct;
    const expectedMs = expectedSeconds(probe) * 1000;
    recordEvidence(
      kidId,
      courseId,
      {
        concept: conceptOf(lessonId, probe),
        angle: angleOf(probe),
        correct,
        firstTry,
        // "I'm lost" costs the same as a hint: they still needed rescuing.
        rung: Math.max(st.rung, st.lost > 0 ? LADDER.hint : 0),
        ms: st.ms ?? 0,
        expectedMs,
        at: Date.now(),
      },
      lessonIdeas(ctx.lesson, lessonId).get(conceptOf(lessonId, probe)),
    );
    logLearningEvent(kidId, {
      subject: courseId,
      concept: `${lessonId}#${segIndex}`,
      firstTry,
      score: finalScore,
      ms: st.ms ?? 0,
      expectedMs,
      helped: st.rung > 0 || st.lost > 0,
      source: "probe",
    });
  };
  if (graded.correct) {
    st.done = "passed";
    saveTeachState(ctx.rowId, ctx.state);
    resolve(1, true);
    addXp(kidId, st.misses === 0 ? 10 : 5);
    return { correct: true, graded, state: st, coaching: null, needsAi: false, solution: null };
  }
  st.misses++;
  // Support mode: lead with the help that has worked for this kid before.
  const lead = adaptationFor(kidId, courseId).leadWith;
  const floor = lead === "analogy" ? LADDER.analogy : lead === "example" ? LADDER.example : 0;
  st.rung = Math.max(st.rung, Math.min(LADDER.reveal, st.misses), st.misses === 1 ? floor : 0);
  let solution: unknown = null;
  let nextMethod: number | null = null;
  if (st.rung >= LADDER.reveal) {
    // This way of teaching it did not land. If the part has another route,
    // move them onto it and let them have a fresh go rather than marking the
    // part finished on a miss.
    const more = seg.methods && (st.method ?? 0) + 1 < seg.methods.length;
    if (more) {
      st.method = (st.method ?? 0) + 1;
      nextMethod = st.method;
      // A clean slate for the new method: it asks its own question.
      st.misses = 0;
      st.rung = 0;
      st.lost = 0;
      resolve(graded.score, false);
    } else {
      st.done = "supported";
      solution = probeSolution(probe);
      resolve(graded.score, false);
    }
  }
  saveTeachState(ctx.rowId, ctx.state);
  const c = coachingFor(seg, st, -1);
  return {
    correct: false,
    nextMethod,
    graded: { ...graded, coach: graded.coach ?? probe.hint ?? null },
    state: st,
    coaching: { ...c, hint: graded.coach ?? probe.hint ?? "Not quite. Look again at what you just learned.", reveal: null },
    needsAi: st.rung === LADDER.example,
    solution,
    seg,
    lesson: ctx.lesson,
    course: ctx.course,
  };
}

/**
 * "Show what you know": the interactive mastery check, graded one question
 * at a time so kids get instant feedback. Credit is full on the first try,
 * 60% on a second try; after two tries the answer is shown. Pass = 80% of the
 * possible credit across the set. A failed round can be retried after review.
 * A test-out (offered when a kid is ahead) needs 90% and also counts the
 * teaching as done.
 */
export function answerMasteryItem(
  kidId: number,
  courseId: string,
  lessonId: string,
  index: number,
  answer: unknown,
  ms: number,
  testOut: boolean,
) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const probes = ctx.lesson.mastery ?? [];
  const p = probes[index];
  if (!p) throw new PortalError("Unknown question.");
  if (testOut && !adaptationFor(kidId, courseId).offerTestOut) throw new PortalError("Test-out isn't available for this lesson right now.");
  const st = ctx.state;
  if (!st.masteryItems || st.masteryItems.length !== probes.length) st.masteryItems = probes.map(() => ({ tries: 0, credit: 0, done: false, ms: 0 }));
  const item = st.masteryItems[index];
  if (item.done) throw new PortalError("You already answered that one.");
  item.tries++;
  item.ms += clampMs(ms);
  const g = gradeProbe(p, answer);
  let solution: unknown = null;
  if (g.correct || item.tries >= 2) {
    item.done = true;
    item.credit = g.score * (item.tries === 1 ? 1 : 0.6);
    if (!g.correct) solution = probeSolution(p);
    const expectedMs = expectedSeconds(p) * 1000;
    recordEvidence(
      kidId,
      courseId,
      {
        concept: conceptOf(lessonId, p),
        angle: angleOf(p),
        correct: g.correct,
        firstTry: g.correct && item.tries === 1,
        // Right second time is a small cost; wrong twice means the answer was shown.
        rung: g.correct ? (item.tries === 1 ? 0 : LADDER.hint) : LADDER.reveal,
        ms: item.ms,
        expectedMs,
        at: Date.now(),
      },
      lessonIdeas(ctx.lesson, lessonId).get(conceptOf(lessonId, p)),
    );
    logLearningEvent(kidId, {
      subject: courseId,
      concept: `${lessonId}#m${index}`,
      firstTry: g.correct && item.tries === 1,
      score: g.score,
      ms: item.ms,
      expectedMs,
      helped: item.tries > 1 || (st.masteryRounds ?? 0) > 0,
      source: testOut ? "test-out" : "mastery",
    });
  }
  const allDone = st.masteryItems.every((i) => i.done);
  const score = st.masteryItems.reduce((t, i) => t + i.credit, 0) / probes.length;
  const passed = allDone && score >= (testOut ? 0.9 : CHECK_PASS);
  let completed = false;
  if (allDone) {
    const row = ensureLessonRow(kidId, courseId, lessonId);
    if (passed && testOut) {
      st.segments.forEach((s) => (s.done ||= "passed"));
      st.activity.done = true;
      st.explain.done = true;
      st.explain.understood = true;
      // Testing out at 90% is itself a demonstration, so it satisfies the teach-back.
      markTaught(kidId, courseId, lessonConcepts(ctx.lesson, lessonId));
    }
    saveTeachState(ctx.rowId, st);
    getDb()
      .prepare("UPDATE lesson_progress SET check_best = MAX(check_best, ?), check_total = ?, check_passed = MAX(check_passed, ?), updated_at = datetime('now') WHERE id = ?")
      .run(Math.round(score * probes.length), probes.length, passed ? 1 : 0, row.id);
    addXp(kidId, Math.round(score * 25));
    // Tried on every finished round, not just a passing one: the meter decides,
    // and a kid who has run out of road needs to be let through.
    completed = maybeCompleteLesson(kidId, courseId, lessonId);
  } else {
    saveTeachState(ctx.rowId, st);
  }
  return {
    correct: g.correct,
    parts: g.parts,
    coach: g.correct ? null : g.coach ?? p.hint ?? null,
    detail: g.detail,
    tries: item.tries,
    itemDone: item.done,
    solution,
    summary: allDone ? { score: Math.round(score * 100), passed, completed } : null,
  };
}

/**
 * A quick check during the teacher's presentation. Graded on the server like
 * everything else, and it feeds the mastery meter as another angle on the
 * lesson's idea - but it does not consume the part's own problem.
 */
export function answerCheckin(kidId: number, courseId: string, lessonId: string, segIndex: number, sceneIndex: number, answer: unknown, ms: number) {
  const ctx = teachContext(kidId, courseId, lessonId);
  const seg = ctx.lesson.teach?.[segIndex];
  // The check belongs to the way of teaching the kid is actually on.
  const method = seg?.methods?.[ctx.state.segments[segIndex]?.method ?? 0];
  const scene = method?.scenes[sceneIndex];
  if (!scene?.check) throw new PortalError("Nothing to check here.");
  const p = scene.check;
  const graded = gradeProbe(p, answer);
  const expectedMs = expectedSeconds(p) * 1000;
  recordEvidence(
    kidId,
    courseId,
    {
      concept: conceptOf(lessonId, p),
      angle: angleOf(p),
      correct: graded.correct,
      firstTry: graded.correct,
      rung: 0,
      ms: clampMs(ms),
      expectedMs,
      at: Date.now(),
    },
    lessonIdeas(ctx.lesson, lessonId).get(conceptOf(lessonId, p)),
  );
  logLearningEvent(kidId, {
    subject: courseId,
    concept: `${lessonId}#${segIndex}.${sceneIndex}`,
    firstTry: graded.correct,
    score: graded.score,
    ms: clampMs(ms),
    expectedMs,
    helped: false,
    source: "checkin",
  });
  if (graded.correct) addXp(kidId, 5);
  return { correct: graded.correct, parts: graded.parts, coach: graded.correct ? null : (graded.coach ?? p.hint ?? null), detail: graded.detail };
}

/** Starts a fresh round of the mastery check after a kid didn't pass. */
export function retryMastery(kidId: number, courseId: string, lessonId: string) {
  const ctx = teachContext(kidId, courseId, lessonId);
  ctx.state.masteryRounds = (ctx.state.masteryRounds ?? 0) + 1;
  ctx.state.masteryItems = undefined;
  saveTeachState(ctx.rowId, ctx.state);
  return { ok: true };
}

/**
 * Warm-up review for kids who are behind or slipping: interactive questions
 * from the weakest parts of this course they've already been taught.
 */
export function reviewItems(kidId: number, courseId: string, limit = 2) {
  const course = courseById(courseId);
  if (!course) return [];
  const mastery = conceptMastery(courseEvents(kidId, courseId));
  return [...mastery.entries()]
    .filter(([c, p]) => p < 0.6 && !c.includes("#m"))
    .sort((a, b) => a[1] - b[1])
    .map(([concept]) => {
      const [lessonId, part] = concept.split("#");
      const lesson = course.lessons.find((l) => l.id === lessonId);
      const seg = lesson?.teach?.[Number(part)];
      return seg?.probe ? { lessonId, seg: Number(part), title: `${lesson!.title}: ${seg.title}`, probe: seg.probe } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .slice(0, limit);
}

/** A warm-up review answer. Practice only, but it updates the learner model. */
export function answerReview(kidId: number, courseId: string, lessonId: string, segIndex: number, answer: unknown, ms: number, attempt: number) {
  const seg = courseById(courseId)?.lessons.find((l) => l.id === lessonId)?.teach?.[segIndex];
  if (!seg?.probe) throw new PortalError("Unknown review question.");
  const graded = gradeProbe(seg.probe, answer);
  if (graded.correct || attempt >= 2) {
    // Review is how a faded idea gets confirmed again, so it feeds the meter
    // for the lesson the question came from, not the one being worked now.
    const lesson = courseById(courseId)?.lessons.find((l) => l.id === lessonId);
    recordEvidence(
      kidId,
      courseId,
      {
        concept: conceptOf(lessonId, seg.probe),
        angle: angleOf(seg.probe),
        correct: graded.correct,
        firstTry: graded.correct && attempt <= 1,
        rung: graded.correct ? (attempt <= 1 ? 0 : LADDER.hint) : LADDER.reveal,
        ms,
        expectedMs: expectedSeconds(seg.probe) * 1000,
        at: Date.now(),
      },
      lesson ? lessonIdeas(lesson, lessonId).get(conceptOf(lessonId, seg.probe)) : undefined,
    );
    logLearningEvent(kidId, {
      subject: courseId,
      concept: `${lessonId}#${segIndex}`,
      firstTry: graded.correct && attempt <= 1,
      score: graded.score,
      ms,
      expectedMs: expectedSeconds(seg.probe) * 1000,
      helped: attempt > 1,
      source: "review",
    });
  }
  return { ...graded, coach: graded.correct ? null : graded.coach ?? seg.probe.hint ?? null, solution: !graded.correct && attempt >= 2 ? probeSolution(seg.probe) : null };
}

/** Lets the multiple-choice quick think feed the learner model too. */
export function logThinkResolved(kidId: number, courseId: string, lessonId: string, segIndex: number, st: SegmentState, correct: boolean) {
  logLearningEvent(kidId, {
    subject: courseId,
    concept: `${lessonId}#${segIndex}`,
    firstTry: correct && st.misses === 0 && st.lost === 0,
    score: correct ? 1 : 0,
    ms: st.ms ?? 0,
    expectedMs: 30_000,
    helped: st.rung > 0 || st.lost > 0,
    source: "think",
  });
}

// ---------------- Miacademy timers (docs/MIACADEMY.md) ----------------

export function getMiaSettings(kidId: number): MiaSettings {
  const row = getDb().prepare("SELECT mia FROM kids WHERE id = ?").get(kidId) as { mia: string | null } | undefined;
  return parseMiaSettings(row?.mia);
}

export function setMiaSettings(kidId: number, settings: Partial<MiaSettings>): void {
  getDb().prepare("UPDATE kids SET mia = ? WHERE id = ?").run(JSON.stringify(clampMiaSettings(settings)), kidId);
}

/** Today's timer for each subject (null = not started yet). */
export function miaDay(kidId: number, day = today()): Record<string, MiaTimerState | null> {
  const rows = getDb().prepare("SELECT subject, state FROM mia_timers WHERE kid_id = ? AND day = ?").all(kidId, day) as { subject: string; state: string }[];
  const out: Record<string, MiaTimerState | null> = {};
  for (const s of MIA_SUBJECTS) out[s.id] = null;
  for (const r of rows) if (r.subject in out) out[r.subject] = parseMiaState(r.state);
  return out;
}

function saveMia(kidId: number, day: string, subject: string, state: MiaTimerState): void {
  getDb()
    .prepare(
      `INSERT INTO mia_timers (kid_id, day, subject, state) VALUES (?, ?, ?, ?)
       ON CONFLICT (kid_id, day, subject) DO UPDATE SET state = excluded.state, updated_at = datetime('now')`,
    )
    .run(kidId, day, subject, JSON.stringify(state));
}

const miaSubjectName = (id: string) => MIA_SUBJECTS.find((s) => s.id === id)?.name ?? id;

/**
 * A kid's screen asks for a change to one subject's timer. Only one subject
 * can be open at a time, and each runs once a day unless a parent allows more.
 * Restarting after "I need help" needs the parent PIN when that setting is on.
 */
export function miaAct(
  kidId: number,
  subject: string,
  action: MiaAction,
  opts: { now?: number; demo?: boolean; pin?: string; lessonId?: number; itemId?: string; skip?: boolean; early?: boolean } = {},
): Record<string, MiaTimerState | null> {
  if (!MIA_SUBJECTS.some((s) => s.id === subject)) throw new PortalError("Unknown subject.");
  const kid = getKid(kidId);
  if (!kid) throw new PortalError("Unknown kid.");
  const now = opts.now ?? Date.now();
  const day = today();
  const timers = miaDay(kidId, day);
  const settings = getMiaSettings(kidId);
  const current = timers[subject];

  if (action === "start" && !current) {
    const vocab = miaVocab(kidId, day);
    if (vocab && !vocab.done) throw new PortalError("Start with Vocabulary and Spelling first.");
    const other = Object.entries(timers).find(([id, t]) => id !== subject && isOpen(t));
    if (other) throw new PortalError(`Finish ${miaSubjectName(other[0])} first.`);
    saveMia(kidId, day, subject, newTimer(now, !!opts.demo));
    return miaDay(kidId, day);
  }
  if (!current) throw new PortalError("Press Start first.");

  // No parent PIN: after help the kid presses Start again; supplies are "ready" or "skip" (a grown-up taps it).

  if (action === "supplies") {
    const item = miaLesson(kidId, opts.lessonId ?? -1)?.items?.find((i) => i.id === opts.itemId);
    if (!item || !needsMaterials(item)) throw new PortalError("That activity doesn't need supplies.");
  }
  if (action === "packet" || action === "next") throw new PortalError("That isn't something the timer screen can ask for.");
  // "My packet has been approved": the packet check is done, and the timer runs again.
  if (action === "packetDone" && current.pause?.type === "packet") {
    const { lessonId, itemId } = current.pause;
    const lesson = updateItem(kidId, lessonId, itemId, (s) => ({ ...s, done: true, held: undefined, at: now }));
    stampWork(kidId, lesson, itemId, now);
  }
  if (action === "helpResume" && current.pause?.type === "supplies") {
    const { lessonId, itemId } = current.pause;
    updateItem(kidId, lessonId, itemId, (s) => (opts.skip ? { ...s, done: true, skipped: true, at: now } : { ...s, suppliesReady: true }));
  }

  let result;
  try {
    result = applyMia(current, action, now, settings, { lessonId: opts.lessonId, itemId: opts.itemId, early: opts.early });
  } catch (e) {
    if (e instanceof MiaRuleError) throw new PortalError(e.message);
    throw e;
  }
  saveMia(kidId, day, subject, result.state);
  const name = miaSubjectName(subject);
  if (result.event === "help") addParentAlert(kid.family_id, kidId, "help", subject, `${kid.name} needs help with ${name}.`, now);
  if (result.event === "late")
    addParentAlert(kid.family_id, kidId, "late", subject, `${kid.name}'s ${name} break ended and the timer hasn't been restarted.`, now);
  // Stayed past the 30 minutes to finish a video, practice or quiz: a little extra in the bank (once per subject a day).
  if (result.event === "finished" && (result.state.overtimeMs ?? 0) > 0) {
    getDb()
      .prepare("INSERT OR IGNORE INTO mia_bank (kid_id, week, ring, cents, at) VALUES (?, ?, ?, ?, ?)")
      .run(kidId, weekStart(day), `overtime:${subject}:${day}`, MIA_PAY.overtime, now);
    const minutes = Math.round(result.state.overtimeMs! / 60000);
    if (minutes >= MIA_OVERTIME_ALERT_MINUTES)
      addParentAlert(kid.family_id, kidId, "overtime", subject, `${kid.name} went ${minutes} minutes over in ${name} finishing a Miacademy task.`, now);
  }
  if (result.event === "supplies") {
    const lesson = miaLesson(kidId, opts.lessonId!)!;
    const item = lesson.items!.find((i) => i.id === opts.itemId)!;
    addParentAlert(kid.family_id, kidId, "supplies", subject, `${kid.name} needs supplies for ${lesson.title}: ${item.title}. The timer is paused.`, now);
  }
  return miaDay(kidId, day);
}

/** Miacademy is open but no timer has been started for a while (the kid's screen reports it). */
export function miaReminderIgnored(kidId: number, now = Date.now()): void {
  const kid = getKid(kidId);
  if (!kid) return;
  // At most one of these alerts every 15 minutes.
  const recent = getDb()
    .prepare("SELECT 1 FROM parent_alerts WHERE kid_id = ? AND kind = 'no-timer' AND at > ?")
    .get(kidId, now - 15 * 60 * 1000);
  if (!recent) addParentAlert(kid.family_id, kidId, "no-timer", null, `${kid.name} is working in Miacademy without a timer running.`, now);
}

/** Parent: restart a timer that's waiting for help. */
export function parentMiaRestart(familyId: number, kidId: number, subject: string, now = Date.now()): void {
  const kid = getKid(kidId);
  if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  const day = today();
  const current = miaDay(kidId, day)[subject];
  if (current?.pause?.type !== "help") throw new PortalError("That timer isn't waiting for help.");
  saveMia(kidId, day, subject, applyMia(current, "helpResume", now, getMiaSettings(kidId)).state);
}

/** Parent: a subject's 30 minutes were done today without the timer (or it should count as done). */
export function parentMiaMarkTimerDone(familyId: number, kidId: number, subject: string, now = Date.now()): void {
  const kid = getKid(kidId);
  if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  if (!MIA_SUBJECTS.some((s) => s.id === subject)) throw new PortalError("Unknown subject.");
  const day = today();
  const t = miaDay(kidId, day)[subject];
  if (t?.finishedAt) return;
  const base = t ?? newTimer(now - MIA_MINUTES * 60 * 1000);
  saveMia(kidId, day, subject, { ...base, leftMs: 0, endAt: null, pause: null, finishedAt: now });
}

/** Parent: let a kid run a subject's timer again today (or stop the one that's going). */
export function parentMiaReset(familyId: number, kidId: number, subject: string): void {
  const kid = getKid(kidId);
  if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  getDb().prepare("DELETE FROM mia_timers WHERE kid_id = ? AND day = ? AND subject = ?").run(kidId, today(), subject);
}

/**
 * Parent: a weekly ring that filled by mistake. Its lessons counted this week
 * move to last week (they were finished before), and this week's money for it
 * comes out of the buddy bank.
 */
export function parentMiaResetRing(familyId: number, kidId: number, ringId: string, day = today()): void {
  const kid = getKid(kidId);
  if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  const ring = MIA_RINGS.find((r) => r.id === ringId);
  if (!ring) throw new PortalError("Unknown ring.");
  const plans = ring.className ? (MIA_COURSE_PLANS[ring.subject] ?? []).filter((p) => p.name === ring.className) : [];
  const db = getDb();
  const rows = db
    .prepare("SELECT id, course FROM mia_lessons WHERE kid_id = ? AND subject = ? AND done_day >= ? AND done_day <= ?")
    .all(kidId, ring.subject, weekStart(day), day) as { id: number; course: string | null }[];
  const move = db.prepare("UPDATE mia_lessons SET done_day = ? WHERE id = ?");
  for (const r of rows) if (!ring.className || plans.some((p) => p.match.test(r.course ?? ""))) move.run(lastWeekDay(day), r.id);
  db.prepare("DELETE FROM mia_bank WHERE kid_id = ? AND week = ? AND ring = ?").run(kidId, weekStart(day), ringId);
}

/** Parent: the lessons a ring is counting this week (title and the day each was finished). */
export function miaRingLessons(kidId: number, ringId: string, day = today()): { title: string; doneDay: string }[] {
  const ring = MIA_RINGS.find((r) => r.id === ringId);
  if (!ring) return [];
  const plans = ring.className ? (MIA_COURSE_PLANS[ring.subject] ?? []).filter((p) => p.name === ring.className) : [];
  const rows = getDb()
    .prepare("SELECT title, course, done_day FROM mia_lessons WHERE kid_id = ? AND subject = ? AND done_day >= ? AND done_day <= ? ORDER BY done_day, id")
    .all(kidId, ring.subject, weekStart(day), day) as { title: string; course: string | null; done_day: string }[];
  return rows.filter((r) => !ring.className || plans.some((p) => p.match.test(r.course ?? ""))).map((r) => ({ title: r.title, doneDay: r.done_day }));
}

// ---- Connecting a kid's Chrome extension ----

const PAIR_CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I
const PAIR_CODE_MINUTES = 15;
const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/** Parent: a code to type into the extension on this kid's computer (works once, for 15 minutes). */
export function createPairCode(familyId: number, kidId: number, now = Date.now()): string {
  const kid = getKid(kidId);
  if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  const db = getDb();
  db.prepare("DELETE FROM mia_pair_codes WHERE expires_at < ? OR kid_id = ?").run(now, kidId);
  const bytes = crypto.randomBytes(6);
  const code = Array.from(bytes, (b) => PAIR_CODE_LETTERS[b % PAIR_CODE_LETTERS.length]).join("");
  db.prepare("INSERT INTO mia_pair_codes (code, kid_id, expires_at) VALUES (?, ?, ?)").run(code, kidId, now + PAIR_CODE_MINUTES * 60 * 1000);
  return code;
}

/** The extension trades a connect code for its own long-lived token. */
export function redeemPairCode(code: string, now = Date.now()): { token: string; kid: Kid } {
  const db = getDb();
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const row = db.prepare("SELECT kid_id, expires_at FROM mia_pair_codes WHERE code = ?").get(clean) as { kid_id: number; expires_at: number } | undefined;
  if (!row || row.expires_at < now) throw new PortalError("That code didn't work. Ask a parent for a new one.");
  const kid = getKid(row.kid_id);
  if (!kid) throw new PortalError("That code didn't work. Ask a parent for a new one.");
  const token = crypto.randomBytes(32).toString("base64url");
  db.transaction(() => {
    db.prepare("DELETE FROM mia_pair_codes WHERE code = ?").run(clean);
    db.prepare("INSERT INTO mia_devices (kid_id, token_hash, created_at, last_seen) VALUES (?, ?, ?, ?)").run(kid.id, hashToken(token), now, now);
  })();
  return { token, kid };
}

/** The kid a connected extension belongs to (null if the token is unknown or was disconnected). */
export function kidFromDeviceToken(token: string, now = Date.now()): Kid | null {
  if (!token) return null;
  const db = getDb();
  const row = db.prepare("SELECT id, kid_id, last_seen FROM mia_devices WHERE token_hash = ?").get(hashToken(token)) as
    | { id: number; kid_id: number; last_seen: number }
    | undefined;
  if (!row) return null;
  if (now - row.last_seen > 60 * 1000) db.prepare("UPDATE mia_devices SET last_seen = ? WHERE id = ?").run(now, row.id);
  return getKid(row.kid_id) ?? null;
}

export function miaDevices(familyId: number): { id: number; kid_id: number; created_at: number; last_seen: number }[] {
  return getDb()
    .prepare(
      `SELECT d.id, d.kid_id, d.created_at, d.last_seen FROM mia_devices d JOIN kids k ON k.id = d.kid_id
       WHERE k.family_id = ? ORDER BY d.created_at`,
    )
    .all(familyId) as never;
}

/** Parent: disconnect a computer (from Settings), or the extension disconnects itself. */
export function removeMiaDevice(familyId: number, deviceId: number): void {
  getDb()
    .prepare("DELETE FROM mia_devices WHERE id = ? AND kid_id IN (SELECT id FROM kids WHERE family_id = ?)")
    .run(deviceId, familyId);
}

export function removeMiaDeviceByToken(token: string): void {
  getDb().prepare("DELETE FROM mia_devices WHERE token_hash = ?").run(hashToken(token));
}

// ---- Parent PIN (for restarting a timer on the kid's screen) ----

export function hasParentPin(familyId: number): boolean {
  const row = getDb().prepare("SELECT parent_pin_hash FROM families WHERE id = ?").get(familyId) as { parent_pin_hash: string | null } | undefined;
  return !!row?.parent_pin_hash;
}

export function setParentPin(familyId: number, pin: string): void {
  if (!/^\d{4,6}$/.test(pin)) throw new PortalError("Use a PIN of 4 to 6 digits.");
  getDb().prepare("UPDATE families SET parent_pin_hash = ? WHERE id = ?").run(bcrypt.hashSync(pin, 10), familyId);
}

const parentPinFailures = new Map<number, { count: number; until: number }>();

export function verifyParentPin(familyId: number, pin: string): "ok" | "wrong" | "locked" | "unset" {
  const f = parentPinFailures.get(familyId);
  if (f && f.until > Date.now()) return "locked";
  const row = getDb().prepare("SELECT parent_pin_hash FROM families WHERE id = ?").get(familyId) as { parent_pin_hash: string | null } | undefined;
  if (!row?.parent_pin_hash) return "unset";
  if (bcrypt.compareSync(pin, row.parent_pin_hash)) {
    parentPinFailures.delete(familyId);
    return "ok";
  }
  const count = (f?.count ?? 0) + 1;
  parentPinFailures.set(familyId, { count, until: count >= 5 ? Date.now() + 5 * 60 * 1000 : 0 });
  return count >= 5 ? "locked" : "wrong";
}

// ---- Vocabulary: done first each school day, before the core classes ----

/**
 * The day's first step, Vocabulary & Spelling, before the core classes: every
 * school day (Monday-Thursday) for a kid with Miacademy timers on. In Miacademy
 * vocabulary is a daily practice (not a class) and spelling isn't on the
 * checklist, so it's a reminder the kid checks off ("vocab" in mia_daily).
 */
export function miaVocab(kidId: number, day = today()): { done: boolean; tasks: { title: string; lesson: string; done: boolean }[] } | null {
  const weekday = ((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
  if (weekday > 4) return null;
  if (!Object.values(getMiaSettings(kidId).lessonsPerWeek).some((n) => n > 0)) return null;
  const said = getDb().prepare("SELECT 1 FROM mia_daily WHERE kid_id = ? AND day = ? AND step = 'vocab'").get(kidId, day);
  return { done: !!said, tasks: [] };
}
export type MiaVocab = NonNullable<ReturnType<typeof miaVocab>>;

/** The kid says Vocabulary & Spelling are done for today. */
export function miaVocabDone(kidId: number, day = today(), now = Date.now()): void {
  getDb().prepare("INSERT OR IGNORE INTO mia_daily (kid_id, day, step, at) VALUES (?, ?, 'vocab', ?)").run(kidId, day, now);
}

// ---- Parent alerts ----

export interface ParentAlert {
  id: number;
  kid_id: number;
  kind: string;
  subject: string | null;
  message: string;
  at: number;
  kidName: string;
  avatar: string;
}

export function addParentAlert(familyId: number, kidId: number, kind: string, subject: string | null, message: string, at = Date.now()): void {
  getDb()
    .prepare("INSERT INTO parent_alerts (family_id, kid_id, kind, subject, message, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(familyId, kidId, kind, subject, message, at);
}

export function unseenAlerts(familyId: number): ParentAlert[] {
  return getDb()
    .prepare(
      `SELECT a.id, a.kid_id, a.kind, a.subject, a.message, a.at, k.name AS kidName, k.avatar
       FROM parent_alerts a JOIN kids k ON k.id = a.kid_id WHERE a.family_id = ? AND a.seen = 0 ORDER BY a.at DESC LIMIT 50`,
    )
    .all(familyId) as ParentAlert[];
}

export function dismissAlerts(familyId: number, id?: number): void {
  if (id === undefined) getDb().prepare("UPDATE parent_alerts SET seen = 1 WHERE family_id = ?").run(familyId);
  else getDb().prepare("UPDATE parent_alerts SET seen = 1 WHERE family_id = ? AND id = ?").run(familyId, id);
}

/** Every kid's Miacademy timers today, for the parent page. */
export function miaFamilyToday(familyId: number) {
  return listKids(familyId).map((kid) => ({ kid, timers: miaDay(kid.id), settings: getMiaSettings(kid.id) }));
}


// ---- Miacademy lessons: the step-by-step checklist ----

export interface MiaLesson {
  id: number;
  subject: string;
  miaKey: string;
  title: string;
  studentPdf: string | null;
  items: LessonItem[] | null;
  parseState: "waiting" | "reading" | "ready" | "failed";
  states: Record<string, ItemState>;
  startedAt: number;
  doneDay: string | null;
  /** Miacademy course title, e.g. "U.S. Geography". */
  course: string;
  /** 2 for the lesson before a unit assessment (counts as a whole week), else 1. */
  weight: number;
  /** Its answer key from the parent's course page, when known (otherwise found from the Student PDF's name). */
  answerKey: string | null;
}

interface MiaLessonRow {
  id: number;
  subject: string;
  mia_key: string;
  title: string;
  student_pdf: string | null;
  items: string | null;
  parse_state: MiaLesson["parseState"];
  states: string;
  started_at: number;
  done_day: string | null;
  course: string | null;
  weight: number | null;
  answer_key: string | null;
}

function toLesson(r: MiaLessonRow): MiaLesson {
  const parse = <T>(s: string | null, d: T): T => {
    try {
      return s ? (JSON.parse(s) as T) : d;
    } catch {
      return d;
    }
  };
  return {
    id: r.id,
    subject: r.subject,
    miaKey: r.mia_key,
    title: r.title,
    studentPdf: r.student_pdf,
    items: parse<LessonItem[] | null>(r.items, null),
    parseState: r.parse_state,
    states: parse<Record<string, ItemState>>(r.states, {}),
    startedAt: r.started_at,
    doneDay: r.done_day,
    course: r.course ?? "",
    weight: miaLessonWeight(r.subject, r.course ?? "", r.title, r.weight ?? 1),
    answerKey: r.answer_key ?? null,
  };
}

const LESSON_COLS = "id, subject, mia_key, title, student_pdf, items, parse_state, states, started_at, done_day, course, weight, answer_key";

export function miaLesson(kidId: number, lessonId: number): MiaLesson | null {
  const r = getDb().prepare(`SELECT ${LESSON_COLS} FROM mia_lessons WHERE id = ? AND kid_id = ?`).get(lessonId, kidId) as MiaLessonRow | undefined;
  return r ? toLesson(r) : null;
}

/** Unfinished lessons for a subject (or one class in it), oldest first (the checklist rolls from one into the next). */
export function miaOpenLessons(kidId: number, subject: string, plan?: MiaCoursePlan | null): MiaLesson[] {
  return (
    getDb()
      .prepare(`SELECT ${LESSON_COLS} FROM mia_lessons WHERE kid_id = ? AND subject = ? AND done_day IS NULL ORDER BY started_at, id`)
      .all(kidId, subject) as MiaLessonRow[]
  )
    .map(toLesson)
    .filter((l) => !plan || plan.match.test(l.course));
}

/**
 * Lessons finished this week (Monday to Sunday), for a subject or one class in
 * it. A lesson's weight counts: the 4-day lesson before a unit assessment counts
 * as a whole week of lessons.
 *
 * Lessons that were already finished the first time Focus Buddy saw them (from
 * the calendar, dated this week but maybe done long before) only fill the week
 * up to its target: they can't count as lessons ahead.
 */
export function miaLessonsDoneThisWeek(kidId: number, subject: string, day = today(), plan?: MiaCoursePlan | null, target = Infinity): number {
  const rows = getDb()
    .prepare("SELECT course, title, weight, states, started_at FROM mia_lessons WHERE kid_id = ? AND subject = ? AND done_day >= ? AND done_day <= ?")
    .all(kidId, subject, weekStart(day), day) as { course: string | null; title: string; weight: number; states: string; started_at: number }[];
  let seen = 0;
  let backlog = 0;
  for (const r of rows.filter((r) => !plan || plan.match.test(r.course ?? ""))) {
    const w = miaLessonWeight(subject, r.course ?? "", r.title, r.weight || 1);
    if (finishedWhenFirstSeen(r.states, r.started_at)) backlog += w;
    else seen += w;
  }
  return seen + Math.min(backlog, Math.max(0, target - seen));
}

/** Every item was checked off by Focus Buddy itself the moment it first saw the lesson (Miacademy already said "Completed"). */
function finishedWhenFirstSeen(statesJson: string, startedAt: number): boolean {
  let states: Record<string, ItemState>;
  try {
    states = JSON.parse(statesJson) as Record<string, ItemState>;
  } catch {
    return false;
  }
  const all = Object.values(states);
  return all.length > 0 && all.every((s) => s.done && s.at === startedAt && !s.photo && !s.pageScores);
}

/** The kid's Miacademy classes seen so far (calendar, assignments page, lessons). */
function miaKidCourses(kidId: number): string[] {
  return (
    getDb()
      .prepare(
        `SELECT course FROM mia_plan_tasks WHERE kid_id = ? UNION SELECT course FROM mia_path WHERE kid_id = ?
         UNION SELECT course FROM mia_lessons WHERE kid_id = ? AND course IS NOT NULL`,
      )
      .all(kidId, kidId, kidId) as { course: string }[]
  ).map((r) => r.course);
}

/** A timestamp's day (YYYY-MM-DD) in the family's time zone. */
function dayOf(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE }).format(new Date(ms));
}

/** The Sunday before this week: where a lesson really finished before this week is counted. */
function lastWeekDay(day = today()): string {
  const d = new Date(`${weekStart(day)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** Something was done in this lesson this week (before Focus Buddy noticed Miacademy moved on). */
function workedOnThisWeek(states: Record<string, ItemState>, day = today()): boolean {
  return Object.values(states).some((s) => s.done && typeof s.at === "number" && dayOf(s.at) >= weekStart(day));
}

/**
 * Miacademy has moved past a lesson, so it was finished by now. A lesson from an
 * earlier week that nobody touched this week was finished back then: it counts
 * for last week, not today (otherwise last week's story fills this week's ring).
 */
function movedOnDay(lesson: MiaLesson, day = today()): string {
  return workedOnThisWeek(lesson.states, day) || dayOf(lesson.startedAt) >= weekStart(day) ? day : lastWeekDay(day);
}

function saveLessonStates(lesson: MiaLesson, day = today()): void {
  const done = lesson.items && lessonDone(lesson.items, lesson.states);
  getDb()
    .prepare("UPDATE mia_lessons SET states = ?, done_day = ? WHERE id = ?")
    .run(JSON.stringify(lesson.states), done ? lesson.doneDay ?? day : null, lesson.id);
}

/**
 * Miacademy finished a lesson's online activities of one kind. In the lesson the
 * kid is on they light up ("ready") for the kid to check off; in lessons Miacademy
 * has moved past, they're done.
 */
function markItems(lesson: MiaLesson, check: LessonItem["check"], now: number, ready = false): boolean {
  let changed = false;
  for (const item of lesson.items ?? []) {
    const s = lesson.states[item.id];
    if (item.check !== check || s?.done || (ready && s?.ready)) continue;
    lesson.states[item.id] = ready ? { ...s, done: false, ready: true } : { ...s, done: true, at: now };
    changed = true;
  }
  return changed;
}

/** One course from the kid's Miacademy assignments page, as the extension sends it. */
export interface MiaPathCourse {
  subject: string;
  courseTitle: string;
  taskType: string | null;
  taskTitle: string | null;
  lessonKey: string | null;
  taskKey?: string | null;
  taskDescription?: string | null;
}

/**
 * The extension saw the kid's Miacademy assignments page. For each class with a
 * checklist, keep track of the lesson they're on.
 * - PDF classes: a new lesson starts a new checklist (read off its Student PDF);
 *   practice or the quiz next means the video is watched; each new practice level
 *   means one more is done; moving to a new lesson means the last quiz is done.
 * - Online-only classes: each Miacademy task becomes an item as it comes up and is
 *   done when Miacademy moves past it; moving to a new lesson finishes the last one.
 * Returns lessons that still need their Student PDF read.
 */
export function miaPathSync(kidId: number, courses: MiaPathCourse[], now = Date.now()): number[] {
  const settings = getMiaSettings(kidId);
  const db = getDb();
  const toRead: number[] = [];
  for (const c of courses) {
    if (c.taskKey)
      db.prepare("INSERT OR REPLACE INTO mia_path (kid_id, course, task_id, task_type, at) VALUES (?, ?, ?, ?, ?)").run(kidId, c.courseTitle, c.taskKey, c.taskType, now);
    if (!c.lessonKey || !(settings.lessonsPerWeek[c.subject] > 0) || !miaIsCoreCourse(c.subject, c.courseTitle)) continue;
    if (miaHasPlan(kidId, c.courseTitle)) continue;
    const plan = miaCoursePlan(c.subject, c.courseTitle);
    // A subject made of several classes only follows the classes it has a plan for.
    if (MIA_COURSE_PLANS[c.subject] && !plan) continue;
    const open = miaOpenLessons(kidId, c.subject, plan ?? undefined).filter((l) => plan || !MIA_COURSE_PLANS[c.subject]);
    let lesson = open.find((l) => l.miaKey === c.lessonKey) ?? null;
    const last = lesson
      ? (db.prepare("SELECT last_task, last_type FROM mia_lessons WHERE id = ?").get(lesson.id) as { last_task: string | null; last_type: string | null })
      : null;

    if (plan?.onlineOnly) {
      if (!lesson) {
        // Miacademy moved on to a new lesson: the lessons before it are done.
        for (const older of open) {
          const doneDay = movedOnDay(older);
          for (const item of older.items ?? []) older.states[item.id] = { ...older.states[item.id], done: true, at: older.states[item.id]?.at ?? now };
          db.prepare("UPDATE mia_lessons SET states = ?, done_day = ? WHERE id = ?").run(JSON.stringify(older.states), doneDay, older.id);
        }
        const res = db
          .prepare(
            "INSERT OR IGNORE INTO mia_lessons (kid_id, subject, mia_key, title, items, parse_state, started_at, course) VALUES (?, ?, ?, ?, '[]', 'ready', ?, ?)",
          )
          .run(kidId, c.subject, c.lessonKey, c.taskType === "Pdf" && c.taskTitle ? lessonTitleFromTask(c.taskTitle) : plan.name, now, c.courseTitle);
        lesson = miaLesson(kidId, Number(res.lastInsertRowid));
        if (!lesson) continue;
      }
      if (c.taskKey && c.taskKey !== last?.last_task) {
        // A new task: the ones before it are done in Miacademy, so they light up for the kid to check off.
        for (const item of lesson.items ?? [])
          if (!lesson.states[item.id]?.done) lesson.states[item.id] = { ...lesson.states[item.id], done: false, ready: true };
        const id = `task-${c.taskKey}`;
        // A story to read (Reading Comprehension): a tap when it's read. Other PDFs aren't part of online-only classes.
        const story = c.taskType === "Pdf" && plan.readPdf;
        if ((c.taskType !== "Pdf" || story) && !(lesson.items ?? []).some((i) => i.id === id)) {
          lesson.items = [
            ...(lesson.items ?? []),
            story
              ? { id, title: `${plan.readPdf}: ${lessonTitleFromTask(c.taskTitle ?? "") || lesson.title}`, check: "self" as const, pages: [], supplies: [] }
              : { id, title: onlineTaskTitle(c.taskType, c.taskTitle, c.taskDescription ?? null), check: "online" as const, pages: [], supplies: [] },
          ];
          db.prepare("UPDATE mia_lessons SET items = ? WHERE id = ?").run(JSON.stringify(lesson.items), lesson.id);
        }
        db.prepare("UPDATE mia_lessons SET states = ?, last_task = ?, last_type = ? WHERE id = ?").run(JSON.stringify(lesson.states), c.taskKey, c.taskType, lesson.id);
      }
      continue;
    }

    if (!lesson) {
      // Miacademy moved on: the online parts of the lessons before this one are done.
      for (const older of open) {
        const doneDay = movedOnDay(older);
        const a = markItems(older, "video", now);
        const b = markItems(older, "practice", now);
        if (markItems(older, "quiz", now) || a || b) saveLessonStates(older, doneDay);
      }
      const title = (c.taskType === "Pdf" && c.taskTitle ? lessonTitleFromTask(c.taskTitle) : c.taskTitle) || c.courseTitle;
      const known = db
        .prepare("SELECT student_pdf, title FROM mia_lessons WHERE kid_id = ? AND subject = ? AND course = ? AND student_pdf IS NOT NULL ORDER BY id DESC LIMIT 1")
        .get(kidId, c.subject, c.courseTitle) as { student_pdf: string; title: string } | undefined;
      // Named after the lesson ("SC4 Forces Gravity ...") or numbered ("LS4 2.13.1 ..."); a guess is checked against the PDF's title when it's read.
      const guess = known ? guessStudentPdf(known.student_pdf, known.title, title) ?? nextNumberedPdfs(known.student_pdf)[0] ?? null : null;
      const res = db
        .prepare(
          "INSERT OR IGNORE INTO mia_lessons (kid_id, subject, mia_key, title, student_pdf, started_at, last_task, last_type, course) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(kidId, c.subject, c.lessonKey, title, guess, now, c.taskKey ?? null, c.taskType, c.courseTitle);
      if (res.changes && guess) toRead.push(Number(res.lastInsertRowid));
      continue;
    }
    // Miacademy's order is PDF, video, practice levels, quiz. Practice or the quiz next: the video is done.
    // The quiz next: every practice level is done. A different practice level next: one more level is done.
    let changed = false;
    if (c.taskType === "Practice" || c.taskType === "Assessment") changed = markItems(lesson, "video", now, true) || changed;
    if (c.taskType === "Assessment") changed = markItems(lesson, "practice", now, true) || changed;
    if (c.taskType === "Practice" && last?.last_type === "Practice" && last.last_task && c.taskKey && last.last_task !== c.taskKey) {
      const level = (lesson.items ?? []).find((i) => i.check === "practice" && !i.allLevels && !lesson!.states[i.id]?.done && !lesson!.states[i.id]?.ready);
      if (level) {
        lesson.states[level.id] = { ...lesson.states[level.id], done: false, ready: true };
        changed = true;
      }
    }
    if (changed) saveLessonStates(lesson);
    if (c.taskKey && c.taskKey !== last?.last_task) db.prepare("UPDATE mia_lessons SET last_task = ?, last_type = ? WHERE id = ?").run(c.taskKey, c.taskType, lesson.id);
  }
  return toRead;
}

/** The extension found the lesson's Student PDF link (the kid opened it to print). */
export function miaSetStudentPdf(kidId: number, lessonKey: string, url: string): number | null {
  if (!/^https:\/\/miaplaza-content\.s3[\w.-]*\.amazonaws\.com\/.+\.pdf$/i.test(url)) return null;
  const row = getDb()
    .prepare("SELECT id, student_pdf, parse_state FROM mia_lessons WHERE kid_id = ? AND mia_key = ? AND done_day IS NULL")
    .get(kidId, lessonKey) as { id: number; student_pdf: string | null; parse_state: string } | undefined;
  // Same PDF already read: nothing to do. (A read that failed, or was cut off by a restart, tries again.)
  if (!row || (row.student_pdf === url && row.parse_state === "ready")) return null;
  getDb().prepare("UPDATE mia_lessons SET student_pdf = ?, parse_state = 'waiting' WHERE id = ?").run(url, row.id);
  return row.id;
}

export function miaSetParseState(lessonId: number, state: MiaLesson["parseState"], items?: LessonItem[]): void {
  if (items) getDb().prepare("UPDATE mia_lessons SET parse_state = ?, items = ? WHERE id = ?").run(state, JSON.stringify(items), lessonId);
  else getDb().prepare("UPDATE mia_lessons SET parse_state = ? WHERE id = ?").run(state, lessonId);
}

/** A guessed Student PDF turned out to be another lesson's: forget it and wait for the real one. */
export function miaClearStudentPdf(lessonId: number): void {
  getDb().prepare("UPDATE mia_lessons SET student_pdf = NULL, parse_state = 'waiting' WHERE id = ?").run(lessonId);
}

/** The lesson before a unit assessment: 4 school days, and it counts as a whole week of lessons. */
export function miaSetBigLesson(lessonId: number, weight: number): void {
  getDb().prepare("UPDATE mia_lessons SET weight = ? WHERE id = ?").run(weight, lessonId);
}

/** One class's checklist: the next items across its open lessons, and its week so far. */
function courseChecklist(kidId: number, subject: string, plan: MiaCoursePlan | null, target: number, day = today()) {
  const fromPlan = miaPlanLessons(kidId, subject, plan);
  const lessons = fromPlan ? fromPlan.lessons.filter((l) => !l.doneDay) : miaOpenLessons(kidId, subject, plan);
  const toRead = fromPlan?.toRead ?? [];
  const doneThisWeek = miaLessonsDoneThisWeek(kidId, subject, day, plan, target);
  const weekDone = !!plan?.stopWhenDone && doneThisWeek >= target;
  const upcoming: { lessonId: number; lessonTitle: string; item: LessonItem; state: ItemState }[] = [];
  let reading = false;
  let failed = false;
  // A class that's done for the week shows nothing more (Miacademy may already list next week's lesson).
  if (!weekDone)
    for (const l of lessons) {
      const waitingForPdf = fromPlan && !plan?.onlineOnly && !!l.studentPdf && l.parseState !== "ready";
      if (!l.items || waitingForPdf) {
        // Its packet isn't read yet: show the video meanwhile, nothing past it.
        for (const item of remainingItems(l.items ?? [], l.states).filter((i) => i.check === "video"))
          upcoming.push({ lessonId: l.id, lessonTitle: l.title, item, state: l.states[item.id] ?? { done: false } });
        reading = l.parseState === "reading" || (l.parseState === "waiting" && !!l.studentPdf);
        failed = l.parseState === "failed";
        break;
      }
      for (const item of remainingItems(l.items, l.states)) upcoming.push({ lessonId: l.id, lessonTitle: l.title, item, state: l.states[item.id] ?? { done: false } });
    }
  const current = lessons[0];
  return {
    subject,
    /** Hands-on activities saved for later (still to do, off the list above). */
    later: miaLaterItems(kidId, subject, plan),
    name: plan?.name ?? null,
    slot: plan?.slot ?? "main",
    onlineOnly: !!plan?.onlineOnly,
    target,
    doneThisWeek,
    weekDone,
    // The one they're on and the next two (activities waiting for a parent's approval don't take a spot).
    upcoming: [...upcoming.filter((u) => !u.state.waitingForParent).slice(0, 3), ...upcoming.filter((u) => u.state.waitingForParent)],
    left: upcoming.length,
    lessonTitle: weekDone ? null : current?.title ?? null,
    /** The current lesson is the 4-day one before a unit assessment. */
    bigLesson: !weekDone && (current?.weight ?? 1) > 1,
    needsPdf: !weekDone && !plan?.onlineOnly && !!current && !current.studentPdf,
    reading,
    failed,
    /** Lessons whose Student PDF should be read now (miaSync starts it). */
    toRead,
    /** The checklist comes from the parent's Miacademy calendar. */
    fromCalendar: !!fromPlan,
    /** How much of the current lesson is done (0-1), for the weekly rings. */
    lessonProgress: current?.items?.length ? current.items.filter((i) => current.states[i.id]?.done).length / current.items.length : 0,
  };
}
export type MiaCourseChecklist = ReturnType<typeof courseChecklist>;

/**
 * What the timer strip shows for a subject: one part per class. For a subject
 * with several classes, `firstToday` is the class for today's first 15 minutes
 * (null when there's none left this week, so the main class gets all 30).
 */
export function miaChecklist(kidId: number, subject: string, day = today()) {
  const settings = getMiaSettings(kidId);
  const on = settings.lessonsPerWeek[subject] ?? 0;
  if (!on) return null;
  const allPlans = MIA_COURSE_PLANS[subject];
  // Only the classes this kid takes (each kid has their own mix); all of them until Miacademy's been seen.
  const courses = allPlans ? miaKidCourses(kidId) : [];
  const theirs = allPlans?.filter((p) => courses.some((c) => p.match.test(c)));
  const plans = theirs?.length ? theirs : allPlans?.filter((p, i) => allPlans.findIndex((q) => q.name === p.name) === i);
  if (!plans) return { subject, parts: [courseChecklist(kidId, subject, null, on, day)], firstToday: null as number | null };
  const parts = plans.map((p) => courseChecklist(kidId, subject, p, p.lessonsPerWeek, day));
  // Monday = 1 ... Sunday = 7. A first class not finished on its day carries over to the next day, before the next class.
  const weekday = ((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const first = plans.findIndex((p, i) => p.slot === "first" && Math.min(...p.days) <= weekday && weekday <= 4 && !parts[i].weekDone);
  return { subject, parts, firstToday: first >= 0 ? first : null };
}
export type MiaChecklist = NonNullable<ReturnType<typeof miaChecklist>>;

export interface MiaCurriculumItem {
  title: string;
  check: LessonItem["check"];
  done: boolean;
  skipped: boolean;
  waitingForParent: boolean;
  later: boolean;
  /** When it was checked off. */
  at: number | null;
  /** Timer time it took (see ItemState.workMs); null when it wasn't done on a timer. */
  workMs: number | null;
}
export interface MiaCurriculumLesson {
  id: number;
  title: string;
  unit: string;
  doneDay: string | null;
  items: MiaCurriculumItem[];
  workMs: number;
}
export interface MiaCurriculumClass {
  subject: string;
  course: string;
  units: { title: string; lessons: MiaCurriculumLesson[] }[];
  lessonsDone: number;
  lessonsTotal: number;
  /** Where Miacademy says the kid is in this class; null before their assignments page has been seen. */
  miaNow: { lessonTitle: string | null; taskName: string | null; at: number } | null;
}

/**
 * Parent: each class a kid is taking, like Miacademy's curriculum page (units,
 * then lessons, in the class list's order), with every checklist item: done or
 * not, and how long it took on the timer.
 */
export function miaCurriculum(kidId: number): MiaCurriculumClass[] {
  const rows = getDb()
    .prepare(`SELECT ${LESSON_COLS} FROM mia_lessons WHERE kid_id = ? ORDER BY started_at, id`)
    .all(kidId) as MiaLessonRow[];
  const byKey = new Map(rows.map((r) => [r.mia_key, toLesson(r)]));
  const used = new Set<number>();
  const out: MiaCurriculumClass[] = [];
  const toView = (l: MiaLesson, unit: string): MiaCurriculumLesson => {
    const items = (l.items ?? []).map((i) => {
      const s = l.states[i.id] ?? { done: false };
      return {
        title: i.title,
        check: i.check,
        done: !!s.done,
        skipped: !!s.skipped,
        waitingForParent: !!s.waitingForParent && !s.done,
        later: !!s.later && !s.done,
        at: s.done || s.waitingForParent ? (s.at ?? null) : null,
        workMs: s.workMs ?? null,
      };
    });
    return { id: l.id, title: l.title, unit, doneDay: l.doneDay, items, workMs: items.reduce((n, i) => n + (i.workMs ?? 0), 0) };
  };
  const path = new Map(
    (getDb().prepare("SELECT course, task_id, at FROM mia_path WHERE kid_id = ?").all(kidId) as { course: string; task_id: string; at: number }[]).map((r) => [r.course, r]),
  );
  const addClass = (subject: string, course: string, lessons: MiaCurriculumLesson[]) => {
    if (!lessons.length) return;
    const seen = path.get(course);
    const task = seen ? planTasks(kidId, subject, null).find((t) => t.course === course && t.taskId === seen.task_id) : undefined;
    const units: MiaCurriculumClass["units"] = [];
    for (const l of lessons) {
      const last = units.at(-1);
      if (last && last.title === l.unit) last.lessons.push(l);
      else units.push({ title: l.unit, lessons: [l] });
    }
    out.push({
      subject,
      course,
      units,
      lessonsDone: lessons.filter((l) => l.doneDay).length,
      lessonsTotal: lessons.length,
      miaNow: seen ? { lessonTitle: task?.lessonTitle ?? null, taskName: task?.name ?? null, at: seen.at } : null,
    });
  };
  for (const { id: subject } of MIA_SUBJECTS) {
    // Classes from the parent's course pages and calendar: in the class list's order.
    const byCourse = new Map<string, MiaCurriculumLesson[]>();
    for (const pl of planLessons(planTasks(kidId, subject, null))) {
      const l = byKey.get(`plan:${pl.key}`);
      if (!l) continue;
      used.add(l.id);
      const list = byCourse.get(pl.course) ?? [];
      list.push(toView(l, pl.unitTitle));
      byCourse.set(pl.course, list);
    }
    for (const [course, lessons] of byCourse) addClass(subject, course, lessons);
    // Classes followed from the kid's assignments page only.
    const other = new Map<string, MiaCurriculumLesson[]>();
    for (const l of byKey.values()) {
      if (l.subject !== subject || used.has(l.id) || l.miaKey.startsWith("plan:")) continue;
      const course = l.course || miaSubjectName(subject);
      if (byCourse.has(course)) continue;
      const list = other.get(course) ?? [];
      list.push(toView(l, ""));
      other.set(course, list);
    }
    for (const [course, lessons] of other) addClass(subject, course, lessons);
  }
  return out;
}

/** How long today's timer for a subject has been working (not paused, no breaks), or null before it starts. */
function timerWorkedMs(kidId: number, subject: string, now: number): number | null {
  const t = miaDay(kidId)[subject];
  if (!t) return null;
  const over = t.overtimeSince ? now - t.overtimeSince : (t.overtimeMs ?? 0);
  return Math.max(0, t.durMs - remaining(t, now)) + Math.max(0, over);
}

/**
 * The kid checked an activity off: how long it took on the timer, from the
 * last check-off in that subject today (or the timer's start).
 */
function stampWork(kidId: number, lesson: MiaLesson, itemId: string, now: number): void {
  const s = lesson.states[itemId];
  if (!s || s.workMs !== undefined) return;
  const worked = timerWorkedMs(kidId, lesson.subject, now);
  if (worked === null) return;
  const day = today();
  const rows = getDb()
    .prepare("SELECT states FROM mia_lessons WHERE kid_id = ? AND subject = ? AND states LIKE ?")
    .all(kidId, lesson.subject, `%"workDay":"${day}"%`) as { states: string }[];
  let last = 0;
  for (const r of rows)
    for (const st of Object.values(JSON.parse(r.states) as Record<string, ItemState>))
      if (st.workDay === day && typeof st.workAt === "number" && st.workAt <= worked) last = Math.max(last, st.workAt);
  lesson.states[itemId] = { ...s, workMs: worked - last, workAt: worked, workDay: day };
  saveLessonStates(lesson);
}

function updateItem(kidId: number, lessonId: number, itemId: string, change: (s: ItemState, item: LessonItem) => ItemState): MiaLesson {
  const lesson = miaLesson(kidId, lessonId);
  const item = lesson?.items?.find((i) => i.id === itemId);
  if (!lesson || !item) throw new PortalError("That activity isn't on the checklist.");
  lesson.states[itemId] = change(lesson.states[itemId] ?? { done: false }, item);
  saveLessonStates(lesson);
  return lesson;
}

/** A photo was checked against the answer key. Scores under 70% tell a parent. */
export function miaRecordPhotoCheck(
  kidId: number,
  lessonId: number,
  itemId: string,
  result: { right: number; total: number; wrong: { question: string; answer: string }[] },
  photo: string,
  now = Date.now(),
  /** The page these photos are of (0 when the activity's pages aren't known). */
  page = 0,
): void {
  let first = false;
  let score = { right: 0, total: 0 };
  const lesson = updateItem(kidId, lessonId, itemId, (s, item) => {
    // Each page's first photos are its score; later photos (after fixing) only update what's left to fix.
    first = !s.pageScores?.[page];
    const pageScores = first ? { ...s.pageScores, [page]: { right: result.right, total: result.total } } : (s.pageScores ?? {});
    score = Object.values(pageScores).reduce((a, p) => ({ right: a.right + p.right, total: a.total + p.total }), { right: 0, total: 0 });
    const pagesDone = result.wrong.length ? (s.pagesDone ?? []).filter((p) => p !== page) : [...new Set([...(s.pagesDone ?? []), page])];
    return { ...s, pageScores, pagesDone, right: score.right, total: score.total, wrong: result.wrong, photo, at: now };
  });
  const kid = getKid(kidId)!;
  const item = lesson.items!.find((i) => i.id === itemId)!;
  const allSeen = (item.pages.length ? item.pages : [0]).every((p) => lesson.states[itemId]?.pageScores?.[p]);
  // Under 70% tells a parent, once every page has its first score.
  if (first && allSeen && score.total > 0 && score.right / score.total < 0.7) {
    addParentAlert(
      kid.family_id,
      kidId,
      "low-score",
      lesson.subject,
      `${kid.name} got ${score.right} of ${score.total} on ${lesson.title}: ${item.title} (${Math.round((score.right / score.total) * 100)}%).`,
      now,
    );
  }
}

/** The kid tried a page three times and still has answers to fix: a parent takes a look (and can mark it done). */
export function miaAskGrownUp(kidId: number, lessonId: number, itemId: string, now = Date.now()): void {
  const lesson = miaLesson(kidId, lessonId);
  const item = lesson?.items?.find((i) => i.id === itemId);
  const kid = getKid(kidId);
  if (!lesson || !item || !kid) throw new PortalError("That activity isn't on the checklist.");
  const left = lesson.states[itemId]?.wrong?.length ?? 0;
  addParentAlert(
    kid.family_id,
    kidId,
    "stuck",
    lesson.subject,
    `${kid.name} is stuck on ${lesson.title}: ${item.title}${left ? ` (${left} answer${left > 1 ? "s" : ""} still to fix)` : ""}. Take a look together, then mark it done on the parent page.`,
    now,
  );
}

/** Lessons with a hands-on activity saved for later and not done yet (the lesson itself may be finished). */
function miaLessonsWithLater(kidId: number, subject?: string): MiaLesson[] {
  return (
    getDb()
      .prepare(`SELECT ${LESSON_COLS} FROM mia_lessons WHERE kid_id = ? AND (? IS NULL OR subject = ?) AND states LIKE '%"later":%' ORDER BY started_at, id`)
      .all(kidId, subject ?? null, subject ?? null) as MiaLessonRow[]
  ).map(toLesson);
}

/** A class's hands-on activities saved for later, oldest first. */
export function miaLaterItems(kidId: number, subject: string, plan?: MiaCoursePlan | null) {
  const out: { lessonId: number; lessonTitle: string; item: LessonItem; state: ItemState }[] = [];
  for (const l of miaLessonsWithLater(kidId, subject).filter((l) => !plan || plan.match.test(l.course)))
    for (const item of l.items ?? []) {
      const state = l.states[item.id];
      if (state?.later && !state.done) out.push({ lessonId: l.id, lessonTitle: l.title, item, state });
    }
  return out;
}

/** The kid saved a hands-on activity for later (no supplies right now): the checklist moves on without it. */
export function miaSaveForLater(kidId: number, lessonId: number, itemId: string, now = Date.now()): void {
  updateItem(kidId, lessonId, itemId, (s, item) => {
    if (!needsMaterials(item)) throw new PortalError("Only an activity that needs materials can be saved for later.");
    return { ...s, later: now };
  });
}

/** The kid finished an activity: fixed their mistakes, or sent the photo of a hands-on one for a parent to approve. */
/** A packet page with no answer key to check it against: the photo goes to a parent, and the kid moves on. */
export function miaPhotoToParent(kidId: number, lessonId: number, itemId: string, photo: string, now = Date.now()): void {
  const lesson = updateItem(kidId, lessonId, itemId, (s) => ({ ...s, waitingForParent: true, photo, at: now }));
  stampWork(kidId, lesson, itemId, now);
  const item = lesson.items!.find((i) => i.id === itemId)!;
  const kid = getKid(kidId)!;
  addParentAlert(
    kid.family_id,
    kidId,
    "approve",
    lesson.subject,
    `${kid.name} finished ${lesson.title}: ${item.title}. There's no answer key for it, so it's waiting for you to look over.`,
    now,
  );
}

/**
 * `pauses`: the kid's strip knows the packet-check and next-activity screens (Focus Buddy 0.5.13 and up).
 * Older strips have no button for those pauses, so their timers keep running.
 */
export function miaFinishItem(kidId: number, lessonId: number, itemId: string, photo?: string, now = Date.now(), pauses = false): void {
  const lesson = updateItem(kidId, lessonId, itemId, (s, item) => {
    // Lessons from before the packet check: a hands-on activity still goes to a parent to approve.
    if (item.check === "parent" && !lessonHasPacketCheck(kidId, lessonId)) return { ...s, waitingForParent: true, photo: photo ?? s.photo, at: now };
    if (item.check === "photo") {
      const pages = item.pages.length ? item.pages : [0];
      if (s.total === undefined) throw new PortalError("Take a photo first.");
      if (!pages.every((p) => s.pagesDone?.includes(p))) throw new PortalError("Fix your answers first, then check again.");
    }
    // Videos and practice are the kid's word; the test waits for Miacademy.
    if (item.check === "quiz" && !s.ready) throw new PortalError("Finish it in Miacademy first, then check it off.");
    return { ...s, done: true, at: now };
  });
  stampWork(kidId, lesson, itemId, now);
  const item = lesson.items!.find((i) => i.id === itemId)!;
  const stillWrong = lesson.states[itemId]?.wrong?.length ?? 0;
  if (item.check === "photo" && stillWrong > 0) {
    const kid = getKid(kidId)!;
    addParentAlert(
      kid.family_id,
      kidId,
      "stuck",
      lesson.subject,
      `${kid.name} finished ${lesson.title}: ${item.title} with ${stillWrong} answer${stillWrong > 1 ? "s" : ""} still to fix. Take a look together?`,
      now,
    );
  }
  if (item.check === "parent" && lesson.states[itemId]?.waitingForParent) {
    const kid = getKid(kidId)!;
    addParentAlert(kid.family_id, kidId, "approve", lesson.subject, `${kid.name} finished ${lesson.title}: ${item.title}. It's waiting for you to approve.`, now);
  }
  if (item.check === "packet") packetChecked(kidId, lesson, now, pauses);
  else if (!(isPacketPart(item) && packetFinished(kidId, lesson, now, pauses)) && pauses) pauseForNext(kidId, lesson.subject, now);
}

/** After a check-off, the timer pauses and the next activity fills the screen until the kid presses Start. */
function pauseForNext(kidId: number, subject: string, now: number): void {
  const day = today();
  const timer = miaDay(kidId, day)[subject];
  if (!isRunning(timer)) return;
  const next = applyMia(timer!, "next", now, getMiaSettings(kidId)).state;
  if (next !== timer) saveMia(kidId, day, subject, next);
}

function lessonHasPacketCheck(kidId: number, lessonId: number): boolean {
  return !!miaLesson(kidId, lessonId)?.items?.some((i) => i.check === "packet");
}

/**
 * The kid checked off the last part of a lesson's packet (anything saved for later aside):
 * the timer pauses while they take the packet to a grown-up, and a parent hears about it.
 */
function packetFinished(kidId: number, lesson: MiaLesson, now: number, pauses: boolean): boolean {
  const items = lesson.items ?? [];
  const check = items.find((i) => i.check === "packet");
  if (!check || lesson.states[check.id]?.done) return false;
  if (!items.filter(isPacketPart).every((i) => lesson.states[i.id]?.done || lesson.states[i.id]?.later)) return false;
  const kid = getKid(kidId)!;
  const day = today();
  const timer = miaDay(kidId, day)[lesson.subject];
  const paused = pauses && isRunning(timer);
  if (paused) saveMia(kidId, day, lesson.subject, applyMia(timer!, "packet", now, getMiaSettings(kidId), { lessonId: lesson.id, itemId: check.id }).state);
  addParentAlert(
    kid.family_id,
    kidId,
    "packet",
    lesson.subject,
    `${kid.name} finished the packet for ${lesson.title} and is bringing it to you to check.${paused ? " The timer is paused until they tap \"My packet has been approved\"." : ""}`,
    now,
  );
  return true;
}

/** The packet was checked (tapped on the checklist): on to the next activity, shown big. */
function packetChecked(kidId: number, lesson: MiaLesson, now: number, pauses: boolean): void {
  const day = today();
  const timer = miaDay(kidId, day)[lesson.subject];
  if (timer?.pause?.type === "packet" && timer.pause.lessonId === lesson.id)
    saveMia(kidId, day, lesson.subject, applyMia(timer, "packetDone", now, getMiaSettings(kidId)).state);
  else if (pauses) pauseForNext(kidId, lesson.subject, now);
}

/** Parent: approve a hands-on activity, or skip an activity. */
export function parentMiaItem(familyId: number, kidId: number, lessonId: number, itemId: string, op: "approve" | "skip", now = Date.now()): void {
  const kid = getKid(kidId);
  if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  updateItem(kidId, lessonId, itemId, (s) => ({ ...s, done: true, waitingForParent: false, skipped: op === "skip" || undefined, byParent: true, at: now }));
}

/** Hands-on activities waiting for a parent, for the family overview. */
export function miaWaitingForParent(familyId: number) {
  const out: { kid: Kid; lesson: MiaLesson; item: LessonItem; state: ItemState }[] = [];
  for (const kid of listKids(familyId))
    for (const subject of MIA_SUBJECTS.map((s) => s.id))
      for (const lesson of [...miaOpenLessons(kid.id, subject), ...miaLessonsWithLater(kid.id, subject).filter((l) => l.doneDay)])
        for (const item of lesson.items ?? []) {
          const state = lesson.states[item.id];
          if (state?.waitingForParent && !state.done) out.push({ kid, lesson, item, state });
        }
  return out;
}

/** Parent: the supplies are ready, so the paused timer starts again (or the activity is skipped). */
export function parentMiaSupplies(familyId: number, kidId: number, subject: string, op: "ready" | "skip", now = Date.now()): void {
  const kid = getKid(kidId);
  if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  const day = today();
  const t = miaDay(kidId, day)[subject];
  if (t?.pause?.type !== "supplies") throw new PortalError("That timer isn't waiting for supplies.");
  const { lessonId, itemId } = t.pause;
  updateItem(kidId, lessonId, itemId, (s) => (op === "skip" ? { ...s, done: true, skipped: true, at: now } : { ...s, suppliesReady: true }));
  saveMia(kidId, day, subject, applyMia(t, "helpResume", now, getMiaSettings(kidId)).state);
}

// ---- Focus Buddy parent mode: the parent's Miacademy calendar ----

/** Parent: a code to connect Focus Buddy on a parent's computer (works once, for 15 minutes). */
export function createParentPairCode(familyId: number, now = Date.now()): string {
  const db = getDb();
  db.prepare("DELETE FROM mia_parent_codes WHERE expires_at < ? OR family_id = ?").run(now, familyId);
  const code = "P" + Array.from(crypto.randomBytes(5), (b) => PAIR_CODE_LETTERS[b % PAIR_CODE_LETTERS.length]).join("");
  db.prepare("INSERT INTO mia_parent_codes (code, family_id, expires_at) VALUES (?, ?, ?)").run(code, familyId, now + PAIR_CODE_MINUTES * 60 * 1000);
  return code;
}

/** A kid's or a parent's connect code -> the extension's own token. */
export function redeemAnyPairCode(code: string, now = Date.now()): { kind: "kid"; token: string; name: string } | { kind: "parent"; token: string; name: string } {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const db = getDb();
  const row = db.prepare("SELECT family_id, expires_at FROM mia_parent_codes WHERE code = ?").get(clean) as { family_id: number; expires_at: number } | undefined;
  if (!row) {
    const { token, kid } = redeemPairCode(clean, now);
    return { kind: "kid", token, name: kid.name };
  }
  if (row.expires_at < now) throw new PortalError("That code didn't work. Make a new one in Settings.");
  const token = crypto.randomBytes(32).toString("base64url");
  db.transaction(() => {
    db.prepare("DELETE FROM mia_parent_codes WHERE code = ?").run(clean);
    db.prepare("INSERT INTO mia_parent_devices (family_id, token_hash, created_at, last_seen) VALUES (?, ?, ?, ?)").run(row.family_id, hashToken(token), now, now);
  })();
  return { kind: "parent", token, name: getFamily(row.family_id)?.name ?? "your family" };
}

/** The family a connected parent computer belongs to (null if unknown or disconnected). */
export function familyFromParentToken(token: string, now = Date.now()): number | null {
  if (!token) return null;
  const db = getDb();
  const row = db.prepare("SELECT id, family_id, last_seen FROM mia_parent_devices WHERE token_hash = ?").get(hashToken(token)) as
    | { id: number; family_id: number; last_seen: number }
    | undefined;
  if (!row) return null;
  if (now - row.last_seen > 60 * 1000) db.prepare("UPDATE mia_parent_devices SET last_seen = ? WHERE id = ?").run(now, row.id);
  return row.family_id;
}

export function miaParentDevices(familyId: number): { id: number; created_at: number; last_seen: number }[] {
  return getDb().prepare("SELECT id, created_at, last_seen FROM mia_parent_devices WHERE family_id = ? ORDER BY created_at").all(familyId) as never;
}

export function removeMiaParentDevice(familyId: number, id: number): void {
  getDb().prepare("DELETE FROM mia_parent_devices WHERE id = ? AND family_id = ?").run(id, familyId);
}

export function removeMiaParentDeviceByToken(token: string): void {
  getDb().prepare("DELETE FROM mia_parent_devices WHERE token_hash = ?").run(hashToken(token));
}

/** Miacademy students seen on the parent's calendar, and the portal kid each one is. */
export function miaChildren(familyId: number): { child: string; name: string; kid_id: number | null; seen_at: number }[] {
  return getDb().prepare("SELECT child, name, kid_id, seen_at FROM mia_children WHERE family_id = ? ORDER BY name").all(familyId) as never;
}

export function setMiaChild(familyId: number, child: string, kidId: number | null): void {
  if (kidId !== null) {
    const kid = getKid(kidId);
    if (!kid || kid.family_id !== familyId) throw new PortalError("Unknown kid.");
  }
  getDb().prepare("UPDATE mia_children SET kid_id = ? WHERE family_id = ? AND child = ?").run(kidId, familyId, child);
}

/**
 * Parent mode read some weeks of a child's Miacademy calendar. Each week replaces
 * what was saved for those days (Miacademy moves tasks around). A new child is
 * matched to a portal kid by first name; Settings can change it.
 */
export function miaSavePlan(familyId: number, child: { id: string; name: string }, weeks: PlanTask[][], now = Date.now()): { kidId: number | null; tasks: number } {
  const db = getDb();
  const id = child.id.toLowerCase();
  const existing = db.prepare("SELECT kid_id FROM mia_children WHERE family_id = ? AND child = ?").get(familyId, id) as { kid_id: number | null } | undefined;
  let kidId = existing?.kid_id ?? null;
  if (!existing) {
    const first = (s: string) => s.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    kidId = listKids(familyId).find((k) => first(k.name) === first(child.name))?.id ?? null;
    db.prepare("INSERT INTO mia_children (family_id, child, name, kid_id, seen_at) VALUES (?, ?, ?, ?, ?)").run(familyId, id, child.name.slice(0, 60), kidId, now);
  } else db.prepare("UPDATE mia_children SET name = ?, seen_at = ? WHERE family_id = ? AND child = ?").run(child.name.slice(0, 60), now, familyId, id);
  if (kidId === null) return { kidId, tasks: 0 };
  let count = 0;
  db.transaction(() => {
    for (const week of weeks) {
      const days = [...new Set(week.map((t) => t.day))];
      if (!days.length) continue;
      const from = days.reduce((a, b) => (a < b ? a : b));
      const to = days.reduce((a, b) => (a > b ? a : b));
      db.prepare("DELETE FROM mia_plan_tasks WHERE kid_id = ? AND day >= ? AND day <= ?").run(kidId, from, to);
      const ins = db.prepare(
        `INSERT OR REPLACE INTO mia_plan_tasks (kid_id, task_id, day, unit_title, course, subject, lesson_title, name, type, status, pdf_url, sort, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const t of week) {
        if (!t.subject || !miaIsCoreCourse(t.subject, t.course)) continue;
        // sort: by day, then Miacademy's order within the day.
        ins.run(kidId, t.taskId, t.day, t.unitTitle, t.course, t.subject, t.lessonTitle, t.name, t.type, t.status, t.pdfUrl, t.order % 1_000_000, now);
        count++;
      }
    }
  })();
  return { kidId, tasks: count };
}

/**
 * Parent mode read the child's course pages: each course's assigned tasks
 * replace what the calendar said for that course (keeping the calendar's dates).
 */
export function miaSaveCourses(kidId: number, tasks: PlanTask[], now = Date.now()): number {
  const db = getDb();
  const days = new Map(
    (db.prepare("SELECT task_id, day FROM mia_plan_tasks WHERE kid_id = ? AND day != ''").all(kidId) as { task_id: string; day: string }[]).map((r) => [
      r.task_id,
      r.day,
    ]),
  );
  const keep = tasks.filter((t) => t.subject && miaIsCoreCourse(t.subject, t.course));
  db.transaction(() => {
    // This is every class the kid is enrolled in: one a parent removed in Miacademy goes from here too.
    if (keep.length) {
      const enrolled = new Set(keep.map((t) => t.course));
      const stored = db.prepare("SELECT DISTINCT course FROM mia_plan_tasks WHERE kid_id = ?").all(kidId) as { course: string }[];
      for (const { course } of stored) if (!enrolled.has(course)) db.prepare("DELETE FROM mia_plan_tasks WHERE kid_id = ? AND course = ?").run(kidId, course);
    }
    for (const course of new Set(keep.map((t) => t.course))) db.prepare("DELETE FROM mia_plan_tasks WHERE kid_id = ? AND course = ?").run(kidId, course);
    const ins = db.prepare(
      `INSERT OR REPLACE INTO mia_plan_tasks (kid_id, task_id, day, unit_title, course, subject, lesson_title, name, type, status, pdf_url, sort, updated_at, seq, key_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    );
    for (const t of keep)
      ins.run(kidId, t.taskId, days.get(t.taskId) ?? "", t.unitTitle, t.course, t.subject, t.lessonTitle, t.name, t.type, t.status, t.pdfUrl, now, t.order, t.keyUrl ?? null);
  })();
  return keep.length;
}

function planTasks(kidId: number, subject: string, plan: MiaCoursePlan | null): PlanTask[] {
  // The classes on the kid's own assignments page are the ones they're taking. A subject with
  // other enrolled classes (History: Government next to The Midwest) follows only those.
  const taking = new Set((getDb().prepare("SELECT course FROM mia_path WHERE kid_id = ?").all(kidId) as { course: string }[]).map((r) => r.course));
  const rows = (
    getDb()
      .prepare(
        `SELECT task_id, day, unit_title, course, subject, lesson_title, name, type, status, pdf_url, sort, seq, key_url FROM mia_plan_tasks
         WHERE kid_id = ? AND subject = ? ORDER BY day, sort`,
      )
      .all(kidId, subject) as {
      task_id: string;
      day: string;
      unit_title: string;
      course: string;
      subject: string;
      lesson_title: string;
      name: string;
      type: string;
      status: string;
      pdf_url: string | null;
      sort: number;
      seq: number | null;
      key_url: string | null;
    }[]
  ).filter((r) => (!plan || plan.match.test(r.course)) && miaIsCoreCourse(r.subject, r.course));
  return (rows.some((r) => taking.has(r.course)) ? rows.filter((r) => taking.has(r.course)) : rows)
    // Tasks from the course pages go in the order of the parent's class list (classes, then units,
    // lessons and tasks, as Miacademy shows them; never alphabetical); calendar-only ones by day.
    .sort((a, b) =>
      a.seq !== null && b.seq !== null
        ? a.seq - b.seq
        : a.seq !== null
          ? -1
          : b.seq !== null
            ? 1
            : a.day.localeCompare(b.day) || a.sort - b.sort,
    )
    .map((r, i) => ({
      taskId: r.task_id,
      day: r.day,
      unitTitle: r.unit_title,
      course: r.course,
      subject: r.subject,
      lessonTitle: r.lesson_title,
      name: r.name,
      type: r.type,
      status: r.status,
      pdfUrl: r.pdf_url,
      keyUrl: r.key_url,
      order: i,
    }));
}

/** The kid's calendar has this class (so the checklist comes from it, not from guessing). */
export function miaHasPlan(kidId: number, course: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM mia_plan_tasks WHERE kid_id = ? AND course = ? LIMIT 1").get(kidId, course);
}

/**
 * Lessons from the parent's calendar for one class: rows in mia_lessons (so
 * photos, taps and approvals are kept), with items rebuilt from the calendar
 * every time. A task is done when Miacademy says so, or when the kid's
 * assignments page has moved past it. Returns the lessons in order, and the
 * ones whose Student PDF still needs reading.
 */
export function miaPlanLessons(kidId: number, subject: string, plan: MiaCoursePlan | null, now = Date.now()): { lessons: MiaLesson[]; toRead: number[] } | null {
  const tasks = planTasks(kidId, subject, plan);
  if (!tasks.length) return null;
  const db = getDb();
  const current = new Map(
    (db.prepare("SELECT course, task_id FROM mia_path WHERE kid_id = ?").all(kidId) as { course: string; task_id: string }[]).map((r) => [r.course, r.task_id]),
  );
  // How far along each class is: the calendar position of the task the kid is on now.
  const reached = new Map<string, number>();
  for (const [course, taskId] of current) {
    const at = tasks.find((t) => t.course === course && t.taskId === taskId);
    if (at) reached.set(course, at.order);
  }
  const lessons: MiaLesson[] = [];
  const toRead: number[] = [];
  const all = planLessons(tasks);
  /** The kid is on a later lesson of this class in Miacademy. */
  const passed = (pl: (typeof all)[number]) => {
    const at = reached.get(pl.course);
    return at !== undefined && pl.tasks.every((t) => t.order < at);
  };
  for (const pl of all) {
    const key = `plan:${pl.key}`;
    const coursePlan = plan ?? miaCoursePlan(subject, pl.course);
    const needsPdf = !coursePlan?.onlineOnly && !!pl.pdfUrl;
    // From the course page (no dates) and already finished before Focus Buddy saw it: not part of the checklist.
    const undated = pl.tasks.every((t) => !t.day);
    if (undated && pl.tasks.every((t) => t.status === "Completed") && !db.prepare("SELECT 1 FROM mia_lessons WHERE kid_id = ? AND mia_key = ?").get(kidId, key))
      continue;
    const isNew =
      db
        .prepare(
          `INSERT OR IGNORE INTO mia_lessons (kid_id, subject, mia_key, title, student_pdf, items, parse_state, started_at, course)
       VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
        )
        .run(kidId, subject, key, pl.title, pl.pdfUrl, needsPdf ? "waiting" : "ready", now, pl.course).changes > 0;
    const row = db.prepare(`SELECT ${LESSON_COLS}, pdf_parsed FROM mia_lessons WHERE kid_id = ? AND mia_key = ?`).get(kidId, key) as MiaLessonRow & {
      pdf_parsed: string | null;
    };
    if (pl.keyUrl && row.answer_key !== pl.keyUrl) {
      db.prepare("UPDATE mia_lessons SET answer_key = ? WHERE id = ?").run(pl.keyUrl, row.id);
      row.answer_key = pl.keyUrl;
    }
    const lesson = toLesson(row);
    // Saved before its class had a packet (Reading Comprehension Level G was online-only): read the PDF now.
    if (needsPdf && !row.pdf_parsed && lesson.parseState === "ready") {
      db.prepare("UPDATE mia_lessons SET parse_state = 'waiting', student_pdf = COALESCE(student_pdf, ?) WHERE id = ?").run(pl.pdfUrl, lesson.id);
      lesson.parseState = "waiting";
      lesson.studentPdf ??= pl.pdfUrl;
    }
    // Read once; a failed read waits until the kid opens the lesson (miaSetStudentPdf) rather than retrying on every look.
    const movedPast = passed(pl);
    // The lesson the kid just left (the next one is where they are). Anything further back is catching up.
    const next = all[all.indexOf(pl) + 1];
    const justLeft = movedPast && !isNew && (!next || next.course !== pl.course || !passed(next));
    if (needsPdf && !row.pdf_parsed && lesson.parseState === "waiting" && (!movedPast || justLeft)) toRead.push(lesson.id);
    let parsed: ParsedActivity[] | null = null;
    try {
      parsed = row.pdf_parsed ? (JSON.parse(row.pdf_parsed) as ParsedActivity[]) : null;
    } catch {
      parsed = null;
    }
    const items = planLessonItems(pl, subject, coursePlan, parsed);
    // Online tasks: done when Miacademy says so, or once the kid has moved past them.
    const at = reached.get(pl.course);
    const workedBefore = workedOnThisWeek(lesson.states);
    // A lesson Miacademy had already finished when Focus Buddy first saw it, or one the kid has moved past in
    // Miacademy, checks itself off; otherwise the kid checks off each one. Where the kid is decides, not the
    // parent's course pages (read only every few hours) and not calendar dates (parents move those).
    const allCompleted = pl.tasks.every((t) => t.status === "Completed");
    const finishedBefore = movedPast || (allCompleted && isNew);
    for (const t of pl.tasks) {
      const id = `task-${t.taskId}`;
      if (!items.some((i) => i.id === id) || lesson.states[id]?.done) continue;
      if (t.status === "Completed" || (at !== undefined && t.order < at))
        lesson.states[id] = finishedBefore ? { ...lesson.states[id], done: true, at: now } : { ...lesson.states[id], done: false, ready: true };
    }
    lesson.items = items;
    // The packet check is new: a lesson whose packet was already done when it first showed up doesn't ask for it.
    const packetCheck = items.find((i) => i.check === "packet");
    if (packetCheck && !lesson.states[packetCheck.id]) {
      const partsDone = items.filter(isPacketPart).every((i) => lesson.states[i.id]?.done || lesson.states[i.id]?.later);
      lesson.states[packetCheck.id] = partsDone && !isNew ? { done: true, at: now } : { done: false };
    }
    // Far behind where the kid is: catching up, so it all closes, except an experiment saved for later or a photo waiting for a parent.
    if (movedPast && !justLeft)
      for (const item of items) {
        const s = lesson.states[item.id];
        if (!s?.done && !s?.later && !s?.waitingForParent) lesson.states[item.id] = { ...s, done: true, at: s?.at ?? now };
      }
    // The packet comes first: took the test or moved to the next lesson with packet work open, and the checklist holds on it.
    const onTest = at !== undefined && pl.tasks.some((t) => t.order === at && t.type === "Assessment");
    if (justLeft || onTest) {
      const open = items.filter((i) => i.check !== "quiz" && !i.id.startsWith("task-") && !lesson.states[i.id]?.done && !lesson.states[i.id]?.later && !lesson.states[i.id]?.waitingForParent);
      if (open.length && !open.some((i) => lesson.states[i.id]?.held)) {
        const kid = getKid(kidId)!;
        addParentAlert(
          kid.family_id,
          kidId,
          "stuck",
          subject,
          `${kid.name} moved on in Miacademy before finishing the packet for ${lesson.title}: ${open.map((i) => i.title).join(", ")}.`,
          now,
        );
      }
      for (const i of open) lesson.states[i.id] = { ...(lesson.states[i.id] ?? { done: false }), held: true };
    }
    // A lesson is finished once its test is done or the new lesson appears: Miacademy says so, not the check-offs alone.
    const confirmed = movedPast || allCompleted || !!lesson.states[items.at(-1)?.id ?? ""]?.byParent;
    // Waiting for its PDF: not done yet, even if every online task is.
    const done = items.length > 0 && lessonDone(items, lesson.states) && confirmed && (!needsPdf || !!parsed || (movedPast && !justLeft));
    if (done && !lesson.doneDay) {
      // Calendar dates mean nothing here (parents move them so lessons open early). Already finished
      // the first time Focus Buddy saw it: done before, so it counts for last week, not this one. So does
      // a lesson far behind where the kid is that nobody touched this week (catching up, not new work).
      // Otherwise it was on the checklist until now, so it's finished today.
      const seenFinished = isNew && (allCompleted || movedPast);
      lesson.doneDay = seenFinished || (movedPast && !workedBefore && !justLeft) ? lastWeekDay() : today();
    }
    if (!done) lesson.doneDay = null;
    db.prepare("UPDATE mia_lessons SET items = ?, states = ?, done_day = ?, student_pdf = COALESCE(student_pdf, ?) WHERE id = ?").run(
      JSON.stringify(items),
      JSON.stringify(lesson.states),
      lesson.doneDay,
      pl.pdfUrl,
      lesson.id,
    );
    lessons.push(lesson);
  }
  return { lessons, toRead };
}

/** What Claude read off a lesson's Student PDF, kept for lessons built from the calendar. */
export function miaSetPdfParsed(lessonId: number, parsed: ParsedActivity[]): void {
  getDb().prepare("UPDATE mia_lessons SET pdf_parsed = ? WHERE id = ?").run(JSON.stringify(parsed), lessonId);
}

// ---- The six weekly rings and the buddy bank ----

/**
 * One ring per class: how much of the week's lessons are done, counting each
 * finished activity of the current lesson. A full ring pays into the buddy bank
 * once a week: 25 cents Monday to Thursday, 15 cents after (the extra-time rate).
 */
export function miaRings(kidId: number, day = today(), now = Date.now()) {
  const rings: { id: string; name: string; icon: string; color: string; progress: number; full: boolean; ahead: number }[] = [];
  for (const r of MIA_RINGS) {
    const c = miaChecklist(kidId, r.subject, day);
    const part = r.className ? c?.parts.find((p) => p.name === r.className) : c?.parts[0];
    if (!c || !part) continue;
    const progress = Math.min(1, (part.doneThisWeek + (part.doneThisWeek < part.target ? part.lessonProgress : 0)) / part.target);
    const full = part.doneThisWeek >= part.target;
    rings.push({ id: r.id, name: r.name, icon: r.icon, color: r.color, progress, full, ahead: Math.max(0, part.doneThisWeek - part.target) });
    if (full) {
      const weekday = ((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
      getDb()
        .prepare("INSERT OR IGNORE INTO mia_bank (kid_id, week, ring, cents, at) VALUES (?, ?, ?, ?, ?)")
        .run(kidId, weekStart(day), r.id, weekday <= 4 ? MIA_PAY.onTime : MIA_PAY.extraTime, now);
    }
  }
  return rings;
}
export type MiaRing = ReturnType<typeof miaRings>[number];

/** The month's last weekday. */
function lastSchoolDay(day: string): string {
  const [y, m] = day.split("-").map(Number);
  const d = new Date(Date.UTC(y, m, 0));
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** The transfer opens when the last class of the month is finished, and stays open the first days of the next month. */
function transferOpen(kidId: number, day: string): boolean {
  if (day < MIA_TRANSFER_FIRST_DAY) return false;
  if (Number(day.slice(8)) <= MIA_TRANSFER_FIRST_DAYS) return true;
  return day === lastSchoolDay(day) && Object.values(miaDay(kidId, day)).every((t) => t?.finishedAt);
}

/**
 * The buddy bank: everything earned that hasn't been transferred (it carries
 * over from month to month), this week's payments (so the strip can drop coins
 * for new ones), and the monthly transfer.
 */
export function miaBank(kidId: number, day = today()) {
  const db = getDb();
  const rows = db.prepare("SELECT week, ring, cents, at FROM mia_bank WHERE kid_id = ? ORDER BY at").all(kidId) as {
    week: string;
    ring: string;
    cents: number;
    at: number;
  }[];
  const transfers = db.prepare("SELECT cents, paid_at FROM mia_transfers WHERE kid_id = ?").all(kidId) as { cents: number; paid_at: number | null }[];
  const earnedCents = rows.reduce((n, r) => n + r.cents, 0);
  const balanceCents = Math.max(0, earnedCents - transfers.reduce((n, t) => n + t.cents, 0));
  const transferCents = transfers.filter((t) => t.paid_at === null).reduce((n, t) => n + t.cents, 0);
  return {
    balanceCents,
    /** The old name: Focus Buddy before 0.5.11 reads this, and shows NaN without it. */
    monthCents: balanceCents,
    /** Everything ever earned, and what's been moved to their real account. */
    earnedCents,
    paidCents: transfers.filter((t) => t.paid_at !== null).reduce((n, t) => n + t.cents, 0),
    thisWeek: rows.filter((r) => r.week === weekStart(day)).map((r) => ({ ring: r.ring, cents: r.cents })),
    /** Asked for, waiting for a parent to move it. */
    transferCents,
    canTransfer: balanceCents > 0 && !transferCents && transferOpen(kidId, day),
  };
}

/** The kid asks to move their whole bank into their real account: a parent does that, then confirms. */
export function miaAskTransfer(kidId: number, day = today(), now = Date.now()): void {
  const bank = miaBank(kidId, day);
  if (!bank.canTransfer) throw new PortalError("Your bank can't be transferred right now.");
  getDb().prepare("INSERT INTO mia_transfers (kid_id, cents, asked_at) VALUES (?, ?, ?)").run(kidId, bank.balanceCents, now);
  const kid = getKid(kidId)!;
  addParentAlert(kid.family_id, kidId, "approve", "bank", `${kid.name} asked to transfer $${(bank.balanceCents / 100).toFixed(2)} from their bank to their real account.`, now);
}

/** Parent: transfers waiting for the real money to be moved. */
export function miaTransfersWaiting(familyId: number): { id: number; kidId: number; kidName: string; cents: number; askedAt: number }[] {
  return getDb()
    .prepare(
      `SELECT t.id, t.kid_id AS kidId, k.name AS kidName, t.cents, t.asked_at AS askedAt FROM mia_transfers t
       JOIN kids k ON k.id = t.kid_id WHERE k.family_id = ? AND t.paid_at IS NULL ORDER BY t.asked_at`,
    )
    .all(familyId) as { id: number; kidId: number; kidName: string; cents: number; askedAt: number }[];
}

/** Parent: the money was moved (it leaves the bank for good), or not now (it goes back in the bank). */
export function parentMiaTransfer(familyId: number, transferId: number, paid: boolean, now = Date.now()): void {
  if (!miaTransfersWaiting(familyId).some((t) => t.id === transferId)) throw new PortalError("Unknown transfer.");
  if (paid) getDb().prepare("UPDATE mia_transfers SET paid_at = ? WHERE id = ?").run(now, transferId);
  else getDb().prepare("DELETE FROM mia_transfers WHERE id = ?").run(transferId);
}
