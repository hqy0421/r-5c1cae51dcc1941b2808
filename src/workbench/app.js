const el = id => document.getElementById(id);
const address = ({ sheet, edition, component }) => `${sheet}/${edition}/${component}`;
const svgNS = "http://www.w3.org/2000/svg";

let workspace;
let candidate;
let current;
let previous;
let selected;
let busy = false;
let loadToken = 0;
let hitToken = 0;
let hidden = new Set();
const blockerLabel = {
  review: "Review required",
  clash: "Unresolved clash",
  "missing-reference": "Missing reference",
  "inactive-reference": "Reference edition outside candidate",
  "reference-cycle": "Reference cycle"
};

function node(tag, text) {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

function say(message, error = false) {
  const status = el("status");
  status.textContent = message;
  status.classList.toggle("error", error);
}

async function request(path, body) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Request failed");
  return result;
}

function updateButtons() {
  el("sheet").disabled = busy || !workspace;
  el("edition").disabled = busy || !workspace;
  const displayed = current && current.sheet === el("sheet").value && current.edition === el("edition").value;
  const active = displayed && workspace?.active[current.sheet] === current.edition;
  el("reload").disabled = busy;
  el("import-file").disabled = busy || !workspace;
  el("activate").disabled = busy || !displayed || active;
  el("save-review").disabled = busy || !active || !selected;
  el("issue").disabled = busy || !candidate?.canIssue;
  for (const button of el("clashes").querySelectorAll("button")) button.disabled = busy;
}

async function write(command, body, message, onSaved) {
  if (busy || !workspace) return;
  busy = true;
  updateButtons();
  try {
    const result = await request(`/api/${command}`, { ...body, generation: workspace.generation });
    onSaved?.(result);
    await refresh();
    say(message);
  } catch (error) {
    say(error.message, true);
  } finally {
    busy = false;
    updateButtons();
  }
}

function drawShape(target, part, color, isSelected, ghost) {
  const polygon = document.createElementNS(svgNS, "polygon");
  polygon.setAttribute("points", part.siteOutline.map(point => point.join(",")).join(" "));
  polygon.setAttribute("stroke", color);
  polygon.setAttribute("fill", ghost ? "none" : `${color}42`);
  if (isSelected) polygon.setAttribute("data-selected", "");
  const title = document.createElementNS(svgNS, "title");
  title.textContent = part.label;
  polygon.append(title);
  target.append(polygon);
}

function renderPlan() {
  const currentGroup = el("parts");
  const priorGroup = el("prior");
  currentGroup.replaceChildren();
  priorGroup.replaceChildren();
  const componentMenu = el("visible-component");
  componentMenu.replaceChildren(new Option("Choose a component", ""));
  if (!current) return;

  const compare = el("overlay").checked && previous;
  const points = [current, ...(compare ? [previous] : [])].flatMap(drawing => drawing.parts.flatMap(part => part.siteOutline));
  const [left, top, width, height] = points.length ? bounds(points) : [0, 0, 200, 130];
  el("plan").setAttribute("viewBox", [left, top, width, height].join(" "));
  for (const [name, value] of Object.entries({ x: left, y: top, width, height })) {
    el("grid-plane").setAttribute(name, value);
  }
  for (const layer of current.layers) {
    if (hidden.has(layer.id)) continue;
    if (compare) for (const part of previous.parts.filter(item => item.layer === layer.id)) {
      drawShape(priorGroup, part, "#c2d3d8", false, true);
    }
    for (const part of current.parts.filter(item => item.layer === layer.id)) {
      drawShape(currentGroup, part, layer.color, selected?.id === part.id, false);
      componentMenu.add(new Option(part.label, part.id));
    }
  }
  componentMenu.value = selected?.id ?? "";
}

function bounds(points) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  const margin = Math.max(1, Math.max(right - left, bottom - top) * .08);
  return [left - margin, top - margin, right - left + 2 * margin, bottom - top + 2 * margin];
}

function renderComponent() {
  const detail = el("component");
  detail.replaceChildren();
  if (!current || !selected) {
    detail.textContent = "Select a component on the plan.";
  } else {
    const { sheet, edition } = current;
    const ref = { sheet, edition, component: selected.id };
    const row = candidate?.rows.find(item => address(item.target) === address(ref));
    detail.append(node("strong", selected.label), node("p", `${address(ref)} · ${selected.layer}`));
    const basis = row?.review;
    detail.append(node("p", basis
      ? `${basis.decision} · source ${address(basis.target)} #${basis.serial} · ${basis.note}`
      : workspace.active[sheet] === edition ? "Awaiting review" : "Edition outside the release candidate"));
    for (const link of selected.refs) detail.append(node("p", `Reference ${address(link)}`));
    const fingerprint = node("small", `Geometry ${selected.fingerprint}`);
    fingerprint.className = "muted";
    detail.append(fingerprint);
  }
  updateButtons();
}

function renderLayers() {
  const layers = el("layers");
  layers.replaceChildren();
  for (const layer of current.layers) {
    const label = node("label", layer.label);
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = !hidden.has(layer.id);
    label.prepend(box, " ");
    box.addEventListener("change", () => {
      hitToken++;
      if (box.checked) hidden.delete(layer.id);
      else hidden.add(layer.id);
      if (selected?.layer === layer.id && !box.checked) selected = undefined;
      renderPlan();
      renderComponent();
    });
    layers.append(label);
  }
}

async function loadDrawing(restoreComponent, token = ++loadToken) {
  hitToken++;
  const query = new URLSearchParams({ sheet: el("sheet").value, edition: el("edition").value });
  const result = await request(`/api/drawing?${query}`);
  if (token !== loadToken) return;
  hitToken++;
  const changed = !current || current.sheet !== result.drawing.sheet || current.edition !== result.drawing.edition;
  if (changed) {
    hidden = new Set();
    el("review").elements.note.value = "";
  }
  ({ drawing: current, previous } = result);
  selected = current.parts.find(part => part.id === restoreComponent && !hidden.has(part.layer));
  renderLayers();
  renderPlan();
  renderComponent();
}

function renderEditions(preferred) {
  const entries = workspace.catalog.filter(drawing => drawing.sheet === el("sheet").value);
  el("edition").replaceChildren(...entries.map(drawing => new Option(drawing.edition, drawing.edition)));
  el("edition").value = preferred && entries.some(entry => entry.edition === preferred)
    ? preferred : workspace.active[el("sheet").value] ?? entries.at(-1)?.edition ?? "";
}

function renderCandidate() {
  el("candidate").textContent = candidate.selected.map(item => `${item.sheet}/${item.edition}`).join(" · ");
  el("blockers").replaceChildren(...candidate.blockers.map(item =>
    node("li", `${blockerLabel[item.kind]} · ${item.path.join(" → ")}`)));
  const list = el("clashes");
  list.replaceChildren();
  for (const clash of candidate.clashes) {
    const row = node("div", clash.ends.map(address).join(" ↔ "));
    row.className = "clash";
    if (clash.resolution) {
      row.append(node("p", clash.resolution.note));
    } else {
      const form = document.createElement("form");
      const input = document.createElement("input");
      input.required = true;
      input.maxLength = 1000;
      input.setAttribute("aria-label", "Clash resolution note");
      const button = node("button", "Record resolution");
      form.append(input, button);
      form.addEventListener("submit", event => {
        event.preventDefault();
        void write("resolve", { clash: clash.id, note: input.value }, "Clash resolution recorded.");
      });
      row.append(form);
    }
    list.append(row);
  }
  updateButtons();
}

function renderArchive() {
  el("archive").replaceChildren(...workspace.packages.map(record => {
    const item = node("li", record.sheets.join(" · "));
    const detail = node("small", `${record.issuedAt} · ${record.id.slice(0, 12)}`);
    const path = `/api/releases/${record.id}`;
    const download = node("a", "Download");
    download.href = path;
    const inspect = node("button", "View basis evidence");
    inspect.type = "button";
    inspect.addEventListener("click", () => { void openEvidence(record, inspect); });
    item.append(document.createElement("br"), detail, document.createElement("br"), download, inspect);
    return item;
  }));
}

/* ---- Frozen package evidence viewer: published edition vs conclusion original ---- */
let evidenceRows = [];
let evidenceRecord = null;
let evidenceAt = null;
let evidenceOpener = null;

function closeEvidence() {
  el("evidence-modal").classList.remove("open");
  el("evidence-modal").setAttribute("aria-hidden", "true");
  document.body.style.overflow = "";
  evidenceOpener?.focus?.();
  evidenceOpener = null;
}

async function openEvidence(record, opener) {
  evidenceOpener = opener ?? null;
  try {
    const rows = await request(`/api/releases/${record.id}/evidence`);
    evidenceRecord = record;
    evidenceRows = Array.isArray(rows) ? rows : [];
    evidenceAt = evidenceRows.some(row => row.at === evidenceAt) ? evidenceAt : (evidenceRows[0]?.at ?? null);
    el("ev-package-meta").textContent =
      `Package ${record.id.slice(0, 12)} · issued ${record.issuedAt} · generation ${record.generation} · ${record.sheets.join(" · ")}`;
    el("evidence-modal").classList.add("open");
    el("evidence-modal").setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    renderEvidenceList();
    renderEvidenceDetail();
    el("ev-close").focus();
  } catch (error) {
    say(error.message, true);
  }
}

function selectEvidence(at) {
  if (!evidenceRows.some(row => row.at === at)) return;
  evidenceAt = at;
  renderEvidenceList();
  renderEvidenceDetail();
}

function renderEvidenceList() {
  const list = el("ev-list");
  list.replaceChildren();
  for (const row of evidenceRows) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ev-item";
    button.setAttribute("aria-pressed", String(row.at === evidenceAt));
    const atLine = node("span", row.at);
    atLine.className = "ev-item-at";
    button.append(atLine);
    const basisLine = node("span", `Basis · ${row.basis ?? "no frozen conclusion"}`);
    basisLine.className = "ev-item-basis";
    button.append(basisLine);
    const badges = document.createElement("span");
    badges.className = "ev-badges";
    if (row.basisDetail?.geometry) {
      badges.append(evidenceBadge("Dual geometry", "ev-badge ok"));
    } else if (row.basisDetail?.missing) {
      badges.append(evidenceBadge(
        `Missing ${row.basisDetail.missing.sheet}/${row.basisDetail.missing.edition}`, "ev-badge missing"));
    }
    badges.append(evidenceBadge(
      `${row.referenceTargets.length} reference${row.referenceTargets.length === 1 ? "" : "s"}`, "ev-badge"));
    button.append(badges);
    button.addEventListener("click", () => selectEvidence(row.at));
    list.append(button);
  }
}

function evidenceBadge(text, className) {
  const badge = node("span", text);
  badge.className = className;
  return badge;
}

function evidencePolygon(group, geometry, variant) {
  const polygon = document.createElementNS(svgNS, "polygon");
  polygon.setAttribute("points", geometry.siteOutline.map(point => point.join(",")).join(" "));
  if (variant === "published") {
    const color = geometry.color || "#75ddd1";
    polygon.setAttribute("stroke", color);
    polygon.setAttribute("fill", `${color}${Math.round(0x26).toString(16).padStart(2, "0")}`);
  } else {
    polygon.setAttribute("stroke", "#ffb454");
    polygon.setAttribute("fill", "none");
  }
  const title = document.createElementNS(svgNS, "title");
  title.textContent = `${variant === "published" ? "Published release" : "Conclusion-forming original"} · ${geometry.label} — ${geometry.sheet}/${geometry.edition}/${geometry.component}`;
  polygon.append(title);
  group.append(polygon);
}

function renderEvidencePlan(row) {
  const publishedGroup = el("ev-published");
  const basisGroup = el("ev-basis");
  publishedGroup.replaceChildren();
  basisGroup.replaceChildren();
  const published = row.published;
  const basis = row.basisDetail?.geometry ?? null;
  evidencePolygon(publishedGroup, published, "published");
  if (basis) evidencePolygon(basisGroup, basis, "basis");
  const points = [published.siteOutline, ...(basis ? [basis.siteOutline] : [])].flat();
  const [left, top, width, height] = bounds(points);
  el("ev-plan").setAttribute("viewBox", [left, top, width, height].join(" "));
  for (const [name, value] of Object.entries({ x: left, y: top, width, height })) {
    el("ev-grid-plane").setAttribute(name, value);
  }
  return Boolean(basis && basis.fingerprint === published.fingerprint);
}

function renderEvidenceLegend(row, aligned) {
  const legend = el("ev-legend");
  legend.replaceChildren();

  const pubItem = document.createElement("span");
  pubItem.className = "ev-legend-item";
  const pubSwatch = document.createElement("span");
  pubSwatch.className = "ev-swatch";
  pubItem.append(pubSwatch, node("span",
    `Published edition · ${row.published.label} (${row.published.sheet}/${row.published.edition}/${row.published.component})`));
  legend.append(pubItem);

  const basis = row.basisDetail;
  if (basis?.geometry) {
    const original = basis.geometry;
    const item = document.createElement("span");
    item.className = "ev-legend-item";
    const swatch = document.createElement("span");
    swatch.className = "ev-swatch basis";
    item.append(swatch, node("span",
      `Conclusion original · ${original.label} (${original.sheet}/${original.edition}/${original.component})`));
    legend.append(item);
    if (aligned) {
      const note = node("p", "The published and original outlines coincide in the same construction (site) coordinates — their site fingerprints match, so the dashed original sits exactly on the released geometry.");
      note.className = "ev-align";
      note.style.flexBasis = "100%";
      note.style.margin = "0";
      legend.append(note);
    }
  } else {
    const item = document.createElement("span");
    item.className = "ev-legend-item";
    const swatch = document.createElement("span");
    swatch.className = "ev-swatch missing";
    const edition = basis?.missing ? `${basis.missing.sheet}/${basis.missing.edition}` : (row.basis ?? "unknown edition");
    item.append(swatch, node("span", `Conclusion original · graphics missing from package (${edition})`));
    legend.append(item);
  }
}

function renderEvidenceMissing(row) {
  const box = el("ev-missing");
  const missing = row.basisDetail?.missing;
  if (row.basisDetail?.geometry || !missing) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren();
  box.append(node("strong", "Missing basis edition graphics. "));
  box.append(document.createTextNode("This package does not contain the complete vector graphics for edition "));
  const editionCode = document.createElement("code");
  editionCode.textContent = `${missing.sheet}/${missing.edition}`;
  box.append(editionCode);
  box.append(document.createTextNode(
    ` (component ${missing.component}). The original conclusion and its precise references below remain frozen and readable; use the list to browse every other evidence entry.`));
}

function renderEvidenceConclusion(row) {
  const card = el("ev-conclusion");
  card.replaceChildren();
  card.append(node("h3", "Frozen conclusion"));
  const conclusion = row.conclusion;
  const basisTarget = row.basisDetail?.target ?? row.target;
  if (!conclusion) {
    card.append(node("p", "No review conclusion is frozen for this evidence entry."));
    return;
  }
  const badge = node("span", conclusion.decision);
  badge.className = `ev-decision${conclusion.decision === "revise" ? " revise" : ""}`;
  const meta = node("p", `Review #${conclusion.serial} · conclusion address ${basisTarget.sheet}/${basisTarget.edition}/${basisTarget.component}`);
  meta.className = "ev-conclusion-meta";
  const note = node("p", `“${conclusion.note}”`);
  const fingerprint = node("p", `Frozen geometry fingerprint ${conclusion.fingerprint.slice(0, 20)}…`);
  fingerprint.className = "ev-conclusion-meta";
  card.append(badge, meta, note, fingerprint);
}

function renderEvidenceRefs(row) {
  const card = el("ev-refs");
  card.replaceChildren();
  card.append(node("h3", `Precise references · ${row.referenceTargets.length}`));
  if (!row.referenceTargets.length) {
    card.append(node("p", "This component carries no reference addresses."));
    return;
  }
  const inPackage = new Set(evidenceRows.map(item => item.at));
  const list = document.createElement("ul");
  for (const ref of row.referenceTargets) {
    const at = address(ref);
    const item = document.createElement("li");
    item.append(node("code", at));
    if (inPackage.has(at)) {
      const jump = node("button", "Open that evidence");
      jump.type = "button";
      jump.className = "ev-ref-jump";
      jump.addEventListener("click", () => selectEvidence(at));
      const state = node("span", " · included in this package");
      state.className = "ev-ref-state";
      item.append(jump, state);
    } else {
      const state = node("span", " · exact address frozen with the package");
      state.className = "ev-ref-state";
      item.append(state);
    }
    list.append(item);
  }
  card.append(list);
}

function renderEvidenceDetail() {
  const row = evidenceRows.find(item => item.at === evidenceAt) ?? evidenceRows[0];
  if (!row) return;
  evidenceAt = row.at;
  const aligned = renderEvidencePlan(row);
  renderEvidenceLegend(row, aligned);
  renderEvidenceMissing(row);
  renderEvidenceConclusion(row);
  renderEvidenceRefs(row);
  const activeButton = el("ev-list").querySelector(`.ev-item[aria-pressed="true"]`);
  activeButton?.scrollIntoView?.({ block: "nearest" });
}

async function refresh() {
  const token = ++loadToken;
  const [next, preview] = await Promise.all([request("/api/workspace"), request("/api/preview")]);
  if (token !== loadToken) return;
  if (next.generation !== preview.generation) throw new Error("Workspace changed during reload. Reload again.");
  const sheet = el("sheet").value;
  const edition = el("edition").value;
  const part = selected?.id;
  workspace = next;
  candidate = preview;
  const sheets = new Map(next.catalog.map(item => [item.sheet, `${item.sheet} · ${item.discipline}`]));
  el("sheet").replaceChildren(...[...sheets].map(([id, label]) => new Option(label, id)));
  if (sheets.has(sheet)) el("sheet").value = sheet;
  renderEditions(edition);
  renderCandidate();
  renderArchive();
  await loadDrawing(part, token);
}

el("plan").addEventListener("click", async event => {
  if (!current) return;
  const token = ++hitToken;
  const { sheet, edition, layers } = current;
  const transform = el("plan").getScreenCTM();
  if (!transform) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  const query = new URLSearchParams({ sheet, edition, x: point.x, y: point.y });
  for (const layer of layers) if (!hidden.has(layer.id)) query.append("layer", layer.id);
  try {
    const result = await request(`/api/hit?${query}`);
    if (token !== hitToken) return;
    selected = result.parts[0];
    renderPlan();
    renderComponent();
  } catch (error) {
    if (token === hitToken) say(error.message, true);
  }
});

const report = error => say(error.message, true);
el("sheet").addEventListener("change", () => { renderEditions(); updateButtons(); void loadDrawing().catch(report); });
el("edition").addEventListener("change", () => { updateButtons(); void loadDrawing().catch(report); });
el("overlay").addEventListener("change", renderPlan);
el("visible-component").addEventListener("change", event => {
  hitToken++;
  selected = current?.parts.find(part => part.id === event.target.value);
  renderPlan();
  renderComponent();
});
el("reload").addEventListener("click", () => { void refresh().then(() => say("Workspace reloaded.")).catch(report); });
el("activate").addEventListener("click", () => {
  if (current) void write("select", { sheet: current.sheet, edition: current.edition }, "Release candidate updated.");
});
el("review").addEventListener("submit", event => {
  event.preventDefault();
  if (!selected || !current) return;
  const { sheet, edition } = current;
  const form = new FormData(event.currentTarget);
  void write("review", {
    target: { sheet, edition, component: selected.id }, fingerprint: selected.fingerprint,
    decision: form.get("decision"), note: form.get("note")
  }, "Conclusion recorded.", () => { el("review").elements.note.value = ""; });
});
el("issue").addEventListener("click", () => { void write("issue", {}, "Review package issued."); });
el("ev-close").addEventListener("click", closeEvidence);
el("evidence-modal").querySelector("[data-ev-close]").addEventListener("click", closeEvidence);
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && el("evidence-modal").classList.contains("open")) closeEvidence();
});
el("import-file").addEventListener("change", async event => {
  const [file] = event.target.files;
  if (!file) return;
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error("Plan payload exceeds 2 MiB");
    const drawing = JSON.parse(await file.text());
    await write("import", { drawing }, "Edition loaded. Select its sheet and edition to inspect it.");
  } catch (error) {
    report(error);
  } finally {
    el("import-file").value = "";
  }
});
updateButtons();
void refresh().catch(report);
