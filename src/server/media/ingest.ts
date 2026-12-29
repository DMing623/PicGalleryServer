// SPDX-License-Identifier: MIT
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db, isUniqueViolation, nullSafeEq } from "@/db";
import { albums, media } from "@/db/schema";
import { invalidateAlbums, invalidateMediaCaches, loadTree, assertMountAllowed, managedRelDir, visibleIds, type AlbumRow } from "../albums";
import { can, type AuthUser } from "../auth";
import { dirs } from "../config";
import { E } from "../http";
import { enqueue } from "../queue";
import { driverFor, isStorageCode, moveFile, type StorageCode } from "../storage";
import { parseDavRoot } from "../storage/webdav";
import { hintLocalCopy } from "./derive";
import { noteUploadActivity } from "./corrupt";
import { detectKind, randomId, safeName } from "./types";
import type { UploadedTmp } from "./upload";

/**
 * 入库流程: 临时文件 → 去重 → 放入目标存储 → 写 pending 记录 → 入队生成派生图/元数据。
 * 目标由 resolveTarget 决定:
 *   album=<相册代码>  : 受管相册 → 相册自身的存储(local/webdav); 挂载相册 → 写入该目录
 *   dir=<绝对路径>    : 必须位于某个挂载相册的根目录内,不存在的子目录会自动创建并生成嵌套子相册
 *   均未指定           : 未归类收件箱(albums/_inbox),固定为 local
 */

export interface IngestTarget {
  album: AlbumRow | null;
  storage: StorageCode;
  /** local/webdav: 键前缀; ext: 绝对目录 */
  dirKey: string;
}

/**
 * actor:发起请求的用户(null=游客)。非 "internal" 时会做对象级校验:目标相册必须对该用户可见(不可见 = 404,不泄露存在性),
 * dir= 自动创建挂载子目录/子相册需要 album.mount。"internal" 仅用于后台任务在创建时已校验过的目标复查。
 */
export async function resolveTarget(
  p: { album?: string | null; dir?: string | null; storage?: string | null },
  actor: AuthUser | null | "internal",
): Promise<IngestTarget> {
  const wantStorage = p.storage ? p.storage : null;
  if (wantStorage && !isStorageCode(wantStorage)) throw E.badRequest("storage 只能是 local | webdav | ext");
  const t = await loadTree();

  if (p.dir) {
    if (!path.isAbsolute(p.dir)) throw E.badRequest("dir 必须是服务器上的绝对路径");
    const abs = await assertMountAllowed(path.resolve(p.dir));
    const roots = t.rows
      .filter((a) => a.kind === "mounted" && a.rootPath && (abs === a.rootPath || abs.startsWith(a.rootPath + path.sep)))
      .sort((a, b) => b.rootPath!.length - a.rootPath!.length);
    let cur = roots[0];
    if (!cur) throw E.badRequest("dir 不在任何已挂载的相册目录内,请先挂载", "dir_not_mounted");
    if (actor !== "internal") {
      const { allowed } = await visibleIds(actor);
      if (allowed && !allowed.has(cur.id)) throw E.notFound("dir 不在任何已挂载的相册目录内,请先挂载");
    }
    // 只读挂载相册(含其子目录)不允许通过 dir= 写入:与 album= 参数的校验保持一致
    if (cur.readonly) throw E.forbidden("该挂载目录是只读的,不能写入文件(可在相册设置里关闭只读)");
    const rel = path.relative(cur.rootPath!, abs);
    if (rel) {
      let walk = cur.rootPath!;
      for (const seg of rel.split(path.sep)) {
        walk = path.join(walk, seg);
        const tree = await loadTree();
        let child = (tree.children.get(cur.id) ?? []).find((c) => c.rootPath === walk);
        // 新建服务器目录 / 挂载子相册等同于挂载操作:非内部调用必须具备 album.mount
        if (!child && actor !== "internal" && !can(actor, "album.mount")) throw E.forbidden("在挂载目录下创建新子目录需要「挂载服务器目录」权限");
        await fs.mkdir(walk, { recursive: true });
        if (!child) {
          const [created] = await db
            .insert(albums)
            .values({ id: randomId(14), code: `dir_${randomId(8)}`, name: seg, parentId: cur.id, kind: "mounted", storage: "ext", rootPath: walk, visibility: cur.visibility, readonly: cur.readonly })
            .returning();
          child = created;
          invalidateAlbums();
        }
        cur = child;
        if (cur.readonly) throw E.forbidden("该挂载子目录是只读的,不能写入文件(可在相册设置里关闭只读)");
      }
    }
    if (wantStorage && wantStorage !== "ext") throw E.badRequest("dir 目标的 storage 固定为 ext");
    return { album: cur, storage: "ext", dirKey: cur.rootPath! };
  }

  if (p.album) {
    const a = t.byCode.get(p.album);
    if (!a) throw E.notFound(`相册不存在: ${p.album}`);
    if (actor !== "internal") {
      // 与 GET /media?album= 同口径:看不见的相册一律按「不存在」处理,响应里也不回显相册名
      const { allowed } = await visibleIds(actor);
      if (allowed && !allowed.has(a.id)) throw E.notFound(`相册不存在: ${p.album}`);
    }
    if (a.kind === "mounted") {
      if (wantStorage && wantStorage !== "ext") throw E.badRequest("挂载相册的 storage 固定为 ext");
      if (a.readonly) throw E.forbidden("该挂载相册是只读的,不能写入文件(可在相册设置里关闭只读)");
      return { album: a, storage: "ext", dirKey: a.rootPath! };
    }
    const st = a.storage as StorageCode;
    if (wantStorage && wantStorage !== st) throw E.badRequest(`该相册的存储代码是 ${st},与 storage=${wantStorage} 不一致`);
    if (st === "webdav") {
      const root = parseDavRoot(a.rootPath);
      if (!root) throw E.badRequest("WebDAV 相册缺少远端目录信息,请重新挂载");
      if (a.readonly) throw E.forbidden("该 WebDAV 相册是只读的,不能写入文件(可在相册设置里关闭只读)");
      return { album: a, storage: st, dirKey: root.rel ? `${root.mountId}/${root.rel}` : root.mountId };
    }
    return { album: a, storage: st, dirKey: st === "local" ? managedRelDir(t.byId, a) : `albums/${a.code}` };
  }

  const st = (wantStorage ?? "local") as StorageCode;
  if (st !== "local") throw E.badRequest("未指定相册时 storage 只能是 local(上传到 WebDAV 请指定 WebDAV 相册)");
  return { album: null, storage: st, dirKey: "albums/_inbox" };
}

/**
 * 按 (hash, 相册) 串行化入库,消除"先查后插"的竞态。
 * 并发上传同一文件时,多个请求会同时查到"不存在"然后各插一条,导致重复记录。
 * 数据库层没有 (hash, album_id) 唯一约束(album_id 可为 NULL,历史数据也可能已有重复),
 * 因此在进程内用键控互斥把同一 hash 的入库串起来;跨进程场景仍建议依赖单实例部署。
 */
const ingestLocks = new Map<string, Promise<unknown>>();

async function withHashLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = ingestLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const next = prev.then(() => gate).catch(() => gate);
  ingestLocks.set(key, next);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    // 队尾清理:避免 Map 随上传量无限增长
    if (ingestLocks.get(key) === next) ingestLocks.delete(key);
  }
}

/**
 * 生成目标键。默认:同名已存在则自动改名(`名-4位随机.扩展名`);
 * strict(用户勾选「保留原文件名」):绝不改名,同名已存在就直接报冲突(不覆盖、不改名)。
 */
async function uniqueKey(storage: StorageCode, dirKey: string, name: string, strict = false): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const driver = await driverFor(storage);
  for (let i = 0; i < 20; i++) {
    const n = i === 0 ? name : `${stem}-${randomBytes(2).toString("hex")}${ext}`;
    const key = storage === "ext" ? path.join(dirKey, n) : `${dirKey}/${n}`;
    const [dup] = await db.select({ id: media.id }).from(media).where(and(eq(media.storage, storage), eq(media.storageKey, key))).limit(1);
    const taken = !!dup || !!(await driver.stat(key));
    if (!taken) return key;
    if (strict) throw E.conflict(`同名文件已存在:${name}(已勾选「保留原文件名」,不会自动重命名;取消勾选可自动改名保留两份)`);
  }
  throw E.conflict("无法生成唯一文件名");
}

export interface IngestResult {
  filename: string;
  status: "created" | "duplicate" | "error";
  id?: string;
  album?: string | null;
  storage?: string;
  link?: string;
  error?: string;
}

export async function ingestOne(
  file: UploadedTmp,
  target: IngestTarget,
  opts: { user: AuthUser; note?: string; duplicate: "skip" | "keep"; keepName?: boolean },
): Promise<IngestResult> {
  // 同一 (hash, 相册) 的入库串行执行:否则并发上传同一文件会各自"查不到"而重复入库
  const lockKey = `${file.hash}:${target.album?.id ?? "-"}`;
  return withHashLock(lockKey, () => ingestOneInner(file, target, opts));
}

async function ingestOneInner(
  file: UploadedTmp,
  target: IngestTarget,
  opts: { user: AuthUser; note?: string; duplicate: "skip" | "keep"; keepName?: boolean },
): Promise<IngestResult> {
  // 任何一次上传都重置「疑似损坏文件」的自动清理倒计时
  noteUploadActivity();
  const result: IngestResult = { filename: file.name, status: "error" };
  let consumed = false;
  let keepTmp = false;
  try {
    if (file.truncated) throw new Error("文件超过 MAX_UPLOAD_MB 限制");
    const kind = detectKind(file.name);
    if (!kind) throw new Error("不支持的文件类型");
    if (file.size === 0) throw new Error("空文件");

    if (opts.duplicate === "skip") {
      const [dup] = await db
        .select({ id: media.id })
        .from(media)
        .where(and(eq(media.hash, file.hash), nullSafeEq(media.albumId, target.album?.id ?? null)))
        .limit(1);
      if (dup) return { ...result, status: "duplicate", id: dup.id, link: `/f/${dup.id}`, album: target.album?.code ?? null };
    }

    const name = safeName(file.name);
    const driver = await driverFor(target.storage);
    const note = (opts.note ?? "").slice(0, 5000);

    /**
     * 先写数据库占位、再落盘。
     * 数据库上的唯一索引 pgs_media_storage_uq(storage, storage_key) 会原子地"占住"文件名:
     * 并发上传同名文件时,后到者拿到 23505 冲突,换名重试即可,
     * 既不会互相覆盖已写入的原文件,也不会出现"一个成功一个失败"。
     * (旧实现是先落盘再插库,并发同名时两个请求会算出同一个 key,
     *  后者覆盖前者的文件,再在插库时撞唯一索引而失败。)
     */
    for (let attempt = 0; attempt < 10; attempt++) {
      const key = await uniqueKey(target.storage, target.dirKey, name, !!opts.keepName);
      const id = randomId(12);
      try {
        // search_text 只放文件名:备注不进 search_text(备注可随时编辑,搜索时单独匹配 note 列);完成派生后由 buildSearchText 追加元数据
        await db.insert(media).values({
          id, albumId: target.album?.id ?? null, kind: kind.kind, filename: path.basename(key), mime: kind.mime, size: file.size,
          hash: file.hash, sortAt: new Date(), storage: target.storage, storageKey: key, status: "pending", note,
          searchText: path.basename(key).toLowerCase(), uploadedBy: opts.user.id,
        });
      } catch (e) {
        // 唯一索引冲突:换一个新名字重试(此时临时文件尚未落盘,仍在)
        if (isUniqueViolation(e) && attempt < 9) continue;
        throw e;
      }
      // 占位成功 → 写入实际文件;失败则回滚占位记录
      try {
        await driver.put(key, file.tmp, kind.mime);
      } catch (e) {
        await db.delete(media).where(eq(media.id, id)).catch(() => undefined);
        throw e;
      }
      consumed = target.storage !== "webdav";
      if (target.storage === "webdav") {
        hintLocalCopy(id, file.tmp);
        keepTmp = true; // 派生任务完成后会清理该临时副本
      }
      invalidateMediaCaches();
      enqueue(id, true);
      return { filename: file.name, status: "created", id, link: `/f/${id}`, album: target.album?.code ?? null, storage: target.storage };
    }
    throw E.conflict("无法生成唯一文件名");
  } catch (e) {
    const msg = isUniqueViolation(e) ? "文件名冲突,请重试" : String((e as Error).message ?? e);
    return { ...result, error: msg };
  } finally {
    if (!consumed && !keepTmp) await fs.unlink(file.tmp).catch(() => undefined);
  }
}

/** 服务器本地路径导入(复制到目标): paths 可含文件或目录。不跟随符号链接(issue §1.10) */
export async function collectFiles(paths: string[], recursive: boolean): Promise<string[]> {
  const out: string[] = [];
  const walk = async (p: string, depth: number) => {
    const st = await fs.lstat(p).catch(() => null);
    if (!st || st.isSymbolicLink()) return;
    if (st.isFile()) {
      if (detectKind(p)) out.push(p);
    } else if (st.isDirectory() && depth < 12 && (depth === 0 || recursive)) {
      // recursive=false 只处理所给目录本层的文件,不下探子目录
      for (const e of await fs.readdir(p)) {
        if (e.startsWith(".")) continue;
        await walk(path.join(p, e), depth + 1);
      }
    }
  };
  for (const p of paths) {
    const abs = await assertMountAllowed(path.resolve(p));
    await walk(abs, 0);
  }
  return out;
}

export async function copyToTmp(src: string): Promise<UploadedTmp> {
  await fs.mkdir(dirs.tmp, { recursive: true });
  const tmp = path.join(dirs.tmp, `imp-${randomBytes(8).toString("hex")}`);
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const rs = createReadStream(src);
    rs.on("data", (c) => hash.update(c));
    rs.on("error", reject);
    rs.on("end", resolve);
  });
  await fs.copyFile(src, tmp);
  const st = await fs.stat(tmp);
  return { name: path.basename(src), mime: detectKind(src)?.mime ?? "application/octet-stream", tmp, size: st.size, hash: hash.digest("hex"), truncated: false };
}

export { moveFile };
