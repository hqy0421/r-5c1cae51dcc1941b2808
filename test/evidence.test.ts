import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/http.ts";
import { compile, drawing } from "../src/drawings/catalog.ts";
import type { EditionInput } from "../src/drawings/catalog.ts";
import { evidenceIndex, evidenceView } from "../src/release/package.ts";
import type { IssuedPackage } from "../src/release/package.ts";
import type { Seed } from "../src/server/store.ts";

const seed: Seed = JSON.parse(await readFile(new URL("../fixtures/north-hall.json", import.meta.url), "utf8"));
const catalog = seed.drawings.map(compile);
const r1Wall = drawing(catalog, "A101", "r1")!.parts.find(part => part.id === "wall-n")!;
const r2Wall = drawing(catalog, "A101", "r2")!.parts.find(part => part.id === "wall-n")!;

interface Harness {
  origin: string;
  file: string;
  get: (path: string) => Promise<any>;
  post: (path: string, body: object) => Promise<{ status: number; body: any }>;
  close: () => Promise<void>;
}

async function boot(file: string): Promise<Harness> {
  const app = createApp(file);
  await new Promise<void>(resolve => app.listen(0, "127.0.0.1", resolve));
  const bound = app.address();
  assert.ok(bound && typeof bound === "object");
  const origin = `http://127.0.0.1:${bound.port}`;
  return {
    origin,
    file,
    get: (path: string) => fetch(origin + path).then(response => response.json()),
    post: async (path: string, body: object) => {
      const response = await fetch(origin + path, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise<void>((resolve, reject) => app.close(error => (error ? reject(error) : resolve())))
  };
}

/** Complete every open review and clash, then issue a package. */
async function issueComplete(h: Harness) {
  const initial = await h.get("/api/preview");
  let generation = initial.generation;
  const command = async (path: string, body: object) => {
    const { status, body: result } = await h.post(path, { ...body, generation });
    assert.equal(status, 200, JSON.stringify(result));
    generation = result.generation;
    return result;
  };
  for (const row of initial.rows.filter((row: { review?: unknown }) => !row.review)) {
    await command("/api/review", {
      target: row.target, fingerprint: row.part.fingerprint, decision: "accepted", note: "Checked split clearance"
    });
  }
  for (const clash of initial.clashes) {
    await command("/api/resolve", { clash: clash.id, note: "Confirmed coordinated opening" });
  }
  const issued = await command("/api/issue", {});
  return { pid: issued.issued as string, generation, initial };
}

test("package evidence shows published and conclusion-original geometry in one site view model", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-evidence-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const h = await boot(join(folder, "workspace.json"));
  t.after(() => h.close());

  const { pid } = await issueComplete(h);
  const path = `/api/releases/${pid}`;
  const rows: any[] = await h.get(`${path}/evidence`);

  assert.equal(rows.length, 8);
  // Legacy index shape is still produced from the rich view model.
  const record = await h.get(path);
  const wallIndex = evidenceIndex(record as IssuedPackage).find(row => row.at === "A101/r2/wall-n");
  assert.deepEqual(wallIndex, { at: "A101/r2/wall-n", basis: "A101/r1/wall-n", references: [] });

  const wall = rows.find(row => row.at === "A101/r2/wall-n")!;
  assert.equal(wall.basis, "A101/r1/wall-n");

  // Published edition geometry is the frozen r2 outline in site coordinates.
  assert.equal(wall.published.sheet, "A101");
  assert.equal(wall.published.edition, "r2");
  assert.equal(wall.published.label, "North partition");
  assert.equal(wall.published.color, "#65d4cf");
  assert.deepEqual(wall.published.siteOutline, r2Wall.siteOutline);
  assert.equal(wall.published.fingerprint, r2Wall.fingerprint);

  // The conclusion-forming original (inherited r1 approval) is frozen too.
  const basis = wall.basisDetail;
  assert.deepEqual(basis.target, { sheet: "A101", edition: "r1", component: "wall-n" });
  assert.equal(basis.missing, null);
  assert.ok(basis.geometry, "basis geometry must be captured in the package");
  assert.equal(basis.geometry.sheet, "A101");
  assert.equal(basis.geometry.edition, "r1");
  assert.equal(basis.geometry.label, "North partition");
  assert.deepEqual(basis.geometry.siteOutline, r1Wall.siteOutline);
  assert.equal(basis.geometry.fingerprint, r1Wall.fingerprint);
  assert.equal(basis.edition.title, "North hall partitions");
  assert.equal(basis.edition.discipline, "ARC");
  assert.equal(basis.conclusion.serial, 1);
  assert.equal(basis.conclusion.decision, "accepted");
  assert.equal(basis.conclusion.note, "Approved in the opening coordination round.");
  // Registration aligns both editions in the same construction coordinates.
  assert.equal(basis.geometry.fingerprint, wall.published.fingerprint);
  // Flat dual-view aliases expose the same two geometries.
  assert.equal(wall.publishedGeometry.edition, "r2");
  assert.equal(wall.original.edition, "r1");
  assert.deepEqual(wall.basisGeometry.siteOutline, basis.geometry.siteOutline);
  assert.equal(wall.missing, null);
  assert.equal(wall.missingEdition, null);

  // A locally recorded conclusion points the original at the published edition.
  const core = rows.find(row => row.at === "A101/r2/core")!;
  assert.deepEqual(core.basisDetail.target, { sheet: "A101", edition: "r2", component: "core" });
  assert.equal(core.basisDetail.conclusion.serial, 8);
  assert.equal(core.basisDetail.conclusion.note, "Checked split clearance");
  assert.deepEqual(core.basisDetail.geometry.siteOutline, core.published.siteOutline);

  // Precise references are frozen as structured addresses and keys.
  const grille = rows.find(row => row.at === "M101/r1/grille")!;
  assert.deepEqual(grille.referenceTargets, [{ sheet: "A101", edition: "r2", component: "wall-n" }]);
  assert.deepEqual(grille.references, ["A101/r2/wall-n"]);

  // Single-entry route and query form.
  const byPath = await h.get(`${path}/evidence/A101/r2/wall-n`);
  assert.equal(byPath.at, "A101/r2/wall-n");
  const byQuery = await h.get(`${path}/evidence?at=A101/r2/core`);
  assert.equal(byQuery.at, "A101/r2/core");
  const missingEntry = await h.get(`${path}/evidence/A101/r2/nope`);
  assert.equal(missingEntry.error, "Evidence entry not found");
  const missingPackage = await h.get(`/api/releases/${"a".repeat(64)}/evidence`);
  assert.equal(missingPackage.error, "Release not found");

  // The workbench shell ships the viewer markup and wiring.
  const html = await fetch(h.origin + "/").then(response => response.text());
  assert.match(html, /id="evidence-modal"/);
  assert.match(html, /id="ev-plan"/);
  const appJs = await fetch(h.origin + "/app.js").then(response => response.text());
  assert.match(appJs, /openEvidence/);
  assert.match(appJs, /ev-missing/);
});

test("later edition switches and re-reviews leave old package evidence byte-for-byte frozen", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-immutable-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const h = await boot(join(folder, "workspace.json"));
  t.after(() => h.close());

  const { pid, generation: postIssueGeneration } = await issueComplete(h);
  const path = `/api/releases/${pid}`;
  const evidenceBefore = await h.get(`${path}/evidence`);
  const packageBefore = await h.get(path);

  // The issue command already advanced the workspace generation.
  let generation = postIssueGeneration;
  const command = async (route: string, body: object) => {
    const { status, body: result } = await h.post(route, { ...body, generation });
    assert.equal(status, 200, JSON.stringify(result));
    generation = result.generation;
  };

  // The active drawing moves back to r1 and the r1 partition is re-reviewed...
  await command("/api/select", { sheet: "A101", edition: "r1" });
  await command("/api/review", {
    target: { sheet: "A101", edition: "r1", component: "wall-n" },
    fingerprint: r1Wall.fingerprint, decision: "accepted", note: "Later re-review after the release"
  });
  // ...a brand-new edition is imported and made active...
  const r3: EditionInput = structuredClone(seed.drawings.find(d => d.sheet === "A101" && d.edition === "r2")!);
  r3.edition = "r3";
  await command("/api/import", { drawing: r3 });
  await command("/api/select", { sheet: "A101", edition: "r3" });
  await command("/api/select", { sheet: "M101", edition: "r2" });

  // ...and the archived package still reports the original geometry, conclusion
  // and precise references exactly as issued.
  const evidenceAfter = await h.get(`${path}/evidence`);
  assert.deepEqual(evidenceAfter, evidenceBefore);
  const packageAfter = await h.get(path);
  assert.deepEqual(packageAfter, packageBefore);

  const wall = evidenceAfter.find((row: any) => row.at === "A101/r2/wall-n");
  assert.equal(wall.basisDetail.conclusion.serial, 1);
  assert.equal(wall.basisDetail.conclusion.note, "Approved in the opening coordination round.");
  assert.notEqual(wall.basisDetail.conclusion.note, "Later re-review after the release");
  assert.deepEqual(wall.basisDetail.geometry.siteOutline, r1Wall.siteOutline);
});

test("old package without basis graphics flags the missing edition and keeps other evidence browsable", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-oldpkg-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const h = await boot(join(folder, "workspace.json"));
  t.after(() => h.close());

  const { pid } = await issueComplete(h);

  // Simulate a release-1-era package: component rows carry only the original
  // fields; the explicit frozen basis block (and label/layer/color) is absent.
  const workspaceFile = h.file;
  const workspace = JSON.parse(await readFile(workspaceFile, "utf8"));
  assert.equal(workspace.packages[0].id, pid);
  for (const component of workspace.packages[0].components) {
    delete component.basis;
    delete component.label;
    delete component.layer;
    delete component.color;
  }
  const oldFile = join(folder, "legacy-package.json");
  await writeFile(oldFile, JSON.stringify(workspace));

  // A fresh server opening the old state file must degrade, not fail.
  const legacy = await boot(oldFile);
  t.after(() => legacy.close());
  const path = `/api/releases/${pid}`;
  const rows: any[] = await legacy.get(`${path}/evidence`);
  assert.equal(rows.length, 8);

  const wall = rows.find(row => row.at === "A101/r2/wall-n")!;
  // A101/r1 was never an active selected drawing in the issued candidate, so
  // the old package cannot recover the basis edition's complete graphics.
  assert.equal(wall.basisDetail.geometry, null);
  assert.deepEqual(wall.basisDetail.missing, { sheet: "A101", edition: "r1", component: "wall-n" });
  // Flat aliases carry the same explicit missing-edition signal.
  assert.equal(wall.original, null);
  assert.equal(wall.basisGeometry, null);
  assert.deepEqual(wall.missing, { sheet: "A101", edition: "r1", component: "wall-n" });
  assert.equal(wall.missingEdition, "A101/r1");
  // The frozen conclusion itself remains fully readable.
  assert.equal(wall.basisDetail.conclusion.note, "Approved in the opening coordination round.");
  assert.equal(wall.basisDetail.conclusion.serial, 1);
  // The published geometry is still present and rendered.
  assert.deepEqual(wall.published.siteOutline, r2Wall.siteOutline);

  // Other evidence entries still resolve their originals from the package's
  // frozen drawings (local conclusions and active editions).
  const core = rows.find(row => row.at === "A101/r2/core")!;
  assert.equal(core.basisDetail.missing, null);
  assert.ok(core.basisDetail.geometry);
  assert.equal(core.basisDetail.geometry.edition, "r2");
  assert.equal(core.basisDetail.geometry.label, "West service core");
  const grille = rows.find(row => row.at === "M101/r1/grille")!;
  assert.ok(grille.basisDetail.geometry);
  assert.equal(grille.basisDetail.geometry.edition, "r1");
  // Every row stays navigable with its published outline intact.
  for (const row of rows) {
    assert.ok(Array.isArray(row.published.siteOutline) && row.published.siteOutline.length >= 3);
    assert.ok(row.at && row.basis !== undefined);
  }

  // The pure view model reports the same missing marker for a hand-built record.
  const view = evidenceView(workspace.packages[0] as IssuedPackage);
  const wallView = view.find(row => row.at === "A101/r2/wall-n")!;
  assert.equal(wallView.basisDetail?.geometry, null);
  assert.deepEqual(wallView.basisDetail?.missing, { sheet: "A101", edition: "r1", component: "wall-n" });
});
