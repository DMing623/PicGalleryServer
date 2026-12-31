// SPDX-License-Identifier: MIT
import {
  albumDetail, albumStatus, browseDirs, createManaged, detectMountRoots, deleteAlbum, listAlbums, mountDir, scanAlbum, scanStates, loadTree,
  resolveAlbum, setAlbumOrder, unsortedCount, isDavAlbum, isMountBoundary, davParentOf, updateAlbum, visibleIds, mountWebdav,
} from "../albums";
import { migrateDerivedToRemote } from "../storage/derived-remote";
import { derivedPath } from "../media/derive";
import { browseDav, listMounts, setMountOpts } from "../storage/webdav";
import { can } from "../auth";
import { E, boolParam, readJson } from "../http";
import { route } from "../router";

/** 相册分类接口 */

route("GET", "/albums", "public", async (ctx) => {
  const parent = ctx.q.get("parent");
  const list = await listAlbums(ctx.user, parent === null ? undefined : parent === "" || parent === "root" ? null : parent);
  if (ctx.q.get("tree") === "1") {
    // 平铺 → 嵌套树
    const flat = ctx.q.has("parent") ? list : await listAlbums(ctx.user);
    const byCode = new Map(flat.map((a) => [a.code, { ...a, children: [] as unknown[] }]));
    const roots: unknown[] = [];
    for (const a of byCode.values()) {
      const p = a.parent ? byCode.get(a.parent) : undefined;
      (p ? p.children : roots).push(a);
    }
    return { albums: roots };
  }
  const { allowed } = await visibleIds(ctx.user);
  return { albums: list, unsorted: !allowed ? await unsortedCount() : null };
});

route("POST", "/albums", "album.manage", async (ctx) => {
  const b = await readJson(ctx.req);
  const code = await createManaged({
    name: b.name, parent: (b.parent as string) || null, visibility: b.visibility, description: b.description, storage: b.storage,
    sortOrder: b.sortOrder,
  });
  return new Response(JSON.stringify({ ok: true, data: await albumDetail(code, ctx.user) }), {
    status: 201,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
});

route("POST", "/albums/mount", "album.mount", async (ctx) => {
  const b = await readJson(ctx.req);
  const code = await mountDir({
    path: b.path, name: b.name, parent: (b.parent as string) || null, recursive: b.recursive !== false, visibility: b.visibility,
    scan: b.scan !== false, readonly: b.readonly,
  });
  return new Response(JSON.stringify({ ok: true, data: await albumDetail(code, ctx.user) }), {
    status: 201,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
});

/** 挂载 WebDAV 目录为相册:body { url, username, password, path?, name?, parent?, visibility?, readonly?, scan? } */
route("POST", "/albums/mount-webdav", "album.mount", async (ctx) => {
  const b = await readJson(ctx.req);
  const code = await mountWebdav({
    url: b.url, username: b.username, password: b.password, path: b.path, name: b.name, parent: (b.parent as string) || null,
    visibility: b.visibility, readonly: b.readonly, scan: b.scan !== false, derived: b.derived, derivedDir: b.derivedDir,
  });
  return new Response(JSON.stringify({ ok: true, data: await albumDetail(code, ctx.user) }), {
    status: 201,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
});

/** 验证 WebDAV 连接并列出某目录下的子目录(挂载对话框用):body { url, username, password, path? } */
route("POST", "/webdav/browse", "album.mount", async (ctx) => {
  const b = await readJson(ctx.req);
  return browseDav(
    { url: String(b.url ?? ""), username: typeof b.username === "string" ? b.username : "", password: typeof b.password === "string" ? b.password : "" },
    typeof b.path === "string" ? b.path : "",
  );
});

/** 已登记的 WebDAV 连接(不含密码)与派生文件存放位置 */
route("GET", "/webdav/mounts", "album.mount", async () => ({ mounts: await listMounts() }));

/** 修改某连接的派生文件(缩略图 / 预览图)存放位置:{ derived: "local"|"webdav", derivedDir?, migrate? };migrate=true 时把已有本地派生图后台迁到 WebDAV */
route("PATCH", "/webdav/mounts/:id", "album.mount", async (ctx) => {
  const b = await readJson(ctx.req);
  const opts = await setMountOpts(ctx.params.id, {
    derived: b.derived === "webdav" ? "webdav" : b.derived === "local" ? "local" : undefined,
    derivedDir: typeof b.derivedDir === "string" ? b.derivedDir : undefined,
  });
  const migrate = b.migrate === true && opts.derived === "webdav" ? await migrateDerivedToRemote(ctx.params.id, (id, v) => derivedPath(id, v)) : null;
  return { ...opts, migrate };
});

route("GET", "/fs/browse", "album.mount", async (ctx) => browseDirs(ctx.q.get("path") ?? "/"));

/** 自动探测可挂载的起点目录与挂载卷(挂载对话框文件树的根节点) */
route("GET", "/fs/roots", "album.mount", async () => detectMountRoots());

route("GET", "/albums/:code", "public", async (ctx) => albumDetail(ctx.params.code, ctx.user));

/** 扫描状态(A8):需要登录,游客不能轮询 */
route("GET", "/albums/:code/status", "user", async (ctx) => albumStatus(ctx.params.code, ctx.user));

route("PATCH", "/albums/:code", "album.manage", async (ctx) => {
  // 对象级校验:看不见的相册视同不存在(404),不能借写接口改它
  const { album } = await resolveAlbum(ctx.params.code, ctx.user);
  const patch = await readJson(ctx.req);
  const mayMount = can(ctx.user, "album.mount");
  // 挂载相册的 只读 / 可见性 / 层级 / 级联 属于「挂载服务器目录」的安全边界:没有 album.mount 不能改
  // WebDAV 挂载落库为 kind=managed/storage=webdav,同样属于挂载边界(否则 curator 可关只读/改公开/写入用户云盘)
  if (isMountBoundary(album) && !mayMount) {
    for (const k of ["readonly", "visibility", "parent", "cascade"]) {
      if (patch[k] !== undefined) throw E.forbidden(`修改挂载相册的 ${k} 需要「挂载服务器目录」权限`);
    }
  }
  const { cascadeSkipped } = await updateAlbum(ctx.params.code, patch, { canMount: mayMount });
  const detail = await albumDetail(ctx.params.code, ctx.user);
  return cascadeSkipped ? { ...detail, cascadeSkipped } : detail;
});

/** 设置文件夹序号:body { order },同级里序号 ≥ order 的其它文件夹自动 +1 */
route("POST", "/albums/:code/order", "album.manage", async (ctx) => {
  await resolveAlbum(ctx.params.code, ctx.user);
  const b = await readJson(ctx.req);
  await setAlbumOrder(ctx.params.code, b.order);
  return albumDetail(ctx.params.code, ctx.user);
});

route("DELETE", "/albums/:code", "album.manage", async (ctx) => {
  const mode = ctx.q.get("media") === "delete" ? "delete" : "move";
  const purge = boolParam(ctx.q.get("purge"));
  const { t, album: a } = await resolveAlbum(ctx.params.code, ctx.user);
  // B9:挂载相册的 purge 只能与 media=delete 一起出现,避免单独的 purge 悄悄删掉服务器上的真实文件
  if (a.kind === "mounted" && purge && mode !== "delete") {
    throw E.badRequest("purge=1 必须与 media=delete 同时使用(挂载相册默认只解除挂载、保留源文件)", "purge_requires_delete");
  }
  if (a.kind === "mounted" && !can(ctx.user, "album.mount")) throw E.forbidden("移除挂载相册需要「挂载服务器目录」权限");
  if (isDavAlbum(a) && !davParentOf(t, a) && !can(ctx.user, "album.mount")) throw E.forbidden("移除 WebDAV 挂载根需要「挂载服务器目录」权限");
  // 物理删除文件(受管相册 media=delete,或任意 purge=1)必须具备 media.purge,不能借删相册绕过「删除可反悔」
  if ((purge || (a.kind !== "mounted" && mode === "delete")) && !can(ctx.user, "media.purge")) {
    throw E.forbidden("物理删除相册内的文件需要 media.purge 权限;请改用「文件移到上级相册」(media=move)");
  }
  await deleteAlbum(ctx.params.code, { media: mode, purge, user: ctx.user });
  return { deleted: ctx.params.code };
});

route("POST", "/albums/:code/scan", "album.mount", async (ctx) => {
  const recursive = boolParam(ctx.q.get("recursive"), true);
  const p = scanAlbum(ctx.params.code, recursive);
  if (boolParam(ctx.q.get("wait"))) return p;
  // 后台扫描:但要把"同步阶段就失败"的情况(相册不存在 / 正在扫描)如实返回,
  // 否则前端会以为已经启动,而实际被互斥锁拒绝。
  let early: unknown = null;
  const guard = p.then(() => null, (e) => {
    early = e;
    return null;
  });
  await Promise.race([guard, new Promise((r) => setTimeout(r, 60))]);
  if (early) throw early;
  p.catch((e) => console.error("[scan]", e));
  const t = await loadTree();
  const a = t.byCode.get(ctx.params.code);
  return { started: true, state: a ? scanStates.get(a.id) ?? null : null };
});
