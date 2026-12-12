# Chrome 扩展（packages/extension）

## 加载到浏览器

**不要直接加载本目录。** 这里放的是 TypeScript/React 源码，`manifest.json` 里的
`background.service_worker`、`content_scripts` 指向的都是 `src/**/*.ts`，Chrome 无法解析；
而且顶层还有 `__tests__` 目录，Chrome 会直接拒绝：

```
Cannot load extension with file or directory name __tests__.
Filenames starting with "_" are reserved for use by the system.
```

正确做法是先构建，然后加载 **`packages/extension/dist`**：

```bash
# 仓库根目录
pnpm install
pnpm --filter @wechatsync/extension build

# 或者在本目录
pnpm install   # 首次
pnpm build
```

构建会自动执行 `scripts/verify-dist.mjs`，检查 `dist/` 里：

- 顶层没有以 `_` 开头的文件/目录（Chrome 保留）；
- `manifest.json` 引用的每个文件都真实存在；
- 不会出现 `.ts` 之类的源码引用。

打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择
`packages/extension/dist`。

## 开发模式（带热更新）

```bash
pnpm dev        # 本目录；等价于仓库根目录 pnpm dev
```

CRXJS 会把构建结果持续写入 `dist/`，仍然加载 `dist/` 这个目录，改动后刷新页面即可。

## 脚本

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | Vite + CRXJS 开发服务器，持续输出到 `dist/` |
| `pnpm build` | `tsc` 类型检查 + 构建 + 产物校验 |
| `pnpm build:fast` | 跳过 `tsc`，只构建 + 校验（类型错误不阻塞加载） |
| `pnpm verify:dist` | 只校验已有 `dist/` |
| `pnpm test` | Vitest 单元测试（`__tests__/`） |
| `pnpm prod` | 校验 GA 配置 → 构建 → 打包 zip（发版用） |