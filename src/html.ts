import * as cheerio from "cheerio";
import type { Cheerio } from "cheerio";
import type { AnyNode } from "domhandler";
import type { UserRef } from "./types.js";

export type Doc = cheerio.CheerioAPI;

export function load(html: string): Doc {
  return cheerio.load(html);
}

export function parseUser($: Doc, scope: Cheerio<AnyNode>): UserRef {
  const node = scope.find("span.printuser").first();
  if (node.hasClass("deleted")) {
    return { id: node.attr("data-id") ?? "", name: "", deleted: true };
  }
  const link = node.find("a[onclick*='userInfo']").last();
  const id = (link.attr("onclick") ?? "").match(/userInfo\((\d+)\)/)?.[1] ?? "";
  return { id, name: link.text().trim() || node.text().trim(), deleted: false };
}

export function parseTime(scope: Cheerio<AnyNode>): number {
  const match = (scope.find("span.odate").first().attr("class") ?? "").match(/time_(\d+)/);
  return match ? Number(match[1]) : 0;
}

export function plain(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function pagerMax($: Doc): number {
  const label = $("div.pager span.pager-no").first().text().match(/(\d+)\D+(\d+)/);
  let max = label ? Number(label[2]) : 1;
  $("div.pager")
    .find("span.target a, span.current")
    .each((_, element) => {
      const value = Number.parseInt($(element).text().trim(), 10);
      if (value > max) max = value;
    });
  return max;
}
