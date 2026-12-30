# 娃衣灵感雷达 · 纯云端部署 & iPhone 3 秒收图指南

本工作台完全沿用「GitHub Pages 静态 PWA + Antigravity 每日 08:00 云端巡航」架构，电脑关机也能每天自动更新，并支持 iPhone 刷小红书 / Ins / X 3 秒收图直传云端。

## 1. iPhone 添加到主屏幕
用 iPhone Safari 打开 `https://disaevr.github.io/doll-workbench/` → 点底部「分享」→「添加到主屏幕」，即可作为独立 App 使用。

## 2. 开启 iPhone 美图直传 GitHub 云端（可选）
1. 在 GitHub 生成一个仅限 `disaevr/doll-workbench` 仓库 `Contents: Read and write` 权限的 Fine-grained Token。
2. 在工作台底部「⚙️ 雷达」里填入 Token 并保存（仅存在本机浏览器，不入公开代码）。
3. 以后点底部红色「➕ 存美图」选图，会自动压缩到 ~100KB、提取 5 色杂志色卡并直传 `assets/user/` 与 `user_looks.json`。

## 3. 配 iPhone「轻点背面两下」极速收图
打开 iPhone「快捷指令」App → 新建快捷指令 → 添加「打开 URL」填入 `https://disaevr.github.io/doll-workbench/#add` → 绑定「设置 → 辅助功能 → 触控 → 轻点背面 → 轻点两下」。
