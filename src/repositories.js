export const PERSONAL_OWNER = 'techdou';
export const ORGANIZATION_OWNER = 'techdou-cli';
export const ORGANIZATION_ID = 365193178;
export const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

// 迁移清单中 42 个原始仓库的 GitHub REST ID，含旧版按 topic 发现的仓库。
const legacyIds = new Map(Object.entries({
  'agnes-ai-generation-skill': 1303806727,
  'ai-promo-video': 1314273287,
  'boson-ai-skill': 1301321386,
  'cf-ops': 1403450562,
  'chinese-professional-docx': 1444142049,
  'classroom-annotator': 1336353065,
  'codex-delegate': 1363041597,
  'coze-ai-models': 1363041320,
  'developing-coze-apps': 1336368585,
  'dou-ai-course-video': 1329109098,
  'dou-tone': 1371415861,
  'douip-illustrations': 1314275087,
  'download-paper-collection': 1314275702,
  'edu-image-prompt': 1286888154,
  'feishu-bitable': 1403450712,
  'gemini-delegate': 1363041732,
  'html-asset-toolkit': 1265331407,
  'image2-api': 1298842382,
  'interactive-doc-builder': 1314274813,
  'koubo-clean': 1329109175,
  'md-image-uploader': 1294025083,
  'media-transcribe': 1329109251,
  'mimo-audio-skill': 1286887980,
  'mono-diagram': 1286888065,
  'objstore': 1304602275,
  'omml-formula-skill': 1290163503,
  'paper-reading': 1314272904,
  'pet-reskin': 1270871180,
  'poly-tts': 1344240164,
  'ppt-studio': 1377223201,
  'qqmusic-decrypt': 1363041475,
  'relay-studio-media': 1336372200,
  'remotion-video': 1299548053,
  'remove-checkerboard': 1314274969,
  'research-paper-hub': 1375690899,
  'research-visual-analytics': 1393366418,
  'surge-publish': 1304250265,
  'typora-html-enhancer': 1286888102,
  'visualization-innovation': 1393365522,
  'whiteboard-video': 1314273706,
  'wsl-operations': 1403450329,
  'zcode-delegate': 1434706663
}));

export const repositoryOwner = (repo) => repo.split('/')[0].toLowerCase();
export const isRepositoryId = (id) => Number.isSafeInteger(id) && id > 0;
export const isPublicRepository = (item) => item.private === false && (item.visibility === undefined || item.visibility === 'public');

export function isAllowedRepository(repo, organizationId = ORGANIZATION_ID) {
  if (typeof repo !== 'string' || !REPOSITORY.test(repo)) return false;
  const owner = repositoryOwner(repo);
  return owner === PERSONAL_OWNER || (owner === ORGANIZATION_OWNER && isRepositoryId(organizationId));
}

export function isTrustedRepository(repo, ownerId, organizationId = ORGANIZATION_ID) {
  return isAllowedRepository(repo, organizationId) && (repositoryOwner(repo) === PERSONAL_OWNER || ownerId === organizationId);
}

export function legacyRepositoryId(repo) {
  const [owner, name] = repo.toLowerCase().split('/');
  return owner === PERSONAL_OWNER ? legacyIds.get(name) : undefined;
}

export function sameRepository(repo, repositoryId, source, organizationId) {
  if (!isAllowedRepository(repo, organizationId) || !isTrustedRepository(source.repo, source.ownerId, organizationId)) return false;
  const expected = repositoryId ?? legacyRepositoryId(repo);
  if (expected !== undefined) return source.repositoryId === expected;
  const requested = repo.toLowerCase();
  return source.repo.toLowerCase() === requested || (isRepositoryId(source.repositoryId) && source.relocatedFrom?.toLowerCase() === requested);
}
