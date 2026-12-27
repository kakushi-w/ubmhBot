export interface AiProvider {
  name: string;
  url: string;
  model: string;
  keyEnv: string;
}

export interface BotConfig {
  wiki: string;
  threadId: number;
  userAgent: string;
  botUsers: string[];
  whitelist: string[];
  lookbackSeconds: number;
  maxWritesPerRun: number;
  policy: {
    reportScore: number;
    quarantineScore: number;
    autoQuarantine: boolean;
    autoDelete: "off" | "deleted-account" | "all";
    autoDeleteScore: number;
    autoBan: boolean;
    backupPageSource: boolean;
  };
  trust: { minDays: number; minActivity: number };
  forum: {
    quarantineCategoryId: number;
    excludedCategoryIds: number[];
    exemptThreadIds: number[];
    maxPostPages: number;
    threads10m: number;
    threads1h: number;
    threads1hSevere: number;
    threads3d: number;
    posts10m: number;
    ownThreadPosts10m: number;
    spread10m: number;
    longPostChars: number;
  };
  pages: {
    windowSeconds: number;
    pageThreshold: number;
    pages10m: number;
    pages1h: number;
    editedPages10m: number;
    graceSeconds: number;
    maxInspect: number;
    minContentChars: number;
    allowedCategories: string[];
    untaggedExemptCategories: string[];
  };
  panel: {
    postDays: number;
    maxWritesPerRun: number;
    protectedCategories: string[];
    protectedPages: string[];
  };
  complete: {
    enabled: boolean;
    auto: boolean;
    tags: string[];
    exemptTags: string[];
    categories: string[];
    checksPerRun: number;
    comment: string;
    notice: string;
    source: string;
  };
  blockWords: string[];
  sensitiveWords: string[];
  wordExceptions: string[];
  raidWords: string[];
  abuseWords: string[];
  ai: { enabled: boolean; maxPosts: number; providers: AiProvider[] };
}

export interface Session {
  cookie: string;
  token7: string;
}

export interface AmcResponse {
  status?: string;
  body?: string;
  message?: string;
  postId?: number | string;
}

export interface UserRef {
  id: string;
  name: string;
  deleted: boolean;
}

export interface RecentPost {
  postId: number;
  threadId: number;
  page?: string;
  categoryId: number;
  user: UserRef;
  createdAt: number;
  title: string;
  text: string;
  html: string;
}

export interface ThreadInfo {
  threadId: number;
  categoryId: number;
  starter: UserRef;
  createdAt: number;
  title: string;
  postCount: number;
}

export interface ForumPost {
  postId: number;
  parentId: number | null;
  user: UserRef;
  createdAt: number;
  title: string;
  text: string;
}

export interface PageChange {
  page: string;
  user: UserRef;
  createdAt: number;
  flags: string[];
}

export interface PageDetails {
  pageId: string;
  readable: boolean;
  tags: string[] | null;
  textLength: number;
  text: string;
  mediaCount: number;
  redirect: boolean;
}

export interface Revision {
  revisionId: string;
  revisionNo: number;
  user: UserRef;
}

export interface AiVerdict {
  label: string;
  severity: number;
}

export type ItemKind = "thread" | "post" | "page" | "edit";
export type ItemState = "flagged" | "quarantined" | "deleted" | "restored" | "ignored" | "reverted";
export type ItemAction = "quarantine" | "delete" | "restore" | "revert";

export interface Signal {
  group: "flood" | "account" | "content" | "layout" | "rule";
  score: number;
  text: string;
}

export interface FoundItem {
  kind: ItemKind;
  id: string;
  createdAt: number;
  origin: string;
  threadId?: number;
  note?: string;
  block?: boolean;
}

export interface Finding {
  user: UserRef;
  score: number;
  quarantine: boolean;
  signals: Signal[];
  items: FoundItem[];
}

export interface CaseItem extends FoundItem {
  no: number;
  state: ItemState;
  current?: string;
  locked?: boolean;
  listedAt: number | null;
  pending?: ItemAction;
  attempts: number;
  error?: string;
  cascade?: boolean;
  opId?: string;
}

export interface ManualItem extends CaseItem {
  user: UserRef;
  finishedAt?: number;
}

export interface PanelOp {
  id: string;
  by: string;
  action: "delete" | "quarantine" | "restore" | "ban" | "scan" | "load" | "complete";
  cascade: boolean;
  categoryId: number | null;
  days: number | null;
  items: { kind: "thread" | "post" | "page"; id: string; threadId: number; page: string; createdAt: number }[];
  users: UserRef[];
}

export interface PanelLog {
  id: string;
  at: number;
  by: string;
  action: PanelOp["action"];
  total: number;
  done: number;
  waiting: number;
  failed: string[];
  notes: string[];
}

export interface CaseCommand {
  postId: number;
  operator: string;
  label: string;
  action: ItemAction | "ignore" | null;
  nos: number[];
  ban: "ban" | "unban" | null;
  banResult?: string;
  notified: boolean;
  done: boolean;
}

export interface Case {
  id: number;
  user: UserRef;
  createdAt: number;
  score: number;
  reasons: string[];
  reportPostId: number | null;
  lastCheckedAt: number;
  handledReplies: number[];
  commands: CaseCommand[];
  items: CaseItem[];
  banned: boolean;
  closedAt: number | null;
}

export interface UserHistory {
  firstSeen: number;
  activity: number;
}

export interface BotState {
  version: 2;
  lastEventAt: number;
  nextCaseId: number;
  users: Record<string, UserHistory>;
  checkedPages: Record<string, number>;
  aiCheckedUntil: number;
  cases: Case[];
  manual: ManualItem[];
  pageThreads: Record<string, number>;
  modules: Record<string, { missing: boolean; at: number }>;
  notices: Record<string, { pageId: string; attempts: number }>;
  panelLog: PanelLog[];
}

export interface RssItem {
  postId: number;
  authorName: string;
  createdAt: number;
}
