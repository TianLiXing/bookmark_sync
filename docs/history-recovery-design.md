# 书签同步扩展 · 历史版本恢复 设计（三源 + 保留策略）

- 状态：设计草案（Design Draft）
- 日期：2026-12-03
- 适用：`bookmark-sync` Chrome MV3 / Firefox MV2 扩展（WXT）
- 结论摘要：新增「历史版本恢复」能力，内置三种来源——**本地多版本 / 云端 history 目录 / 导入旧快照文件**，由用户在界面选择恢复模式；并支持**本地与云端分开的保留策略**（按天/按份，二者同时启用按“交集”）。

**已确认决策（ADR）**
- 三种来源同时支持，用户在 UI 选择恢复模式。
- 保留策略：按天 / 按份可分别启用；同时启用按 **交集**（同时满足才保留，任一超出即清理）。
- 默认：本地 `{ 7 天, 最多 30 份 }`；云端 `{ 7 天, 最多 10 份 }`。
- 云端保留策略为**严格版**：存到云端 `history/_retention.json`；点击「云端历史」时才拉取回显（进入设置页不访问云端）。
- 快照加密：用**同步密码**加密；未勾选“本机保存同步密码”时不启用历史功能（要求先开启）。
- 快照记录时机：**每次同步成功后**记录一份。
- 恢复粒度：**整树恢复到某时间点**。
- 云端历史文件命名：`history/bm-<ISO 时间戳>.enc`。

---

## 1. 现状与可复用能力

- 云端仅一份加密文件 `bookmarks.enc`（BMK1：PBKDF2 + AES-GCM），每次同步 **PUT 覆盖**；本地只存 `baseline / lastETag / idGuidMap / syncState`。
- `lib/bookmarks.ts`：
  - `readLocal()`：读取当前书签树 → `SyncPayload`（含 guid、parentGuid、type、title、url、index），并维护 `idGuidMap`。
  - `applyMerged(snapshot)`：把本地书签**对齐到给定快照**（缺的建、多的删、差异改/移）。**恢复即可复用此函数实现“覆盖式恢复”**。
- `lib/webdav.ts`：现有 `ensureDirectory(MKCOL) / stat / get / put / testConnection`。**需新增**：`listDir()`（PROPFIND Depth:1 解析 multistatus）、`delete()`（DELETE）。
- `lib/crypto.ts`：BMK1 加密/解密，可直接用于历史快照。
- UI：已有通用 `Modal` 组件，用于确认弹窗。

---

## 2. 数据模型

```ts
// 历史快照条目（列表展示用）
interface SnapshotItem {
  id: string;                 // 本地 IndexedDB key / 云端路径 / 文件引用
  source: 'local' | 'cloud' | 'file';
  createdAt: number;          // 生成时间（毫秒）
  size?: number;              // 字节
  label?: string;             // 展示用（如本地时间/文件名）
}

// 保留策略（按天 + 按份，交集）
interface RetentionPolicy {
  days?: number | null;       // 保留最近多少天；空=不限
  count?: number | null;      // 最多保留多少份；空=不限
}

// 历史配置（存 AppConfig）
interface HistoryConfig {
  local: RetentionPolicy;     // 默认 { days: 7, count: 30 }
  cloud: RetentionPolicy;     // 默认 { days: 7, count: 10 }，但以云端 _retention.json 为准
  cloudEnabled?: boolean;     // 是否启用云端历史，默认 true
}
```

- `AppConfig` 新增 `history?: HistoryConfig`（随配置保存/迁移/分享；注意本地/云端策略分离）。
- 云端保留策略文件：`history/_retention.json`，内容为 `{ "days": 7, "count": 10 }`（明文，仅保留参数，无书签数据）。

---

## 3. 三种来源

### 3.1 本地多版本（IndexedDB）
- 存储：浏览器 IndexedDB（避免 `storage.local` 5MB 配额限制）。
- 写入时机：**每次同步成功后**，把 `merged`（即当前生效快照）用**同步密码加密**后存入，`createdAt` 为当前时间。
- 列表：按 `createdAt` 倒序。
- 恢复：取出 → 同步密码解密 → `applyMerged`。

### 3.2 云端 history 目录（WebDAV）
- 目录：`history/`（首次 `MKCOL`）。
- 写入：同步成功后，除覆盖 `bookmarks.enc` 外，再 **PUT** 一份加密快照到 `history/bm-<ISO时间>.enc`。
- 列出：`listDir()` 用 `PROPFIND Depth:1` 解析出 `history/bm-*.enc` 的文件名/大小/修改时间。
- 恢复：`GET` 目标文件 → 解密 → `applyMerged`。
- 清理：`DELETE` 超出保留策略的旧文件。
- 前提：`webdav.ts` 新增 `listDir()` 与 `delete()`（标准 PROPFIND/DELETE，坚果云/Nextcloud/群晖均支持，需实测坚果云）。

### 3.3 导入旧快照文件
- 用户选择本地 `.enc`（如从云盘“历史版本”下载的旧文件）→ 同步密码解密 → `applyMerged`。
- 不受保留策略约束（用户自己的文件，插件不清理）。

---

## 4. 统一恢复流程

```
选择来源(本地/云端/文件)
 → 列出 SnapshotItem（时间/大小/来源）
 → 选中某个 → 确认弹窗（显示将恢复到的时间点 + 影响说明）
 → 【恢复前】把当前状态存为一条“本地历史”（受本地保留策略约束）
 → load(snapshot) 得到 SyncPayload（解密）
 → applyMerged(snapshot)            // 覆盖式：本地书签 = 该快照
 → storage.setBaseline(snapshot)    // 基线设为该快照
 → 清/更新 lastETag
 → encrypt(snapshot) 后 PUT 覆盖云端 bookmarks.enc
 → 完成（可选：触发一次同步）
```

- **覆盖式语义**：`applyMerged` 会让本地等于快照（多余删除、缺失创建、差异更新/移动）。
- **guid 情形**：
  - 快照 guid 与当前一致（本机近期历史）→ 精确 diff；
  - guid 不一致（更早/其它设备/文件）→ 表现为全量替换，`idGuidMap` 重写，结果仍等于快照。
- **固定根**：`root/bar/other/mobile` 为固定 guid，可正确落回书签栏/其他书签/移动设备。
- **多设备影响（UI 需说明）**：恢复会覆盖云端 → 其它**未改动**设备下次同步通常跟随删除（回滚传播）；期间**改过**的设备会保留其修改（冲突）。定位为“本机精确恢复 + 其它设备大体跟随”，不保证全局完全一致。
- **安全**：破坏性操作，必须二次确认（复用 Modal）；恢复前自动备份；可通过历史再退回。

---

## 5. 保留策略

### 5.1 语义
- 按天 / 按份可分别启用；**同时启用 = 交集**：保留“既在 N 天内 且 在前 K 份内”的快照，任一超出即清理。
- 清理实现：先删超过 N 天的，再在剩余中只保留最新 K 份。

### 5.2 默认值
- 本地：`{ days: 7, count: 30 }`
- 云端：`{ days: 7, count: 10 }`

### 5.3 本地 vs 云端分开 + 云端严格版
- **本地策略**：存 `AppConfig.history.local`，只影响本机 IndexedDB。
- **云端策略**：存云端 `history/_retention.json`（严格版，多设备统一）：
  - **点击「云端历史」按钮时**：回显本地缓存的云端策略，并 `GET history/_retention.json` 拉取云端策略、`PROPFIND` 拉取云端历史列表；进入设置页不访问云端。文件不存在则用默认并写回。
  - **修改云端策略** → `PUT` 回写云端（本地可缓存，以云端为准）。
  - `_retention.json` 不计入历史、不参与清理。

### 5.4 清理时机
- 生成新快照后（本地/云端各自）。
- 打开历史列表 / 点击「云端历史」按钮（拉取云端策略后）时。
- 时间基准：本地 `createdAt`；云端用文件名时间戳或 `Last-Modified`。

### 5.5 边界
- 云端历史未启用（`cloudEnabled=false`）→ 不写、不清理云端。
- 导入文件来源不受策略约束。
- 恢复前自动备份受**本地**策略约束。

---

## 6. 加密与同步密码

- 历史快照一律用**同步密码**加密（BMK1）后存储（本地也加密）。
- 若用户未勾选“本机保存同步密码”（`remember=false`）：**不启用历史功能**（UI 提示先开启），否则无法自动加/解密历史。
- 恢复/导入时如需要也会用到同步密码（通常已在本机保存）。

---

## 7. UI 设计（设置页）

新增卡片「历史版本与恢复」，包含两部分：

**A. 保留策略**
```
本地历史保留:  [✓] 保留天数 [ 7 ]   [✓] 最多份数 [ 30 ]
云端历史保留:  [✓] 保留天数 [ 7 ]   [✓] 最多份数 [ 10 ]
              [✓] 启用云端历史          [恢复默认]
```
- 天数/份数可勾选启用、输入数值（≥1，留空/取消勾选=不限制）。
- 点击「云端历史」时拉取云端 `_retention.json` 回显云端策略、并拉取云端历史列表；进入设置页不访问云端。
- 「恢复默认」重置为各 7 天 +（本地 30 / 云端 10）。

**B. 历史版本列表与恢复**
- 来源切换：`本地 / 云端 / 文件`。
- 列表：时间、大小、来源；选中 → 「恢复到此版本」。
- 恢复确认弹窗（Modal）：显示时间点 + 影响说明 + 恢复前自动备份提示 → 确认执行。
- 文件来源：提供“选择 .enc 文件”入口。

---

## 8. 权限与依赖
- 无新增权限：WebDAV 域名沿用现有 `optional_host_permissions` / `optional_permissions`；IndexedDB 无需权限。
- 依赖：浏览器 IndexedDB；WebDAV `PROPFIND/DELETE` 能力。

---

## 9. 关键难点与对策
| 难点 | 对策 |
|---|---|
| WebDAV 列目录/删除 | 新增 `listDir()`（PROPFIND Depth:1 解析 multistatus，注意命名空间与 URL 解码）+ `delete()`；先实测坚果云 |
| 覆盖式恢复 | 复用 `applyMerged(snapshot)` + `setBaseline(snapshot)` + 覆盖上传云端 |
| 多设备回滚语义 | UI 明确“本机精确恢复、其它设备大体跟随”；不做全局强一致 |
| 云端策略一致 | 严格版：策略存云端 `_retention.json`，点击云端历史时拉取回显、修改回写 |
| 配额 | 本地用 IndexedDB；按天+按份（交集）控制总量 |
| 未保存同步密码 | remember=false 时不启用历史（提示先开启） |
| 破坏性操作 | 二次确认 + 恢复前自动备份 + 可退回 |

---

## 10. 里程碑与验收
- **M1**：本地快照采集（IndexedDB，加密）+ `applySnapshot`（复用 applyMerged）+ 恢复前自动备份。
- **M2**：设置页「历史版本」UI（本地来源列表 + 确认 + 恢复）+ 本地保留策略 UI。
- **M3**：WebDAV 扩展（`listDir/delete`）+ 云端 history 写入/列举/清理 + 云端策略文件（点击云端历史时拉取回显、修改回写）+ 云端来源 UI。
- **M4**：文件来源（导入 `.enc` 恢复）。
- **M5**：保留策略交集清理、边界与异常测试、文档补充。

**验收标准**
- 三种来源都能列出/恢复；恢复后本机书签精确等于该快照；恢复前自动生成一条备份。
- 保留策略（按天/按份/交集）在本地与云端分别生效；默认 7 天 +（本地30/云端10）。
- 点击「云端历史」时能拉取云端策略与列表并回显；修改后回写云端；进入设置页不访问云端。
- 未保存同步密码时不启用历史并给出提示。
- 坚果云实测 PROPFIND 列目录/删除可用。

---

## 11. 风险与取舍
| 项 | 取舍 |
|---|---|
| 多设备全局一致性 | 只做“本机精确恢复 + 其它设备大体跟随”，不做强制全局回滚 |
| 云端多文件 | 占用少量云盘空间；用交集策略控制 |
| 加密依赖同步密码 | 要求开启“本机保存同步密码”才启用历史 |
| WebDAV 兼容性 | 标准 PROPFIND/DELETE，需在坚果云实测 |
| 恢复破坏性 | 二次确认 + 自动备份 |
| `_retention.json` 明文 | 仅含保留参数，无书签数据，风险低；如需可加密（会增加读取需密码的复杂度） |