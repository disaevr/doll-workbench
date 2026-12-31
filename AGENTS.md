# 娃衣灵感雷达 · 云端自动发布规范（disaevr/doll-workbench）

每次每日 08:00 云端巡航完成内容更新后，请严格按以下发布流程确保改动**自动合入 `main` 并触发 GitHub Pages 上线**（严禁只停留在 Open PR 状态）：

1. **严禁覆盖用户数据**：绝对不要删除、清空或覆盖 `user_looks.json` 与 `assets/user/` 目录下的任何文件。
2. **语法与路径校验**：推送前务必使用 `node -e` 校验 `data.js` 语法合法，并核实新增的 `assets/YYYY-MM-DD/*` 图片文件均存在。
3. **自动发布到 `main`（兼容沙箱直推限制）**：
   - 先尝试 `git push origin main`。
   - 若直接推送 `main` 被环境策略返回 `HTTP 403`，**不要停在未合并的 PR**，立刻执行自动合并闭环：
     1. 推送到日期分支：`git checkout -b chore/daily-doll-radar-YYYY-MM-DD && git push -u origin HEAD`
     2. 创建并立刻自动 Squash 合并 PR：
        ```bash
        PR_URL=$(gh pr create --base main --title "chore: daily doll radar YYYY-MM-DD" --body "每日 08:00 娃衣灵感雷达自动巡航更新")
        gh pr merge "${PR_URL}" -R disaevr/doll-workbench --squash --delete-branch
        ```
     3. 如 `gh pr merge` 因 GraphQL 返回 403，改用 REST API 完成合并：
        `gh api -X PUT "repos/disaevr/doll-workbench/pulls/${PR_NUMBER}/merge" -f merge_method=squash`
   - 合并后确认 `main` 已包含最新提交，触发 GitHub Pages 自动构建发布。
