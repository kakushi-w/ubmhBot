import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { BotConfig, UserRef } from "./types.js";

const rootDir = resolve(import.meta.dirname, "..");

export function projectPath(...parts: string[]): string {
  return resolve(rootDir, ...parts);
}

let cachedConfig: BotConfig | null = null;

export function loadConfig(): BotConfig {
  cachedConfig ??= JSON.parse(readFileSync(projectPath("config.json"), "utf8")) as BotConfig;
  return cachedConfig;
}

export function loadAdmins(): string[] {
  return JSON.parse(readFileSync(projectPath("admin.json"), "utf8")) as string[];
}

export function siteUrl(): string {
  return process.env.WIKIDOT_BASE_URL || `https://${loadConfig().wiki}.wikidot.com`;
}

export function publicUrl(): string {
  return `https://${loadConfig().wiki}.wikidot.com`;
}

export function isAdmin(user: UserRef): boolean {
  if (user.deleted || !user.name) return false;
  const name = user.name.toLowerCase();
  return loadAdmins().some((admin) => admin.toLowerCase() === name);
}

export function isProtected(user: UserRef): boolean {
  if (isAdmin(user)) return true;
  if (user.deleted) return false;
  const config = loadConfig();
  const names = [...config.botUsers, ...config.whitelist, process.env.WIKIDOT_USERNAME ?? ""];
  return names.some((name) => name && name.toLowerCase() === user.name.toLowerCase());
}
