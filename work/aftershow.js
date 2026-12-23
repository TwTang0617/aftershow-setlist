"use strict";

const get = (id) => document.getElementById(id);
const storageKey = "aftershow.performances.v1";
const makeId = () => globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2);
let library = readLibrary();
let active = null;
let activeTrack = null;
let image = null;
let imageURL = "";
let importedImageURL = "";
let draggedId = null;
let toastTimer;
let ocrScript;
const ocrOrigin = "http://127.0.0.1:18746";

const aiPrompt = `请直接阅读我附上的演出曲目海报，整理为 JSON，供「散场以后」导入。
双栏先读左栏从上到下，再读右栏从上到下。右栏没有新 Part 标记时，沿用左栏末尾的 Part。每次出现的曲目单独保留，包括返场重唱。
只收录图上确实出现的内容。忽略水印、票务、VCR、Talking、游戏、舞台指令及 Part 标题本身。将明确列出的演出曲目设为 main。N 选 1、观众点歌池、备选曲目设为 candidate，逐首拆开。只写「点歌1」等无曲名的占位一律忽略。看不清、分隔不明确，或无法判断是不是曲目的设为 review，保留印刷文字，不自行补歌或给链接。
不要把海报当成实际演出或联网查询结果。曲名和特别备注分开。主办演出艺人写到 eventArtist，只有明确知道曲目对应的查找艺人才填 searchArtist，否则留空。
只输出一个 JSON 对象，键名必须如下（示例数据请换掉）：
{"eventName":"演出名称","eventArtist":"演出艺人","items":[{"title":"曲名","section":"Part 1","kind":"main","note":"","searchArtist":""}]}`;

function readLibrary() {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(value) ? value.filter((item) => item && Array.isArray(item.tracks)) : [];
  } catch {
    return [];
  }
}

function showToast(message) {
  clearTimeout(toastTimer);
  get("toast").textContent = message;
  get("toast").hidden = false;
  toastTimer = setTimeout(() => { get("toast").hidden = true; }, 3200);
}

function updateCount() {
  get("collection-count").textContent = library.length ? String(library.length) : "";
}

function saveDraft(announce = false) {
  if (!active) return;
  const draft = { ...active, updated: Date.now() };
  const next = [draft, ...library.filter((item) => item.id !== active.id)];
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
    library = next;
    updateCount();
    get("save-state").textContent = "已保存到此浏览器";
    if (announce) showToast("演出已保存");
  } catch {
    get("save-state").textContent = "浏览器暂时无法保存，当前清单仍可编辑。";
    if (announce) showToast("浏览器暂时无法保存清单");
  }
}

function setPage(page, focusId) {
  for (const id of ["landing", "editor"]) get(id).hidden = id !== page;
  window.scrollTo(0, 0);
  if (focusId) get(focusId).focus({ preventScroll: true });
}

function goHome() {
  setPage("landing");
  renderResume();
}

function renderResume() {
  let button = get("resume");
  if (!library.length) {
    if (button) button.hidden = true;
    return;
  }
  if (!button) {
    button = node("button", "btn ghost", "继续上次整理");
    button.type = "button";
    button.id = "resume";
    get("importer").querySelector(".subtitle").after(button);
    button.style.marginTop = "12px";
    button.addEventListener("click", () => openEditor(structuredClone(library[0])));
  }
  button.hidden = false;
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function action(label, onClick, className = "btn ghost small", description) {
  const button = node("button", className, label);
  button.type = "button";
  if (description) button.setAttribute("aria-label", description);
  button.addEventListener("click", onClick);
  return button;
}

function safeLink(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function external(label, url) {
  const link = node("a", "btn ghost small", label);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function searchLink(title, artist) {
  const query = [title, artist].filter(Boolean).join(" ");
  return "https://music.163.com/#/search/m/?s=" + encodeURIComponent(query) + "&type=1";
}

function trackSearchArtist(track) {
  return track.searchArtist || (track.tag.includes("翻唱") ? "" : (track.artist || active.eventArtist || ""));
}

function emptyTrack(fields = {}) {
  return { id: makeId(), title: "", artist: "", tag: "", version: "", link: "", ...fields };
}

function parseText(source, fromImage = false) {
  const cleaned = fromImage ? source.replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, "") : source;
  return cleaned.split(/\r?\n/)
    .map((line) => line.trim().replace(/^[\s•·●▪–—-]+/, "")
      .replace(/^\d{1,3}(?:\s*[.．、)）:]\s*|\s+)/, ""))
    .filter((line) => line && !/^(曲目表|演出曲目|节目单|演出歌单|setlist)$/i.test(line))
    .map((line) => {
      let match = line.match(/^《([^》]+)》\s*(?:[-–—|｜：:]\s*)?(.*)$/);
      if (!match) match = line.match(/^(.*?)\s+(?:[-–—]+|[|｜])\s+(.+)$/);
      const title = (match?.[1] ?? line).trim().slice(0, 140);
      const artist = (match?.[2] ?? "").trim().slice(0, 100);
      return emptyTrack({ title, artist, uncertain: fromImage });
    });
}

function interpretAI(value) {
  const normalize = (value, length) => typeof value === "string" ? value.trim().slice(0, length) : "";
  if (!value || !Array.isArray(value.items) || !value.items.length || value.items.length > 300) {
    throw new Error("请粘贴包含 items 列表的完整 JSON，曲目数需在 1–300 之间。");
  }
  const tracks = [];
  const candidates = [];
  for (const item of value.items) {
    const title = normalize(item?.title, 140);
    if (!title || !["main", "candidate", "review"].includes(item.kind)) {
      throw new Error("结果中的每一项需要曲名和分类。请按提示词重新生成完整 JSON。");
    }
    if (/^[（(]?点歌\s*\d+[）)]?$/.test(title)) continue;
    const track = emptyTrack({
      title,
      section: normalize(item.section, 60),
      tag: normalize(item.note, 65),
      searchArtist: normalize(item.searchArtist, 100),
      kind: item.kind,
      uncertain: item.kind === "review"
    });
    (item.kind === "main" ? tracks : candidates).push(track);
  }
  return makePerformance(tracks, {
    name: normalize(value.eventName, 90), eventArtist: normalize(value.eventArtist, 100), candidates, aiReviewed: true
  });
}

function makePerformance(tracks = [], fields = {}) {
  return { id: makeId(), name: "", date: "", tracks, ...fields };
}

function openEditor(performance, initialMessage = "") {
  active = performance;
  if (active.fromImage && !active.aiReviewed && !active.ocrCleaned && !["numbered","sectioned"].includes(active.ocrMode)) {
    const heading = /^(?:歌单曲目|曲目列表|演出曲目|歌曲列表|节目单|SET\s*LIST)[：:]?$/i;
    const boundary = active.tracks.findIndex(track => heading.test(track.title.trim()));
    active.tracks = active.tracks.filter((track, index) => {
      if (heading.test(track.title.trim()) || /^[@＠]|^小红书号\s*[：:]/.test(track.title.trim())) return false;
      if (index < boundary) {
        (active.candidates ??= []).push({...track, kind:"review", tag:"位于曲目标题之前，可能是演出信息"});
        return false;
      }
      return true;
    });
    active.ocrCleaned = true;
  }
  get("event-name").value = active.name;
  get("event-artist").value = active.eventArtist || "";
  get("event-date").value = active.date;
  get("save-state").textContent = initialMessage || (library.some((item) => item.id === active.id) ? "已保存到此浏览器" : "编辑后自动保存");
  const note = get("source-note");
  note.hidden = !(active.fromImage || active.aiReviewed);
  note.replaceChildren();
  if (active.aiReviewed) {
    note.append([active.eventArtist && "查歌优先使用艺人「" + active.eventArtist + "」", "曲目参考海报，现场可能调整"].filter(Boolean).join(" · "));
  }
  if (active.fromImage) {
    note.append(active.aiReviewed ? " · 已根据原图校对" : (active.ocrMode === "numbered" ? "已按原海报编号整理。请核对标记项和曲名。" : "截图识别结果，请核对曲名和现场顺序。"));
    if (importedImageURL && active.imageSession === importedImageURL) {
      note.append(" ", external("查看原图 ↗", importedImageURL));
    }
  }
  renderTracks();
  setPage("editor", "edit-heading");
}

function statusFor(track) {
  if (track.uncertain) return ["待核对", "status"];
  if (safeLink(track.link)) return ["可重听", "status ready"];
  return ["待补链接", "status"];
}

function rowFor(track, index) {
  const row = node("div", "track");
  row.dataset.id = track.id;
  const side = node("div", "track-side");
  {
    const grip = node("span", "drag-handle", "⠿");
    grip.setAttribute("aria-hidden", "true");
    side.append(grip);
  }
  side.append(node("span", "num", String(index + 1).padStart(2, "0")));
  const details = node("div");
  details.append(node("div", "track-title", track.title || "待补曲名"));
  const meta = [track.sourceNumber && "原图 " + track.sourceNumber, track.section, track.artist && "现场 · " + track.artist, track.tag, track.version && "重听 · " + track.version].filter(Boolean);
  if (meta.length) details.append(node("div", "muted", meta.join("　")));
  const buttons = node("div", "track-actions");
  const [status, className] = statusFor(track);
  buttons.append(node("span", className, status));
  {
    const linked = safeLink(track.link);
    buttons.append(external(linked ? "重听 ↗" : "查找 ↗", linked || searchLink(track.title, trackSearchArtist(track))));
    const up = action("↑", () => reorder(track.id, index - 1, "up"), "btn ghost small icon", "上移 " + track.title);
    const down = action("↓", () => reorder(track.id, index + 1, "down"), "btn ghost small icon", "下移 " + track.title);
    up.dataset.move = "up";
    down.dataset.move = "down";
    up.disabled = index === 0;
    down.disabled = index === active.tracks.length - 1;
    buttons.append(up, down, action("编辑", () => editTrack(track.id), "btn small", "编辑 " + track.title));
    attachDrag(row, track.id);
  }
  row.append(side, details, buttons);
  return row;
}

function attachDrag(row, id) {
  row.draggable = true;
  row.addEventListener("dragstart", (event) => {
    draggedId = id;
    event.dataTransfer.setData("text/plain", id);
    event.dataTransfer.effectAllowed = "move";
    row.classList.add("dragged");
  });
  row.addEventListener("dragover", (event) => {
    if (!draggedId || draggedId === id) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    row.classList.add("drop-target");
  });
  row.addEventListener("dragleave", (event) => {
    if (!row.contains(event.relatedTarget)) row.classList.remove("drop-target");
  });
  row.addEventListener("drop", (event) => {
    if (!draggedId || draggedId === id) return;
    event.preventDefault();
    const target = active.tracks.findIndex((track) => track.id === id);
    reorder(draggedId, target);
    draggedId = null;
  });
  row.addEventListener("dragend", () => {
    draggedId = null;
    get("track-list").querySelectorAll(".dragged,.drop-target").forEach((item) => item.classList.remove("dragged", "drop-target"));
  });
}

function reorder(id, target, direction) {
  const index = active.tracks.findIndex((track) => track.id === id);
  if (index < 0 || target < 0 || target >= active.tracks.length || target === index) return;
  const [track] = active.tracks.splice(index, 1);
  active.tracks.splice(target, 0, track);
  renderTracks();
  saveDraft();
  if (direction) {
    const controls = get("track-list").children[target].querySelectorAll("[data-move]");
    const button = [...controls].find((control) => control.dataset.move === direction && !control.disabled);
    (button ?? [...controls].find((control) => !control.disabled))?.focus();
  }
}

function renderTracks() {
  get("track-count").textContent = "曲目 · " + active.tracks.length;
  const list = get("track-list");
  list.replaceChildren(...active.tracks.map((track, index) => rowFor(track, index)));
  if (!active.tracks.length) list.append(node("p", "muted", "清单还是空的。可以添加记得的第一首歌。"));
  get("bulk-copy").disabled = !active.tracks.length;
  get("bulk-text").hidden = true;
  get("diff-summary").textContent = active.comparison || "";
  get("diff-summary").hidden = !active.comparison;
  renderCandidates();
}

function renderCandidates() {
  const candidates = active.candidates ?? [];
  get("candidate-details").hidden = !candidates.length;
  const reviewCount = candidates.filter((track) => track.kind === "review").length;
  get("candidate-count").textContent = "点歌候选 " + (candidates.length - reviewCount) + (reviewCount ? " · 待确认 " + reviewCount : "");
  const list = get("candidate-list");
  list.replaceChildren(...candidates.map((track, index) => {
    const row = node("div", "track");
    const info = node("div");
    info.append(node("div", "track-title", track.title), node("div", "muted", [track.kind === "review" ? "待确认" : "点歌候选", track.section, track.tag].filter(Boolean).join(" · ")));
    const actions = node("div", "track-actions");
    actions.append(external("查找 ↗", searchLink(track.title, trackSearchArtist(track))), action("加入重听", () => includeCandidate(track)));
    row.append(node("span", "num", String(index + 1).padStart(2, "0")), info, actions);
    return row;
  }));
}

function includeCandidate(track) {
  const index = active.tracks.findLastIndex((item) => track.section && item.section === track.section);
  active.tracks.splice(index < 0 ? active.tracks.length : index + 1, 0, { ...track, kind: "main", uncertain: false });
  active.candidates = active.candidates.filter((item) => item.id !== track.id);
  refreshActive();
  showToast("已加入重听清单");
}

function editTrack(id) {
  activeTrack = active.tracks.find((track) => track.id === id) ?? emptyTrack();
  get("track-heading").textContent = id ? "编辑曲目" : "添加曲目";
  get("track-name").value = activeTrack.title;
  get("track-artist").value = activeTrack.artist;
  get("track-tag").value = activeTrack.tag;
  get("track-version").value = activeTrack.version;
  get("track-search-artist").value = activeTrack.searchArtist || "";
  get("track-url").value = activeTrack.link;
  get("track-error").textContent = "";
  get("remove-track").hidden = !id;
  updateTrackSearch();
  get("track-dialog").showModal();
}

function updateTrackSearch() {
  const isCover = get("track-tag").value.includes("翻唱");
  const title = get("track-name").value.trim();
  const artist = get("track-search-artist").value.trim() || (isCover ? "" : (get("track-artist").value.trim() || active.eventArtist || ""));
  get("track-search").href = searchLink(title, artist);
  get("track-search-title").href = searchLink(title, "");
}

function saveTrack(event) {
  event.preventDefault();
  const title = get("track-name").value.trim();
  const rawLink = get("track-url").value.trim();
  const link = safeLink(rawLink);
  if (!title || (rawLink && !link)) {
    get("track-error").textContent = !title ? "请填写曲名。" : "请输入以 https:// 或 http:// 开头的歌曲链接。";
    return;
  }
  const track = {
    ...activeTrack, title, link, uncertain: false,
    artist: get("track-artist").value.trim(),
    tag: get("track-tag").value.trim(),
    searchArtist: get("track-search-artist").value.trim(),
    version: get("track-version").value.trim()
  };
  const index = active.tracks.findIndex((item) => item.id === track.id);
  if (index < 0) active.tracks.push(track);
  else active.tracks[index] = track;
  get("track-dialog").close();
  refreshActive();
}

function refreshActive() {
  renderTracks();
  saveDraft();
}

function openLibrary() {
  library = readLibrary();
  const list = get("library-list");
  list.replaceChildren();
  if (!library.length) list.append(node("p", "muted", "还没有保存的演出。整理后可在这里继续。"));
  for (const item of library) {
    const row = node("div", "collection-row");
    const details = node("div");
    details.append(node("strong", "", item.name.trim() || "未命名演出"), node("div", "note", [item.date, item.tracks.length + " 首曲目"].filter(Boolean).join(" · ")));
    const controls = node("div", "collection-actions");
    controls.append(action("打开", () => {
      get("library-dialog").close();
      openEditor(structuredClone(item));
    }), action("删除", () => deleteSaved(item), "btn small danger"));
    row.append(details, controls);
    list.append(row);
  }
  if (library.length > 1) list.append(action("清空已保存演出", () => deleteSaved(null), "btn ghost small danger"));
  if (!get("library-dialog").open) get("library-dialog").showModal();
}

function deleteSaved(item) {
  const message = item ? "删除「" + (item.name || "未命名演出") + "」？" : "清空此浏览器中所有已保存的演出？";
  if (!window.confirm(message)) return;
  const next = item ? readLibrary().filter(saved => saved.id !== item.id) : [];
  try { localStorage.setItem(storageKey, JSON.stringify(next)); }
  catch { showToast("删除失败，请检查浏览器存储权限"); return; }
  library = next;
  if (active && (!item || active.id === item.id)) { active = null; goHome(); }
  renderResume();
  updateCount();
  openLibrary();
}

get("bulk-copy").addEventListener("click", async () => {
  const value = active.tracks.map(track => [track.title, trackSearchArtist(track)].filter(Boolean).join(" - ")).join("\n");
  try { await navigator.clipboard.writeText(value); showToast("已复制 " + active.tracks.length + " 首，去网易云粘贴即可"); }
  catch {
    const input = get("bulk-text");
    input.value = value;
    input.hidden = false;
    input.focus();
    input.select();
    showToast(document.execCommand("copy") ? "整单已复制" : "已选中整单，请复制");
  }
});

function showExample() {
  const tracks = [
    emptyTrack({ title: "旅行的意义", artist: "夜航乐队", tag: "开场 · 翻唱", version: "陈绮贞 · 原版", link: "__EXAMPLE_LINK_1__" }),
    emptyTrack({ title: "太聪明", artist: "夜航乐队", tag: "翻唱", version: "陈绮贞 · 原版", link: "__EXAMPLE_LINK_2__" }),
    emptyTrack({ title: "还是会寂寞", artist: "夜航乐队", tag: "翻唱" }),
    emptyTrack({ title: "After 17", artist: "夜航乐队", tag: "翻唱" }),
    emptyTrack({ title: "旅行的意义", artist: "夜航乐队", tag: "返场 · 与观众合唱", version: "陈绮贞 · 原版", link: "__EXAMPLE_LINK_1__" })
  ];
  openEditor(makePerformance(tracks, { name: "夜里的吉他 · 示例", demo: true }), "示例可自由编辑，保存后会出现在我的演出");
}

function chooseTab(tab) {
  for (const id of ["text", "image", "diff", "ai"]) {
    get(id + "-tab").setAttribute("aria-pressed", String(id === tab));
    get(id + "-panel").hidden = id !== tab;
  }
}

function importAI() {
  const input = get("ai-result").value.trim();
  const body = input.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? input;
  const error = get("ai-error");
  error.textContent = "";
  let data;
  try { data = JSON.parse(body); }
  catch { error.textContent = "无法读出 JSON。请完整复制 AI 返回的 JSON，保留开头和结尾的花括号。"; return; }
  try {
    const performance = interpretAI(data);
    openEditor(performance);
    saveDraft();
  } catch (problem) { error.textContent = problem.message; }
}

function loadPosterDemo(useImage = false) {
  const items = [];
  const add = (section, entries, kind = "main") => {
    for (const entry of entries) {
      const [title, note = ""] = Array.isArray(entry) ? entry : [entry];
      items.push({ title, note, section: "Part " + section, kind });
    }
  };
  add(1, ["1424", "地动山摇", "想到我们", "问你一个人类梦寐以求的深奥问题", ["十万伏特", "蹦迪"]]);
  add(2, ["晴", "我想念", "写故事的人"]);
  add(2, [["第一首情歌", "位于 Talking＋游戏＋点歌段，现场是否演唱待确认"]], "review");
  add(2, ["我想念", "就让这大雨全都落下", "忽而今夏", "那个男孩", "雨天", "那一年", "梦幻诛仙", "他的爱", "黑眼圈", "爱丫爱丫", "如果爱忘了", "去北极忘记你", "左转灯"], "candidate");
  add(2, [["眼泪落下之前等不到你", "图中两段文字相连，分隔待确认"]], "review");
  add(3, ["就要活得不懂艺术", "虚拟恋爱指南", "每月5号", "就不要谈论什么宇宙"]);
  add(4, ["就不要谈论什么宇宙", "吵架歌", "苦笑", "后会无期", "像晴天像雨天"]);
  add(4, [["小段", "图中文字可能是段落说明"]], "review");
  add(5, ["黎明降临之前", "不服", "黑梦", ["长安诀", "蹦迪"], "还给你一些孤单", "不分手的恋爱", "吃土"]);
  add(6, ["粉旋风", "万有引力", "告别前要跳舞"]);
  add(7, [["全城热恋", "返场"], ["小星星", "返场"], ["闪电", "返场"]]);
  const performance = interpretAI({ eventName: "汪苏泷 · 明日世界（海报参考）", eventArtist: "汪苏泷", items });
  if (useImage) {
    if (importedImageURL && importedImageURL !== imageURL) URL.revokeObjectURL(importedImageURL);
    importedImageURL = imageURL;
    performance.fromImage = true;
    performance.imageSession = imageURL;
  }
  openEditor(performance, "海报校对样例，编辑后自动保存");
}

async function copyAIPrompt() {
  const field = get("ai-prompt");
  field.value = aiPrompt;
  try {
    await navigator.clipboard.writeText(aiPrompt);
    showToast("提示词已复制。打开 ChatGPT 后，和原图一起发出。");
  } catch {
    field.hidden = false;
    field.focus();
    field.select();
    if (document.execCommand("copy")) showToast("提示词已复制");
  }
}

async function readImage(event) {
  const [file] = event.target.files;
  if (!file) return;
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 12 * 1024 * 1024) {
    get("image-error").textContent = "请选择 12 MB 以内的 PNG、JPEG 或 WebP 图片。";
    event.target.value = "";
    return;
  }
  if (imageURL && imageURL !== importedImageURL) URL.revokeObjectURL(imageURL);
  image = file;
  imageURL = URL.createObjectURL(file);
  get("image-preview").src = imageURL;
  get("image-preview").hidden = false;
  get("ocr-options").hidden = false;
  get("recognize").disabled = false;
  get("recognize-pro").disabled = false;
  get("image-error").textContent = "";
  get("matched-poster").hidden = true;
  get("ocr-state").textContent = file.name;
  if (!globalThis.crypto?.subtle) return;
  try {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (image === file && fingerprint === "31bd94ecc5546005d88c562ec61e8d994ed8c2dd60a01405af089151d4a9dcf8") {
      get("matched-poster").hidden = false;
      get("ocr-state").textContent = "这张海报与已校对样例一致，可以直接载入曲目。";
      get("ocr-layout").value = "columns";
      get("crop-controls").hidden = false;
    }
  } catch {
    // Local OCR and AI-result import remain available without sample matching.
  }
}

function loadOCR() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (ocrScript) return ocrScript;
  ocrScript = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const timer = setTimeout(() => fail(), 16000);
    function fail() {
      clearTimeout(timer);
      script.remove();
      reject(new Error("OCR script unavailable"));
    }
    script.src = "https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js";
    script.crossOrigin = "anonymous";
    script.onload = () => {
      clearTimeout(timer);
      if (window.Tesseract) resolve(window.Tesseract);
      else fail();
    };
    script.onerror = fail;
    document.head.append(script);
  }).catch((error) => {
    ocrScript = null;
    throw error;
  });
  return ocrScript;
}

async function posterColumns(file, start, end) {
  const bitmap = await createImageBitmap(file);
  try {
    const top = Math.round(bitmap.height * start / 100);
    const height = Math.round(bitmap.height * (end - start) / 100);
    return [[0.025, 0.485], [0.54, 0.97]].map(([left, right]) => {
      const width = Math.round(bitmap.width * (right - left));
      const scale = Math.min(2.1, Math.max(1, 950 / width));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(bitmap, Math.round(bitmap.width * left), top, width, height, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      const data = pixels.data;
      let brightness = 0;
      for (let i = 0; i < data.length; i += 68) brightness += (data[i] * 3 + data[i + 1] * 6 + data[i + 2]) / 10;
      const invert = brightness / Math.ceil(data.length / 68) < 122;
      for (let i = 0; i < data.length; i += 4) {
        const luminance = (data[i] * 3 + data[i + 1] * 6 + data[i + 2]) / 10;
        const shade = invert ? (255 - luminance) : luminance;
        data[i] = data[i + 1] = data[i + 2] = (shade - 110) * 1.9 + 110;
      }
      context.putImageData(pixels, 0, 0);
      return canvas;
    });
  } finally { bitmap.close(); }
}

function filterPosterText(rawText) {
  const tracks = [];
  const candidates = [];
  let section = "";
  for (const track of parseText(rawText, true)) {
    const line = track.title.replace(/^[●•·▪。，.，“”_«|\s]+|[●•·▪。，,“”_«|\s]+$/g, "").trim();
    if (!line || !/[\p{L}\p{N}]/u.test(line)) continue;
    const part = line.match(/\bpart\s*([1-9lI])(?=[^a-z]|$)/i);
    if (part) { section = "Part " + (/[li]/i.test(part[1]) ? "1" : part[1]); continue; }
    if (/^(?:[（(]?点歌\s*\d+[）)]?|大转盘|蹦迪|vcr|talking)/i.test(line) || /N\s*选\s*1|现场观众点歌|提供参考|具体以实际/i.test(line)) continue;
    const names = line.split(/[/／]/).map((name) => name.trim()).filter(Boolean);
    if (names.length > 1) {
      for (const name of names) candidates.push(emptyTrack({ title: name, section, kind: "review", uncertain: true, tag: "斜线分隔，需确认是否属于点歌池" }));
    } else {
      tracks.push({ ...track, title: line, section });
    }
  }
  return { tracks, candidates };
}

async function readSetlist(selected) {
  const health = await fetch(ocrOrigin + "/health", { signal: AbortSignal.timeout(3500) });
  if (!health.ok || (await health.json()).app !== "aftershow-rapidocr") throw new Error("请先打开「启动散场以后」。也可从启动后的页面上传海报。");
  const response = await fetch(ocrOrigin + "/ocr", {
    method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Aftershow": "1" },
    body: selected, signal: AbortSignal.timeout(180000)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "本机模型暂时无法识别这张图。");
  if (!result.items.length) throw new Error("没有读到曲目。请试一张清晰原图，或使用 AI 校对。");
  let tracks;
  let candidates;
  if (result.mode === "numbered" || result.mode === "sectioned") {
    const mapped = result.items.map((item) => emptyTrack({ title: item.title, tag: item.note || "", section: item.section || "", sourceNumber: item.number, kind: item.kind, uncertain: item.kind === "review" || item.score < .88 }));
    tracks = mapped.filter((item) => item.kind === "main");
    candidates = mapped.filter((item) => item.kind !== "main");
  } else {
    ({ tracks, candidates } = filterPosterText(result.items.map((item) => item.title).join("\n")));
  }
  if (!tracks.length && !candidates.length) throw new Error("没有读到可整理的曲目。请换一张清晰原图。");
  return {result, tracks, candidates};
}

async function recognizePro() {
  if (!image) return;
  const selected = image;
  const selectedURL = imageURL;
  const status = get("ocr-state");
  const progress = get("ocr-progress");
  const error = get("image-error");
  const buttons = [get("recognize-pro"), get("recognize"), get("choose-file")];
  buttons.forEach((button) => { button.disabled = true; });
  progress.hidden = false;
  progress.removeAttribute("value");
  error.textContent = "";
  status.textContent = "正在用本机模型读取文字和位置…";
  try {
    const {result, tracks, candidates} = await readSetlist(selected);
    if (importedImageURL && importedImageURL !== selectedURL) URL.revokeObjectURL(importedImageURL);
    importedImageURL = selectedURL;
    status.textContent = "识别完成，请核对曲名。";
    const heading = result.header.find((line) => line.includes("歌单") || line.includes("演唱会")) || "";
    openEditor(makePerformance(tracks, {
      name: heading.slice(0, 90), date: result.eventDate,
      candidates, fromImage: true, imageSession: selectedURL, ocrMode: result.mode
    }));
    saveDraft();
  } catch (problem) {
    status.textContent = selected.name;
    error.textContent = problem instanceof TypeError ? "没有连接到本机精确识别。请先打开「启动散场以后」，再从启动后的页面上传。" : problem.message;
  } finally {
    progress.hidden = true;
    buttons.forEach((button) => { button.disabled = false; });
  }
}

async function recognizeImage() {
  if (!image) return;
  const selected = image;
  const selectedURL = imageURL;
  const progress = get("ocr-progress");
  const error = get("image-error");
  const status = get("ocr-state");
  const columns = get("ocr-layout").value === "columns";
  const start = Number(get("crop-start").value);
  const end = Number(get("crop-end").value);
  if (columns && !(start >= 0 && end <= 100 && end - start >= 10)) {
    error.textContent = "请让正文范围位于 0–100% 之间，并至少相隔 10%。";
    return;
  }
  let worker;
  let timer;
  let timedOut = false;
  get("recognize").disabled = true;
  get("recognize-pro").disabled = true;
  get("choose-file").disabled = true;
  progress.hidden = false;
  progress.removeAttribute("value");
  error.textContent = "";
  status.textContent = "正在加载识别模型…";
  try {
    const tesseract = await loadOCR();
    const work = async () => {
      worker = await tesseract.createWorker(["chi_sim", "eng"], 1, {
        workerPath: "https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/worker.min.js",
        corePath: "https://cdn.jsdelivr.net/npm/tesseract.js-core@6.0.0",

        logger: ({status: phase, progress: value}) => {
          if (!timedOut && phase === "recognizing text") {
            status.textContent = "正在识别截图文字…";
            progress.value = value;
          }
        }
      });
      if (timedOut) { await worker.terminate(); return ""; }
      const passes = columns ? await posterColumns(selected, start, end) : [selected];
      const texts = [];
      if (columns) await worker.setParameters({ tessedit_pageseg_mode: tesseract.PSM.SINGLE_BLOCK });
      for (const input of passes) {
        if (timedOut) break;
        const result = await worker.recognize(input);
        texts.push(result.data.text);
      }
      return texts.join("\n");
    };
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("OCR timed out"));
      }, 65000);
    });
    const result = await Promise.race([work(), limit]);
    const { tracks, candidates } = columns ? filterPosterText(result) : { tracks: parseText(result, true), candidates: [] };
    if (!tracks.length && !candidates.length) {
      error.textContent = "没有读到清晰的曲目。可以换一张截图，或切换到粘贴文字。";
      return;
    }
    if (importedImageURL && importedImageURL !== selectedURL) URL.revokeObjectURL(importedImageURL);
    importedImageURL = selectedURL;
    status.textContent = "识别完成，请核对曲目。";
    openEditor(makePerformance(tracks, { candidates, fromImage: true, imageSession: selectedURL }));
    saveDraft();
  } catch {
    error.textContent = "截图识别暂时不可用。可以重试，或切换到粘贴文字继续整理。";
  } finally {
    clearTimeout(timer);
    if (worker) worker.terminate().catch(() => {});

    progress.hidden = true;
    get("recognize").disabled = false;
    get("recognize-pro").disabled = false;
    get("choose-file").disabled = false;
    if (error.textContent) status.textContent = selected.name;
  }
}

get("home").addEventListener("click", goHome);
document.querySelectorAll("[data-home]").forEach((button) => button.addEventListener("click", goHome));
document.querySelectorAll(".demo").forEach((button) => button.addEventListener("click", showExample));
get("collection").addEventListener("click", openLibrary);
get("start").addEventListener("click", () => {
  get("importer").scrollIntoView({ block: "start" });
  const target = !get("text-panel").hidden ? "setlist" : (!get("image-panel").hidden ? "choose-file" : "copy-ai");
  get(target).focus({ preventScroll: true });
});
get("text-tab").addEventListener("click", () => chooseTab("text"));
get("image-tab").addEventListener("click", () => chooseTab("image"));
get("ai-tab").addEventListener("click", () => chooseTab("ai"));
get("ocr-ai").addEventListener("click", () => chooseTab("ai"));
get("copy-ai").addEventListener("click", copyAIPrompt);
get("import-ai").addEventListener("click", importAI);
get("poster-demo").addEventListener("click", () => loadPosterDemo());
get("matched-poster").addEventListener("click", () => loadPosterDemo(true));
get("ocr-layout").addEventListener("change", (event) => { get("crop-controls").hidden = event.target.value !== "columns"; });
get("choose-file").addEventListener("click", () => get("image-file").click());
get("image-file").addEventListener("change", readImage);
get("recognize").addEventListener("click", recognizeImage);
get("recognize-pro").addEventListener("click", recognizePro);
get("parse").addEventListener("click", () => {
  const tracks = parseText(get("setlist").value);
  get("text-error").textContent = tracks.length ? "" : "请粘贴至少一首曲目，每行一首。";
  if (!tracks.length) return;
  openEditor(makePerformance(tracks));
  saveDraft();
});
get("manual").addEventListener("click", () => openEditor(makePerformance()));
get("event-name").addEventListener("input", (event) => { active.name = event.target.value; saveDraft(); });
get("event-artist").addEventListener("input", (event) => { active.eventArtist = event.target.value; saveDraft(); });
get("event-date").addEventListener("input", (event) => { active.date = event.target.value; saveDraft(); });
get("add-track").addEventListener("click", () => editTrack(null));
get("track-name").addEventListener("input", updateTrackSearch);
get("track-artist").addEventListener("input", updateTrackSearch);
get("track-search-artist").addEventListener("input", updateTrackSearch);
get("track-tag").addEventListener("input", updateTrackSearch);
get("close-track").addEventListener("click", () => get("track-dialog").close());
get("track-form").addEventListener("submit", saveTrack);
get("remove-track").addEventListener("click", () => {
  active.tracks = active.tracks.filter((track) => track.id !== activeTrack.id);
  get("track-dialog").close();
  refreshActive();
  showToast("已移除曲目");
});
get("save").addEventListener("click", () => saveDraft(true));
updateCount();
renderResume();



function songKey(title) {
  return title.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, "");
}

function possibleMisread(a, b) {
  if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  if (a.length === b.length) return a.slice(start + 1) === b.slice(start + 1);
  const [shorter, longer] = a.length < b.length ? [a,b] : [b,a];
  return shorter.slice(start) === longer.slice(start + 1);
}

function compareSetlists(a, b) {
  const baseline = new Map(a.tracks.map(track => [songKey(track.title), track.title]));
  const optional = new Set(a.candidates.filter(track => track.kind === "candidate").map(track => songKey(track.title)));
  const tracks = [];
  const candidates = [];
  const seen = new Set();
  for (const track of b.tracks) {
    const key = songKey(track.title);
    if (!key || baseline.has(key) || seen.has(key)) continue;
    seen.add(key);
    const similar = [...baseline.keys()].find(old => possibleMisread(key, old));
    if (similar || track.uncertain) {
      candidates.push({...track, kind:"review", tag:similar ? "A 场可能对应《" + baseline.get(similar) + "》" : "请确认 B 场曲名"});
    } else {
      tracks.push({...track, tag:[track.tag, optional.has(key) && "A 场候选 → B 场列出"].filter(Boolean).join(" · ")});
    }
  }
  const gaps = a.candidates.filter(track => track.number || track.sourceNumber).length;
  return makePerformance(tracks, {name:"B 场多出的歌", candidates,
    comparison:"按 B 场顺序列出。A 场识别 " + a.tracks.length + " 首，B 场识别 " + b.tracks.length + " 首。" + (gaps ? "A 场有缺号，差异中可能包含漏识曲目。" : "")});
}

get("diff-tab").addEventListener("click", () => chooseTab("diff"));
get("compare").addEventListener("click", async () => {
  const inputs = [get("diff-a"), get("diff-b")];
  const files = inputs.map(input => input.files[0]);
  const status = get("diff-status");
  if (files.some(file => !file || file.size > 12 * 1024 * 1024)) {
    status.textContent = "请为两个场次各选一张 12 MB 以内的海报。";
    return;
  }
  const controls = [...inputs, get("compare")];
  controls.forEach(control => control.disabled = true);
  try {
    status.textContent = "正在识别 A 场…";
    const a = await readSetlist(files[0]);
    status.textContent = "正在识别 B 场…";
    const b = await readSetlist(files[1]);
    openEditor(compareSetlists(a,b));
    saveDraft();
    status.textContent = "";
  } catch (error) {
    status.textContent = error instanceof TypeError ? "无法连接本机识别，请打开「启动散场以后」后重试。" : error.message;
  } finally {
    controls.forEach(control => control.disabled = false);
  }
});
