import { makeIfcGuid } from "./ifc-engine";
import {
  AMENDMENT_STATUS_NOTE,
  STATUS_NOTE,
  findReclassifyTarget,
  matchAccepted,
  type MappingProperty,
  type ReclassifyTargetOption
} from "./mapping";
import { collectReferences, formatRefList, nextStepId, parseEnum, parseRef, parseRefList, parseStep, quoteStep, serializeStep, splitStepArgs, unquoteStep, type StepModel, type StepRecord } from "./step-parser";
import type {
  ReclassifyAnswers,
  ReclassifyElementRow,
  ReclassifyEntityCount,
  ReclassifyMove,
  ReclassifyPreview,
  ReclassifyPreviewElement,
  ReclassifyPreviewRow,
  ReclassifyQuestion,
  ReclassifyResult,
  ValidationResult
} from "./types";

/** Answer that keeps a value that does not match the COP as it is. */
export const KEEP_AS_IS = "__KEEP__";

const PLACEHOLDER_TEXT_VALUES = new Set(["", "-", "--"]);

// Products that are not building elements, or whose attribute layout this release does not convert.
const EXCLUDED_SOURCE_ENTITIES = new Set([
  "IFCPROJECT", "IFCSITE", "IFCBUILDING", "IFCBUILDINGSTOREY", "IFCOPENINGELEMENT", "IFCOPENINGSTANDARDCASE",
  "IFCANNOTATION", "IFCVIRTUALELEMENT", "IFCPROXY", "IFCSPATIALZONE", "IFCEXTERNALSPATIALELEMENT",
  "IFCPROJECTIONELEMENT", "IFCSURFACEFEATURE", "IFCVOIDINGFEATURE", "IFCGRID", "IFCDISTRIBUTIONPORT"
]);

const SPATIAL_CONTAINERS = new Set(["IFCBUILDINGSTOREY", "IFCBUILDING", "IFCSITE", "IFCSPACE"]);

// Relationships that may point at an element this release converts; anything else leaves the element untouched.
const HANDLED_RELATIONS = new Set([
  "IFCRELDEFINESBYPROPERTIES", "IFCRELDEFINESBYTYPE", "IFCRELASSOCIATESMATERIAL", "IFCRELASSOCIATESCLASSIFICATION",
  "IFCRELASSOCIATESDOCUMENT", "IFCRELASSOCIATESLIBRARY", "IFCRELASSIGNSTOGROUP", "IFCRELCONTAINEDINSPATIALSTRUCTURE",
  "IFCRELAGGREGATES"
]);

const DIMENSION_NAMES = new Set([
  "length", "width", "height", "depth", "thickness", "diameter", "radius", "perimeter", "area", "volume", "span", "elevation", "size",
  "grossarea", "netarea", "grossvolume", "netvolume", "clearwidth", "clearheight", "clearlength"
]);
const DIMENSION_MEASURES = new Set(["IFCLENGTHMEASURE", "IFCPOSITIVELENGTHMEASURE", "IFCNONNEGATIVELENGTHMEASURE", "IFCAREAMEASURE", "IFCVOLUMEMEASURE"]);

const SPACE_BASE_QUANTITIES = new Set([
  "Height", "FinishCeilingHeight", "FinishFloorHeight", "GrossPerimeter", "NetPerimeter", "GrossFloorArea", "NetFloorArea",
  "GrossWallArea", "NetWallArea", "GrossCeilingArea", "NetCeilingArea", "GrossVolume", "NetVolume"
]);

// ---------------------------------------------------------------------------------------------
// Indexes, built once per call.
// ---------------------------------------------------------------------------------------------

interface ModelIndex {
  model: StepModel;
  /** record id -> ids of records whose arguments refer to it */
  referrers: Map<number, number[]>;
  /** object id -> IfcRelDefinesByProperties ids */
  propertyRels: Map<number, number[]>;
  /** property set id -> IfcRelDefinesByProperties ids */
  psetRels: Map<number, number[]>;
}

function buildIndex(model: StepModel): ModelIndex {
  const referrers = new Map<number, number[]>();
  const propertyRels = new Map<number, number[]>();
  const psetRels = new Map<number, number[]>();
  for (const record of model.records.values()) {
    for (const ref of new Set(collectReferences(record.args))) push(referrers, ref, record.id);
    if (record.entity === "IFCRELDEFINESBYPROPERTIES") {
      const pset = parseRef(record.args[5] ?? "");
      if (pset !== undefined) push(psetRels, pset, record.id);
      for (const id of parseRefList(record.args[4] ?? "")) push(propertyRels, id, record.id);
    }
  }
  return { model, referrers, propertyRels, psetRels };
}

function push(map: Map<number, number[]>, key: number, value: number) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function relationsOf(index: ModelIndex, id: number, entity: string, objectArg: number): StepRecord[] {
  return (index.referrers.get(id) ?? [])
    .map((relId) => index.model.records.get(relId))
    .filter((rel): rel is StepRecord => rel?.entity === entity && parseRefList(rel.args[objectArg] ?? "").includes(id));
}

// ---------------------------------------------------------------------------------------------
// Step 1 and 3: what is in the file.
// ---------------------------------------------------------------------------------------------

/** Element entities in the file that this release can convert, with counts. */
export function listReclassifyEntities(text: string): ReclassifyEntityCount[] {
  const model = parseStep(text);
  const counts = new Map<string, number>();
  for (const record of model.records.values()) {
    if (isSupportedSource(record, model)) counts.set(record.entity, (counts.get(record.entity) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([entity, count]) => ({ entity, label: entityLabel(entity), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function isSupportedSource(record: StepRecord, model: StepModel): boolean {
  if (EXCLUDED_SOURCE_ENTITIES.has(record.entity) || record.entity.startsWith("IFCSTRUCTURAL") || record.entity.startsWith("IFCREL")) return false;
  if (!record.args[0]?.startsWith("'")) return false;
  const placement = model.records.get(parseRef(record.args[5] ?? "") ?? -1);
  if (!placement || (placement.entity !== "IFCLOCALPLACEMENT" && placement.entity !== "IFCGRIDPLACEMENT")) return false;
  if (record.entity === "IFCSPACE") return record.args.length === 11;
  if (record.args.length === 8) return true;
  return record.args.length === 9 && /^(\$|\.[A-Z0-9_]+\.)$/.test(record.args[8].trim());
}

/** One row per element of the chosen entity, with the columns the selection table filters on. */
export function listReclassifyElements(text: string, entity: string): ReclassifyElementRow[] {
  const model = parseStep(text);
  const index = buildIndex(model);
  const layers = buildLayerIndex(model);
  const rows: ReclassifyElementRow[] = [];
  for (const record of model.records.values()) {
    if (record.entity !== entity || !isSupportedSource(record, model)) continue;
    rows.push(describeElement(record, index, layers));
  }
  return rows;
}

function describeElement(record: StepRecord, index: ModelIndex, layers: Map<number, string[]>): ReclassifyElementRow {
  const model = index.model;
  const isSpace = record.entity === "IFCSPACE";
  const typeRel = relationsOf(index, record.id, "IFCRELDEFINESBYTYPE", 4)[0];
  const type = typeRel ? model.records.get(parseRef(typeRel.args[5] ?? "") ?? -1) : undefined;
  const materialRel = relationsOf(index, record.id, "IFCRELASSOCIATESMATERIAL", 4)[0];
  const container = containerOf(index, record.id);
  const representation = model.records.get(parseRef(record.args[6] ?? "") ?? -1);
  const layerNames = representation ? parseRefList(representation.args[2] ?? "").flatMap((id) => layers.get(id) ?? []) : [];
  const properties: Record<string, string> = {};
  for (const { pset, items } of elementPropertySets(index, record.id)) {
    for (const item of items) {
      const value = propertyDisplay(item);
      if (value !== undefined) properties[`${pset.name}.${unquoteStep(item.args[0] ?? "")}`] = value;
    }
  }
  return {
    expressId: record.id,
    globalId: unquoteStep(record.args[0] ?? ""),
    name: unquoteStep(record.args[2] ?? ""),
    objectType: unquoteStep(record.args[4] ?? ""),
    predefinedType: parseEnum((isSpace ? record.args[9] : record.args[8]) ?? ""),
    classification: relationsOf(index, record.id, "IFCRELASSOCIATESCLASSIFICATION", 4).map((rel) => classificationLabel(model, rel)).filter(Boolean).join("; "),
    layer: [...new Set(layerNames)].join("; "),
    typeName: type ? unquoteStep(type.args[2] ?? "") : "",
    material: materialRel ? materialLabel(model, parseRef(materialRel.args[5] ?? "")) : "",
    storey: container ? unquoteStep(model.records.get(container.containerId)?.args[2] ?? "") || `#${container.containerId}` : "",
    tag: isSpace ? "" : unquoteStep(record.args[7] ?? ""),
    properties
  };
}

function buildLayerIndex(model: StepModel): Map<number, string[]> {
  const result = new Map<number, string[]>();
  for (const record of model.records.values()) {
    if (record.entity !== "IFCPRESENTATIONLAYERASSIGNMENT" && record.entity !== "IFCPRESENTATIONLAYERWITHSTYLE") continue;
    const name = unquoteStep(record.args[0] ?? "");
    for (const id of parseRefList(record.args[2] ?? "")) result.set(id, [...(result.get(id) ?? []), name]);
  }
  return result;
}

function classificationLabel(model: StepModel, rel: StepRecord): string {
  const ref = model.records.get(parseRef(rel.args[5] ?? "") ?? -1);
  if (!ref) return "";
  if (ref.entity === "IFCCLASSIFICATIONREFERENCE") return unquoteStep(ref.args[1] ?? "") || unquoteStep(ref.args[2] ?? "");
  return unquoteStep(ref.args[0] ?? "");
}

function materialLabel(model: StepModel, id: number | undefined, depth = 0): string {
  const record = id === undefined ? undefined : model.records.get(id);
  if (!record || depth > 4) return "";
  switch (record.entity) {
    case "IFCMATERIAL":
    case "IFCMATERIALCONSTITUENTSET":
    case "IFCMATERIALPROFILESET":
      return unquoteStep(record.args[0] ?? "");
    case "IFCMATERIALLAYERSET":
      return unquoteStep(record.args[1] ?? "") || parseRefList(record.args[0] ?? "").map((layer) => materialLabel(model, parseRef(model.records.get(layer)?.args[0] ?? ""), depth + 1)).filter(Boolean).join(" / ");
    case "IFCMATERIALLAYERSETUSAGE":
    case "IFCMATERIALPROFILESETUSAGE":
    case "IFCMATERIALPROFILESETUSAGETAPERING":
      return materialLabel(model, parseRef(record.args[0] ?? ""), depth + 1);
    case "IFCMATERIALLIST":
      return parseRefList(record.args[0] ?? "").map((item) => materialLabel(model, item, depth + 1)).filter(Boolean).join(" / ");
    default:
      return unquoteStep(record.args[0] ?? "");
  }
}

function containerOf(index: ModelIndex, id: number): { relId: number; containerId: number; via: "contained" | "aggregated" } | undefined {
  const contained = relationsOf(index, id, "IFCRELCONTAINEDINSPATIALSTRUCTURE", 4)[0];
  if (contained) return { relId: contained.id, containerId: parseRef(contained.args[5] ?? "") ?? -1, via: "contained" };
  const aggregated = relationsOf(index, id, "IFCRELAGGREGATES", 5)[0];
  if (aggregated) return { relId: aggregated.id, containerId: parseRef(aggregated.args[4] ?? "") ?? -1, via: "aggregated" };
  return undefined;
}

interface SourceSet {
  relId: number;
  pset: { id: number; name: string; entity: string; args: string[] };
  items: StepRecord[];
  fromType: boolean;
}

function elementPropertySets(index: ModelIndex, id: number): SourceSet[] {
  const result: SourceSet[] = [];
  for (const relId of index.propertyRels.get(id) ?? []) {
    const rel = index.model.records.get(relId);
    const pset = index.model.records.get(parseRef(rel?.args[5] ?? "") ?? -1);
    if (!rel || !pset) continue;
    result.push(toSourceSet(index.model, relId, pset, false));
  }
  return result;
}

function toSourceSet(model: StepModel, relId: number, pset: StepRecord, fromType: boolean): SourceSet {
  const listArg = pset.entity === "IFCELEMENTQUANTITY" ? 5 : 4;
  const items = parseRefList(pset.args[listArg] ?? "").map((id) => model.records.get(id)).filter((item): item is StepRecord => item !== undefined);
  return { relId, pset: { id: pset.id, name: unquoteStep(pset.args[2] ?? ""), entity: pset.entity, args: pset.args }, items, fromType };
}

/** Suggest a row when one of its names contains the start of every word of the component name. */
export function suggestionReason(row: ReclassifyElementRow, component: string): string | undefined {
  const stems = component.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2).map((word) => word.slice(0, 6));
  if (!stems.length) return undefined;
  const fields: Array<[string, string]> = [["Name", row.name], ["ObjectType", row.objectType], ["Classification", row.classification], ["Layer", row.layer], ["Type name", row.typeName]];
  for (const [label, value] of fields) {
    const text = value.toLowerCase();
    if (text && stems.every((stem) => text.includes(stem))) return `${label} contains "${value}"`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Values.
// ---------------------------------------------------------------------------------------------

/** The value of a property as text; undefined for no value or an Archicad "-" placeholder. */
function propertyText(property: StepRecord): string | undefined {
  let raw: string;
  if (property.entity === "IFCPROPERTYSINGLEVALUE") raw = property.args[2] ?? "$";
  else if (property.entity === "IFCPROPERTYENUMERATEDVALUE") {
    const list = (property.args[2] ?? "$").trim();
    if (!list.startsWith("(")) return undefined;
    raw = splitStepArgs(list.slice(1, -1))[0] ?? "$";
  } else return undefined;
  const text = typedText(raw);
  return text === undefined || PLACEHOLDER_TEXT_VALUES.has(text.trim()) ? undefined : text;
}

function typedText(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "$" || trimmed === "") return undefined;
  const match = trimmed.match(/^([A-Z0-9_]+)\((.*)\)$/i);
  const inner = match ? match[2].trim() : trimmed;
  if (inner.startsWith("'")) return unquoteStep(inner);
  if (/^\.T\.$/i.test(inner)) return "TRUE";
  if (/^\.F\.$/i.test(inner)) return "FALSE";
  if (/^\.U\.$/i.test(inner)) return "UNKNOWN";
  return inner;
}

function measureType(property: StepRecord): string | undefined {
  if (property.entity !== "IFCPROPERTYSINGLEVALUE") return undefined;
  return (property.args[2] ?? "").trim().match(/^([A-Z0-9_]+)\(/i)?.[1]?.toUpperCase();
}

/** Short text for the preview and the selection table. */
function propertyDisplay(property: StepRecord): string | undefined {
  if (property.entity === "IFCPROPERTYSINGLEVALUE" || property.entity === "IFCPROPERTYENUMERATEDVALUE") {
    const text = propertyText(property);
    if (text !== undefined) return formatDisplayNumber(text);
    const raw = (property.args[2] ?? "$").trim().replace(/^\((.*)\)$/, "$1");
    return typedText(raw) ?? "(empty)";
  }
  if (property.entity.startsWith("IFCQUANTITY")) return formatDisplayNumber(property.args[3] ?? "");
  return property.entity.replace(/^IFC/, "Ifc");
}

function formatDisplayNumber(text: string): string {
  const numeric = Number(text);
  if (text.trim() !== "" && Number.isFinite(numeric) && !Number.isInteger(numeric)) return String(Math.round(numeric * 1000) / 1000);
  return text.replace(/\.$/, "");
}

/** Arguments for a single value of the mapping's type, or undefined when the text cannot be converted. */
function convertValue(name: string, text: string, mapping: MappingProperty, source?: StepRecord): string[] | undefined {
  const wrap = (value: string) => [quoteStep(name), "$", value, "$"];
  const sourceMeasure = source ? measureType(source) : undefined;
  const sourceValue = source?.entity === "IFCPROPERTYSINGLEVALUE" ? (source.args[2] ?? "").trim() : undefined;
  const number = Number(text.trim());
  const isNumber = text.trim() !== "" && Number.isFinite(number);
  switch (mapping.type) {
    case "Boolean": {
      if (sourceMeasure === "IFCBOOLEAN" && sourceValue) return wrap(sourceValue);
      const lowered = text.trim().toLowerCase();
      if (["true", "yes", "y", "1", ".t."].includes(lowered)) return wrap("IFCBOOLEAN(.T.)");
      if (["false", "no", "n", "0", ".f."].includes(lowered)) return wrap("IFCBOOLEAN(.F.)");
      return undefined;
    }
    case "Length":
      if (sourceMeasure && ["IFCLENGTHMEASURE", "IFCPOSITIVELENGTHMEASURE", "IFCNONNEGATIVELENGTHMEASURE"].includes(sourceMeasure) && sourceValue) return wrap(sourceValue);
      return isNumber ? wrap(`IFCLENGTHMEASURE(${stepReal(number)})`) : undefined;
    case "Area":
      if (sourceMeasure === "IFCAREAMEASURE" && sourceValue) return wrap(sourceValue);
      return isNumber ? wrap(`IFCAREAMEASURE(${stepReal(number)})`) : undefined;
    case "Volume":
      if (sourceMeasure === "IFCVOLUMEMEASURE" && sourceValue) return wrap(sourceValue);
      return isNumber ? wrap(`IFCVOLUMEMEASURE(${stepReal(number)})`) : undefined;
    case "Integer":
      if (sourceMeasure === "IFCINTEGER" && sourceValue) return wrap(sourceValue);
      return isNumber && Number.isInteger(number) ? wrap(`IFCINTEGER(${number})`) : undefined;
    case "Real":
      if (sourceMeasure === "IFCREAL" && sourceValue) return wrap(sourceValue);
      return isNumber ? wrap(`IFCREAL(${stepReal(number)})`) : undefined;
    case "Label":
      if (sourceMeasure === "IFCLABEL" && sourceValue) return wrap(sourceValue);
      return wrap(`IFCLABEL(${quoteStep(text)})`);
    default:
      // Types this release does not convert keep the value exactly as it is.
      if (source?.entity === "IFCPROPERTYSINGLEVALUE") return [quoteStep(name), ...source.args.slice(1)];
      return wrap(`IFCLABEL(${quoteStep(text)})`);
  }
}

function stepReal(value: number): string {
  const text = String(value);
  return /[.eE]/.test(text) ? text : `${text}.`;
}

// ---------------------------------------------------------------------------------------------
// Planning: what happens to one element. Pure; nothing in the model changes here.
// ---------------------------------------------------------------------------------------------

interface PlannedProperty {
  set: string;
  name: string;
  /** Arguments after the name, for the new property record. */
  entity: string;
  args: string[];
  from: string;
  display: string;
  /** True when this is a quantity, written to an IfcElementQuantity. */
  quantity: boolean;
  /** Item that must be found after the fix (no-information-lost check). */
  inventory: boolean;
}

interface ElementPlan {
  record: StepRecord;
  oldEntity: string;
  newEntity: string;
  newArgs: string[];
  container?: { relId: number; containerId: number; via: "contained" | "aggregated" };
  typeRelIds: number[];
  materialRelIds: number[];
  propertyRelIds: number[];
  sets: Map<string, PlannedProperty[]>;
  quantitySets: Map<string, { method: string; items: PlannedProperty[] }>;
  rows: ReclassifyPreviewRow[];
  moves: ReclassifyMove[];
  questionKeys: string[];
}

interface PlanContext {
  index: ModelIndex;
  target: ReclassifyTargetOption;
  mainSet: string;
  dimensionSet: string;
  answers: ReclassifyAnswers;
  questions: Map<string, ReclassifyQuestion>;
  /** Aggregation links created in this batch, per container, so elements in one storey share one link. */
  createdAggregates: Map<number, number>;
}

function planSets(target: ReclassifyTargetOption) {
  const base = `SGPset_${target.entity.replace(/^Ifc/i, "")}`;
  const sgSets = target.properties.map((property) => property.propertySet).filter((name) => name.startsWith("SGPset_"));
  const counts = new Map<string, number>();
  for (const name of sgSets.filter((item) => !/Dimension$/i.test(item))) counts.set(name, (counts.get(name) ?? 0) + 1);
  const mainSet = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? base;
  const dimensionSet = sgSets.find((name) => /Dimension$/i.test(name)) ?? `${mainSet}Dimension`;
  return { mainSet, dimensionSet };
}

function planElement(record: StepRecord, ctx: PlanContext): ElementPlan | { reason: string } {
  const { index, target } = ctx;
  const model = index.model;
  // Refuse anything this release cannot convert safely, instead of half-converting it.
  for (const referrerId of index.referrers.get(record.id) ?? []) {
    const referrer = model.records.get(referrerId);
    if (!referrer || !referrer.entity.startsWith("IFCREL")) continue;
    if (!HANDLED_RELATIONS.has(referrer.entity)) return { reason: `Linked by ${entityLabel(referrer.entity)} #${referrer.id}, which this release does not convert.` };
    if (referrer.entity === "IFCRELAGGREGATES") {
      const parent = parseRef(referrer.args[4] ?? "");
      if (parent === record.id) return { reason: "The element has parts aggregated under it; this release does not convert assemblies." };
      const parentRecord = model.records.get(parent ?? -1);
      if (!parentRecord || !SPATIAL_CONTAINERS.has(parentRecord.entity)) return { reason: `The element is part of ${parentRecord ? entityLabel(parentRecord.entity) : "another element"} #${parent}.` };
    }
  }
  const isSpace = record.entity === "IFCSPACE";
  const container = containerOf(index, record.id);
  if (container && !SPATIAL_CONTAINERS.has(model.records.get(container.containerId)?.entity ?? "")) {
    return { reason: `The element sits in #${container.containerId}, which is not a storey, building, site or space.` };
  }

  const sets = new Map<string, PlannedProperty[]>();
  const quantitySets = new Map<string, { method: string; items: PlannedProperty[] }>();
  const rows: ReclassifyPreviewRow[] = [];
  const moves: ReclassifyMove[] = [];
  const questionKeys: string[] = [];
  const add = (item: PlannedProperty) => {
    const list = sets.get(item.set) ?? [];
    sets.set(item.set, list);
    // Same name, same value: kept once. Same name, different value: the moved one is renamed.
    const sameName = list.filter((existing) => existing.name.toLowerCase() === item.name.toLowerCase());
    if (sameName.some((existing) => existing.args.slice(1).join(",") === item.args.slice(1).join(","))) {
      moves.push({ from: item.from, to: `${item.set}.${item.name} (already there with the same value)` });
      return;
    }
    if (sameName.length) {
      const sourceSet = item.from.split(".")[0] || "original";
      let renamed = `${item.name} (${sourceSet})`;
      for (let counter = 2; list.some((existing) => existing.name === renamed); counter += 1) renamed = `${item.name} (${sourceSet} ${counter})`;
      item = { ...item, name: renamed, args: [quoteStep(renamed), ...item.args.slice(1)] };
    }
    list.push(item);
    moves.push({ from: item.from, to: `${item.set}.${item.name} = ${item.display}` });
  };

  // Gather every source property: the element's own sets first, then its type's.
  const ownSets = elementPropertySets(index, record.id);
  const typeRels = relationsOf(index, record.id, "IFCRELDEFINESBYTYPE", 4);
  const type = typeRels[0] ? model.records.get(parseRef(typeRels[0].args[5] ?? "") ?? -1) : undefined;
  const typeSets: SourceSet[] = type
    ? parseRefList(type.args[5] ?? "").map((id) => model.records.get(id)).filter((pset): pset is StepRecord => pset?.entity === "IFCPROPERTYSET").map((pset) => toSourceSet(model, -1, pset, true))
    : [];
  const sourceSets = [...ownSets, ...typeSets];
  const sourceProps: Array<{ set: SourceSet; item: StepRecord; name: string; text?: string }> = [];
  for (const set of sourceSets) {
    if (set.pset.entity !== "IFCPROPERTYSET") continue;
    for (const item of set.items) sourceProps.push({ set, item, name: unquoteStep(item.args[0] ?? ""), text: propertyText(item) });
  }
  const used = new Set<StepRecord>();
  const setLabel = (set: SourceSet) => (set.fromType ? `${set.pset.name} (type)` : set.pset.name);

  // 1. Properties the mapping lists for the target.
  for (const mapping of target.properties) {
    const candidates = sourceProps.filter((source) => source.name.toLowerCase() === mapping.name.toLowerCase());
    const withValue = candidates.find((source) => source.text !== undefined);
    // Empty placeholders ("-") of a mapping property carry no value; the mapping's property takes their place.
    for (const candidate of candidates) if (candidate.text === undefined) used.add(candidate.item);
    const note = mapping.name === "Status" ? STATUS_NOTE : mapping.name === "AmendmentStatus" ? AMENDMENT_STATUS_NOTE : undefined;
    const options = mapping.type === "Boolean" ? ["TRUE", "FALSE"] : mapping.accepted;
    if (!withValue) {
      const key = `fill|${mapping.propertySet}|${mapping.name}`;
      const answer = ctx.answers[key]?.trim();
      addQuestion(ctx, key, {
        kind: "optional",
        property: mapping.name,
        propertySet: mapping.propertySet,
        message: `${mapping.name} has no value. Fill it in if you need it, or leave it blank.`,
        note,
        options,
        valueType: mapping.type,
        unit: mapping.unit,
        required: false
      }, record.id);
      questionKeys.push(key);
      if (answer) {
        const args = convertValue(mapping.name, answer, mapping);
        if (args) add({ set: mapping.propertySet, name: mapping.name, entity: "IFCPROPERTYSINGLEVALUE", args, from: "Entered in the app", display: answer, quantity: false, inventory: false });
        rows.push({ existing: `${mapping.name}: (none)`, result: args ? `${mapping.propertySet}.${mapping.name} = ${answer}` : `${mapping.name}: "${answer}" is not a valid ${mapping.type}; nothing written`, state: args ? "new" : "question" });
      } else {
        rows.push({ existing: `${mapping.name}: (none)`, result: `${mapping.propertySet}.${mapping.name}: optional, see questions`, state: "question" });
      }
      continue;
    }
    used.add(withValue.item);
    const fromLabel = `${setLabel(withValue.set)}.${withValue.name}`;
    const text = withValue.text!;
    const existingLine = `${fromLabel} = ${formatDisplayNumber(text)}`;
    const keepOriginal = () =>
      add({ set: ctx.mainSet, name: withValue.name, entity: withValue.item.entity, args: [...withValue.item.args], from: fromLabel, display: formatDisplayNumber(text), quantity: false, inventory: true });

    if (mapping.accepted.length && !matchAccepted(text, mapping.accepted)) {
      const key = `mismatch|${mapping.propertySet}|${mapping.name}|${text.toLowerCase()}`;
      addQuestion(ctx, key, {
        kind: "mismatch",
        property: mapping.name,
        propertySet: mapping.propertySet,
        existingValue: text,
        message: `${mapping.name} "${text}" does not match the COP requirements. Pick a value from the list, or keep it as it is.`,
        note,
        options: mapping.accepted,
        valueType: mapping.type,
        unit: mapping.unit,
        required: true
      }, record.id);
      questionKeys.push(key);
      const answer = ctx.answers[key];
      if (!answer) {
        rows.push({ existing: existingLine, result: `${mapping.propertySet}.${mapping.name}: does not match the COP, see questions`, state: "question" });
        continue;
      }
      if (answer === KEEP_AS_IS) {
        const args = convertValue(mapping.name, text, { ...mapping, type: "Label" }, withValue.item) ?? [...withValue.item.args];
        add({ set: mapping.propertySet, name: mapping.name, entity: "IFCPROPERTYSINGLEVALUE", args, from: fromLabel, display: text, quantity: false, inventory: true });
        rows.push({ existing: existingLine, result: `${mapping.propertySet}.${mapping.name} = ${text} (kept as it is)`, state: "changed" });
        continue;
      }
      add({ set: mapping.propertySet, name: mapping.name, entity: "IFCPROPERTYSINGLEVALUE", args: convertValue(mapping.name, answer, mapping) ?? [quoteStep(mapping.name), "$", `IFCLABEL(${quoteStep(answer)})`, "$"], from: "Chosen in the app", display: answer, quantity: false, inventory: false });
      keepOriginal();
      rows.push({ existing: existingLine, result: `${mapping.propertySet}.${mapping.name} = ${answer}; the old value is kept as ${mapping.name} (${withValue.set.pset.name}) in ${ctx.mainSet}`, state: "changed" });
      continue;
    }

    const args = convertValue(mapping.name, text, mapping, withValue.item);
    if (!args) {
      const key = `convert|${mapping.propertySet}|${mapping.name}|${text.toLowerCase()}`;
      addQuestion(ctx, key, {
        kind: "unconvertible",
        property: mapping.name,
        propertySet: mapping.propertySet,
        existingValue: text,
        message: `${mapping.name} "${text}" is not a valid ${mapping.type}${mapping.unit ? ` (${mapping.unit})` : ""}. Enter the value, or leave it blank to keep the original as it is.`,
        options: options,
        valueType: mapping.type,
        unit: mapping.unit,
        required: false
      }, record.id);
      questionKeys.push(key);
      const answer = ctx.answers[key]?.trim();
      const converted = answer ? convertValue(mapping.name, answer, mapping) : undefined;
      if (converted) {
        add({ set: mapping.propertySet, name: mapping.name, entity: "IFCPROPERTYSINGLEVALUE", args: converted, from: "Entered in the app", display: answer!, quantity: false, inventory: false });
        rows.push({ existing: existingLine, result: `${mapping.propertySet}.${mapping.name} = ${answer}; the old value is kept in ${ctx.mainSet}`, state: "changed" });
      } else {
        rows.push({ existing: existingLine, result: `Kept as it is in ${ctx.mainSet}; ${mapping.name} needs a valid ${mapping.type}, see questions`, state: "question" });
      }
      keepOriginal();
      continue;
    }
    const matched = mapping.accepted.length ? matchAccepted(text, mapping.accepted) : undefined;
    add({ set: mapping.propertySet, name: mapping.name, entity: "IFCPROPERTYSINGLEVALUE", args, from: fromLabel, display: formatDisplayNumber(text), quantity: false, inventory: true });
    rows.push({ existing: existingLine, result: `${mapping.propertySet}.${mapping.name} = ${formatDisplayNumber(text)}${matched && matched !== text ? ` (matches ${matched})` : ""}`, state: fromLabel === `${mapping.propertySet}.${mapping.name}` ? "kept" : "changed" });
  }

  // 2. Every other property: dimensions to the dimension set, the rest to the main set.
  for (const source of sourceProps) {
    if (used.has(source.item)) continue;
    const dimension = DIMENSION_NAMES.has(source.name.toLowerCase()) || DIMENSION_MEASURES.has(measureType(source.item) ?? "");
    const set = dimension ? ctx.dimensionSet : ctx.mainSet;
    const from = `${setLabel(source.set)}.${source.name}`;
    const display = propertyDisplay(source.item) ?? "";
    add({ set, name: source.name, entity: source.item.entity, args: [...source.item.args], from, display, quantity: false, inventory: true });
    rows.push({ existing: `${from} = ${display}`, result: `${set}.${source.name} = ${display}`, state: from === `${set}.${source.name}` ? "kept" : "changed" });
  }

  // 3. Quantities: matching ones to the target's base quantities, the rest stay in their own set.
  for (const set of ownSets) {
    if (set.pset.entity !== "IFCELEMENTQUANTITY") continue;
    for (const item of set.items) {
      const name = unquoteStep(item.args[0] ?? "");
      const toBase = target.entity.toUpperCase() === "IFCSPACE" && SPACE_BASE_QUANTITIES.has(name);
      const setName = toBase ? "Qto_SpaceBaseQuantities" : set.pset.name;
      const entry = quantitySets.get(setName) ?? { method: toBase ? "$" : set.pset.args[4] ?? "$", items: [] };
      quantitySets.set(setName, entry);
      const display = propertyDisplay(item) ?? "";
      const from = `${set.pset.name}.${name}`;
      let finalName = name;
      for (let counter = 2; entry.items.some((existing) => existing.name === finalName); counter += 1) finalName = `${name} (${set.pset.name}${counter > 2 ? ` ${counter}` : ""})`;
      entry.items.push({ set: setName, name: finalName, entity: item.entity, args: [quoteStep(finalName), ...item.args.slice(1)], from, display, quantity: true, inventory: true });
      moves.push({ from, to: `${setName}.${finalName} = ${display}` });
      rows.push({ existing: `${from} = ${display}`, result: `${setName}.${finalName} = ${display}`, state: from === `${setName}.${finalName}` ? "kept" : "changed" });
    }
  }

  // 4. Attributes the new entity does not have, the type name and the material name become properties.
  const attribute = (name: string, value: string, label: string) => {
    if (!value) return;
    add({ set: ctx.mainSet, name, entity: "IFCPROPERTYSINGLEVALUE", args: [quoteStep(name), "$", `IFCLABEL(${quoteStep(value)})`, "$"], from: label, display: value, quantity: false, inventory: true });
  };
  const newObjectType = target.subType.objectType;
  const oldObjectType = unquoteStep(record.args[4] ?? "");
  const oldPredefined = parseEnum((isSpace ? record.args[9] : record.args[8]) ?? "");
  const newEntity = target.entity.toUpperCase();
  if (!isSpace) {
    const tag = unquoteStep(record.args[7] ?? "");
    attribute("Tag", tag, "Attribute Tag");
    if (tag) rows.push({ existing: `Tag = ${tag}`, result: `${ctx.mainSet}.Tag = ${tag} (IfcSpace has no Tag)`, state: "changed" });
  }
  if (oldObjectType && newObjectType && oldObjectType.toLowerCase() !== newObjectType.toLowerCase()) attribute("OriginalObjectType", oldObjectType, "Attribute ObjectType");
  if (oldPredefined && !["USERDEFINED", "NOTDEFINED"].includes(oldPredefined) && oldPredefined !== target.subType.predefinedType) attribute("OriginalPredefinedType", oldPredefined, "Attribute PredefinedType");
  if (type) {
    const typeName = unquoteStep(type.args[2] ?? "");
    attribute("TypeName", typeName, `Type ${entityLabel(type.entity)}`);
    rows.push({ existing: `Type: ${typeName || "(no name)"} (${entityLabel(type.entity)})`, result: `Type link removed; its properties and ${ctx.mainSet}.TypeName = ${typeName} kept on the element`, state: "changed" });
  }
  const materialRels = relationsOf(index, record.id, "IFCRELASSOCIATESMATERIAL", 4);
  if (materialRels.length && newEntity === "IFCSPACE") {
    const name = materialRels.map((rel) => materialLabel(model, parseRef(rel.args[5] ?? ""))).filter(Boolean).join(" / ");
    attribute("Material", name, "Material link");
    rows.push({ existing: `Material: ${name || "(no name)"}`, result: `Material link removed (not allowed on IfcSpace); ${ctx.mainSet}.Material = ${name}`, state: "changed" });
  }

  // 5. The entity itself.
  const objectType = newObjectType ?? oldObjectType;
  const newArgs = isSpace
    ? [record.args[0], record.args[1], record.args[2], record.args[3], objectType ? quoteStep(objectType) : "$", record.args[5], record.args[6], record.args[7], record.args[8] ?? "$", `.${target.subType.predefinedType}.`, record.args[10] ?? "$"]
    : [record.args[0], record.args[1], record.args[2], record.args[3], objectType ? quoteStep(objectType) : "$", record.args[5], record.args[6], "$", ".ELEMENT.", `.${target.subType.predefinedType}.`, "$"];
  rows.unshift({
    existing: `${entityLabel(record.entity)}, PredefinedType ${oldPredefined || "(none)"}, ObjectType ${oldObjectType || "(none)"}`,
    result: `${entityLabel(newEntity)}, PredefinedType ${target.subType.predefinedType}, ObjectType ${objectType || "(none)"}`,
    state: record.entity === newEntity && oldPredefined === target.subType.predefinedType && oldObjectType === (objectType ?? "") ? "kept" : "changed"
  });
  if (container) {
    const containerName = unquoteStep(model.records.get(container.containerId)?.args[2] ?? "") || `#${container.containerId}`;
    const spaceRule = newEntity === "IFCSPACE" && container.via === "contained";
    rows.splice(1, 0, {
      existing: `${container.via === "contained" ? "Contained in" : "Aggregated under"} ${containerName}`,
      result: spaceRule ? `Aggregated under ${containerName} (spaces must be aggregated)` : `${container.via === "contained" ? "Contained in" : "Aggregated under"} ${containerName}`,
      state: spaceRule ? "changed" : "kept"
    });
  } else {
    rows.splice(1, 0, { existing: "Not placed in a storey", result: "Not placed in a storey (unchanged)", state: "kept" });
  }
  const classifications = relationsOf(index, record.id, "IFCRELASSOCIATESCLASSIFICATION", 4).map((rel) => classificationLabel(model, rel)).filter(Boolean);
  if (classifications.length) rows.push({ existing: `Classification: ${classifications.join("; ")}`, result: `Classification: ${classifications.join("; ")}`, state: "kept" });

  return {
    record,
    oldEntity: record.entity,
    newEntity,
    newArgs,
    container,
    typeRelIds: newEntity === "IFCSPACE" && !isSpace ? typeRels.map((rel) => rel.id) : [],
    materialRelIds: newEntity === "IFCSPACE" ? materialRels.map((rel) => rel.id) : [],
    propertyRelIds: ownSets.map((set) => set.relId),
    sets,
    quantitySets,
    rows,
    moves,
    questionKeys
  };
}

function addQuestion(ctx: PlanContext, key: string, question: Omit<ReclassifyQuestion, "id" | "elementIds">, elementId: number) {
  const existing = ctx.questions.get(key);
  if (existing) {
    if (!existing.elementIds.includes(elementId)) existing.elementIds.push(elementId);
    return;
  }
  ctx.questions.set(key, { id: key, elementIds: [elementId], ...question });
}

function buildContext(model: StepModel, targetKey: string, answers: ReclassifyAnswers): PlanContext {
  const target = findReclassifyTarget(targetKey);
  if (!target) throw new Error(`Unknown or disabled target: ${targetKey}`);
  return { index: buildIndex(model), target, ...planSets(target), answers, questions: new Map(), createdAggregates: new Map() };
}

// ---------------------------------------------------------------------------------------------
// Step 4 and 5: preview and questions.
// ---------------------------------------------------------------------------------------------

export function previewReclassify(text: string, targetKey: string, expressIds: number[], answers: ReclassifyAnswers = {}): ReclassifyPreview {
  const model = parseStep(text);
  const ctx = buildContext(model, targetKey, answers);
  const elements: ReclassifyPreviewElement[] = [];
  const notFixed: ReclassifyPreview["notFixed"] = [];
  for (const id of expressIds) {
    const record = model.records.get(id);
    if (!record || !isSupportedSource(record, model)) {
      notFixed.push({ expressId: id, name: record ? unquoteStep(record.args[2] ?? "") : "", reason: "The element is missing or is not a supported element." });
      continue;
    }
    const plan = planElement(record, ctx);
    if ("reason" in plan) {
      notFixed.push({ expressId: id, name: unquoteStep(record.args[2] ?? ""), reason: plan.reason });
      continue;
    }
    elements.push({ expressId: id, name: unquoteStep(record.args[2] ?? ""), globalId: unquoteStep(record.args[0] ?? ""), rows: plan.rows });
  }
  const questions = [...ctx.questions.values()].sort((a, b) => Number(b.required) - Number(a.required));
  return {
    targetKey,
    component: ctx.target.component,
    entity: ctx.target.entity,
    subType: ctx.target.subType.raw,
    mainSet: ctx.mainSet,
    dimensionSet: ctx.dimensionSet,
    lengthUnit: detectLengthUnit(model),
    elements,
    questions,
    notFixed,
    unanswered: questions.filter((question) => question.required && !answers[question.id]).map((question) => question.id)
  };
}

// ---------------------------------------------------------------------------------------------
// Step 6: fix and check.
// ---------------------------------------------------------------------------------------------

/** Records an element's changes so a failure part-way can be undone for that element alone. */
class ElementChange {
  private saved = new Map<number, StepRecord>();
  private created: number[] = [];
  private removed: number[] = [];
  private undoHooks: Array<() => void> = [];
  constructor(private model: StepModel, private deleted: Set<number>) {}
  touch(record: StepRecord) {
    if (!this.saved.has(record.id) && !this.created.includes(record.id)) this.saved.set(record.id, { ...record, args: [...record.args] });
    return record;
  }
  create(record: StepRecord) {
    this.model.records.set(record.id, record);
    this.created.push(record.id);
  }
  remove(id: number) {
    if (!this.deleted.has(id)) {
      this.deleted.add(id);
      this.removed.push(id);
    }
  }
  isRemoved(id: number) {
    return this.deleted.has(id);
  }
  onUndo(hook: () => void) {
    this.undoHooks.push(hook);
  }
  undo() {
    for (const hook of this.undoHooks) hook();
    for (const [id, record] of this.saved) this.model.records.set(id, record);
    for (const id of this.created) this.model.records.delete(id);
    for (const id of this.removed) this.deleted.delete(id);
  }
}

export function applyReclassify(text: string, filename: string, targetKey: string, expressIds: number[], answers: ReclassifyAnswers): ReclassifyResult {
  const model = parseStep(text);
  const ctx = buildContext(model, targetKey, answers);
  const deleted = new Set<number>();
  let nextId = nextStepId(model.records);
  const allocate = () => nextId++;
  const converted: ReclassifyResult["report"]["converted"] = [];
  const notFixed: ReclassifyResult["report"]["notFixed"] = [];
  const plans: ElementPlan[] = [];

  for (const id of expressIds) {
    const record = model.records.get(id);
    if (!record || !isSupportedSource(record, model)) {
      notFixed.push({ expressId: id, name: record ? unquoteStep(record.args[2] ?? "") : "", reason: "The element is missing or is not a supported element." });
      continue;
    }
    const plan = planElement(record, ctx);
    if ("reason" in plan) {
      notFixed.push({ expressId: id, name: unquoteStep(record.args[2] ?? ""), reason: plan.reason });
      continue;
    }
    const open = plan.questionKeys.filter((key) => ctx.questions.get(key)?.required && !answers[key]);
    if (open.length) {
      notFixed.push({ expressId: id, name: unquoteStep(record.args[2] ?? ""), reason: `Not fixed: ${open.length} question${open.length === 1 ? "" : "s"} about values that do not match the COP still need an answer.` });
      continue;
    }
    const change = new ElementChange(model, deleted);
    try {
      writeElement(plan, ctx, change, allocate);
      plans.push(plan);
      converted.push({ expressId: id, globalId: unquoteStep(record.args[0] ?? ""), name: unquoteStep(record.args[2] ?? ""), oldEntity: entityLabel(plan.oldEntity), newEntity: entityLabel(plan.newEntity), moves: plan.moves });
    } catch (error) {
      change.undo();
      notFixed.push({ expressId: id, name: unquoteStep(record.args[2] ?? ""), reason: `Not fixed, changes undone: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  const ifcText = serializeStep(model, deleted);
  const validation = validateReclassify(ifcText, plans);
  const outputFilename = filename.replace(/\.ifc$/i, "").replace(/_reclassified$/i, "") + "_reclassified.ifc";
  return {
    ifcText,
    outputFilename,
    report: {
      originalFilename: filename,
      outputFilename,
      component: ctx.target.component,
      targetEntity: ctx.target.entity,
      subType: ctx.target.subType.raw,
      converted,
      notFixed,
      validation
    }
  };
}

function writeElement(plan: ElementPlan, ctx: PlanContext, change: ElementChange, allocate: () => number) {
  const { model } = ctx.index;
  const record = change.touch(plan.record);
  const ownerHistory = record.args[1] ?? "$";
  record.entity = plan.newEntity;
  record.args = [...plan.newArgs];

  // Remove the element from a relationship; a relationship left with nothing in it goes too.
  const detach = (relId: number, listArg: number) => {
    const rel = model.records.get(relId);
    if (!rel) return;
    const remaining = parseRefList(rel.args[listArg] ?? "").filter((id) => id !== record.id);
    if (remaining.length) change.touch(rel).args[listArg] = formatRefList(remaining);
    else change.remove(rel.id);
  };

  // Spaces must be aggregated, not contained.
  if (plan.newEntity === "IFCSPACE" && plan.container?.via === "contained") {
    detach(plan.container.relId, 4);
    const containerId = plan.container.containerId;
    const created = ctx.createdAggregates.get(containerId);
    const existing = (created !== undefined ? [created] : ctx.index.referrers.get(containerId) ?? [])
      .map((id) => model.records.get(id))
      .find((rel) => rel?.entity === "IFCRELAGGREGATES" && parseRef(rel.args[4] ?? "") === containerId && !change.isRemoved(rel.id));
    if (existing) change.touch(existing).args[5] = formatRefList([...parseRefList(existing.args[5] ?? ""), record.id]);
    else {
      const relId = allocate();
      change.create({ id: relId, entity: "IFCRELAGGREGATES", args: [quoteStep(makeIfcGuid()), ownerHistory, "$", "$", `#${containerId}`, formatRefList([record.id])], raw: "" });
      ctx.createdAggregates.set(containerId, relId);
      change.onUndo(() => ctx.createdAggregates.delete(containerId));
    }
  }
  for (const relId of plan.typeRelIds) detach(relId, 4);
  for (const relId of plan.materialRelIds) detach(relId, 4);

  // Old property and quantity sets: unlink from this element; a set nothing else uses is removed with its properties.
  for (const relId of plan.propertyRelIds) {
    const rel = model.records.get(relId);
    if (!rel) continue;
    const psetId = parseRef(rel.args[5] ?? "");
    detach(relId, 4);
    if (psetId === undefined) continue;
    const stillUsed = (ctx.index.psetRels.get(psetId) ?? []).some((otherId) => {
      const other = model.records.get(otherId);
      return other && parseRefList(other.args[4] ?? "").some((id) => id !== record.id);
    });
    const otherReferrers = (ctx.index.referrers.get(psetId) ?? []).filter((id) => model.records.get(id)?.entity !== "IFCRELDEFINESBYPROPERTIES");
    if (stillUsed || otherReferrers.length) continue;
    const pset = model.records.get(psetId);
    if (!pset) continue;
    change.remove(psetId);
    const listArg = pset.entity === "IFCELEMENTQUANTITY" ? 5 : 4;
    for (const itemId of parseRefList(pset.args[listArg] ?? "")) {
      const referrers = (ctx.index.referrers.get(itemId) ?? []).filter((id) => id !== psetId);
      if (referrers.length === 0) change.remove(itemId);
    }
  }

  // New sets, holding copies of every property: nothing is shared with other elements.
  for (const [setName, items] of plan.sets) {
    if (!items.length) continue;
    const ids = items.map((item) => {
      const id = allocate();
      change.create({ id, entity: item.entity, args: [...item.args], raw: "" });
      return id;
    });
    const psetId = allocate();
    change.create({ id: psetId, entity: "IFCPROPERTYSET", args: [quoteStep(makeIfcGuid()), ownerHistory, quoteStep(setName), "$", formatRefList(ids)], raw: "" });
    change.create({ id: allocate(), entity: "IFCRELDEFINESBYPROPERTIES", args: [quoteStep(makeIfcGuid()), ownerHistory, "$", "$", formatRefList([record.id]), `#${psetId}`], raw: "" });
  }
  for (const [setName, entry] of plan.quantitySets) {
    if (!entry.items.length) continue;
    const ids = entry.items.map((item) => {
      const id = allocate();
      change.create({ id, entity: item.entity, args: [...item.args], raw: "" });
      return id;
    });
    const qtoId = allocate();
    change.create({ id: qtoId, entity: "IFCELEMENTQUANTITY", args: [quoteStep(makeIfcGuid()), ownerHistory, quoteStep(setName), "$", entry.method, formatRefList(ids)], raw: "" });
    change.create({ id: allocate(), entity: "IFCRELDEFINESBYPROPERTIES", args: [quoteStep(makeIfcGuid()), ownerHistory, "$", "$", formatRefList([record.id]), `#${qtoId}`], raw: "" });
  }
}

/** Re-read the fixed file and check every converted element: entity, sets, and that nothing was lost. */
function validateReclassify(ifcText: string, plans: ElementPlan[]): ValidationResult {
  const blockingErrors: string[] = [];
  const warnings: string[] = [];
  const checks: string[] = [];
  let model: StepModel;
  try {
    model = parseStep(ifcText);
    checks.push("Fixed IFC STEP data parsed successfully.");
  } catch (error) {
    return { passed: false, blockingErrors: [error instanceof Error ? error.message : String(error)], warnings, checks };
  }
  for (const record of model.records.values()) {
    for (const ref of collectReferences(record.args)) {
      if (!model.records.has(ref)) blockingErrors.push(`#${record.id} ${entityLabel(record.entity)} points to #${ref}, which no longer exists.`);
    }
  }
  const index = buildIndex(model);
  let items = 0;
  for (const plan of plans) {
    const id = plan.record.id;
    const record = model.records.get(id);
    const label = `#${id} ${unquoteStep(plan.newArgs[2] ?? "")}`;
    if (!record || record.entity !== plan.newEntity) {
      blockingErrors.push(`${label} is not ${entityLabel(plan.newEntity)} after the fix.`);
      continue;
    }
    if (record.args.join(",") !== plan.newArgs.join(",")) blockingErrors.push(`${label} attributes were not written as planned.`);
    const found = new Map<string, string[]>();
    for (const set of elementPropertySets(index, id)) {
      for (const item of set.items) {
        const key = `${set.pset.name}|${unquoteStep(item.args[0] ?? "")}`;
        found.set(key, [...(found.get(key) ?? []), item.args.slice(1).join(",")]);
      }
    }
    const expected = [...[...plan.sets.values()].flat(), ...[...plan.quantitySets.values()].flatMap((entry) => entry.items)];
    for (const item of expected) {
      items += 1;
      const values = found.get(`${item.set}|${item.name}`) ?? [];
      if (!values.includes(item.args.slice(1).join(","))) blockingErrors.push(`${label}: ${item.from} is missing from ${item.set}.${item.name} after the fix.`);
    }
    for (const [key, values] of found) {
      const [set, name] = key.split("|");
      if (values.length > 1 && expected.filter((item) => item.set === set && item.name === name).length < values.length) blockingErrors.push(`${label}: ${set}.${name} appears ${values.length} times.`);
    }
    if (plan.newEntity === "IFCSPACE") {
      if (relationsOf(index, id, "IFCRELCONTAINEDINSPATIALSTRUCTURE", 4).length) blockingErrors.push(`${label} is still contained in a storey; spaces must be aggregated.`);
      if (relationsOf(index, id, "IFCRELASSOCIATESMATERIAL", 4).length) blockingErrors.push(`${label} still has a material link, which IfcSpace does not allow.`);
      if (plan.container && !relationsOf(index, id, "IFCRELAGGREGATES", 5).some((rel) => parseRef(rel.args[4] ?? "") === plan.container!.containerId)) {
        blockingErrors.push(`${label} is not aggregated under #${plan.container.containerId} after the fix.`);
      }
    }
  }
  if (plans.length) checks.push(`${plans.length} element${plans.length === 1 ? "" : "s"} re-read: entity, sub type and ${items} properties, quantities and kept attributes found in their new places.`);
  else warnings.push("No element was converted.");
  if (!blockingErrors.length) checks.push("No relationship points to a removed record.");
  return { passed: blockingErrors.length === 0, blockingErrors, warnings, checks };
}

function detectLengthUnit(model: StepModel): string {
  for (const record of model.records.values()) {
    if (record.entity !== "IFCSIUNIT" || parseEnum(record.args[1] ?? "") !== "LENGTHUNIT") continue;
    const prefix = parseEnum(record.args[2] ?? "");
    return prefix === "MILLI" ? "mm" : prefix === "CENTI" ? "cm" : "m";
  }
  return "m";
}

export function entityLabel(entity: string): string {
  const known: Record<string, string> = {
    IFCBUILDINGELEMENTPROXY: "IfcBuildingElementProxy",
    IFCBUILDINGELEMENTPROXYTYPE: "IfcBuildingElementProxyType",
    IFCSPACE: "IfcSpace",
    IFCSLAB: "IfcSlab",
    IFCWALL: "IfcWall",
    IFCWALLSTANDARDCASE: "IfcWallStandardCase",
    IFCCOVERING: "IfcCovering",
    IFCRAILING: "IfcRailing",
    IFCFURNISHINGELEMENT: "IfcFurnishingElement",
    IFCFURNITURE: "IfcFurniture",
    IFCCOLUMN: "IfcColumn",
    IFCBEAM: "IfcBeam",
    IFCMEMBER: "IfcMember",
    IFCPLATE: "IfcPlate",
    IFCROOF: "IfcRoof",
    IFCFOOTING: "IfcFooting",
    IFCPILE: "IfcPile",
    IFCRAMP: "IfcRamp",
    IFCRAMPFLIGHT: "IfcRampFlight",
    IFCSTAIR: "IfcStair",
    IFCCIVILELEMENT: "IfcCivilElement",
    IFCGEOGRAPHICELEMENT: "IfcGeographicElement",
    IFCTRANSPORTELEMENT: "IfcTransportElement",
    IFCCURTAINWALL: "IfcCurtainWall",
    IFCSHADINGDEVICE: "IfcShadingDevice",
    IFCBUILDINGELEMENTPART: "IfcBuildingElementPart",
    IFCDISCRETEACCESSORY: "IfcDiscreteAccessory",
    IFCRELDEFINESBYPROPERTIES: "IfcRelDefinesByProperties",
    IFCRELVOIDSELEMENT: "IfcRelVoidsElement",
    IFCRELFILLSELEMENT: "IfcRelFillsElement",
    IFCRELCONNECTSELEMENTS: "IfcRelConnectsElements",
    IFCRELCONNECTSPATHELEMENTS: "IfcRelConnectsPathElements",
    IFCRELCONNECTSWITHREALIZINGELEMENTS: "IfcRelConnectsWithRealizingElements",
    IFCRELSPACEBOUNDARY: "IfcRelSpaceBoundary",
    IFCRELSPACEBOUNDARY1STLEVEL: "IfcRelSpaceBoundary1stLevel",
    IFCRELSPACEBOUNDARY2NDLEVEL: "IfcRelSpaceBoundary2ndLevel",
    IFCRELNESTS: "IfcRelNests",
    IFCRELREFERENCEDINSPATIALSTRUCTURE: "IfcRelReferencedInSpatialStructure",
    IFCRELCOVERSBLDGELEMENTS: "IfcRelCoversBldgElements",
    IFCRELINTERFERESELEMENTS: "IfcRelInterferesElements",
    IFCRELPROJECTSELEMENT: "IfcRelProjectsElement",
    IFCRELASSIGNSTOPRODUCT: "IfcRelAssignsToProduct",
    IFCRELCONNECTSPORTTOELEMENT: "IfcRelConnectsPortToElement",
    IFCRELFLOWCONTROLELEMENTS: "IfcRelFlowControlElements"
  };
  if (known[entity]) return known[entity];
  const body = entity.replace(/^IFC/, "").toLowerCase();
  return `Ifc${body.charAt(0).toUpperCase()}${body.slice(1)}`;
}
