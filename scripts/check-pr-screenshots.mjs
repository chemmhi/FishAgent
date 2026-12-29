import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const UI_FILE_PATTERN = /^apps\/web\/(?:src\/.*\.(?:tsx|css|html|svg)|index\.html)$/i;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[^.]+$/i;
const MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\(\s*(https?:\/\/[^\s)]+|[^\s)]+\.(?:png|jpe?g|webp|gif))\s*\)/gi;
const HTML_IMAGE_PATTERN = /<img\b[^>]*\bsrc=["']\s*(https?:\/\/[^"'\s]+|[^"'\s]+\.(?:png|jpe?g|webp|gif))\s*["'][^>]*>/gi;

export function isUiChangedFile(filePath) {
  const normalized = String(filePath ?? '').trim().replace(/\\/g, '/');
  if (!normalized || TEST_FILE_PATTERN.test(normalized)) return false;
  return UI_FILE_PATTERN.test(normalized);
}

export function extractImageRefs(body) {
  const text = String(body ?? '');
  const refs = new Set();
  for (const match of text.matchAll(MARKDOWN_IMAGE_PATTERN)) {
    if (match[1]) refs.add(match[1]);
  }
  for (const match of text.matchAll(HTML_IMAGE_PATTERN)) {
    if (match[1]) refs.add(match[1]);
  }
  return [...refs];
}

export function validatePrScreenshots({ body, changedFiles }) {
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  const uiFiles = files.filter(isUiChangedFile);
  const images = extractImageRefs(body);
  const requiredCount = uiFiles.length > 0 ? 2 : 1;

  if (images.length < requiredCount) {
    if (uiFiles.length > 0) {
      return {
        ok: false,
        uiFiles,
        images,
        reason: `本次 PR 修改了 ${uiFiles.length} 个前端 UI 文件（如 ${uiFiles.slice(0, 3).join(', ')}），按 AGENTS.md 规范必须至少附上 2 张截图（受影响页面 UI 截图 + 全部测试通过截图），当前仅检测到 ${images.length} 张。请通过 GitHub PR 描述粘贴图片或使用 gh pr create --attach 补充截图。`,
      };
    }
    return {
      ok: false,
      uiFiles,
      images,
      reason: `按 AGENTS.md 规范，创建 PR 时必须附上全部测试用例通过的截图（当前检测到 0 张图片）。请通过 GitHub PR 描述粘贴图片或使用 gh pr create --attach 补充截图。`,
    };
  }

  return { ok: true, uiFiles, images };
}

function main() {
  const body = process.env.PR_BODY ?? '';
  const baseRef = (process.env.GITHUB_BASE_REF ?? 'main').trim() || 'main';
  const changedOutput = process.env.CHANGED_FILES ?? execFileSync(
    'git',
    ['diff', '--name-only', `origin/${baseRef}...HEAD`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const changedFiles = changedOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const result = validatePrScreenshots({ body, changedFiles });
  if (!result.ok) {
    process.stderr.write(`[pr-screenshots] FAIL: ${result.reason}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `[pr-screenshots] PASS: detected ${result.images.length} screenshot(s) (uiFiles=${result.uiFiles.length})\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
