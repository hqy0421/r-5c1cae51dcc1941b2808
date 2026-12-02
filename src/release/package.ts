import { digest, key, resolve } from "../drawings/catalog.ts";
import type { Drawing, Target } from "../drawings/catalog.ts";
import { closure } from "../review/assessment.ts";
import type { Review, ReviewState } from "../review/assessment.ts";
import type { Point } from "../geometry/plan.ts";

export function prepare(state: ReviewState, generation: number) {
  const result = closure(state);
  return { generation, ...result, canIssue: result.selected.length > 0 && result.blockers.length === 0 };
}

/** Frozen graphics of one component in site (construction) coordinates. */
export interface FrozenGeometry {
  sheet: string;
  edition: string;
  component: string;
  label: string;
  layer: string;
  color: string | null;
  siteOutline: Point[];
  fingerprint: string;
}

/** The exact conclusion record that supplied the basis, frozen at issue time. */
export interface FrozenConclusion {
  serial: number;
  decision: Review["decision"];
  note: string;
  fingerprint: string;
}

/**
 * Everything needed to reopen the review basis of a package component without
 * touching the live workspace. `geometry` is null when the package does not
 * contain the basis edition's complete graphics; `missing` then names the exact
 * edition/address that is absent.
 */
export interface FrozenBasis {
  target: Target;
  conclusion: FrozenConclusion;
  edition: { sheet: string; edition: string; title: string; discipline: string } | null;
  geometry: FrozenGeometry | null;
  missing: Target | null;
}

export interface PackageComponent {
  target: Target;
  siteOutline: Point[];
  fingerprint: string;
  references: Target[];
  review?: Review;
  label?: string;
  layer?: string;
  color?: string | null;
  basis?: FrozenBasis | null;
}

export interface ReleaseEvidence {
  format: string;
  generation: number;
  issuedAt: string;
  drawings: Drawing[];
  components: PackageComponent[];
  clashes: ReturnType<typeof closure>["clashes"];
}

function geometryOf(sheet: Drawing, componentId: string): FrozenGeometry | null {
  const part = sheet.parts.find(candidate => candidate.id === componentId);
  if (!part) return null;
  const layer = sheet.layers.find(item => item.id === part.layer);
  return {
    sheet: sheet.sheet,
    edition: sheet.edition,
    component: part.id,
    label: part.label,
    layer: part.layer,
    color: layer?.color ?? null,
    siteOutline: structuredClone(part.siteOutline),
    fingerprint: part.fingerprint
  };
}

function conclusionOf(review: Review): FrozenConclusion {
  return {
    serial: review.serial,
    decision: review.decision,
    note: review.note,
    fingerprint: review.fingerprint
  };
}

/** Freeze the conclusion-forming original edition geometry while issuing. */
function freezeBasis(review: Review | undefined, catalog: Drawing[]): FrozenBasis | null {
  if (!review) return null;
  const conclusion = conclusionOf(review);
  const found = resolve(catalog, review.target);
  if (!found) {
    return { target: { ...review.target }, conclusion, edition: null, geometry: null, missing: { ...review.target } };
  }
  const { sheet, part } = found;
  return {
    target: { ...review.target },
    conclusion,
    edition: { sheet: sheet.sheet, edition: sheet.edition, title: sheet.title, discipline: sheet.discipline },
    geometry: geometryOf(sheet, part.id),
    missing: null
  };
}

export function issue(state: ReviewState, generation: number, issuedAt: string) {
  const candidate = prepare(state, generation);
  if (!candidate.canIssue) throw new Error("Review closure has blockers");
  const evidence: ReleaseEvidence = {
    format: "sheetverdict/release-1",
    generation,
    issuedAt,
    drawings: candidate.selected,
    components: candidate.rows.map(row => {
      const sheet = candidate.selected.find(item => item.sheet === row.target.sheet && item.edition === row.target.edition);
      const color = sheet?.layers.find(layer => layer.id === row.part.layer)?.color ?? null;
      return {
        target: row.target,
        siteOutline: row.part.siteOutline,
        fingerprint: row.part.fingerprint,
        references: row.part.refs,
        review: row.review,
        label: row.part.label,
        layer: row.part.layer,
        color,
        basis: freezeBasis(row.review, state.catalog)
      };
    }),
    clashes: candidate.clashes
  };
  return { id: digest(evidence), ...structuredClone(evidence) };
}

export type IssuedPackage = ReturnType<typeof issue>;

export function manifest(packages: IssuedPackage[]) {
  return packages.map(({ id, issuedAt, generation, drawings }) => ({
    id, issuedAt, generation, sheets: drawings.map(drawing => `${drawing.sheet}/${drawing.edition}`)
  }));
}

export function evidenceIndex(record: IssuedPackage) {
  return evidenceView(record).map(row => ({
    at: row.at,
    basis: row.basis,
    references: row.references
  }));
}

/** Rich, self-contained evidence row for the archive basis viewer. */
export interface EvidenceRow {
  /** `${sheet}/${edition}/${component}` — stable key and legacy index field. */
  at: string;
  /** Basis address key, or null when the component had no frozen review. */
  basis: string | null;
  target: Target;
  /** The published (released) component geometry frozen in the package. */
  published: FrozenGeometry;
  /** Alias of `published`, naming the released edition explicitly. */
  publishedGeometry: FrozenGeometry;
  conclusion: FrozenConclusion | null;
  /** The conclusion-forming original edition plus its frozen geometry. */
  basisDetail: FrozenBasis | null;
  /** The conclusion-forming original geometry, or null when the edition is absent. */
  original: FrozenGeometry | null;
  /** Flat alias of `basisDetail.geometry`. */
  basisGeometry: FrozenGeometry | null;
  /** Exact address of the basis edition/component whose graphics are missing. */
  missing: Target | null;
  /** `${sheet}/${edition}` of the missing basis edition, or null. */
  missingEdition: string | null;
  /** Precise reference addresses as keys (legacy shape). */
  references: string[];
  /** Precise reference addresses as structured targets. */
  referenceTargets: Target[];
}

/**
 * Builds the evidence viewer model strictly from the immutable package record.
 * New packages carry explicit frozen basis geometry. Older release-1 packages
 * only embedded the active drawings; the basis geometry is then looked up
 * inside those frozen drawings, and if it is still absent the row reports the
 * exact missing edition instead of failing the whole evidence browse.
 */
export function evidenceView(record: IssuedPackage): EvidenceRow[] {
  const editionKey = (sheet: string, edition: string) => `${sheet}/${edition}`;
  const frozenDrawings = new Map(
    record.drawings.map(drawing => [editionKey(drawing.sheet, drawing.edition), drawing])
  );

  return record.components.map(component => {
    const at = key(component.target);
    const publishedDrawing = frozenDrawings.get(editionKey(component.target.sheet, component.target.edition));
    const publishedPart = publishedDrawing?.parts.find(part => part.id === component.target.component);
    const layerId = component.layer ?? publishedPart?.layer ?? "";
    const published: FrozenGeometry = {
      sheet: component.target.sheet,
      edition: component.target.edition,
      component: component.target.component,
      label: component.label ?? publishedPart?.label ?? component.target.component,
      layer: layerId,
      color: component.color ?? publishedDrawing?.layers.find(layer => layer.id === layerId)?.color ?? null,
      siteOutline: component.siteOutline,
      fingerprint: component.fingerprint
    };

    let basisDetail: FrozenBasis | null = null;
    if (component.review) {
      const review = component.review;
      const conclusion = conclusionOf(review);
      let geometry = component.basis?.geometry ?? null;
      let edition = component.basis?.edition ?? null;
      let missing = component.basis?.missing ?? null;

      if (!geometry) {
        // Backward compatibility: recover the basis graphics from drawings
        // frozen inside the package (local conclusions or active predecessors).
        const sourceDrawing = frozenDrawings.get(editionKey(review.target.sheet, review.target.edition));
        const sourcePart = sourceDrawing?.parts.find(part => part.id === review.target.component);
        if (sourceDrawing && sourcePart) {
          geometry = geometryOf(sourceDrawing, sourcePart.id);
          edition = {
            sheet: sourceDrawing.sheet,
            edition: sourceDrawing.edition,
            title: sourceDrawing.title,
            discipline: sourceDrawing.discipline
          };
          missing = null;
        } else {
          missing = { ...review.target };
          edition = component.basis?.edition ?? null;
        }
      }

      basisDetail = { target: { ...review.target }, conclusion, edition, geometry, missing };
    }

    const basisGeometry = basisDetail?.geometry ?? null;
    const missing = basisDetail?.missing ?? null;
    return {
      at,
      basis: component.review ? key(component.review.target) : null,
      target: { ...component.target },
      published,
      publishedGeometry: published,
      conclusion: basisDetail?.conclusion ?? null,
      basisDetail,
      original: basisGeometry,
      basisGeometry,
      missing,
      missingEdition: missing ? editionKey(missing.sheet, missing.edition) : null,
      references: component.references.map(key),
      referenceTargets: component.references.map(reference => ({ ...reference }))
    };
  });
}
