# 书签同步扩展 · 总体设计文档

- 状态：设计文档（Design）
- 适用项目：`bookmark-sync`（WXT + React + TypeScript）
- 平台范围：Chrome / Edge 等 Chromium 内核，Manifest V3（**不支持 Firefox**）
- 文档范围：整体架构、各功能模块详细设计、数据与安全模型、构建与测试、已知限制
- 原 `docs/history-recovery-design.md` 已并入本文（第 12 章），不再单独维护

---

## 1. 项目概述

一个通过**用户自己的 WebDAV 云盘**在不同电脑之间同步浏览器书签的扩展。书签在本地用同步密码加密后上传，云端只保存密文（端到端加密）；支持自动/定时同步、冲突合并与去重、配置导入导出、分享包、历史版本恢复、云端导出/分享历史与标签。

### 1.1 目标
- 单一 Chromium 平台上可靠、低维护成本的书签同步。
- 数据只存在用户自己的 WebDAV，云端仅密文。
- 冲突可合并、结果可收敛、顺序可保持。
- 提供配置迁移、分享、历史恢复等运维能力。

### 1.2 非目标
- 不支持 Firefox / Safari / 移动端浏览器。
- 不做云端账号体系、不做服务端存储（仅 WebDAV 中转）。
- 不做“静默自动安装/在线更新”分发体系。

---

## 2. 技术栈与运行上下文

- WXT（构建与 manifest 生成）、React 19、TypeScript 5、Vite。
- 运行上下文：
  - **Background service worker（MV3）**：同步、书签事件、恢复执行、定时任务、消息处理。
  - **Options 页面**（独立标签页）：配置、历史、导出/导入/分享 UI。
  - **Popup**：立即同步、设置入口、状态显示。
- 持久化：`chrome.storage.local`（配置/密钥/基线等）、浏览器 IndexedDB（历史快照）。
- 网络：WebDAV（fetch，Basic Auth；扩展通过 `optional_host_permissions` 在运行时申请域名权限）。

---

## 3. 总体架构

```
┌──────────────┐     runtime message      ┌──────────────────────────────┐
│ Popup (React)│ ───────────────────────► │ Background (MV3 service worker)│
└──────────────┘                          │  · 书签事件监听（防抖 5s）      │
┌──────────────┐     runtime message      │  · 定时 alarm（幂等创建）       │
│ Options(React)│ ──────────────────────► │  · 串行队列 enqueue            │
│  · HistoryPanel│                        │      ├─ syncNow()              │
│  · Modal      │                          │      └─ restoreSnapshot()      │
└──────┬───────┘                          └───────┬──────────────────────┘
       │                                           │
       │ 直接调用                                   │
       ▼                                           ▼
┌───────────────────────────────────────────────────────────────────────┐
│ lib 层                                                                 │
│  storage / state / types                                               │
│  crypto（BMK1，AES-GCM）  configTransfer（BMC1）  share（zip 分享包）    │
│  webdav（WebDAV 客户端）                                                │
│  bookmarks（本地书签读取/应用、GUID、顺序）  merge（三方合并去重）        │
│  sync（同步流程）  history（历史快照）  cloudConfig（云端导出历史）         │
│  retention（保留策略纯函数）                                            │
└───────────────────────────────────────────────────────────────────────┘
       │                                   │
       ▼                                   ▼
 chrome.storage.local / IndexedDB      WebDAV 云盘（加密文件）
```

### 3.1 目录结构

```
entrypoints/
  background.ts        # MV3 service worker
  popup/               # 弹窗 UI
  options/             # 设置页（App.tsx、HistoryPanel.tsx、Modal.tsx、样式）
lib/
  types.ts storage.ts state.ts
  crypto.ts configTransfer.ts share.ts
  webdav.ts
  bookmarks.ts merge.ts sync.ts
  history.ts cloudConfig.ts retention.ts
scripts/
  gen-filelist.mjs zip-dist.mjs recover-bookmarks.mjs
tests/                 # vitest 单元测试
wxt.config.ts
```

### 3.2 关键运行原则
- **同一时刻只有一个“修改书签/同步”的操作**：后台用串行队列 `enqueue()` 将同步与恢复串行化；`syncNow` 自身也以 `running` Promise 防重入。
- **所有同步/历史网络请求都在 Background 或由用户手势触发的 Options 操作中发起**；恢复统一在 Background 执行。
- **书签写操作期间** `runtimeFlags.applying = true`，后台忽略书签事件触发的同步。

---

## 4. 数据模型（`lib/types.ts`）

```ts
interface BookmarkNode {
  guid: string;                 // 跨设备身份
  parentGuid: string | null;
  type: 'folder' | 'bookmark';
  title: string;
  url?: string;
  index: number;                // 同级顺序
  dateAdded: number;
  dateModified: number;         // 近似修改时间（见 8.3）
  hash: string;
  deleted?: boolean;            // tombstone
  deletedAt?: number;
}

interface SyncPayload {
  version: number;              // 当前为 1
  updatedAt: number;
  rootGuid: string;             // 'root'
  nodes: BookmarkNode[];
}

interface WebdavConfig {
  url: string; username: string; password: string; path?: string;
}

interface RetentionPolicy { days?: number | null; count?: number | null; }
interface HistoryConfig {
  local: RetentionPolicy;       // 默认 { days: 7, count: 30 }
  cloud: RetentionPolicy;       // 默认 { days: 7, count: 10 }（以云端 _retention.json 为准）
  cloudEnabled?: boolean;       // 默认 true
}

interface AppConfig {
  webdav?: WebdavConfig;
  autoSync: boolean;                 // 默认 true
  syncIntervalMinutes: number;       // 默认 20
  history?: HistoryConfig;
}

interface SnapshotItem { id: string; source: 'local'|'cloud'|'file'; createdAt: number; size?: number; label?: string; }
interface CloudRecord { file: string; tags: string[]; createdAt: number; size?: number; }

interface SyncState { status: 'idle'|'syncing'|'success'|'error'; lastSyncAt?: number; lastError?: string; lastMessage?: string; conflictCount?: number; }
interface ConflictRecord { guid: string; kind: 'lww'|'delete-vs-edit'|'add-vs-add'; detail?: string; }
interface MergeResult { merged: SyncPayload; conflicts: ConflictRecord[]; dedupedCount: number; changedFromLocal: boolean; changedFromRemote: boolean; }
```

常量：`DEFAULT_CONFIG = { autoSync: true, syncIntervalMinutes: 20, history: DEFAULT_HISTORY }`；`DEFAULT_FILENAME = 'bookmarks.enc'`。

---

## 5. 存储设计（`lib/storage.ts`、IndexedDB）

### 5.1 `chrome.storage.local` 键

| key | 内容 |
|---|---|
| `config` | `AppConfig`（含 WebDAV 凭据、策略、history） |
| `secret` | 同步密码明文（勾选“本机保存”时存在） |
| `baseline` | 上次成功同步的 `SyncPayload` |
| `lastETag` | 主文件 ETag |
| `idGuidMap` | 浏览器书签 id ↔ guid 映射 |
| `syncState` | `SyncState` |

`getConfig()` 用 `DEFAULT_CONFIG` 做浅合并；`clearAll()` 清 baseline/etag/idguid/state；`clearConfig()` 清 config/secret。

### 5.2 IndexedDB（历史快照）
- DB：`bookmark-sync-history`，store：`snapshots`，主键 `id`，索引 `byCreatedAt`。
- 记录：`{ id, createdAt, data: Uint8Array(加密后的 SyncPayload), size }`。
- IndexedDB 避免 `storage.local` 约 5MB 配额限制；本地与云端历史各自受保留策略清理。

### 5.3 云端文件布局

| 用途 | 路径（相对“保存目录”） |
|---|---|
| 主加密书签 | `bookmarks.enc`（默认名，可配置） |
| 云端历史快照 | `history/bm-<epochMs>.enc` |
| 云端保留策略 | `history/_retention.json`（明文，仅策略参数） |
| 导出配置历史 | `export/config/config-<epochMs>-<rand>.bmcfg` + `export/config/index.json` |
| 分享包历史 | `export/share/share-<epochMs>-<rand>.zip` + `export/share/index.json` |
| 旧版固定导出（兼容） | `export/config.bmcfg` |

目录均按需**逐级 MKCOL** 创建。

---

## 6. 加密与安全（`lib/crypto.ts`、`lib/configTransfer.ts`）

### 6.1 BMK1（同步数据）
```
[magic "BMK1"(4)][version(1)][kdf(1)][iterations(4,BE)][saltLen(1)][salt][iv(12)][ciphertext]
```
- KDF：PBKDF2-SHA256，迭代 **150000**，随机 16B salt；密钥 256-bit。
- 加密：AES-256-GCM，随机 12B IV，**整个头部作为 AAD**。
- 解密校验：magic/版本；`iterations ∈ [1000, 2_000_000]`、`saltLen ∈ [8,64]`、长度合法（防伪造超大迭代 DoS）；解密失败统一报“密码错误或数据损坏”；JSON 解析后再校验 payload 结构（rootGuid/nodes/节点字段）。

### 6.2 BMC1（配置导出）
- 相同结构，magic `"BMC1"`；解密后校验 `app` 结构、`webdav` 字段与 `history` 类型。

### 6.3 密钥与凭据
- 同步密码只在本地使用；「导出密码」「分享密码」分别用于加密导出包/分享包内置配置，互不保存。
- WebDAV 密码、同步密码以**明文**存于 `chrome.storage.local`（依赖设备安全）；README 已提示风险与 https 建议。
- 分享包内含加密的完整配置（含存储凭据），只适合可信范围。

---

## 7. WebDAV 客户端（`lib/webdav.ts`）

### 7.1 配置与路径
- `WebdavConfig.url` 为服务器根；`path` 为相对保存路径（文件或目录，默认 `bookmarks.enc`）。
- `normalizeBaseUrl` / `normalizeSavePath` 处理首尾斜杠；`split()` 得到 `dir/fileName`。
- 请求统一 `request()`：附加 Basic Auth；网络异常 → `NETWORK`；401/403 → `AUTH`；404 → `NOT_FOUND`。

### 7.2 目录创建（逐级）
- `ensureDirPath(relDir)` 按 `/` 分段逐级 `MKCOL`；`mkcol` 对 201/200/204 视为成功，405 视为已存在，409 用 `PROPFIND Depth:0` 探测“已存在/父缺失”。

### 7.3 主文件读写
- `stat()`：PROPFIND 取 etag/size/lastModified。
- `get()` / `put(data, ifMatch?)`：PUT 支持 `If-Match` 条件写；412 → 抛 `PRECONDITION`。

### 7.4 目录列举/删除/通用读写
- `listDirFiles(relDir)`：`PROPFIND Depth:1`，正则解析 multistatus 的 href/size/lastModified（兼容无 DOMParser 的 service worker）。
- `deleteRaw(relPath)`：DELETE（404 视为成功）。
- `getRaw` / `getRawWithMeta` / `putRaw(…, ifMatch?)` / `putRawPath` / `ensureDirForFile`：通用相对路径读写，自动建父目录。

### 7.5 历史与导出专用方法
- 历史：`ensureHistoryDir`、`listHistoryFiles`、`get/put/deleteHistoryFile`、`get/putRetentionJson`。
- 导出：`exportDirRel()`、`putExportFile/getExportFile`（旧版兼容）。
- Base64：`toBase64` 将 `username:password` 以 UTF-8 编码。

---

## 8. 书签模型、GUID 与本地应用（`lib/bookmarks.ts`）

### 8.1 GUID 身份
- 固定根映射（Chrome）：`0→root 1→bar 2→other 3→mobile`。
- 其它节点：`idGuidMap[id]`，缺失时 `crypto.randomUUID()` 生成并持久化。
- 该书签池只在单设备本地生成并通过云盘 payload 传播；**重装扩展/更换加载目录会清空 storage**，导致 GUID 重新生成（历史 bug 根因）。

### 8.2 `readLocal()`
- `browser.bookmarks.getTree()` 递归生成 `BookmarkNode`（folder 无 url；index 为同级序号；`dateModified=dateAdded` 初值）。
- 顶层固定文件夹 index 归一化为 `bar=0 / other=1 / mobile=2`，避免无意义顺序变化。
- 返回 `{ payload, idByGuid }` 并持久化 `idGuidMap`。

### 8.3 修改时间近似
- 浏览器书签 API 无真实 `dateModified`。`sync.ts` 的 `stampLocalModifications` 在合并前用基线校正：
  - 与基线内容一致 → 沿用基线的 `dateModified`；
  - 内容有变化 → 置为当前时间。
- 用于后续 LWW，但仍受设备时钟影响。

### 8.4 `applyMerged(merged)`
按 depth 顺序执行，令本地书签对齐到目标 payload：
1. **创建**：目标有、本地无的节点（按 depth 排序，父先建）；根下仅允许 `bar/other/mobile` 固定文件夹；创建时按类型只传必要字段（文件夹不传 url，兼容浏览器严格校验）。
2. **更新/移动**：标题/URL 变化则 `update`；父级变化则 `move`。
3. **删除**：本地有、merged 无的节点 `remove/removeTree`；同时清理 `idGuidMap`（含被 `removeTree` 一并删除的后代），避免残留。
4. **顺序重排**：按目标 `index` 对每个非根父级排序；与当前顺序比对，**仅顺序变化时**逐项 `move` 到位置 0..n（降低 API 调用）；根下固定文件夹不重排。
5. 全程 `runtimeFlags.applying=true`，结束时复位；最后持久化 `idGuidMap`。

---

## 9. 合并算法（`lib/merge.ts`）

### 9.1 节点签名与相等
`sig = type|title|url|parentGuid|index|deleted`（不含 dateModified/hash）。

### 9.2 三方合并规则（local / remote / base）
| 情形 | 结果 |
|---|---|
| 双方都没有（仅 base） | tombstone（若 base live） |
| 仅本地有、base 无 | 保留本地 |
| 仅本地有、base 有且本地未改 | tombstone（视为远程删除） |
| 仅本地有、base 有且本地已改 | 保留本地 + `delete-vs-edit` 冲突 |
| 仅远程有、base 无 | 接受远程 |
| 仅远程有、base 有且远程未改 | tombstone |
| 仅远程有、base 有且远程已改 | 保留远程 + `delete-vs-edit` 冲突 |
| 双方都有且相同 | 保留 |
| 双方都有、一方等于 base | 采用另一方修改 |
| 双方都改且不同 | 取 `dateModified` 较新者 + `lww` 冲突（相同取本地） |

### 9.3 路径指纹去重（跨 GUID 收敛）
- 目的：重装/换设备导致 GUID 分叉时，内容与逻辑位置相同的节点收敛为一条。
- 做法：从 root 自顶向下 BFS；文件夹按 `(父级, title)` 分组、书签按 `(父级, url, title)` 分组；每组保留 **GUID 升序最小者**（跨设备确定一致），其余丢弃/重映射父级。
- 不同名称文件夹、不同父级的同名书签不会误合并；根下固定文件夹顺序不参与。
- 安全兜底：未能遍历到的孤儿节点挂回根，避免丢数据。
- `MergeResult.dedupedCount` 计入自动去重的数量；自动去重不计为“冲突”。

---

## 10. 同步流程（`lib/sync.ts`）

`syncNow(reason?)`：已有 `running` 则复用同一 Promise；否则执行 `doSync`。

`doSync` 步骤：
1. 写 `syncState.status='syncing'`。
2. 读 `config`/`secret`；未配置 WebDAV 或密码 → 失败。
3. `ensureDirectory()`（逐级建目录）→ `stat()` → 读取云端主文件 → 解密得 `remotePayload`。
4. `readLocal()`；若有基线，`stampLocalModifications(local, base)`。
5. **首次初始化**（云端无文件）：加密本地 payload → PUT（可带 If-Match）→ 存 baseline/etag → 记录历史 → 返回“已上传本机书签（首次初始化）”。
6. 否则 `mergePayloads(local, remote, base)`；`changed = changedFromRemote || changedFromLocal`。
7. 若 `changedFromLocal` → `applyMerged(merged)`。
8. 若 `changedFromRemote` → 加密上传（`If-Match`）；若 412 → 重新 GET + 二次合并 + 重试一次（再 412 则失败，下次再试）。
9. 保存 baseline 与 etag；**仅当 `changed` 时** `recordSnapshots()`（避免“无变化也刷历史/上传”）。
10. 组装 `SyncState`（成功/失败、冲突数、合并重复数）。
11. 错误统一写 `status='error'` 并保留 `lastError`。

---

## 11. 后台调度（`entrypoints/background.ts`）

- 监听 `bookmarks.onCreated/onRemoved/onChanged/onMoved/onImportEnded` → `triggerDebounced()`。
  - 防抖 **5000ms**：把一次操作的多次事件合并为一次同步；若 `runtimeFlags.applying` 为真则忽略。
- 定时：`chrome.alarms`（名称 `periodic-sync`），`setupAlarm()` **幂等**：
  - 关闭自动同步或无 WebDAV → 清除 alarm；
  - 已存在相同 `periodInMinutes` → 不重建（避免 SW 重启反复重置倒计时）；
  - 否则 clear + create。
- 启动/安装：`onStartup` / `onInstalled` → 设置 alarm + 触发同步。
- **串行队列**：`enqueue(fn)` 把 `syncNow` 与 `restoreSnapshot` 串在同一条 Promise 链：
  - `syncNow` 消息、alarm、启动/安装、书签防抖都走 `enqueueSync`；
  - `restoreSnapshot` 消息走 `enqueueRestore`（内部读 secret/config，执行恢复）。
  - 保证**恢复与同步互斥**，不会并发修改书签/映射。
- 消息协议：`syncNow`、`restoreSnapshot(payload)`、`getState`、`reloadSchedule`。
- 注：书签事件触发的同步**不受** `autoSync` 开关控制（该开关只控制定时 alarm），属当前已知行为。

---

## 12. 历史版本与恢复模块（并入原设计文档）

### 12.1 决策摘要
- 三种来源：**本地多版本（IndexedDB）/ 云端 history 目录 / 导入 `.enc` 文件**，界面选择。
- 保留策略：按天/按份可分别启用；**同时启用取交集**（同时满足才保留）。
- 默认：本地 `{7 天, 30 份}`；云端 `{7 天, 10 份}`。
- 云端策略严格版：存 `history/_retention.json`，多设备以云端为准；**进入设置页时拉取云端策略回显**；云端历史列表**点击「云端历史」时才实时拉取**。
- 快照用**同步密码**加密；未勾选“本机保存同步密码”则不启用历史。
- 记录时机：**同步成功且确有变化**时记录（避免无变化重复快照）。
- 恢复粒度：整树恢复到某时间点。

### 12.2 三种来源
1. **本地**：每次变更同步成功后，将 `merged` 用同步密码加密写入 IndexedDB；列表按时间倒序。
2. **云端**：`history/` 下写入 `bm-<epochMs>.enc`；`listHistoryFiles()` PROPFIND 列举；按云端保留策略清理（DELETE）。
3. **文件**：用户选择旧 `.enc` → 同步密码解密 → 恢复；不受保留策略约束。

### 12.3 保留策略
- 语义（交集）：先删超过 N 天的，再在剩余中只保留最新 K 份；两者都设时任一超出即删。
- 本地策略存 `AppConfig.history.local`（只影响本机 IndexedDB）。
- 云端策略存 `history/_retention.json`（`{days,count}` 明文，仅参数）：设置页挂载时 GET 回显；修改后「保存保留策略」PUT 回写；`_retention.json` 不计入历史、不清理。
- 清理时机：生成新快照后；打开历史列表/拉取策略后。
- 纯函数 `lib/retention.ts` 的 `computeRetentionDeletes()` 计算删除集合（生产代码与测试共用）。

### 12.4 恢复流程（后台串行执行）
```
选择来源 → 列出 SnapshotItem → 选中 → 确认弹窗
→ 后台 enqueueRestore(payload)：
   · 读 secret/config（无密码则报错）
   · restoreSnapshot()：
       1) backupCurrent()  —— 把当前书签存为一条本地历史（受本地策略约束）
       2) applyMerged(snapshot)  —— 覆盖式对齐
       3) setBaseline(snapshot) + 清 lastETag
       4) 加密 snapshot → PUT 覆盖云端主文件 bookmarks.enc
→ 返回 UI 刷新
```
- 覆盖式语义：多余删除、缺失创建、差异更新/移动；固定根 `root/bar/other/mobile` 可正确落位。
- GUID 情形：一致 → 精确 diff；不一致 → 等效全量替换并重写映射，结果仍等于快照。
- 多设备影响：恢复覆盖云端后，未改动设备下次同步通常跟随删除（回滚传播）；期间改过的设备保留修改（冲突）。定位为“本机精确恢复 + 其它设备大体跟随”。
- 破坏性操作：二次确认 + 恢复前自动备份 + 可再退回。

### 12.5 UI（“历史版本与恢复”卡片）
- 保留策略：本地/云端两栏（天/份数），云端策略挂载时拉取回显；「保存保留策略」按钮单独一行。
- 恢复操作行：`恢复策略：` + 「本地历史 / 云端历史 / 导入文件」，点击后**弹窗**展示列表/文件选择。
- 所有按钮需要本机已保存同步密码（`secret`）才可用；`storage.onChanged` 在保存密码/配置后自动刷新可用状态。
- 编辑保留策略自动写入 `config.history`（用 `lastPersistedHistoryRef` 区分自身写入与外部导入，外部变更才回填输入框）。
- 保存结果、恢复结果均用弹窗反馈。

### 12.6 清空语义
- `clearLocalHistory()`：删除 IndexedDB 数据库。
- `clearCloudHistory()`：删除 `history/*.enc` 与 `_retention.json`（读取失败会抛出供 UI 提示）。
- 「清空全部配置」依次尝试：云端导出/分享历史（`clearCloudExports`）→ 云端历史快照 → 本地历史 → 配置；**任一失败会提示未清除项**，不再仍报成功。

### 12.7 验收与风险（原文档）
- 验收：三源可列/可恢复；恢复后本机精确等于快照；恢复前自动备份；保留策略本地/云端分别生效；未保存同步密码时禁用并提示；坚果云 PROPFIND/DELETE 可用。
- 风险：多设备仅“大体跟随”、云端多文件少量占用、加密依赖同步密码、WebDAV 兼容性、恢复破坏性、`_retention.json` 明文仅参数。

---

## 13. 云端导出/分享历史与标签（`lib/cloudConfig.ts`）

### 13.1 模型
- 配置历史：`export/config/config-<epochMs>-<rand>.bmcfg` + `index.json`（`[{file,tags[],createdAt,size}]`）。
- 分享历史：`export/share/share-<epochMs>-<rand>.zip` + `index.json`。
- 各自 **最多 30 份**（`MAX_RECORDS`），超出按时间删除旧文件与索引条目。
- `index.json` 明文（仅文件名/标签/时间/大小，无敏感内容）；配置本体仍加密。

### 13.2 写历史（`addRecord`）
- 先写文件；再读取 `index.json`（带 ETag）→ 合并新记录 → 截断 30 → 条件 PUT 索引（`If-Match`）。
- 索引被并发修改（412）→ 重新读取重算，最多重试 3 次；成功后再删除被淘汰文件。
- 文件名含随机后缀，避免同毫秒覆盖。

### 13.3 读取/下载/兼容
- `listRecords()`：校验文件名（`safeName` 拒绝 `/`、`\`、`..`，防路径穿越），按时间倒序。
- `downloadRecord()`：同样做文件名校验后下载。
- 无新索引时，导入云端配置回退读取旧版 `export/config.bmcfg`。

### 13.4 清空
- `clearCloudExports(config)`：删除两类历史文件与索引；任一步失败会抛错（供「清空全部配置」提示）。

---

## 14. 配置导入导出（`lib/configTransfer.ts` + Options）

### 14.1 配置包
```ts
interface ConfigBundle { version: 1; exportedAt: number; app: AppConfig; syncPassword?: string; }
```
- 用「导出密码」经 BMC1（PBKDF2 + AES-GCM）加密为 `.bmcfg`；文件名 `bookmark-sync-config-<日期时间>.bmcfg`。
- 导出内容取自当前表单，并携带当前 `config.history`（保留策略）。

### 14.2 导出目的地（多选，默认本地）
- 本地：下载 `.bmcfg`。
- 云端：`addRecord(client,'config', encrypted, tags, octet-stream)` 写入 `export/config/` 历史；勾选云端时才显示“标签”（0..多个）。
- 都选：两处都写。

### 14.3 导入来源（单选：本地 / 云端）
- 本地：选择 `.bmcfg` + 导出密码。
- 云端：拉取 `export/config` 历史列表，可**按标签筛选并选择**某版本；无历史时回退旧固定文件。
- 解密成功后 `applyBundle()`：写 config/secret、申请 host 权限、同步状态；如启用云端历史则把保留策略写入云端 `_retention.json`；随后触发同步。
- 导入/导出均兼容旧文件（缺 `history` 不报错，按默认）。

### 14.4 安全细节
- 导出/分享/导入在耗时操作前申请 host 权限（保留用户手势）。
- 「保存」时推送云端保留策略前先 `getCloudPolicy()` 探测可达性，避免离线旧缓存覆盖其它设备策略。

---

## 15. 分享包（`lib/share.ts`）

- `buildShareZip(bundle, sharePassword)`：
  - 读取扩展包内 `bundle-files.json`（构建时生成，含自身）；
  - 用 jszip 把扩展文件放入 `bookmark-sync/` 目录；
  - 加入 `shared-config.bmcfg`（用分享密码加密的配置包）。
- 目的地（多选，默认本地）：本地下载 `bookmark-sync-share-<日期时间>.zip`；云端 `addRecord('share', …, tags, application/zip)` 写入历史（最多 30 份）。
- 接收方解压加载后，Options 通过 `hasBuiltinConfig()` 检测包内 `shared-config.bmcfg`，显示「使用内置配置」，输入分享密码解密并应用。
- 分享密码不写入明文；分享包内含凭据（已加密），仅适合可信范围。

---

## 16. 界面设计（Options / Popup）

### 16.1 Options 结构
- 卡片 1「WebDAV 云盘连接」：地址/路径/账号/应用密码 + 测试连接；卡片的辅助操作（导出配置/导入配置/分享）放在**卡片外部右上角**（右对齐独立一行，`secondary` 蓝色调）。
- 卡片 2「端到端加密」：同步密码、是否本机保存。
- 卡片 3「同步策略」：自动同步开关、定时拉取间隔。
- 卡片 4「历史版本与恢复」：保留策略（本地/云端、保存按钮）+ 恢复操作行。
- 底部操作区：保存（原“保存并同步”）、重置本地同步状态、清空全部配置。
- 结果反馈统一使用应用内 **Modal**（成功/失败/提示），不再使用顶部内嵌 notice。

### 16.2 Modal 规范
- 共用 `Modal` 组件；打开时锁定 `body` 滚动，遮罩/弹窗/内容区 `overscroll-behavior: contain`，防止滚动穿透。
- **点击遮罩不关闭**；仅右上角 × 或底部“取消/关闭/确认/知道了”等按钮关闭。
- 历史列表、恢复确认、保存结果、导入/导出/分享、清空/重置等全部使用弹窗。

### 16.3 Popup
- 状态徽标、上次同步、消息、冲突数；「立即同步」「设置」；同步中禁用立即同步。

---

## 17. 权限与平台

- `manifest`（MV3）：`permissions: ["bookmarks","storage","alarms"]`，`optional_host_permissions: ["http://*/*","https://*/*"]`。
- WebDAV 域名在保存/测试/导入/云端操作时通过 `permissions.request({origins:[origin+'/*']})` 申请；需用户手势。
- 仅 Chromium MV3；`options_ui.open_in_tab=true`（独立标签页）。

---

## 18. 构建、打包与发布

- WXT 构建：`wxt build` → `.output/chrome-mv3`。
- `scripts/gen-filelist.mjs`：扫描产物生成 `bundle-files.json`（供分享自打包）。
- `scripts/zip-dist.mjs`：jszip 打包为 `.output/bookmark-sync-<version>-chrome.zip`。
- npm scripts：
  - `dev`、`build`、`zip`、`dist`、`typecheck`、`test`、`postinstall(wxt prepare)`。
- 扩展 ID 稳定性：通过固定加载路径避免重装导致 storage 清空；如需固定 ID 可在 manifest 配 `key`（未启用）。

---

## 19. 测试与验证

- 类型检查：`tsc --noEmit --skipLibCheck`（`tsconfig` 的 `include` 已含 `tests`）。
- 单元测试（vitest）：`tests/retention.test.ts`、`merge.test.ts`、`crypto.test.ts`、`cloudConfig.test.ts`（12 项用例）。
  - 覆盖：保留策略交集、重装去重/跨文件夹不误合并、BMK1 往返/错误密码/篡改/超大迭代拒绝、云端索引 30 份裁剪/路径穿越拒绝。
- 构建：Chrome MV3 构建通过。
- 说明：`sync`/`applyMerged`/`clearCloudExports` 等仍缺自动化测试，属后续增强项。

---

## 20. 安全与隐私

- 书签数据端到端加密（BMK1），云端仅密文。
- 解密头部参数有界校验（防 DoS）；配置包结构校验；云端索引文件名防路径穿越。
- WebDAV/同步密码明文存于本机 storage（依赖设备安全）；建议使用 https。
- 分享包/导出包内含加密凭据，仅可信范围；分享/导出密码需妥善保管。
- 不收集、不上报个人数据。

---

## 21. 已知限制

| 限制 | 说明 |
|---|---|
| LWW 近似 | 浏览器 API 无真实修改时间，冲突按推断时间取舍，极端并发需人工核对 |
| 去重边界 | 同一文件夹内**内容完全相同**的多个书签可能被路径指纹去重合并 |
| 事件同步与开关 | 书签事件触发的同步不受“自动同步”开关控制（开关仅控制定时） |
| 恢复覆盖云端 | 恢复会无条件 PUT 覆盖云端主文件（未带 If-Match）；并发恢复需谨慎 |
| 清空本地历史 | IndexedDB `deleteDatabase` 在极端“DB 正被占用”时可能延迟删除 |
| 测试覆盖 | 单测集中在纯逻辑/加密/索引；同步与书签应用尚未覆盖 |
| 平台 | 仅 Chromium MV3（Firefox 支持已移除） |

---

## 22. 里程碑与后续工作

- 已完成：核心同步/加密/合并去重/顺序、配置迁移、分享、历史恢复、云端导出历史与标签、后台串行化、清空语义、基础单测。
- 后续建议：
  1. 为 `sync`（串行/412 重试）、`applyMerged`（顺序/映射清理）、`clearCloudExports` 增加测试；
  2. 拆分 `App.tsx`（约 1200 行）为独立卡片/弹窗组件，抽取公共 TagEditor；
  3. 合并 `crypto`/`configTransfer` 的重复 `deriveKey`；
  4. 评估“事件触发同步”是否也受 `autoSync` 开关控制；
  5. 为恢复的云端覆盖增加 `If-Match` 条件写，降低并发覆盖风险。

---

## 附录 A：关键常量

| 常量 | 值 |
|---|---|
| PBKDF2 迭代 | 150000 |
| 解密允许迭代范围 | 1000–2,000,000 |
| salt / iv | 16B / 12B |
| 历史默认（本地/云端） | 7天/30份，7天/10份 |
| 云端导出/分享保留上限 | 30 |
| 书签事件防抖 | 5000ms |
| 默认定时同步间隔 | 20 分钟 |

## 附录 B：消息协议

| 消息 | 方向 | 返回 |
|---|---|---|
| `syncNow` | Options/Popup → Background | `SyncState` |
| `restoreSnapshot` | Options → Background | `{ok:true}`（串行执行恢复） |
| `getState` | Popup/Options → Background | `SyncState` |
| `reloadSchedule` | Options → Background | `{ok:true}` |