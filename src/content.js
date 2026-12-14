const BADGE_CLASS = "ratemysjtu-badge";
const BADGE_LOW_CLASS = "ratemysjtu-badge-low";
const BADGE_NONE_CLASS = "ratemysjtu-badge-none";
const BADGE_EMPTY_CLASS = "ratemysjtu-empty";
const MARKED_ATTR = "data-ratemysjtu-marked";

const COURSE_HEADER_RE = /课程(名称|名)?|kcmc|course/i;
const TEACHER_HEADER_RE = /教师|老师|任课|skjs|teacher|instructor/i;
const COURSE_FIELD_RE = /kcmc|course.?name|课程/i;

// 自主选课（zzxkyzb）是“课程主行 + 展开的教学班子行”两级结构：
// 主行没有教师，标注时必须跳过主行，否则会重复标注。
// 推荐选课（tjxkbkk）等页面每一行本身就是一门课/一个教学班，
// 没有主行可依赖，只能逐行就近读取课程名与教师。
const PAGE_KIND = detectPageKind();
const PERMISSIVE_ROWS = PAGE_KIND !== "zzxk";

const NAME_NODE_SELECTOR = [
  "[class*='kcmc' i]",
  "[name*='kcmc' i]",
  "[id*='kcmc' i]",
  "[data-field*='kcmc' i]",
  "[aria-describedby*='kcmc' i]",
  "[aria-label*='课程']"
].join(",");

const TEACHER_NODE_SELECTOR = [
  "[class*='jsxm' i]",
  "[name*='jsxm' i]",
  "[id*='jsxm' i]",
  "[class*='jsmc' i]",
  "[data-field*='jsxm' i]",
  "[aria-describedby*='jsxm' i]",
  "[aria-describedby*='jsmc' i]",
  "[aria-describedby*='teacher' i]",
  "[class*='teacher' i]",
  "[aria-label*='教师']",
  "[aria-label*='老师']"
].join(",");

const TEACHER_TITLE_RE = /(教授|副教授|讲师|助教|研究员|副研究员|助理研究员|高级工程师|工程师|实验师|院士|老师|教师|博导|硕导)/g;
const NON_COURSE_TEXT_RE = /周[一二三四五六日天]|第\s*\d+\s*节|\d{1,2}:\d{2}|学分|容量|已选|待选|选课|上课|地点|校区|教学楼|状态|备注|课程类别|课程性质|考核方式|开课|学期/;
const COURSE_CODE_PAREN_RE = /[（(]\s*([A-Z]{2,5}[A-Z0-9]{3,8})\s*[)）]/;
const CLASS_CODE_RE = /([A-Z]{2,5}[A-Z0-9]{3,8})-\d{1,3}/;

let ratingIndex = {};
let ratingKeys = new Set();
let codeToCourse = {};
let teacherIndex = new Map();
let annotateTimer = 0;

init();

async function init() {
  const data = await chrome.runtime.sendMessage({ type: "GET_RATINGS" });
  updateRatings(data?.ratings ?? {}, data?.courses ?? []);
  annotatePage();

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes.ratings) return;
    updateRatings(
      changes.ratings.newValue ?? {},
      changes.courses?.newValue ?? []
    );
    clearBadges();
    annotatePage();
  });

  const observer = new MutationObserver(scheduleAnnotate);
  observer.observe(document.body, { childList: true, subtree: true });
}

function updateRatings(nextRatings, nextCourses) {
  ratingIndex = nextRatings || {};
  ratingKeys = new Set(Object.keys(ratingIndex));
  codeToCourse = {};
  for (const course of (nextCourses || [])) {
    if (course.code && course.name) {
      codeToCourse[course.code.toUpperCase()] = course.name;
    }
  }

  // 教师 -> 评分记录，供“无评分”链接做精确匹配，避免每行都全量遍历。
  teacherIndex = new Map();
  for (const rating of Object.values(ratingIndex)) {
    if (!rating || !Array.isArray(rating.teachers)) continue;
    for (const teacher of rating.teachers) {
      const key = normalizeText(teacher);
      if (!key) continue;
      const list = teacherIndex.get(key);
      if (list) list.push(rating);
      else teacherIndex.set(key, [rating]);
    }
  }
}

function scheduleAnnotate() {
  window.clearTimeout(annotateTimer);
  annotateTimer = window.setTimeout(annotatePage, 200);
}

function annotatePage() {
  if (!ratingKeys.size) {
    showEmptyStateOnce();
    return;
  }

  document.querySelector(`.${BADGE_EMPTY_CLASS}`)?.remove();

  const localCodeMap = buildLocalCodeMap();
  annotateSubRows(localCodeMap);
  annotateTables();
  annotateGridLikeRows();
  annotateLooseCourseNodes();
  if (PERMISSIVE_ROWS) annotateFlatContainers();
}

function buildLocalCodeMap() {
  const localCodeMap = { ...codeToCourse };

  // Scan ALL elements for (CODE) CourseName patterns, not just table rows
  const allElements = document.querySelectorAll("td, th, span, div, a, li, h1, h2, h3, h4, h5, h6, p, label");
  for (const el of allElements) {
    // 大容器一定不是映射来源（要的是单元格里的“(编码) 课程名”），
    // 跳掉它们能明显减少推荐选课这类长列表页面的扫描开销
    if (el.childElementCount > 60) continue;

    const text = (el.textContent || "").trim();
    const match = text.match(/\(([A-Z]{2,5}[A-Z0-9]{3,8})\)\s*(.+)/);
    if (!match) continue;

    const code = match[1].toUpperCase();
    if (localCodeMap[code]) continue;

    // Extract course name from the text after the code
    let rest = match[2];
    // Strip our own badges
    rest = rest.replace(/\s*⭐\s*\d+(\.\d+)?/g, "").trim();
    // Stop at common delimiters
    rest = rest.split(/\s{2,}| {2,}|\t|\n|- \d|教学班|学分|状态/)[0].trim();
    if (rest.length >= 2 && rest.length <= 60) {
      localCodeMap[code] = rest;
      console.log("[RateMySJTU] 映射:", code, "→", rest);
    }
  }

  console.log("[RateMySJTU] 编码映射:", Object.keys(localCodeMap).length, "条");
  return localCodeMap;
}

function findParentCourseName(subRow, targetCode) {
  // Walk up DOM to find course name in a nearby parent container
  let el = subRow.parentElement;
  for (let depth = 0; depth < 8 && el && el !== document.body; depth += 1) {
    const text = (el.textContent || "").trim();
    const match = text.match(/\(([A-Z]{2,5}[A-Z0-9]{3,8})\)\s*(.+)/);
    if (match && match[1].toUpperCase() === targetCode) {
      let name = match[2].replace(/\s*⭐\s*\d+(\.\d+)?/g, "").trim();
      name = name.split(/\s{2,}| {2,}|\t|\n|- \d|教学班|学分|状态/)[0].trim();
      if (name.length >= 2 && name.length <= 60) return name;
    }
    el = el.parentElement;
  }
  return null;
}

function annotateSubRows(localCodeMap) {
  const candidateRows = document.querySelectorAll("tr, .datagrid-row, [role='row']");
  let annotated = 0;

  for (const row of candidateRows) {
    if (row.querySelector("th")) continue;
    if (isMainCourseRow(row)) continue;

    const rowText = row.textContent || "";
    const classMatch = rowText.match(/([A-Z]{2,5}[A-Z0-9]{3,8})-\d{1,3}/);
    const bracketTeacher = rowText.match(/【(.+?)】/);

    if (!classMatch || !bracketTeacher) continue;

    const courseCode = classMatch[1].toUpperCase();
    let courseName = localCodeMap[courseCode];

    if (!courseName) {
      // Try to find course name from parent DOM context
      courseName = findParentCourseName(row, courseCode);
      if (courseName) {
        localCodeMap[courseCode] = courseName;
        console.log("[RateMySJTU] 父级映射:", courseCode, "→", courseName);
      }
    }

    if (!courseName) {
      // 推荐选课等页面的教学班行自带课程名称单元格，先从本行读取
      const ownNode = findFlatNameNode(row);
      const ownName = ownNode ? extractCourseName(ownNode) : "";
      if (looksLikeStrictCourseName(ownName)) {
        courseName = ownName;
        localCodeMap[courseCode] = ownName;
      }
    }

    if (!courseName) {
      console.log("[RateMySJTU] 子行未找到课程:", courseCode);
      continue;
    }

    const teacherName = bracketTeacher[1].trim();
    const ratings = findRatings(courseName, [teacherName]);

    const cells = [...row.querySelectorAll("td, [role='gridcell']")];
    const teacherCell = cells.find((cell) => cell.textContent.includes("【"));
    if (!teacherCell) continue;

    if (ratings.length) {
      appendBadges(teacherCell, ratings, "subRow");
    } else {
      appendNoRatingBadge(teacherCell, courseName, courseCode, teacherName);
    }
    annotated += 1;
  }

  console.log("[RateMySJTU] 子行标注:", annotated, "条");
}

function annotateTables() {
  for (const table of document.querySelectorAll("table")) {
    const columns = detectColumns(table);

    for (const row of table.querySelectorAll("tbody tr, tr")) {
      if (row.querySelector("th")) continue;
      if (isMainCourseRow(row)) continue;

      const cells = [...row.children];
      const rowText = row.textContent || "";

      // Skip sub-rows (already handled by annotateSubRows)
      if (rowText.match(/([A-Z]{2,5}[A-Z0-9]{3,8})-\d{1,3}/) && rowText.match(/【(.+?)】/)) continue;

      if (columns.name < 0) continue;
      const nameCell = cells[columns.name];
      if (!nameCell || nameCell.hasAttribute(MARKED_ATTR)) continue;

      const courseName = extractCourseName(nameCell);
      if (!courseName) continue;

      const teacherCell = columns.teacher >= 0 ? cells[columns.teacher] : null;
      const teacherName = teacherCell
        ? cleanText(teacherCell)
        : extractTeacherFromRow(row);

      if (!teacherName) continue;

      const ratings = findRatings(courseName, [teacherName]);
      if (!ratings.length) continue;

      appendBadges(teacherCell || nameCell, ratings, "table");
    }
  }
}

function annotateGridLikeRows() {
  const rows = document.querySelectorAll(".ui-jqgrid tr, .datagrid-row, [role='row']");
  for (const row of rows) {
    if (!(row instanceof HTMLElement) || row.hasAttribute(MARKED_ATTR)) continue;
    if (isMainCourseRow(row)) continue;
    const nameNode = findCourseNodeInRow(row);
    if (!nameNode || nameNode.hasAttribute(MARKED_ATTR)) continue;

    const courseName = extractCourseName(nameNode);
    const teacherName = extractTeacherFromRow(row);
    const ratings = findRatings(courseName, teacherName ? [teacherName] : []);
    if (ratings.length) {
      appendBadges(nameNode, ratings, "grid");
      row.setAttribute(MARKED_ATTR, "true");
    }
  }
}

function annotateLooseCourseNodes() {
  const selector = [
    "[name*='kcmc' i]",
    "[id*='kcmc' i]",
    "[data-field*='kcmc' i]",
    "[aria-label*='课程']"
  ].join(",");

  for (const node of document.querySelectorAll(selector)) {
    if (!(node instanceof HTMLElement) || node.hasAttribute(MARKED_ATTR)) continue;
    if (node.querySelector(`.${BADGE_CLASS}`)) continue;

    const parentRow = node.closest("tr, .datagrid-row, [role='row']");
    if (parentRow) {
      if (isMainCourseRow(parentRow)) continue;
      if (parentRow.querySelector(`[${MARKED_ATTR}]`)) continue;
    }

    const courseName = extractCourseName(node);
    if (!looksLikeCourseName(courseName)) continue;

    // Skip if the node itself looks like a main course row
    if (isMainCourseRow(node)) continue;

    const teacherName = closestRowTeacher(node);
    const ratings = findRatings(courseName, teacherName ? [teacherName] : []);
    if (ratings.length) appendBadges(node, ratings, "loose");
  }
}

// ---------------------------------------------------------------
// 逐行模式（推荐选课等页面）
// 每一行就是一门课或一个教学班：在本行里找课程名 + 教师，直接标注。
// 只在非自主选课页启用，自主选课页的既有逻辑完全不变。
// ---------------------------------------------------------------
function annotateFlatContainers() {
  const containers = collectFlatContainers();
  if (!containers.length) return;

  let pageHasTeacher = false;
  for (const node of containers) {
    if (rowTeacherInfo(node)) {
      pageHasTeacher = true;
      break;
    }
  }

  let annotated = 0;
  for (const node of containers) {
    if (annotateFlatContainer(node, pageHasTeacher)) annotated += 1;
  }

  console.log("[RateMySJTU] 逐行标注:", annotated, "条");
}

function collectFlatContainers() {
  const seen = new Set();
  const containers = [];
  const push = (node) => {
    if (!(node instanceof HTMLElement) || seen.has(node)) return;
    seen.add(node);
    containers.push(node);
  };

  for (const row of document.querySelectorAll("tr, [role='row'], .jqgrow, .datagrid-row")) {
    if (row.querySelector("th")) continue;
    // 行里还套着行的（jqGrid 子表 / 嵌套表格）只处理最内层，避免主行重复标注
    if (row.querySelector("tr, [role='row']")) continue;
    push(row);
  }

  // 非表格（卡片式）布局：以课程名节点最近的“卡片”为单位
  for (const node of document.querySelectorAll(NAME_NODE_SELECTOR)) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.closest("tr, [role='row'], .jqgrow, .datagrid-row")) continue;
    push(closestCardContainer(node));
  }

  return containers;
}

function annotateFlatContainer(node, pageHasTeacher) {
  if (node.hasAttribute(MARKED_ATTR)) return false;
  if (node.querySelector(`.${BADGE_CLASS}`)) return false;

  const nameNode = findFlatNameNode(node);
  if (!nameNode) return false;

  const courseName = extractCourseName(nameNode);
  if (!looksLikeCourseName(courseName)) return false;

  const teacher = rowTeacherInfo(node, nameNode);
  let ratings = [];

  if (teacher) {
    // 行内有教师：必须按“课程 + 教师”精确匹配，否则会张冠李戴
    ratings = findRatings(courseName, teacher.names);
  } else if (!pageHasTeacher) {
    // 整页都没有教师信息，才退化成课程整体评分
    ratings = markCourseLevel(findRatings(courseName, []));
  } else {
    return false;
  }

  const target = (teacher && teacher.node) || nameNode;

  if (ratings.length) {
    appendBadges(target, ratings, "flat");
    node.setAttribute(MARKED_ATTR, "true");
    return true;
  }

  if (teacher) {
    appendNoRatingBadge(target, courseName, findCourseCode(node), teacher.names.join("、"));
    node.setAttribute(MARKED_ATTR, "true");
    return true;
  }

  return false;
}

function findFlatNameNode(node) {
  for (const candidate of node.querySelectorAll(NAME_NODE_SELECTOR)) {
    if (!(candidate instanceof HTMLElement)) continue;
    if (looksLikeCourseName(extractCourseName(candidate))) return candidate;
  }

  if (node.tagName === "TR") {
    const table = node.closest("table");
    if (table) {
      const columns = detectColumns(table);
      const cell = columns.name >= 0 ? node.children[columns.name] : null;
      if (cell instanceof HTMLElement && looksLikeCourseName(extractCourseName(cell))) return cell;
    }
  }

  for (const cell of node.querySelectorAll("td, [role='gridcell']")) {
    if (cell.querySelector(TEACHER_NODE_SELECTOR)) continue;
    if (looksLikeStrictCourseName(extractCourseName(cell))) return cell;
  }

  return null;
}

// 一行里的教师信息：优先 【姓名】，其次字段名（jsxm/jsxmzc…），最后表头列。
function rowTeacherInfo(node, nameNode) {
  const bracket = (node.textContent || "").match(/【([^】]{1,40})】/);
  if (bracket) {
    const names = pickTeacherNames(bracket[1]);
    if (names.length) return { names, node: findBracketHost(node) || node };
  }

  for (const candidate of node.querySelectorAll(TEACHER_NODE_SELECTOR)) {
    if (!(candidate instanceof HTMLElement) || candidate === nameNode) continue;
    if (nameNode && nameNode.contains(candidate)) continue;
    const names = pickTeacherNames(cleanText(candidate));
    if (names.length) return { names, node: candidate };
  }

  if (node.tagName === "TR") {
    const table = node.closest("table");
    if (table) {
      const columns = detectColumns(table);
      const cell = columns.teacher >= 0 ? node.children[columns.teacher] : null;
      if (cell instanceof HTMLElement && cell !== nameNode) {
        const names = pickTeacherNames(cleanText(cell));
        if (names.length) return { names, node: cell };
      }
    }
  }

  return null;
}

// 找出真正“直接”承载 【姓名】 文本的元素，让徽章贴在教师旁边
function findBracketHost(node) {
  for (const el of node.querySelectorAll("*")) {
    if (!(el instanceof HTMLElement)) continue;
    for (const child of el.childNodes) {
      if (child.nodeType === 3 && /【[^】]{1,40}】/.test(child.nodeValue || "")) return el;
    }
  }
  return null;
}

function closestCardContainer(node) {
  let el = node.parentElement;
  for (let depth = 0; depth < 4 && el && el !== document.body; depth += 1) {
    const text = el.textContent || "";
    if (text.length <= 800 &&
        (/【[^】]{1,40}】/.test(text) || el.querySelector(TEACHER_NODE_SELECTOR))) {
      return el;
    }
    el = el.parentElement;
  }

  const fallback = node.parentElement ? node.parentElement.parentElement : null;
  return fallback && fallback !== document.body ? fallback : null;
}

function findCourseCode(node) {
  const text = node.textContent || "";
  const paren = text.match(COURSE_CODE_PAREN_RE);
  if (paren) return paren[1].toUpperCase();
  const klass = text.match(CLASS_CODE_RE);
  return klass ? klass[1].toUpperCase() : "";
}

function pickTeacherNames(value) {
  const parts = splitTeachers(value);
  const names = [];
  for (const part of parts) {
    if (looksLikeTeacherName(part)) names.push(part);
  }
  return names;
}

function looksLikeTeacherName(value) {
  let text = String(value ?? "").normalize("NFKC");
  text = text.replace(/[（(\[【][^）)\]】]*[）)\]】]/g, " ");
  text = text.replace(TEACHER_TITLE_RE, " ");
  text = text.replace(/[\s\u00a0·]+/g, "");
  if (!text) return false;
  if (/^[\u4e00-\u9fa5]{2,6}$/.test(text)) return true;
  if (/^[A-Za-z][A-Za-z.'-]{1,30}$/.test(text)) return true;
  return false;
}

// 没有字段名可依赖时，只接受“一定像课程名”的文本
function looksLikeStrictCourseName(value) {
  const text = String(value ?? "").trim();
  if (!looksLikeCourseName(text)) return false;
  if (!/[\u4e00-\u9fa5]/.test(text)) return false;
  if (NON_COURSE_TEXT_RE.test(text)) return false;
  return true;
}

function markCourseLevel(ratings) {
  const marked = [];
  for (const rating of ratings) marked.push({ ...rating, courseLevel: true });
  return marked;
}

function detectPageKind() {
  const path = String(location.pathname || "").toLowerCase();
  if (path.includes("zzxkyzb")) return "zzxk";
  if (path.includes("tjxkbkk")) return "tjxk";
  return "other";
}

function detectColumns(table) {
  const rows = [...table.querySelectorAll("tr")].slice(0, 5);
  for (const row of rows) {
    const headers = [...row.children].map((cell) => cleanText(cell));
    const name = headers.findIndex((text) => COURSE_HEADER_RE.test(text));
    if (name >= 0) {
      return {
        name,
        teacher: headers.findIndex((text) => TEACHER_HEADER_RE.test(text))
      };
    }
  }
  return { name: -1, teacher: -1 };
}

function findCourseNodeInRow(row) {
  const direct = row.querySelector("[name*='kcmc' i], [id*='kcmc' i], [data-field*='kcmc' i], [aria-label*='课程']");
  if (direct instanceof HTMLElement) return direct;

  const cells = [...row.querySelectorAll("td, [role='gridcell']")];
  return cells.find((cell) => looksLikeCourseName(extractCourseName(cell))) ?? null;
}

function extractCourseName(node) {
  const text = cleanText(node)
    .replace(/^\[[^\]]+\]/, "")
    .replace(/^[（(]\s*[A-Z]{2,5}[A-Z0-9]{3,8}\s*[)）]\s*/, "")
    .replace(/^[A-Z]{2,5}[A-Z0-9]{3,8}[\s\-—_]+(?=[\u4e00-\u9fa5])/, "")
    .replace(/^课程(名称|名)?[:：]/, "")
    .replace(/\s*⭐\s*\d+(\.\d+)?$/, "")
    .trim();

  if (looksLikeCourseName(text)) return text;

  const attrs = ["title", "data-title", "data-original-title", "value"];
  for (const attr of attrs) {
    const value = node.getAttribute?.(attr);
    if (looksLikeCourseName(value)) return value.trim();
  }

  return text;
}

function extractTeacherFromRow(row) {
  const rowText = row.textContent || "";
  const bracketMatch = rowText.match(/【(.+?)】/);
  if (bracketMatch) return bracketMatch[1].trim();

  const teacherNode = row.querySelector("[name*='js' i], [id*='js' i], [data-field*='js' i], [aria-label*='教师']");
  return teacherNode ? cleanText(teacherNode) : "";
}

function isMainCourseRow(row) {
  const text = (row.textContent || "").trim();
  if (/\([A-Z]{2,5}[A-Z0-9]{3,8}\)/.test(text)) return true;
  // Bare course code without sub-row markers (no CODE-NN, no 【】)
  if (/[A-Z]{2,5}[A-Z0-9]{3,8}/.test(text) &&
      !/[A-Z]{2,5}[A-Z0-9]{3,8}-\d{1,3}/.test(text) &&
      !/【/.test(text)) return true;
  return false;
}

function closestRowTeacher(node) {
  const row = node.closest("tr, .datagrid-row, [role='row']");
  return row ? extractTeacherFromRow(row) : "";
}

function findRatings(courseName, teacherNames) {
  const nameKey = normalizeText(courseName);
  if (!nameKey) return [];

  const rawCandidates = teacherNames.flatMap((t) => splitTeachers(t)).filter(Boolean);
  const seen = new Set();
  const results = [];
  const hasTeacher = rawCandidates.length > 0;

  for (const rawTeacher of rawCandidates) {
    const teacherKey = normalizeText(rawTeacher);
    if (!teacherKey) continue;
    const rating = ratingIndex[`${nameKey}::${teacherKey}`];
    if (rating && !seen.has(rating)) {
      seen.add(rating);
      results.push({ ...rating, matchedTeacher: rawTeacher });
    }
  }

  if (results.length > 0) return results;

  // Only use course-level or fuzzy matching when NO teacher was specified
  if (!hasTeacher) {
    const exact = ratingIndex[nameKey];
    if (exact) return [exact];

    const fuzzy = fuzzyFind(nameKey);
    if (fuzzy) return [fuzzy];
  }

  return [];
}

function fuzzyFind(nameKey) {
  if (nameKey.length < 6) return null;
  for (const key of ratingKeys) {
    if (key.includes("::")) continue;
    if (key === nameKey) return ratingIndex[key];
    // Require substantial overlap: one must contain the other and length ratio ≥ 0.6
    if ((key.includes(nameKey) || nameKey.includes(key)) &&
        Math.min(key.length, nameKey.length) / Math.max(key.length, nameKey.length) >= 0.6) {
      return ratingIndex[key];
    }
  }
  return null;
}

function appendBadges(target, ratings, source) {
  if (!ratings.length) return;
  if (target.querySelector(`.${BADGE_CLASS}`)) return;

  const preview = (target.textContent || "").replace(/\s+/g, " ").trim().substring(0, 60);
  console.log("[RateMySJTU] 标注 [" + (source || "?") + "]:", preview, "→", ratings.map((r) => r.score).join(","));

  target.appendChild(document.createTextNode(" "));

  const showTeacher = ratings.length > 1;

  for (const rating of ratings) {
    const badge = document.createElement("a");
    badge.className = `${BADGE_CLASS}${rating.score < 3.5 ? ` ${BADGE_LOW_CLASS}` : ""}`;
    const levelNote = rating.courseLevel ? "课程整体评分（页面未标出教师）— " : "";
    badge.title = levelNote + buildTitle(rating) + " — 点击查看选课社区详情";
    const teacherLabel = showTeacher && rating.matchedTeacher
      ? `${rating.matchedTeacher} `
      : "";
    badge.textContent = `⭐ ${teacherLabel}${Number(rating.score).toFixed(1)}`;

    if (rating.id) {
      badge.href = `https://course.sjtu.plus/course/${rating.id}`;
      badge.target = "_blank";
      badge.rel = "noopener noreferrer";
    } else {
      badge.style.cursor = "default";
      badge.style.textDecoration = "none";
    }

    target.appendChild(badge);
  }

  target.setAttribute(MARKED_ATTR, "true");
}

function appendNoRatingBadge(target, courseName, courseCode, teacherName) {
  if (target.querySelector(`.${BADGE_CLASS}`)) return;

  const courseId = findNoRatingCourseId(courseName, courseCode, teacherName);

  const badge = document.createElement(courseId ? "a" : "span");
  badge.className = `${BADGE_CLASS} ${BADGE_NONE_CLASS}`;
  badge.textContent = "无评分";

  if (courseId) {
    badge.href = `https://course.sjtu.plus/course/${courseId}`;
    badge.target = "_blank";
    badge.rel = "noopener noreferrer";
    badge.title = "点击查看选课社区详情";
  }

  target.appendChild(document.createTextNode(" "));
  target.appendChild(badge);
  target.setAttribute(MARKED_ATTR, "true");
}

// Find the course page for THIS teacher only. A course code like FL2202 is
// shared by multiple teachers, so matching by code alone would jump to a
// different teacher teaching the same course (e.g. 沈亚丽 → 王哲希).
function findNoRatingCourseId(courseName, courseCode, teacherName) {
  if (!courseName) return null;

  const teacherKeys = splitTeachers(teacherName)
    .map(normalizeText)
    .filter(Boolean);
  if (!teacherKeys.length) return null;

  const nameKey = normalizeText(courseName);
  const upperCode = courseCode ? courseCode.toUpperCase() : "";

  for (const teacherKey of teacherKeys) {
    for (const rating of (teacherIndex.get(teacherKey) || [])) {
      const codeMatches = upperCode && rating.code?.toUpperCase() === upperCode;
      const nameMatches = normalizeText(rating.name) === nameKey;
      if ((codeMatches || nameMatches) && rating.id) return rating.id;
    }
  }

  return null;
}

function buildTitle(rating) {
  const teacherText = rating.teachers?.length ? ` - ${rating.teachers.join("、")}` : "";
  const countText = rating.ratingCount ? `，${rating.ratingCount} 条点评` : "";
  return `${rating.name}${teacherText}${countText}`;
}

function clearBadges() {
  document.querySelectorAll(`.${BADGE_CLASS}`).forEach((badge) => badge.remove());
  document.querySelectorAll(`[${MARKED_ATTR}]`).forEach((node) => node.removeAttribute(MARKED_ATTR));
}

function showEmptyStateOnce() {
  if (document.querySelector(`.${BADGE_EMPTY_CLASS}`)) return;
  const hint = document.createElement("div");
  hint.className = BADGE_EMPTY_CLASS;
  hint.textContent = "RateMySJTU：暂无本地评分数据，请在插件弹窗中刷新。";
  document.documentElement.appendChild(hint);
  window.setTimeout(() => hint.remove(), 6000);
}

function looksLikeCourseName(value) {
  const text = String(value ?? "").trim();
  if (text.length < 2 || text.length > 80) return false;
  if (COURSE_FIELD_RE.test(text)) return false;
  if (/^\d+(\.\d+)?$/.test(text)) return false;
  return /[\u4e00-\u9fa5A-Za-z]/.test(text);
}

function cleanText(node) {
  if (!node) return "";
  return [...node.childNodes]
    .filter((child) => !(child instanceof HTMLElement && child.classList.contains(BADGE_CLASS)))
    .map((child) => child.textContent ?? "")
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function splitTeachers(value) {
  return String(value ?? "")
    .split(/[,，、/;\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[（(【\[].*?[）)】\]]/g, "")
    .trim()
    .toLowerCase();
}
