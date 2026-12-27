import type { CaseCommand } from "./types.js";

export interface ParsedCommand {
  label: string;
  action: CaseCommand["action"];
  ban: CaseCommand["ban"];
  include: number[] | null;
  exclude: number[];
}

const verbs: [string, CaseCommand["action"], CaseCommand["ban"]][] = [
  ["删除并封禁", "delete", "ban"],
  ["封禁并删除", "delete", "ban"],
  ["删除", "delete", null],
  ["恢复", "restore", null],
  ["回退", "revert", null],
  ["隔离", "quarantine", null],
  ["忽略", "ignore", null],
  ["解封", null, "unban"],
  ["封禁", null, "ban"],
];

function parseNumbers(text: string): number[] | null {
  const numbers: number[] = [];
  for (const part of text.split(",")) {
    const match = part.match(/^(\d{1,4})(?:-(\d{1,4}))?$/);
    if (!match) return null;
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from < 1 || to < from) return null;
    for (let no = from; no <= to; no++) numbers.push(no);
  }
  return numbers;
}

export function mentionsCommand(text: string): boolean {
  return verbs.some(([verb]) => text.includes(verb));
}

export function parseCommand(text: string): ParsedCommand | null {
  const value = text
    .normalize("NFKC")
    .trim()
    .replace(/[\s。.!！]+$/g, "")
    .replace(/^请/, "")
    .replace(/[、，]/g, ",")
    .replace(/[~～–—至到]/g, "-")
    .trim();

  for (const [label, action, ban] of verbs) {
    if (!value.startsWith(label)) continue;
    let rest = value.slice(label.length).trim().replace(/^:/, "").trim();
    const base = { label, action, ban };
    if (rest === "" || rest === "全部" || rest === "所有") return { ...base, include: null, exclude: [] };
    if (action === null) return null;
    const except = rest.match(/^(?:全部)?,?\s*(?:除了|除|except)\s*(.+)$/);
    if (except) rest = except[1]!;
    rest = rest
      .replace(/#/g, "")
      .replace(/\s*([,-])\s*/g, "$1")
      .replace(/\s+/g, ",");
    const numbers = parseNumbers(rest);
    if (!numbers) return null;
    return except
      ? { ...base, include: null, exclude: numbers }
      : { ...base, include: numbers, exclude: [] };
  }
  return null;
}
