import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { projectPath } from "./config.js";
import type { BotState, Case, CaseItem } from "./types.js";

export const dataDir = process.env.BOT_DATA_DIR || projectPath("data");
const stateFile = `${dataDir}/state.json`;
const legacyThreadsFile = `${dataDir}/threads.json`;

interface LegacyThread {
  postId: number;
  author: string;
  postedAt: number;
  pages: { pageId: string; originalName: string; deletedName: string; createdAt: number }[];
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function fromLegacy(thread: LegacyThread, id: number): Case {
  return {
    id,
    user: { id: "", name: thread.author, deleted: false },
    createdAt: thread.postedAt,
    score: 0,
    reasons: ["旧版检出记录"],
    reportPostId: thread.postId,
    lastCheckedAt: 0,
    handledReplies: [],
    commands: [],
    items: thread.pages.map(
      (page, index): CaseItem => ({
        kind: "page",
        id: page.originalName,
        no: index + 1,
        createdAt: page.createdAt,
        origin: page.originalName,
        current: page.deletedName,
        state: "quarantined",
        listedAt: thread.postedAt,
        attempts: 0,
      })
    ),
    banned: false,
    closedAt: null,
  };
}

export function loadState(): BotState | null {
  const state = readJson<BotState>(stateFile);
  if (state) return { ...emptyState(), ...state };
  const legacy = readJson<LegacyThread[]>(legacyThreadsFile) ?? [];
  if (!legacy.length) return null;
  const cases = legacy.map((thread, index) => fromLegacy(thread, index + 1));
  return { ...emptyState(), cases, nextCaseId: cases.length + 1 };
}

export function emptyState(): BotState {
  return {
    version: 2,
    lastEventAt: 0,
    nextCaseId: 1,
    users: {},
    checkedPages: {},
    aiCheckedUntil: 0,
    cases: [],
    manual: [],
    pageThreads: {},
    modules: {},
    notices: {},
    panelLog: [],
  };
}

export function saveState(state: BotState): void {
  mkdirSync(dataDir, { recursive: true });
  const temp = `${stateFile}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(temp, stateFile);
}
