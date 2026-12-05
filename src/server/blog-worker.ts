import { marked } from "marked";
import sanitizeHtml from "sanitize-html";
import type { OnlinePost, SaveOnlinePost } from "../types/online-posts";

type DbResult<T> = { results: T[]; meta: { changes: number } };
export interface Statement {
	bind(...values: unknown[]): Statement;
	first<T>(): Promise<T | null>;
	all<T>(): Promise<DbResult<T>>;
	run(): Promise<DbResult<unknown>>;
}
export interface BlogEnv {
	ASSETS: { fetch(request: Request): Promise<Response> };
	BLOG_DB: { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown> };
	SITE_MEDIA?: { put(key: string, value: ArrayBuffer, options: { httpMetadata: { contentType: string } }): Promise<unknown>; get(key: string, options?: { range: Headers }): Promise<{ body: ReadableStream; size: number; range?: { offset: number; length: number }; httpMetadata?: { contentType?: string } } | null>; list(options?: { cursor?: string; limit?: number }): Promise<{ objects: { size: number }[]; truncated: boolean; cursor?: string }> };
	BLOG_ADMIN_CREDENTIAL: string;
	MEDIA_RATE_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
}
const cookieName = "__Host-firefly_admin";
const encoder = new TextEncoder();
const fields = "id, title, body, created_at AS createdAt, updated_at AS updatedAt, revision, category, tags, series, series_order AS seriesOrder";
const sessionDuration = 7 * 24 * 60 * 60;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const contentKinds = new Set(["dynamic", "project", "gallery"]);
const webpPattern = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/;

// Conservative website limits: 80% of the Standard R2 monthly free allowances.
const R2_LIMITS = { bytes: 8_000_000_000, writes: 800_000, reads: 8_000_000 };
async function reserveMediaUsage(env: BlogEnv, admin: boolean, writeBytes?: number): Promise<boolean> {
	const month = new Date().toISOString().slice(0, 7);
	const db = env.BLOG_DB;
	const current = await db.prepare("SELECT month FROM r2_media_quota WHERE month = ?").bind(month).first();
	if (!current) {
		let bytes = 0, writes = 0, cursor: string | undefined;
		do {
			const result = await env.SITE_MEDIA!.list({ cursor, limit: 1000 });
			writes++;
			for (const object of result.objects) bytes += object.size;
			cursor = result.truncated ? result.cursor : undefined;
		} while (cursor);
		await db.prepare("INSERT OR IGNORE INTO r2_media_quota (month, bytes, writes) VALUES (?, ?, ?)").bind(month, bytes, writes).run();
	}
	const read = writeBytes === undefined ? 1 : 0;
	const write = writeBytes === undefined ? 0 : 1;
	const updated = await db.prepare("UPDATE r2_media_quota SET reads = reads + ?, writes = writes + ?, bytes = bytes + ? WHERE month = ? AND (? = 1 OR (reads < ? AND writes < ? AND bytes < ?))")
		.bind(read, write, writeBytes ?? 0, month, admin ? 1 : 0, R2_LIMITS.reads, R2_LIMITS.writes, R2_LIMITS.bytes).run();
	return updated.meta.changes === 1;
}

function webpBytes(data: unknown, maxBytes: number): Uint8Array | null {
	if (typeof data !== "string") return null;
	const match = webpPattern.exec(data);
	if (!match || match[1].length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
	let binary: string;
	try { binary = atob(match[1]); } catch { return null; }
	if (binary.length < 16 || binary.length > maxBytes || binary.slice(0, 4) !== "RIFF" || binary.slice(8, 12) !== "WEBP") return null;
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), { status, headers: {
		"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff", ...headers,
	} });
}
function hex(bytes: ArrayBuffer): string {
	return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function digest(text: string): Promise<string> {
	return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}
function sessionCookie(token: string, age = sessionDuration): string {
	return `${cookieName}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${age}`;
}
function tokenFrom(request: Request): string {
	const token = request.headers.get("Cookie")?.split(";").map((part) => part.trim())
		.find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) || "";
	return /^[a-f0-9]{64}$/.test(token) ? token : "";
}
async function isAdmin(request: Request, env: BlogEnv): Promise<boolean> {
	const token = tokenFrom(request);
	if (!token || !env.BLOG_ADMIN_CREDENTIAL) return false;
	const session = await env.BLOG_DB.prepare("SELECT expires_at FROM admin_sessions WHERE token_hash = ? AND credential_tag = ? AND expires_at > ?")
		.bind(await digest(token), await digest(env.BLOG_ADMIN_CREDENTIAL), Date.now()).first();
	return !!session;
}
async function readJson(request: Request, limit: number): Promise<unknown> {
	if (!request.headers.get("Content-Type")?.startsWith("application/json")) throw new Error("JSON_REQUIRED");
	if (Number(request.headers.get("Content-Length")) > limit) throw new Error("TOO_LARGE");
	const reader = request.body?.getReader();
	if (!reader) throw new Error("JSON_REQUIRED");
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) { await reader.cancel(); throw new Error("TOO_LARGE"); }
			chunks.push(value);
		}
	} finally { reader.releaseLock(); }
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return JSON.parse(new TextDecoder().decode(bytes));
}
type StoredPost = Omit<OnlinePost, "tags"> & { tags: string };
function decodePost(post: StoredPost): OnlinePost {
	return { ...post, tags: JSON.parse(post.tags) as string[] };
}
async function rendered(post: StoredPost): Promise<OnlinePost> {
	return { ...decodePost(post), html: sanitizeHtml(await marked.parse(post.body), {
		allowedTags: [...sanitizeHtml.defaults.allowedTags, "img", "h1", "h2", "del"],
		allowedAttributes: { ...sanitizeHtml.defaults.allowedAttributes, img: ["src", "alt", "title"], code: ["class"] },
		allowedSchemes: ["https", "http", "mailto"],
	}) };
}
async function login(request: Request, env: BlogEnv): Promise<Response> {
	if (!env.BLOG_ADMIN_CREDENTIAL) return json({ error: "管理员登录尚未配置" }, 503);
	const payload = await readJson(request, 4096) as { password?: unknown };
	if (typeof payload?.password !== "string" || payload.password.length > 256) return json({ error: "密码格式错误" }, 400);
	const now = Date.now();
	const ip = request.headers.get("CF-Connecting-IP") || "local";
	const bucket = await digest(`${ip}:${Math.floor(now / 900000)}`);
	const attempt = await env.BLOG_DB.prepare("INSERT INTO login_attempts (bucket, attempts, expires_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET attempts = attempts + 1 RETURNING attempts")
		.bind(bucket, now + 900000).first<{ attempts: number }>();
	if (!attempt || attempt.attempts > 10) return json({ error: "尝试次数过多，请 15 分钟后再试" }, 429, { "Retry-After": "900" });
	const credential = JSON.parse(env.BLOG_ADMIN_CREDENTIAL) as { salt: string; hash: string };
	const key = await crypto.subtle.importKey("raw", encoder.encode(payload.password), "PBKDF2", false, ["deriveBits"]);
	const actual = hex(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: encoder.encode(credential.salt), iterations: 100000, hash: "SHA-256" }, key, 256));
	let difference = actual.length ^ credential.hash.length;
	for (let i = 0; i < actual.length; i++) difference |= actual.charCodeAt(i) ^ (credential.hash.charCodeAt(i) || 0);
	if (difference !== 0) return json({ error: "密码不正确" }, 401);
	const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
	await env.BLOG_DB.batch([
		env.BLOG_DB.prepare("DELETE FROM admin_sessions WHERE expires_at < ?").bind(now),
		env.BLOG_DB.prepare("DELETE FROM login_attempts WHERE expires_at < ?").bind(now),
		env.BLOG_DB.prepare("INSERT INTO admin_sessions (token_hash, credential_tag, expires_at) VALUES (?, ?, ?)").bind(await digest(token), await digest(env.BLOG_ADMIN_CREDENTIAL), now + sessionDuration * 1000),
	]);
	return json({ admin: true }, 200, { "Set-Cookie": sessionCookie(token) });
}

export async function handleBlog(request: Request, env: BlogEnv): Promise<Response> {
	const url = new URL(request.url);
	const path = url.pathname.replace(/\/$/, "");
	if (!url.pathname.startsWith("/api/blog/")) return env.ASSETS.fetch(request);
	try {
		if (!env.BLOG_DB) return json({ error: "文章服务尚未就绪" }, 503);
		if (!["GET", "HEAD"].includes(request.method) && request.headers.get("Origin") !== url.origin) {
			return json({ error: "请求来源无效" }, 403);
		}
		if (path === "/api/blog/session" && request.method === "GET") return json({ admin: await isAdmin(request, env) });
		if (path === "/api/blog/site-settings" && request.method === "GET") {
			const row = await env.BLOG_DB.prepare("SELECT settings FROM site_customization WHERE id = 1").first<{ settings: string }>();
			return json(row ? JSON.parse(row.settings) : {});
		}
		if (path === "/api/blog/site-settings" && request.method === "PUT") {
			if (!(await isAdmin(request, env))) return json({ error: "请先登录站长账号" }, 401);
			const value = await readJson(request, 20000) as Record<string, unknown>;
			if (!value || typeof value !== "object" || Array.isArray(value)) return json({ error: "设置格式错误" }, 400);
			const settings = {
				title: typeof value.title === "string" ? value.title.slice(0, 100) : "",
				subtitle: typeof value.subtitle === "string" ? value.subtitle.slice(0, 200) : "",
				mainBackground: typeof value.mainBackground === "string" && /^\/api\/blog\/site-media\/[a-f0-9-]{36}$/.test(value.mainBackground) ? value.mainBackground : "",
				mainType: value.mainType === "video/mp4" || value.mainType === "video/webm" ? value.mainType : "image/webp",
				scrollBackgrounds: Array.isArray(value.scrollBackgrounds) ? value.scrollBackgrounds.filter((item): item is string => typeof item === "string" && /^\/api\/blog\/site-media\/[a-f0-9-]{36}$/.test(item)).slice(0, 30) : [],
				interval: Math.min(30, Math.max(2, Number(value.interval) || 6)),
				rgb: Array.isArray(value.rgb) ? value.rgb.slice(0, 3).map(item => Math.min(255, Math.max(0, Number(item) || 0))) : [255, 110, 170],
				music: Array.isArray(value.music) ? value.music.filter((item): item is { name: string; url: string } => !!item && typeof item.name === "string" && typeof item.url === "string" && /^\/api\/blog\/site-media\/[a-f0-9-]{36}$/.test(item.url)).slice(0, 30).map(item => ({ name: item.name.slice(0, 100), url: item.url })) : [],
			};
			await env.BLOG_DB.prepare("INSERT INTO site_customization (id, settings, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at").bind(JSON.stringify(settings), new Date().toISOString()).run();
			return json(settings);
		}
		if (path === "/api/blog/site-media" && request.method === "POST") {
			if (!(await isAdmin(request, env))) return json({ error: "请先登录站长账号" }, 401);
			if (!env.SITE_MEDIA) return json({ error: "请先启用 Cloudflare R2 存储" }, 503);
			const kind = url.searchParams.get("kind");
			const type = request.headers.get("Content-Type") || "";
			const max = kind === "music" ? 25_000_000 : kind === "video" ? 50_000_000 : 8_000_000;
			if (!(kind === "music" && /^audio\/(mpeg|mp4|ogg|wav)$/.test(type) || kind === "video" && /^video\/(mp4|webm)$/.test(type) || kind === "image" && /^image\/(webp|jpeg|png)$/.test(type))) return json({ error: "文件格式不支持" }, 400);
			if (!request.body || Number(request.headers.get("Content-Length")) > max) return json({ error: "文件过大" }, 413);
			const bytes = await request.arrayBuffer();
			if (bytes.byteLength > max) return json({ error: "文件过大" }, 413);
			const id = crypto.randomUUID();
			await reserveMediaUsage(env, true, bytes.byteLength);
			await env.SITE_MEDIA.put(id, bytes, { httpMetadata: { contentType: type } });
			return json({ url: `/api/blog/site-media/${id}` });
		}
		if (path.startsWith("/api/blog/site-media/") && request.method === "GET") {
			const id = path.slice("/api/blog/site-media/".length);
			if (!uuidPattern.test(id) || !env.SITE_MEDIA) return json({ error: "媒体不存在" }, 404);
			const admin = await isAdmin(request, env);
			if (!admin) {
				const ip = request.headers.get("CF-Connecting-IP") || "unknown";
				const { success } = await env.MEDIA_RATE_LIMITER.limit({ key: ip });
				if (!success) return json({ error: "媒体请求过于频繁，请稍后重试" }, 429, { "Retry-After": "60" });
			}
			if (!(await reserveMediaUsage(env, admin))) return json({ error: "本站 R2 免费额度已达到 80%，媒体暂时仅对站长开放" }, 403);
			const object = await env.SITE_MEDIA.get(id, { range: request.headers });
			if (!object) return json({ error: "媒体不存在" }, 404);
			const headers = new Headers({ "Content-Type": object.httpMetadata?.contentType || "application/octet-stream", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes" });
			if (object.range && request.headers.has("Range")) headers.set("Content-Range", `bytes ${object.range.offset}-${object.range.offset + object.range.length - 1}/${object.size}`);
			return new Response(object.body, { status: headers.has("Content-Range") ? 206 : 200, headers });
		}
		if (path === "/api/blog/avatar" && request.method === "GET") {
			const profile = await env.BLOG_DB.prepare("SELECT avatar FROM profile_settings WHERE id = 1").first<{ avatar: string }>();
			return json({ avatar: profile?.avatar || null });
		}
		if (path === "/api/blog/announcement" && request.method === "GET") {
			const settings = await env.BLOG_DB.prepare("SELECT content, updated_at AS updatedAt FROM announcement_settings WHERE id = 1").first<{ content: string; updatedAt: string }>();
			return json({ content: settings?.content ?? "欢迎来到我的博客！", updatedAt: settings?.updatedAt ?? null });
		}
		if (path === "/api/blog/announcement" && request.method === "PUT") {
			if (!(await isAdmin(request, env))) return json({ error: "请先登录站长账号" }, 401);
			const payload = await readJson(request, 8000) as { content?: unknown };
			if (typeof payload?.content !== "string" || payload.content.length > 2000) return json({ error: "公告最多 2000 字" }, 400);
			const content = payload.content.trim();
			const updatedAt = new Date().toISOString();
			await env.BLOG_DB.prepare("INSERT INTO announcement_settings (id, content, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at")
				.bind(content, updatedAt).run();
			return json({ content, updatedAt });
		}
		if (path === "/api/blog/avatar" && request.method === "PUT") {
			if (!(await isAdmin(request, env))) return json({ error: "请先登录站长账号" }, 401);
			const payload = await readJson(request, 400000) as { avatar?: unknown };
			const avatar = payload?.avatar;
			if (!webpBytes(avatar, 280000)) return json({ error: "请选择有效的 WebP 头像图片" }, 400);
			await env.BLOG_DB.prepare("INSERT INTO profile_settings (id, avatar, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET avatar = excluded.avatar, updated_at = excluded.updated_at")
				.bind(avatar, new Date().toISOString()).run();
			return json({ avatar });
		}
		if (path === "/api/blog/login" && request.method === "POST") return await login(request, env);
		if (path === "/api/blog/logout" && request.method === "POST") {
			const token = tokenFrom(request);
			if (token) await env.BLOG_DB.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").bind(await digest(token)).run();
			return json({ admin: false }, 200, { "Set-Cookie": sessionCookie("", 0) });
		}
		if (path === "/api/blog/media" && request.method === "POST") {
			if (!(await isAdmin(request, env))) return json({ error: "请先登录站长账号" }, 401);
			const payload = await readJson(request, 500000) as { image?: unknown };
			const bytes = webpBytes(payload?.image, 350000);
			if (!bytes) return json({ error: "图片必须是压缩后的 WebP，且不超过 350 KB" }, 400);
			const id = crypto.randomUUID();
			await env.BLOG_DB.prepare("INSERT INTO online_media (id, data, created_at) VALUES (?, ?, ?)")
				.bind(id, payload.image, new Date().toISOString()).run();
			return json({ id, url: `/api/blog/media/${id}` });
		}
		if (path.startsWith("/api/blog/media/") && request.method === "GET") {
			const id = path.slice("/api/blog/media/".length);
			if (!uuidPattern.test(id)) return json({ error: "图片不存在" }, 404);
			const media = await env.BLOG_DB.prepare("SELECT data FROM online_media WHERE id = ?").bind(id).first<{ data: string }>();
			const bytes = webpBytes(media?.data, 350000);
			return bytes ? new Response(bytes.buffer as ArrayBuffer, { headers: { "Content-Type": "image/webp", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } }) : json({ error: "图片不存在" }, 404);
		}
		if (path === "/api/blog/entries" && request.method === "GET") {
			const kind = url.searchParams.get("kind") || "";
			if (!contentKinds.has(kind)) return json({ error: "内容类型无效" }, 400);
			const entries = await env.BLOG_DB.prepare("SELECT id, kind, title, body, image_ids AS imageIds, created_at AS createdAt, updated_at AS updatedAt, revision FROM online_entries WHERE kind = ? ORDER BY updated_at DESC, id DESC")
				.bind(kind).all<{ id: string; kind: string; title: string; body: string; imageIds: string; createdAt: string; updatedAt: string; revision: number }>();
			return json({ entries: entries.results.map((entry) => ({ ...entry, imageIds: JSON.parse(entry.imageIds) })) });
		}
		if (path === "/api/blog/entries" && request.method === "PUT") {
			if (!(await isAdmin(request, env))) return json({ error: "请先登录站长账号" }, 401);
			const entry = await readJson(request, 30000) as { id?: unknown; kind?: unknown; title?: unknown; body?: unknown; imageIds?: unknown; revision?: unknown };
			if (!entry || typeof entry.id !== "string" || !uuidPattern.test(entry.id) || typeof entry.kind !== "string" || !contentKinds.has(entry.kind)
				|| typeof entry.title !== "string" || !entry.title.trim() || entry.title.length > 160 || typeof entry.body !== "string" || entry.body.length > 10000
				|| !Array.isArray(entry.imageIds) || entry.imageIds.length > (entry.kind === "gallery" ? 20 : 5)
				|| entry.imageIds.some((id: unknown) => typeof id !== "string" || !uuidPattern.test(id)) || !Number.isSafeInteger(entry.revision) || (entry.revision as number) < 0) return json({ error: "请填写标题，正文最多 1 万字，图片数量超出限制" }, 400);
			const images = [...new Set(entry.imageIds as string[])];
			const existing = await env.BLOG_DB.prepare("SELECT id, kind, revision FROM online_entries WHERE id = ?").bind(entry.id).first<{ id: string; kind: string; revision: number }>();
			if (existing && existing.kind !== entry.kind) return json({ error: "内容类型不可更改" }, 400);
			if (existing && existing.revision !== entry.revision || !existing && entry.revision !== 0) return json({ error: "内容已在其他窗口更新，请刷新后重试" }, 409);
			for (const imageId of images) {
				if (!(await env.BLOG_DB.prepare("SELECT id FROM online_media WHERE id = ?").bind(imageId).first())) return json({ error: "有图片尚未上传成功" }, 400);
			}
			const now = new Date().toISOString();
			if (existing) {
				const updated = await env.BLOG_DB.prepare("UPDATE online_entries SET title = ?, body = ?, image_ids = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?")
					.bind(entry.title.trim(), entry.body, JSON.stringify(images), now, entry.id, entry.revision).run();
				if (!updated.meta.changes) return json({ error: "内容已在其他窗口更新，请刷新后重试" }, 409);
			}
			else await env.BLOG_DB.prepare("INSERT INTO online_entries (id, kind, title, body, image_ids, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 1)")
				.bind(entry.id, entry.kind, entry.title.trim(), entry.body, JSON.stringify(images), now, now).run();
			return json({ saved: true });
		}
		if (path === "/api/blog/overview" && request.method === "GET") {
			const summary = await env.BLOG_DB.prepare("SELECT COUNT(*) AS postCount, COALESCE(SUM(length(body)), 0) AS characterCount, MAX(updated_at) AS lastUpdated FROM online_posts")
				.first<{ postCount: number; characterCount: number; lastUpdated: string | null }>();
			const categories = await env.BLOG_DB.prepare("SELECT COUNT(DISTINCT category) AS count FROM online_posts WHERE category != ''").first<{ count: number }>();
			const tags = await env.BLOG_DB.prepare("SELECT COUNT(DISTINCT value) AS count FROM online_posts, json_each(online_posts.tags)").first<{ count: number }>();
			return json({ postCount: summary?.postCount || 0, characterCount: summary?.characterCount || 0, lastUpdated: summary?.lastUpdated || null, categoryCount: categories?.count || 0, tagCount: tags?.count || 0 });
		}
		if (path === "/api/blog/calendar" && request.method === "GET") {
			const result = await env.BLOG_DB.prepare("SELECT id, title, created_at AS published FROM online_posts ORDER BY created_at DESC, id DESC").all<{ id: string; title: string; published: string }>();
			return json({ posts: result.results });
		}
		if (path === "/api/blog/search" && request.method === "GET") {
			const query = (url.searchParams.get("q") || "").trim();
			if (!query) return json({ results: [] });
			if (query.length > 100) return json({ error: "搜索词不能超过 100 字" }, 400);
			const result = await env.BLOG_DB.prepare(`SELECT id, title, body, category, tags, series FROM online_posts
				WHERE instr(lower(title), lower(?)) > 0 OR instr(lower(body), lower(?)) > 0
				OR instr(lower(category), lower(?)) > 0 OR instr(lower(tags), lower(?)) > 0
				OR instr(lower(series), lower(?)) > 0 ORDER BY updated_at DESC, id DESC`)
				.bind(query, query, query, query, query).all<{ id: string; title: string; body: string; category: string; tags: string; series: string }>();
			const needle = query.toLocaleLowerCase();
			const articleResults = result.results.map((post) => {
				const fields = [post.title, post.body, post.category, ...JSON.parse(post.tags) as string[], post.series];
				const matched = fields.find((value) => value.toLocaleLowerCase().includes(needle)) || post.title;
				const index = matched.toLocaleLowerCase().indexOf(needle);
				const excerpt = matched.slice(Math.max(0, index - 45), index + query.length + 75).replace(/\s+/g, " ");
				return { url: `/articles/?article=${encodeURIComponent(post.id)}`, title: post.title, excerpt };
			});
			const entries = await env.BLOG_DB.prepare("SELECT id, kind, title, body FROM online_entries WHERE instr(lower(title), lower(?)) > 0 OR instr(lower(body), lower(?)) > 0 ORDER BY updated_at DESC")
				.bind(query, query).all<{ id: string; kind: string; title: string; body: string }>();
			const entryResults = entries.results.map((entry) => {
				const matched = entry.title.toLocaleLowerCase().includes(needle) ? entry.title : entry.body;
				const index = matched.toLocaleLowerCase().indexOf(needle);
				return { url: `/${entry.kind === "project" ? "projects" : entry.kind === "gallery" ? "gallery" : "dynamic"}/#online-${entry.id}`, title: entry.title, excerpt: matched.slice(Math.max(0, index - 45), index + query.length + 75).replace(/\s+/g, " ") };
			});
			return json({ results: [...articleResults, ...entryResults] });
		}
		if (path === "/api/blog/catalog" && request.method === "GET") {
			const mode = url.searchParams.get("mode");
			const query = mode === "categories" ? "SELECT category AS name, COUNT(*) AS count FROM online_posts GROUP BY category ORDER BY count DESC, name"
				: mode === "tags" ? "SELECT value AS name, COUNT(*) AS count FROM online_posts, json_each(online_posts.tags) GROUP BY value ORDER BY count DESC, name"
				: mode === "series" ? "SELECT series AS name, COUNT(*) AS count FROM online_posts WHERE series != '' GROUP BY series ORDER BY name" : null;
			if (!query) return json({ error: "目录类型无效" }, 400);
			return json({ groups: (await env.BLOG_DB.prepare(query).all<{ name: string; count: number }>()).results });
		}
		if (path === "/api/blog/posts" && request.method === "GET") {
			const offset = Math.max(0, Math.min(100000, Number(url.searchParams.get("offset")) || 0));
			const conditions: string[] = [];
			const values: unknown[] = [];
			for (const field of ["category", "series"] as const) {
				if (url.searchParams.has(field)) { conditions.push(`${field} = ?`); values.push(url.searchParams.get(field)); }
			}
			if (url.searchParams.has("tag")) { conditions.push("EXISTS (SELECT 1 FROM json_each(online_posts.tags) WHERE value = ?)"); values.push(url.searchParams.get("tag")); }
			const order = url.searchParams.has("series") ? "series_order ASC, created_at ASC, id ASC"
				: url.searchParams.get("sort") === "archive" ? "created_at DESC, id DESC" : "updated_at DESC, id DESC";
			const result = await env.BLOG_DB.prepare(`SELECT ${fields.replace("title, body,", "title, substr(body, 1, 240) AS body,")} FROM online_posts ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY ${order} LIMIT 21 OFFSET ?`)
				.bind(...values, Math.floor(offset)).all<StoredPost>();
			return json({ posts: result.results.slice(0, 20).map(decodePost), more: result.results.length > 20 });
		}
		const id = path.slice("/api/blog/posts/".length);
		if (path.startsWith("/api/blog/posts/") && uuidPattern.test(id) && request.method === "GET") {
			const post = await env.BLOG_DB.prepare(`SELECT ${fields} FROM online_posts WHERE id = ?`).bind(id).first<StoredPost>();
			return post ? json(await rendered(post)) : json({ error: "文章不存在" }, 404);
		}
		if (path === "/api/blog/posts" && request.method === "PUT") {
			if (!(await isAdmin(request, env))) return json({ error: "请先登录管理员账号" }, 401);
			const payload = await readJson(request, 850000) as SaveOnlinePost;
			if (!payload || typeof payload.id !== "string" || !uuidPattern.test(payload.id) || typeof payload.title !== "string" || !payload.title.trim() || payload.title.length > 160 || typeof payload.body !== "string" || payload.body.length > 200000 || !Number.isSafeInteger(payload.revision) || payload.revision < 0) {
				return json({ error: "请填写标题（最多 160 字），正文最多 20 万字" }, 400);
			}
			const previous = await env.BLOG_DB.prepare(`SELECT ${fields} FROM online_posts WHERE id = ?`).bind(payload.id).first<StoredPost>();
			const category = payload.category ?? previous?.category ?? "";
			const series = payload.series ?? previous?.series ?? "";
			const seriesOrder = payload.seriesOrder ?? previous?.seriesOrder ?? 0;
			const inputTags = payload.tags ?? (previous ? JSON.parse(previous.tags) : []);
			if (typeof category !== "string" || category.length > 60 || typeof series !== "string" || series.length > 60 || !Number.isSafeInteger(seriesOrder) || seriesOrder < 0 || seriesOrder > 100000 || !Array.isArray(inputTags) || inputTags.length > 20 || inputTags.some((tag: unknown) => typeof tag !== "string" || tag.length > 40)) return json({ error: "分类和系列最多 60 字；标签最多 20 个，每个最多 40 字；系列顺序须为 0 到 100000 的整数" }, 400);
			const tags = JSON.stringify([...new Set(inputTags.map((tag: string) => tag.trim()).filter(Boolean))]);
			// An unchanged editor must not alter the last edited timestamp.
			if (previous && previous.revision >= payload.revision && previous.title === payload.title.trim() && previous.body === payload.body && previous.category === category.trim() && previous.series === series.trim() && previous.seriesOrder === seriesOrder && previous.tags === tags) return json(await rendered(previous));
			const now = new Date().toISOString();
			const result = payload.revision === 0
				? await env.BLOG_DB.prepare("INSERT OR IGNORE INTO online_posts (id, title, body, created_at, updated_at, revision, category, tags, series, series_order) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)").bind(payload.id, payload.title.trim(), payload.body, now, now, category.trim(), tags, series.trim(), seriesOrder).run()
				: await env.BLOG_DB.prepare("UPDATE online_posts SET title = ?, body = ?, updated_at = ?, revision = revision + 1, category = ?, tags = ?, series = ?, series_order = ? WHERE id = ? AND revision = ?").bind(payload.title.trim(), payload.body, now, category.trim(), tags, series.trim(), seriesOrder, payload.id, payload.revision).run();
			if (!result.meta.changes) return json({ error: "文章已在其他窗口更新。你的内容已保留，请下载备份后重新打开最新文章。" }, 409);
			const post = await env.BLOG_DB.prepare(`SELECT ${fields} FROM online_posts WHERE id = ?`).bind(payload.id).first<StoredPost>();
			return json(await rendered(post!));
		}
		return json({ error: "接口不存在或请求方式不支持" }, 404);
	} catch (error) {
		if (error instanceof SyntaxError || (error instanceof Error && error.message === "JSON_REQUIRED")) return json({ error: "请求内容格式错误" }, 400);
		if (error instanceof Error && error.message === "TOO_LARGE") return json({ error: "上传内容过大" }, 413);
		console.error("Blog request failed", error instanceof Error ? error.name : "unknown");
		return json({ error: "暂时无法保存，请稍后重试。编辑内容已保留。" }, 503);
	}
}

const worker: { fetch: typeof handleBlog } = { fetch: handleBlog };
export default worker;
