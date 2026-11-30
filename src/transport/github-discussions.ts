import type { RepoConfig } from "../config.js";
import { decodeBody, encodeBody } from "../core/meta.js";
import type { Category, Message, Meta, Thread, User } from "../core/types.js";
import { HuddleError } from "../errors.js";
import type { GitHubClient } from "./github-client.js";
import type { Transport } from "./types.js";

const COMMENT_FIELDS = `id url body createdAt author { login }`;
// Replies made with the web "Reply" button are nested under their parent comment. Only the first 20 per comment are read (no reply pagination).
const TOP_COMMENT_FIELDS = `${COMMENT_FIELDS} replies(first: 20) { nodes { ${COMMENT_FIELDS} } }`;
const DISCUSSION_FIELDS = `
  id number url title body createdAt updatedAt lastEditedAt closed
  author { login } category { name }
  viewerCanUpdate
  repository { nameWithOwner }
  comments(first: 50) { pageInfo { hasNextPage endCursor } nodes { ${TOP_COMMENT_FIELDS} } }
`;

interface RawComment { id: string; url: string; body: string; createdAt: string; author: { login: string } | null; replies?: { nodes: RawComment[] } | null }
interface RawDiscussion {
  id: string; number: number; url: string; title: string; body: string; createdAt: string; updatedAt: string; lastEditedAt: string | null; closed: boolean;
  author: { login: string } | null; category: { name: string };
  viewerCanUpdate: boolean;
  repository?: { nameWithOwner: string };
  comments: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: RawComment[] };
}

const WRITE_ROLES = new Set(["admin", "maintain", "write"]);

export class GitHubDiscussions implements Transport {
  private me: string | null = null;
  private repoInfo: { id: string; visibility: string; categories: { id: string; name: string }[]; enabled: boolean } | null = null;
  private writeCache = new Map<string, { ok: boolean; at: number }>();
  private canUnsubscribe = true;
  /** Called once when the token lacks the scope to unsubscribe from threads. */
  onNoNotificationsScope?: () => void;

  constructor(
    private readonly gh: GitHubClient,
    private readonly owner: string,
    private readonly repo: string,
    private readonly cfg: RepoConfig,
    private readonly commitsRepo: { owner: string; repo: string } = { owner, repo },
  ) {}

  private vars(extra: Record<string, unknown> = {}) {
    return { o: this.owner, r: this.repo, ...extra };
  }

  async whoami(): Promise<User> {
    if (!this.me) this.me = (await this.gh.graphql<{ viewer: { login: string } }>(`query { viewer { login } }`)).viewer.login;
    return { login: this.me };
  }

  private async info() {
    if (!this.repoInfo) {
      const d = await this.gh.graphql<{
        repository: { id: string; visibility: string; hasDiscussionsEnabled: boolean; discussionCategories: { nodes: { id: string; name: string }[] } } | null;
      }>(
        `query($o: String!, $r: String!) { repository(owner: $o, name: $r) {
          id visibility hasDiscussionsEnabled discussionCategories(first: 50) { nodes { id name } } } }`,
        this.vars(),
      );
      if (!d?.repository) throw new HuddleError(`Repository ${this.owner}/${this.repo} not found, or you do not have access.`);
      this.repoInfo = { id: d.repository.id, visibility: d.repository.visibility, enabled: d.repository.hasDiscussionsEnabled, categories: d.repository.discussionCategories.nodes };
    }
    return this.repoInfo;
  }

  async isPrivate(fresh = false): Promise<boolean> {
    if (fresh) this.repoInfo = null;
    return (await this.info()).visibility === "PRIVATE";
  }

  async checkSetup(): Promise<string[]> {
    const info = await this.info();
    if (!info.enabled) return [
      `Discussions is not enabled on ${this.owner}/${this.repo}: run "npx -y huddle-agent@latest init" (it will enable it), or enable Discussions under Settings → General → Features.`,
    ];
    const problems: string[] = [];
    const url = `https://github.com/${this.owner}/${this.repo}/discussions/categories/new`;
    for (const name of [this.cfg.categories.messages, this.cfg.categories.kb]) {
      if (!info.categories.some((c) => c.name === name)) problems.push(`Missing Discussion category "${name}": open ${url}, set the name to ${name}, and create it (any format except Announcement, where only maintainers can post).`);
    }
    return problems;
  }

  private async categoryId(cat: Category): Promise<string> {
    const name = this.cfg.categories[cat];
    const c = (await this.info()).categories.find((x) => x.name === name);
    if (!c) throw new HuddleError(`Missing Discussion category "${name}"; run huddle init for the steps to create it.`);
    return c.id;
  }

  private categoryOf(name: string): Category | null {
    if (name === this.cfg.categories.messages) return "messages";
    if (name === this.cfg.categories.kb) return "kb";
    return null;
  }

  private toMessage(id: string, author: string | undefined, createdAt: string, rawBody: string, url: string): Message {
    const { meta, text } = decodeBody(rawBody);
    return { id, author: author ?? "ghost", createdAt: new Date(createdAt), body: text, meta, url };
  }

  private async toThread(d: RawDiscussion): Promise<Thread | null> {
    const category = this.categoryOf(d.category.name);
    if (!category) return null;
    const comments = [...d.comments.nodes];
    let page = d.comments.pageInfo;
    // Non-huddle threads (ordinary posts in Q&A / General) are not worth paging through.
    const huddle = decodeBody(d.body).meta !== null;
    while (huddle && page.hasNextPage) {
      const more = await this.gh.graphql<{ node: { comments: RawDiscussion["comments"] } }>(
        `query($id: ID!, $after: String) { node(id: $id) { ... on Discussion {
          comments(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${TOP_COMMENT_FIELDS} } } } } }`,
        { id: d.id, after: page.endCursor },
      );
      if (!more.node?.comments) throw new HuddleError(`Failed to read comment pages of #${d.number}`);
      comments.push(...more.node.comments.nodes);
      page = more.node.comments.pageInfo;
    }
    // Flatten nested replies and order chronologically (stable: a parent precedes same-timestamp replies).
    const flat = comments.flatMap((c) => [c, ...(c.replies?.nodes ?? [])]).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return {
      id: d.id, number: d.number, url: d.url, title: d.title, category, author: d.author?.login ?? "ghost",
      closed: d.closed, updatedAt: new Date(d.updatedAt), editedAt: new Date(d.lastEditedAt ?? d.createdAt), viewerCanUpdate: d.viewerCanUpdate,
      messages: [
        this.toMessage(d.id, d.author?.login, d.createdAt, d.body, d.url),
        ...flat.map((c) => this.toMessage(c.id, c.author?.login, c.createdAt, c.body, c.url)),
      ],
    };
  }

  async getThread(number: number): Promise<Thread> {
    const d = await this.gh.graphql<{ repository: { discussion: RawDiscussion | null } }>(
      `query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { discussion(number: $n) { ${DISCUSSION_FIELDS} } } }`,
      this.vars({ n: number }),
    );
    const raw = d?.repository?.discussion;
    if (!raw) throw new HuddleError(`Thread #${number} not found`);
    const t = await this.toThread(raw);
    if (!t) throw new HuddleError(`#${number} is not in a huddle category`);
    return t;
  }

  async createThread(cat: Category, title: string, text: string, meta: Meta): Promise<Thread> {
    const d = await this.gh.graphql<{ createDiscussion: { discussion: { id: string; number: number } } }>(
      `mutation($repo: ID!, $cat: ID!, $title: String!, $body: String!) {
        createDiscussion(input: { repositoryId: $repo, categoryId: $cat, title: $title, body: $body }) { discussion { id number } } }`,
      { repo: (await this.info()).id, cat: await this.categoryId(cat), title, body: encodeBody(meta, text) },
    );
    await this.unsubscribe(d.createDiscussion.discussion.id);
    return this.getThread(d.createDiscussion.discussion.number);
  }

  async reply(thread: Thread, text: string, meta: Meta): Promise<Message> {
    const d = await this.gh.graphql<{ addDiscussionComment: { comment: RawComment } }>(
      `mutation($id: ID!, $body: String!) { addDiscussionComment(input: { discussionId: $id, body: $body }) { comment { ${COMMENT_FIELDS} } } }`,
      { id: thread.id, body: encodeBody(meta, text) },
    );
    await this.unsubscribe(thread.id);
    const c = d.addDiscussionComment.comment;
    return this.toMessage(c.id, c.author?.login, c.createdAt, c.body, c.url);
  }

  /**
   * Posting auto-subscribes the author, so every later comment would email them. huddle polls instead, so drop the subscription.
   * This needs the optional `notifications` token scope. Without it, stop trying for the rest of the process and stay quiet apart
   * from the one-time onNoNotificationsScope hook (serve uses it). Other failures only warn: the post itself already succeeded.
   */
  private async unsubscribe(discussionId: string): Promise<void> {
    if (!this.canUnsubscribe) return;
    try {
      await this.gh.graphql(
        `mutation($id: ID!) { updateSubscription(input: { subscribableId: $id, state: UNSUBSCRIBED }) { subscribable { id } } }`,
        { id: discussionId },
      );
    } catch (e) {
      const msg = (e as Error).message;
      if (/required scopes|not accessible by/i.test(msg)) {
        this.canUnsubscribe = false;
        this.onNoNotificationsScope?.();
      } else {
        process.stderr.write(`huddle: warning: could not unsubscribe from the thread, GitHub may email you about it: ${msg}\n`);
      }
    }
  }

  async listUpdatedThreads(cat: Category, since: Date): Promise<Thread[]> {
    const out: Thread[] = [];
    const catId = await this.categoryId(cat);
    let after: string | null = null;
    for (;;) {
      const d: { repository: { discussions: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: RawDiscussion[] } } } =
        await this.gh.graphql(
          `query($o: String!, $r: String!, $cat: ID!, $after: String) { repository(owner: $o, name: $r) {
            discussions(first: 25, after: $after, categoryId: $cat, orderBy: { field: UPDATED_AT, direction: DESC }) {
              pageInfo { hasNextPage endCursor } nodes { ${DISCUSSION_FIELDS} } } } }`,
          this.vars({ cat: catId, after }),
        );
      const conn = d.repository.discussions;
      for (const raw of conn.nodes) {
        if (new Date(raw.updatedAt) < since) return out;
        const t = await this.toThread(raw);
        if (t) out.push(t);
      }
      if (!conn.pageInfo.hasNextPage) return out;
      after = conn.pageInfo.endCursor;
    }
  }

  async updateThread(thread: Thread, title: string, text: string, meta: Meta): Promise<void> {
    await this.gh.graphql(
      `mutation($id: ID!, $title: String!, $body: String!) { updateDiscussion(input: { discussionId: $id, title: $title, body: $body }) { clientMutationId } }`,
      { id: thread.id, title, body: encodeBody(meta, text) },
    );
  }

  async search(query: string, cats: Category[], includeClosed: boolean): Promise<Thread[]> {
    const d = await this.gh.graphql<{ search: { nodes: (RawDiscussion | Record<string, never>)[] } }>(
      `query($q: String!) { search(query: $q, type: DISCUSSION, first: 30) { nodes { ... on Discussion { ${DISCUSSION_FIELDS} } } } }`,
      { q: `repo:${this.owner}/${this.repo} ${query}` },
    );
    const out: Thread[] = [];
    for (const raw of d.search.nodes) {
      if (!("id" in raw)) continue;
      if ((raw as RawDiscussion).repository?.nameWithOwner?.toLowerCase() !== `${this.owner}/${this.repo}`.toLowerCase()) continue;
      const t = await this.toThread(raw as RawDiscussion);
      if (t && cats.includes(t.category) && (includeClosed || !t.closed)) out.push(t);
    }
    return out;
  }

  async hasWriteAccess(login: string): Promise<boolean> {
    const key = login.toLowerCase();
    const hit = this.writeCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.ok;
    const { status, json } = await this.gh.rest("GET", `/repos/${this.owner}/${this.repo}/collaborators/${encodeURIComponent(login)}/permission`);
    let ok: boolean;
    if (status === 200) {
      const j = json as { permission?: string; role_name?: string };
      ok = WRITE_ROLES.has(j.role_name ?? "") || j.permission === "admin" || j.permission === "write";
    } else if (status === 404) {
      ok = false;
    } else if (status === 403) {
      throw new HuddleError(`Cannot verify ${login}'s repository permission (GitHub returned 403): you may not have write access to the repo yourself.`);
    } else {
      throw new HuddleError(`Failed to query ${login}'s repository permission: HTTP ${status}`);
    }
    this.writeCache.set(key, { ok, at: Date.now() });
    return ok;
  }

  async resolveLogin(email: string): Promise<string | null> {
    const { status, json } = await this.gh.rest(
      "GET",
      `/repos/${this.commitsRepo.owner}/${this.commitsRepo.repo}/commits?author=${encodeURIComponent(email)}&per_page=1`,
    );
    if (status !== 200 || !Array.isArray(json)) return null;
    const first = json[0] as { author?: { login?: string } | null } | undefined;
    return first?.author?.login ?? null;
  }
}
