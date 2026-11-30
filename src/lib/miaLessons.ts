import { MIA_SKIP_ITEMS, miaCoursePlan, miaLessonRules } from "@/content/miacademy";

/**
 * The step-by-step checklist for one Miacademy lesson (docs/MIACADEMY.md).
 * Items come from the checklist box on page 1 of the lesson's Student PDF,
 * minus online practice, optional and bonus items. Pure functions only.
 */

/** How an item gets checked off. */
export type ItemCheck =
  /** Miacademy marks the video done. */
  | "video"
  /** Miacademy marks an online practice level done. */
  | "practice"
  /** The kid taps "I finished" (guided notes: done in the packet, not photo-checked). */
  | "self"
  /** A Miacademy task in an online-only class: done when Miacademy moves past it. */
  | "online"
  /** Miacademy marks the quiz done (it makes them retake a failed quiz itself). */
  | "quiz"
  /** A photo of the page, compared with the answer key. */
  | "photo"
  /** Needs supplies: the timer pauses to gather them (or it is saved for later). */
  | "parent"
  /** The whole packet, checked by a parent: the timer pauses until the kid taps "My packet has been approved". */
  | "packet";

export interface LessonItem {
  id: string;
  title: string;
  check: ItemCheck;
  /** Student PDF pages for this activity (1-based). */
  pages: number[];
  /** What to gather, for "parent" items. */
  supplies: string[];
  /** A practice item standing for every level (when the PDF doesn't list them): done when Miacademy reaches the quiz. */
  allLevels?: boolean;
}

/** What Claude reads off the PDF's checklist and pages. */
export interface ParsedActivity {
  title: string;
  kind: "video" | "quiz" | "practice" | "notes" | "worksheet" | "hands_on" | "other";
  pages: number[];
  supplies: string[];
}

export interface ItemState {
  done: boolean;
  at?: number;
  /** Miacademy says this online activity is done: the box lights up for the kid to check it off. */
  ready?: boolean;
  /** Skipped by a parent. */
  skipped?: boolean;
  /** Photo check, page by page: each page's first score, and the pages that are all right now. */
  pageScores?: Record<string, { right: number; total: number }>;
  pagesDone?: number[];
  /** Photo check result: right/total from the first photos (all pages so far); wrong = what's still left to fix. */
  right?: number;
  total?: number;
  wrong?: { question: string; answer: string }[];
  /** Photo sent, waiting for a parent to approve. */
  waitingForParent?: boolean;
  /** A parent said the supplies are ready (so the timer doesn't pause again). */
  suppliesReady?: boolean;
  /** A hands-on activity the kid saved for later (when): off the checklist, still to do, and the lesson can count without it. */
  later?: number;
  photo?: string;
  /** A parent marked it done (so the lesson can count without Miacademy saying so). */
  byParent?: boolean;
  /** Packet work the kid moved on from (took the test or started the next lesson): the checklist holds here. */
  held?: boolean;
  /** Timer time spent on it: the subject timer's working time (no pauses or breaks) since the last check-off that day. */
  workMs?: number;
  /** The timer's working time when it was checked off, and that day (to measure the next one from). */
  workAt?: number;
  workDay?: string;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "item";

/**
 * Turns what was read off the PDF into checklist items, in order, without the
 * ones the kids skip: optional and bonus lines always, and online practice or
 * PDF activities depending on the lesson (miaLessonRules).
 */
export function buildItems(
  parsed: ParsedActivity[],
  subject = "sci",
  lessonTitle = "",
  courseTitle = "",
  /** The parent's checks decide practice vs. packet (the caller picks): keep every packet activity here. */
  byChecks = false,
): LessonItem[] {
  const rules = byChecks ? { practice: false, worksheets: true, practiceIfMarked: false } : miaLessonRules(subject, lessonTitle, courseTitle);
  // A reading guide (Reading Comprehension, Level G and up): each step is a tap; the video and quiz come from Miacademy.
  const guide = !!miaCoursePlan(subject, courseTitle)?.tapGuide;
  const seen = new Set<string>();
  const items: LessonItem[] = [];
  for (const a of parsed) {
    let title = a.title.trim();
    if (!title || MIA_SKIP_ITEMS.some((re) => re.test(title))) continue;
    const practice = a.kind === "practice" || /online practice|^practice\b/i.test(title);
    if (practice && !rules.practice) continue;
    if ((a.kind === "worksheet" || a.kind === "hands_on" || a.kind === "other") && !rules.worksheets) continue;
    // "Video and Guided Notes" on one line (Math): two items, so the notes aren't lost.
    if (!practice && /video/i.test(title) && /guided notes|notes/i.test(title) && a.kind !== "hands_on") {
      push(items, seen, { id: "", title: "Watch the lesson video", check: "video", pages: [], supplies: [] });
      push(items, seen, { id: "", title: "Complete the guided notes", check: "self", pages: a.pages, supplies: [] });
      continue;
    }
    // A choice board: they only do one of its activities.
    if (/choice board|choose one|pick one/i.test(title) && !/pick one/i.test(title)) title = `${title} (pick one)`;
    let id = slug(title);
    for (let n = 2; seen.has(id); n++) id = `${slug(title)}-${n}`;
    seen.add(id);
    const check: ItemCheck = practice
      ? "practice"
      : a.kind === "video"
        ? "video"
        : a.kind === "quiz"
          ? "quiz"
          : a.kind === "notes" || /guided notes/i.test(title)
            ? "self"
            : a.kind === "hands_on" || a.supplies.length > 0
              ? "parent"
              : "photo";
    items.push({
      id,
      title,
      check: guide && (check === "photo" || check === "parent" || check === "self") ? (GUIDE_WRITTEN.test(title) ? "photo" : "self") : check,
      pages: a.pages.filter((p) => Number.isInteger(p) && p > 0),
      supplies: guide ? [] : a.supplies.slice(0, 12),
    });
  }
  // Some packets (U.S. Geography) have no checklist, only note pages: the online parts come from Miacademy.
  if (!guide && !items.some((i) => i.check === "video")) items.unshift({ id: uniqueId(seen, "Watch the lesson video"), title: "Watch the lesson video", check: "video", pages: [], supplies: [] });
  const quizAt = items.findIndex((i) => i.check === "quiz");
  if (rules.practice && !items.some((i) => i.check === "practice")) {
    const all: LessonItem = { id: uniqueId(seen, "Online practice"), title: "Online practice (all levels)", check: "practice", pages: [], supplies: [], allLevels: true };
    if (quizAt >= 0) items.splice(quizAt, 0, all);
    else items.push(all);
  }
  if (!items.some((i) => i.check === "quiz")) items.push({ id: uniqueId(seen, "Online quiz"), title: "Online quiz", check: "quiz", pages: [], supplies: [] });
  return items;
}

function uniqueId(seen: Set<string>, title: string): string {
  let id = slug(title);
  for (let n = 2; seen.has(id); n++) id = `${slug(title)}-${n}`;
  seen.add(id);
  return id;
}

function push(items: LessonItem[], seen: Set<string>, item: LessonItem): void {
  if (item.check === "video" && items.some((i) => i.check === "video")) return;
  items.push({ ...item, id: uniqueId(seen, item.title) });
}

/** The parent check after a lesson's packet: one per lesson, after its last packet part, before the test. */
export const PACKET_CHECK_ID = "packet-check";
export const PACKET_CHECK_TITLE = "Bring your packet to a grown-up to check";

/** Work done in the packet (guided notes, activities, hands-on): not online, not the parent check. */
export function isPacketPart(item: LessonItem): boolean {
  return !item.id.startsWith("task-") && (item.check === "self" || item.check === "photo" || item.check === "parent");
}

/** Everyday school supplies: not "materials" (a kid always has them, so nothing to gather or save for later). */
const EVERYDAY = /^(a |an |your |some )?(pencils?|pens?|crayons?|colou?red pencils?|markers?|highlighters?|erasers?|scissors|glue( sticks?)?|paper|lined paper|notebook( paper)?|ruler|student pdf|(the )?packet|worksheet|computer|internet)$/i;

/** The materials an activity needs, without everyday school supplies. */
export function itemMaterials(item: LessonItem): string[] {
  return item.supplies.filter((s) => !EVERYDAY.test(s.trim()));
}

/** A hands-on activity that needs materials: only these can pause the timer to gather them, or be saved for later. */
export function needsMaterials(item: LessonItem): boolean {
  return item.check === "parent" && itemMaterials(item).length > 0;
}

/** Items still to do, in order (not the ones saved for later). */
export function remainingItems(items: LessonItem[], states: Record<string, ItemState>): LessonItem[] {
  return items.filter((i) => !states[i.id]?.done && !states[i.id]?.later);
}

export function lessonDone(items: LessonItem[], states: Record<string, ItemState>): boolean {
  return items.length > 0 && remainingItems(items, states).length === 0;
}

/**
 * The answer key sits next to the Student PDF with the same name:
 * ".../SC4 Forces Gravity Student PDF.pdf" -> ".../SC4 Forces Gravity Answer Key.pdf".
 */
/** Reading-guide steps with written answers (checked from a photo); the rest (reading, annotating) are a tap. */
const GUIDE_WRITTEN = /\b(answer|answering|questions?|vocabulary activity|reflect|write)\b/i;

/**
 * Where a lesson's answer key might be, most likely first. Usually the Student
 * PDF's name with "Answer Key", but some classes number it differently
 * (Reading Comprehension: "RC6 4.4.1 Student PDF" -> "RC6 4.4.3 Answer Key").
 */
export function answerKeyCandidates(studentPdf: string): string[] {
  const same = answerKeyUrl(studentPdf);
  if (!same) return [];
  const m = /^(.*\d+\.\d+\.)(\d+)((?:\+|%20| )Answer(?:\+|%20| )Key\.pdf)$/i.exec(same);
  if (!m) return [same];
  const others = [1, 2, 3, 4, 5, 6, 7, 8, 9].filter((n) => String(n) !== m[2]).map((n) => `${m[1]}${n}${m[3]}`);
  return [same, ...others];
}

export function answerKeyUrl(studentPdf: string): string | null {
  return /Student(\+|%20| )PDF\.pdf$/i.test(studentPdf) ? studentPdf.replace(/Student(\+|%20| )PDF\.pdf$/i, (_m, sep) => `Answer${sep}Key.pdf`) : null;
}

/**
 * Guess a lesson's Student PDF from another lesson's in the same course:
 * same folder and course code, lesson title without punctuation.
 */
export function guessStudentPdf(knownPdf: string, knownTitle: string, newTitle: string): string | null {
  const enc = (t: string) =>
    t
      .replace(/[^A-Za-z0-9 ]+/g, " ")
      .trim()
      .split(/\s+/)
      .join("+");
  const known = enc(knownTitle);
  if (!known || !knownPdf.includes(known)) return null;
  return knownPdf.replace(known, enc(newTitle));
}

/** Monday of the week a date falls in (YYYY-MM-DD in, YYYY-MM-DD out). */
export function weekStart(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

/**
 * A kid-friendly name for a Miacademy task in an online-only class, from its
 * description ("Can you watch all of this learning video: X?" -> "Watch the video: X").
 */
export function onlineTaskTitle(type: string | null, title: string | null, description: string | null): string {
  const d = (description ?? "").trim().replace(/\?+$/, "");
  const video = /video:\s*(.+)$/i.exec(d)?.[1];
  if (type === "Video" || video) return `Watch the video: ${video ?? title ?? "lesson"}`;
  if (type === "Assessment") return title ? `Quiz: ${title}` : "Take the quiz";
  const ask = /^can you (.+)$/i.exec(d)?.[1];
  if (ask) return ask.charAt(0).toUpperCase() + ask.slice(1);
  return title || d || "Miacademy activity";
}

/**
 * Math and Language Arts PDFs are numbered ("LS4 2.13.1 Student PDF.pdf"): the
 * next lesson is the next number in the unit, or the first of the next unit.
 */
export function nextNumberedPdfs(pdf: string): string[] {
  const m = /^(.*[+ ])(\d+)\.(\d+)\.1([+ ]Student[+ ]PDF\.pdf)$/i.exec(pdf);
  if (!m) return [];
  const [, head, unit, lesson, tail] = m;
  return [`${head}${unit}.${Number(lesson) + 1}.1${tail}`, `${head}${Number(unit) + 1}.1.1${tail}`];
}

/** Miacademy's task id from a task link ("...&taskAssignment=%22<uuid>%22..."). */
export function taskKeyFromLink(link: string): string | null {
  const m = /[?&]taskAssignment=(?:%22|")?([0-9a-f-]{36})/i.exec(link);
  return m ? m[1].toLowerCase() : null;
}

/** "Forces: Gravity Student PDF" -> "Forces: Gravity". */
export function lessonTitleFromTask(title: string): string {
  return title
    .replace(/\s*Student PDF$/i, "")
    .replace(/:\s*Video Lesson$/i, "")
    .trim();
}
