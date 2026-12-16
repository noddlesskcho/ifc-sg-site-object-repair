import { makeIfcGuid } from "./ifc-engine";
import { mappingPropertySet } from "./mapping";
import { formatRefList, nextStepId, parseEnum, parseRef, parseRefList, parseStep, parseTypedValue, quoteStep, serializeStep, splitStepArgs, unquoteStep } from "./step-parser";
import type {
  StairAnalysisResult,
  StairBlocker,
  StairConfidence,
  StairFieldAnalysis,
  StairFieldName,
  StairFlightAnalysis,
  StairGeometryEvidence,
  StairInheritedProperty,
  StairInheritedPropertyName,
  StairParentValidation,
  StairRepairResult,
  StairValueSource,
  ValidationResult
} from "./types";

type StepModel = ReturnType<typeof parseStep>;
type StepRecord = StepModel["records"] extends Map<number, infer T> ? T : never;

// Target property sets come from the CX Pilot Mapping (IfcStairFlight rows of "Staircase").
const INHERITED_PROPERTIES: Array<{ name: StairInheritedPropertyName; defaultPropertySet: string }> = (
  [
    ["Status", "SGPset_StairFlight"],
    ["ConstructionMethod", "SGPset_StairFlight"],
    ["MaterialGrade", "SGPset_Material"],
    ["AmendmentStatus", "SGPset_StairFlight"]
  ] as Array<[StairInheritedPropertyName, string]>
).map(([name, fallback]) => ({ name, defaultPropertySet: mappingPropertySet("IfcStairFlight", name, fallback, "Staircase") }));

/** Values the user typed for a parent stair that has no value of its own, keyed by parent IfcStair id. */
export type StairUserValues = Record<number, Partial<Record<StairInheritedPropertyName, string>>>;

// Archicad writes "-" when a classification property is left empty; it carries no value to keep.
const PLACEHOLDER_TEXT_VALUES = new Set(["", "-", "--"]);

const FIELD_ARGS: Record<StairFieldName, number> = {
  numberOfRisers: 8,
  numberOfTreads: 9,
  riserHeight: 10,
  treadLength: 11
};

const FIELD_LABELS: Record<StairFieldName, string> = {
  numberOfRisers: "NumberOfRisers",
  numberOfTreads: "NumberOfTreads",
  riserHeight: "RiserHeight",
  treadLength: "TreadLength"
};

const PSET_PROPERTY_NAMES: Record<StairFieldName, string> = {
  numberOfRisers: "NumberOfRiser",
  numberOfTreads: "NumberOfTreads",
  riserHeight: "RiserHeight",
  treadLength: "TreadLength"
};

export interface StairTolerance {
  elevation: number;
  dimension: number;
  relative: number;
  horizontalNormal: number;
  straightDirectionCosine: number;
  unitScaleToMetres: number;
}

export function toleranceForUnit(unitScaleToMetres: number): StairTolerance {
  return {
    elevation: 0.00075 / unitScaleToMetres,
    dimension: 0.0015 / unitScaleToMetres,
    relative: 0.015,
    horizontalNormal: 0.96,
    straightDirectionCosine: 0.97,
    unitScaleToMetres
  };
}

export function analyseStairFlights(
  text: string,
  filename: string,
  geometry: StairGeometryEvidence[] = []
): StairAnalysisResult {
  const model = parseStep(text);
  const schema = detectSchema(text);
  if (schema !== "IFC4") throw new Error(`Unsupported schema ${schema || "Unknown"}. This stair repair currently supports IFC4.`);
  const unit = detectLengthUnit(model);
  const tolerance = toleranceForUnit(unit.scaleToMetres);
  const geometryById = new Map(geometry.map((item) => [item.expressId, item]));
  const parentLinks = buildParentLinks(model);
  const psets = buildPropertyIndex(model);
  const storeys = buildStoreyIndex(model);

  const flights: StairFlightAnalysis[] = [];
  const candidateIds = new Set<number>();
  let stairCount = 0;
  for (const record of model.records.values()) {
    if (record.entity === "IFCSTAIRFLIGHT") candidateIds.add(record.id);
    if (record.entity === "IFCSTAIR") stairCount += 1;
  }
  // IfcStairFlight objects that aggregate other elements are whole stairs exported with the wrong class.
  const flightParents = buildParentLinks(model, "IFCSTAIRFLIGHT");
  const parentPropertyCache = new Map<number, InheritedValues>();
  const parentInheritedValues = (parentId: number) => {
    let values = parentPropertyCache.get(parentId);
    if (!values) parentPropertyCache.set(parentId, values = readInheritedValues(psets.get(parentId) ?? [], model));
    return values;
  };
  for (const [parentId, children] of parentLinks.parentToChildren) {
    if (children.some((id) => model.records.get(id)?.entity === "IFCSTAIRFLIGHT")) continue;
    const proxies = children.filter((id) => model.records.get(id)?.entity === "IFCBUILDINGELEMENTPROXY");
    if (proxies.length === 1) candidateIds.add(proxies[0]);
  }
  for (const candidateId of candidateIds) {
    const record = model.records.get(candidateId)!;
    const parentId = parentLinks.childToParent.get(record.id);
    const parent = parentId ? model.records.get(parentId) : undefined;
    const siblings = parentId ? parentLinks.parentToChildren.get(parentId) ?? [] : [];
    const siblingFlightCount = siblings.filter((id) => candidateIds.has(id)).length;
    const landingIds = siblings.filter((id) => {
      const sibling = model.records.get(id);
      return sibling?.entity === "IFCSLAB" && parseEnum(sibling.args[8] ?? "") === "LANDING";
    });
    const parentValues = parentId ? readStairProperties(psets.get(parentId) ?? [], model) : {};
    const flightPsetValues = record.entity === "IFCSTAIRFLIGHT" ? readStairFlightProperties(psets.get(record.id) ?? [], model) : {};
    const flight = analyseFlight(record, parent, siblingFlightCount, landingIds.length, parentValues, flightPsetValues, geometryById.get(record.id), tolerance, model);
    flight.storeyName = storeys.get(record.id) ?? (parentId ? storeys.get(parentId) : undefined);
    if (parentId !== undefined) flight.inheritedProperties = analyseInheritedProperties(psets.get(record.id) ?? [], parentInheritedValues(parentId), model);
    flights.push(flight);
  }

  const blockers: StairBlocker[] = [];
  const blockFlight = (flight: StairFlightAnalysis, reason: string) => {
    flight.status = "Blocked";
    flight.repairableFields = [];
    flight.inheritedProperties = [];
    flight.evidence.push(reason);
  };
  const describe = (id: number) => {
    const record = model.records.get(id);
    return { expressId: id, globalId: unquoteStep(record?.args[0] ?? ""), name: unquoteStep(record?.args[2] ?? "") || `#${id}`, storeyName: storeys.get(id) };
  };
  if (stairCount === 0) {
    blockers.push({
      code: "NO_IFCSTAIR",
      message: `No IfcStair was found in this file (${candidateIds.size} IfcStairFlight found). Riser height, tread length and stair properties must follow a parent IfcStair, so automatic repair is blocked. Re-export the stairs as IfcStair aggregating their flights and landings.`,
      elements: []
    });
  }
  if (flightParents.parentToChildren.size > 0) {
    const count = flightParents.parentToChildren.size;
    blockers.push({
      code: "STAIRFLIGHT_AS_PARENT",
      message: `${count} IfcStairFlight object${count === 1 ? " acts" : "s act"} as a parent stair through IfcRelAggregates. The parent should be an IfcStair; these stairs and their child flights are reported only and are not repaired.`,
      elements: [...flightParents.parentToChildren.keys()].map(describe)
    });
  }
  const unassigned: number[] = [];
  for (const flight of flights) {
    const asParent = flightParents.parentToChildren.has(flight.expressId);
    const flightParentId = flightParents.childToParent.get(flight.expressId);
    if (asParent) blockFlight(flight, "This IfcStairFlight aggregates other stair elements and is acting as a parent stair; it should be an IfcStair. Not repaired.");
    else if (flightParentId !== undefined) blockFlight(flight, `Parent #${flightParentId} is an IfcStairFlight, not an IfcStair. Not repaired.`);
    else if (stairCount === 0) blockFlight(flight, "No IfcStair exists in this file. Not repaired.");
    else if (flight.parentStairId === undefined) {
      unassigned.push(flight.expressId);
      blockFlight(flight, "Flight is not aggregated under an IfcStair, so it has no parent values to follow. Not repaired.");
    }
  }
  if (unassigned.length) {
    blockers.push({
      code: "UNASSIGNED_FLIGHT",
      message: `${unassigned.length} IfcStairFlight object${unassigned.length === 1 ? " is" : "s are"} not aggregated under any IfcStair and will not be repaired.`,
      elements: unassigned.map(describe)
    });
  }

  const landingTransitionCache = new Map<string, number>();
  reconcileMultiFlightCounts(parentLinks, flights, psets, model, tolerance, landingTransitionCache);
  const parents = buildParentValidations(model, parentLinks, flights, psets, tolerance, landingTransitionCache);
  const conflictedParents = new Map(
    parents.filter((parent) => parent.status === "Conflict").map((parent) => [parent.expressId, parent])
  );
  for (const flight of flights) {
    const parentConflict = flight.parentStairId === undefined ? undefined : conflictedParents.get(flight.parentStairId);
    if (!parentConflict) continue;
    flight.status = "Conflict";
    flight.repairableFields = [];
    flight.evidence.push(`Parent stair #${parentConflict.expressId} count validation conflicts with its child totals; automatic repair is blocked.`);
  }
  return {
    filename,
    schema,
    lengthUnit: unit.label,
    unitScaleToMetres: unit.scaleToMetres,
    flights,
    parents,
    blockers,
    repairBlocked: stairCount === 0,
    analysedAt: new Date().toISOString()
  };
}

/** Repair is refused when the file has no IfcStair for the flights to follow. */
export function stairRepairPreconditionError(analysis: StairAnalysisResult): string | undefined {
  if (!analysis.repairBlocked) return undefined;
  return analysis.blockers.find((blocker) => blocker.code === "NO_IFCSTAIR")?.message ?? "No IfcStair was found; automatic repair is blocked.";
}

export function flightHasRepairWork(flight: StairFlightAnalysis): boolean {
  if (flight.status === "Blocked" || flight.status === "Conflict") return false;
  return flight.repairableFields.length > 0 || flight.inheritedProperties.some((property) => property.action === "Inherit" || property.action === "Move to Mapping Set");
}

/** Parent stairs whose flights need a value the parent does not have; the user may type one in. */
export function stairMissingParentValues(analysis: StairAnalysisResult): Array<{ parentId: number; parentName: string; flightCount: number; properties: StairInheritedPropertyName[] }> {
  const byParent = new Map<number, { parentId: number; parentName: string; flights: Set<number>; properties: Set<StairInheritedPropertyName> }>();
  for (const flight of analysis.flights) {
    if (flight.status === "Blocked" || flight.status === "Conflict" || flight.parentStairId === undefined) continue;
    for (const property of flight.inheritedProperties) {
      if (property.action !== "Parent Missing" || property.existingValue !== undefined) continue;
      const entry = byParent.get(flight.parentStairId) ?? { parentId: flight.parentStairId, parentName: flight.parentStairName, flights: new Set(), properties: new Set() };
      entry.flights.add(flight.expressId);
      entry.properties.add(property.name);
      byParent.set(flight.parentStairId, entry);
    }
  }
  const order = INHERITED_PROPERTIES.map((item) => item.name);
  return [...byParent.values()].map((entry) => ({
    parentId: entry.parentId,
    parentName: entry.parentName,
    flightCount: entry.flights.size,
    properties: order.filter((name) => entry.properties.has(name))
  }));
}

export function repairStairFlights(
  text: string,
  filename: string,
  analysis: StairAnalysisResult,
  largeFileMode = false,
  userValues: StairUserValues = {}
): StairRepairResult {
  const preconditionError = stairRepairPreconditionError(analysis);
  if (preconditionError) throw new Error(preconditionError);
  const model = parseStep(text);
  const changes: StairRepairResult["report"]["changes"] = [];
  const propertyChanges: StairRepairResult["report"]["propertyChanges"] = [];
  const originalArgs = new Map<number, string[]>();
  const psetIndex = buildPropertyIndex(model);
  const psetRelations = buildPropertyRelationIndex(model);
  let nextId = nextStepId(model.records);
  let propertyValuesWritten = 0;
  const conversions: StairRepairResult["report"]["conversions"] = [];
  const deleted = new Set<number>();

  for (const flight of analysis.flights) {
    if (flight.status === "Conflict" || flight.status === "Blocked") continue;
    const record = model.records.get(flight.expressId);
    if (!record || (record.entity !== "IFCSTAIRFLIGHT" && record.entity !== "IFCBUILDINGELEMENTPROXY")) continue;
    originalArgs.set(record.id, [...record.args]);
    if (record.entity === "IFCBUILDINGELEMENTPROXY") {
      const oldEntity = record.entity;
      record.entity = "IFCSTAIRFLIGHT";
      record.args = [...record.args.slice(0, 8), "$", "$", "$", "$", record.args[8] ?? ".NOTDEFINED."];
      conversions.push({ expressId: record.id, globalId: flight.globalId, name: flight.name, oldEntity, newEntity: record.entity });
      detachProxyType(model, record.id, deleted);
    }
    for (const field of flight.repairableFields) {
      const result = flight.fields[field];
      const argIndex = FIELD_ARGS[field];
      if (!isMissing(record.args[argIndex]) || result.value === undefined || result.confidence === "None") continue;
      record.args[argIndex] = formatStepNumber(result.value, field === "numberOfRisers" || field === "numberOfTreads");
      changes.push({ expressId: record.id, name: flight.name, field, oldValue: "$", newValue: result.value, source: result.source });
      const pset = getOrCreateFlightPropertySet(model, psetIndex, psetRelations, record.id, record.args[1] ?? "$", () => nextId++);
      if (writeMissingFlightProperty(model, pset, field, result.value, () => nextId++)) propertyValuesWritten += 1;
    }
    for (const property of flight.inheritedProperties) {
      if (flight.parentStairId === undefined) continue;
      const allocate = () => nextId++;
      const ownerHistory = record.args[1] ?? "$";
      if (property.action === "Inherit" && property.parentPropertyId !== undefined) {
        const source = model.records.get(property.parentPropertyId);
        if (!source) continue;
        const pset = getOrCreateFlightPropertySet(model, psetIndex, psetRelations, record.id, ownerHistory, allocate, property.propertySet);
        // A copy, never a shared reference: the parent's property instance must stay untouched.
        placeProperty(model, pset, property.name, labelCopyArgs(source, property.name), allocate);
        propertyChanges.push({ expressId: record.id, name: flight.name, propertySet: property.propertySet, property: property.name, oldValue: property.existingValue ?? "Missing", newValue: property.parentValue ?? "", parentStairId: flight.parentStairId, source: "parent" });
        continue;
      }
      if (property.action === "Move to Mapping Set" && property.existingPropertyId !== undefined && property.existingPropertySet && property.existingValue !== undefined) {
        const source = model.records.get(property.existingPropertyId);
        if (!source) continue;
        const args = labelCopyArgs(source, property.name);
        const target = getOrCreateFlightPropertySet(model, psetIndex, psetRelations, record.id, ownerHistory, allocate, property.propertySet);
        placeProperty(model, target, property.name, args, allocate);
        // The old set may be shared; take the flight's own copy before removing the moved value from it.
        const from = getOrCreateFlightPropertySet(model, psetIndex, psetRelations, record.id, ownerHistory, allocate, property.existingPropertySet);
        removeNamedValue(model, psetIndex, psetRelations, record.id, from, property.name, property.existingValue, deleted);
        propertyChanges.push({ expressId: record.id, name: flight.name, propertySet: property.propertySet, property: property.name, oldValue: property.existingValue, newValue: property.existingValue, parentStairId: flight.parentStairId, source: "moved", fromPropertySet: property.existingPropertySet });
        continue;
      }
      const typed = userValues[flight.parentStairId]?.[property.name]?.trim();
      if (property.action === "Parent Missing" && property.existingValue === undefined && typed) {
        const pset = getOrCreateFlightPropertySet(model, psetIndex, psetRelations, record.id, ownerHistory, allocate, property.propertySet);
        placeProperty(model, pset, property.name, [quoteStep(property.name), "$", `IFCLABEL(${quoteStep(typed)})`, "$"], allocate);
        propertyChanges.push({ expressId: record.id, name: flight.name, propertySet: property.propertySet, property: property.name, oldValue: "Missing", newValue: typed, parentStairId: flight.parentStairId, source: "user" });
      }
    }
  }

  const ifcText = serializeStep(model, deleted);
  const convertedIds = new Set(conversions.map((item) => item.expressId));
  const [validation, rereadModel]: [ValidationResult, StepModel | undefined] = largeFileMode
    ? [validateStairRepairInMemory(model, changes, originalArgs, convertedIds), model]
    : validateStairRepair(text, ifcText, changes, originalArgs, convertedIds);
  const inheritedErrors = rereadModel ? validateInheritedProperties(rereadModel, propertyChanges) : [];
  if (inheritedErrors.length) {
    validation.blockingErrors.push(...inheritedErrors);
    validation.passed = false;
  } else if (propertyChanges.length) {
    validation.checks.push(`${propertyChanges.length} parent stair properties were re-read from the repaired stair flights.`);
  }
  return {
    ifcText,
    outputFilename: filename.replace(/\.ifc$/i, "") + "_repaired.ifc",
    report: {
      originalFilename: filename,
      outputFilename: filename.replace(/\.ifc$/i, "") + "_repaired.ifc",
      flightsAnalysed: analysis.flights.length,
      flightsRepaired: new Set(changes.map((change) => change.expressId)).size,
      fieldsWritten: changes.length,
      propertyValuesWritten,
      entitiesConverted: conversions.length,
      conversions,
      changes,
      inheritedPropertiesWritten: propertyChanges.length,
      propertyChanges,
      blockers: analysis.blockers,
      validation
    }
  };
}

function getOrCreateFlightPropertySet(
  model: ReturnType<typeof parseStep>,
  psetIndex: Map<number, number[]>,
  psetRelations: Map<number, number[]>,
  flightId: number,
  ownerHistory: string,
  allocateId: () => number,
  propertySetName = "Pset_StairFlightCommon"
) {
  for (const psetId of psetIndex.get(flightId) ?? []) {
    const pset = model.records.get(psetId);
    if (pset?.entity !== "IFCPROPERTYSET" || unquoteStep(pset.args[2] ?? "") !== propertySetName) continue;
    return relatedObjectCount(model, psetRelations, psetId) > 1 ? detachSharedPropertySet(model, psetIndex, psetRelations, flightId, pset, allocateId) : pset;
  }
  const psetId = allocateId();
  const pset = {
    id: psetId,
    entity: "IFCPROPERTYSET",
    args: [quoteStep(makeIfcGuid()), ownerHistory, quoteStep(propertySetName), "$", "()"],
    raw: ""
  };
  model.records.set(psetId, pset);
  const relationId = allocateId();
  model.records.set(relationId, {
    id: relationId,
    entity: "IFCRELDEFINESBYPROPERTIES",
    args: [quoteStep(makeIfcGuid()), ownerHistory, "$", "$", formatRefList([flightId]), `#${psetId}`],
    raw: ""
  });
  psetIndex.set(flightId, [...(psetIndex.get(flightId) ?? []), psetId]);
  psetRelations.set(psetId, [relationId]);
  return pset;
}

/** Single-value arguments for a copy of a property; an enumerated value becomes a Label with the same text. */
function labelCopyArgs(source: StepRecord, name: string): string[] {
  if (source.entity === "IFCPROPERTYSINGLEVALUE") return [...source.args];
  const text = propertyTextValue(source) ?? "";
  return [quoteStep(name), "$", `IFCLABEL(${quoteStep(text)})`, "$"];
}

/** Put a new single value in the set, replacing an empty placeholder of the same name if there is one. */
function placeProperty(model: StepModel, pset: StepRecord, name: string, args: string[], allocateId: () => number) {
  const copyId = allocateId();
  model.records.set(copyId, { id: copyId, entity: "IFCPROPERTYSINGLEVALUE", args, raw: "" });
  const propertyIds = parseRefList(pset.args[4] ?? "()");
  // Match the placeholder by name: a detached set holds copies with new ids.
  const placeholderIndex = propertyIds.findIndex((id) => {
    const existing = model.records.get(id);
    return (existing?.entity === "IFCPROPERTYSINGLEVALUE" || existing?.entity === "IFCPROPERTYENUMERATEDVALUE")
      && unquoteStep(existing.args[0] ?? "") === name
      && propertyTextValue(existing) === undefined;
  });
  if (placeholderIndex >= 0) propertyIds[placeholderIndex] = copyId;
  else propertyIds.push(copyId);
  pset.args[4] = formatRefList(propertyIds);
}

/** Remove a moved value from the flight's own copy of its old set; an emptied set and its link are removed too. */
function removeNamedValue(
  model: StepModel,
  psetIndex: Map<number, number[]>,
  psetRelations: Map<number, number[]>,
  flightId: number,
  pset: StepRecord,
  name: string,
  value: string,
  deleted: Set<number>
) {
  const propertyIds = parseRefList(pset.args[4] ?? "()");
  const index = propertyIds.findIndex((id) => {
    const property = model.records.get(id);
    return property !== undefined && unquoteStep(property.args[0] ?? "") === name && propertyTextValue(property) === value;
  });
  if (index < 0) return;
  propertyIds.splice(index, 1);
  if (propertyIds.length) {
    pset.args[4] = formatRefList(propertyIds);
    return;
  }
  // IfcPropertySet needs at least one property: drop the empty set and its link to this flight.
  deleted.add(pset.id);
  for (const relationId of psetRelations.get(pset.id) ?? []) deleted.add(relationId);
  psetIndex.set(flightId, (psetIndex.get(flightId) ?? []).filter((id) => id !== pset.id));
}

function buildPropertyRelationIndex(model: StepModel): Map<number, number[]> {
  const index = new Map<number, number[]>();
  for (const record of model.records.values()) {
    if (record.entity !== "IFCRELDEFINESBYPROPERTIES") continue;
    const pset = parseRef(record.args[5] ?? "");
    if (pset !== undefined) index.set(pset, [...(index.get(pset) ?? []), record.id]);
  }
  return index;
}

function relatedObjectCount(model: StepModel, psetRelations: Map<number, number[]>, psetId: number) {
  return (psetRelations.get(psetId) ?? []).reduce((count, relationId) => count + parseRefList(model.records.get(relationId)?.args[4] ?? "()").length, 0);
}

/**
 * A property set shared by several objects would pass one flight's values on to all of them, so the
 * flight gets its own copy of the set and of its properties before anything is written.
 */
function detachSharedPropertySet(
  model: StepModel,
  psetIndex: Map<number, number[]>,
  psetRelations: Map<number, number[]>,
  flightId: number,
  shared: StepRecord,
  allocateId: () => number
): StepRecord {
  const propertyIds = parseRefList(shared.args[4] ?? "()").map((propertyId) => {
    const property = model.records.get(propertyId);
    if (!property) return propertyId;
    const copyId = allocateId();
    model.records.set(copyId, { id: copyId, entity: property.entity, args: [...property.args], raw: "" });
    return copyId;
  });
  const psetId = allocateId();
  const pset = { id: psetId, entity: shared.entity, args: [quoteStep(makeIfcGuid()), shared.args[1] ?? "$", shared.args[2] ?? "$", shared.args[3] ?? "$", formatRefList(propertyIds)], raw: "" };
  model.records.set(psetId, pset);
  for (const relationId of psetRelations.get(shared.id) ?? []) {
    const relation = model.records.get(relationId);
    const related = parseRefList(relation?.args[4] ?? "()");
    if (!relation || !related.includes(flightId)) continue;
    relation.args[4] = formatRefList(related.filter((id) => id !== flightId));
  }
  const relationId = allocateId();
  model.records.set(relationId, { id: relationId, entity: "IFCRELDEFINESBYPROPERTIES", args: [quoteStep(makeIfcGuid()), shared.args[1] ?? "$", "$", "$", formatRefList([flightId]), `#${psetId}`], raw: "" });
  psetRelations.set(psetId, [relationId]);
  psetIndex.set(flightId, (psetIndex.get(flightId) ?? []).map((id) => (id === shared.id ? psetId : id)));
  return pset;
}

function writeMissingFlightProperty(
  model: ReturnType<typeof parseStep>,
  pset: ReturnType<typeof parseStep>["records"] extends Map<number, infer T> ? T : never,
  field: StairFieldName,
  value: number,
  allocateId: () => number
): boolean {
  const propertyName = PSET_PROPERTY_NAMES[field];
  const propertyIds = parseRefList(pset.args[4] ?? "()");
  for (const propertyId of propertyIds) {
    const property = model.records.get(propertyId);
    if (property?.entity !== "IFCPROPERTYSINGLEVALUE") continue;
    const name = unquoteStep(property.args[0] ?? "");
    const sameField = name === propertyName || (field === "numberOfRisers" && name === "NumberOfRisers");
    if (!sameField) continue;
    if (parseTypedValue(property.args[2] ?? "$").numeric !== undefined) return false;
    property.args[2] = formatFlightPropertyValue(field, value);
    return true;
  }
  const propertyId = allocateId();
  model.records.set(propertyId, {
    id: propertyId,
    entity: "IFCPROPERTYSINGLEVALUE",
    args: [quoteStep(propertyName), "$", formatFlightPropertyValue(field, value), "$"],
    raw: ""
  });
  pset.args[4] = formatRefList([...propertyIds, propertyId]);
  return true;
}

function formatFlightPropertyValue(field: StairFieldName, value: number): string {
  if (field === "numberOfRisers" || field === "numberOfTreads") return `IFCCOUNTMEASURE(${Math.round(value)}.)`;
  return `IFCPOSITIVELENGTHMEASURE(${formatStepNumber(value, false)})`;
}

function analyseFlight(
  record: ReturnType<typeof parseStep>["records"] extends Map<number, infer T> ? T : never,
  parent: ReturnType<typeof parseStep>["records"] extends Map<number, infer T> ? T | undefined : never,
  siblingFlightCount: number,
  landingCount: number,
  parentValues: Partial<Record<StairFieldName, number>>,
  flightPsetValues: Partial<Record<StairFieldName, number>>,
  geometry: StairGeometryEvidence | undefined,
  tolerance: StairTolerance,
  model: ReturnType<typeof parseStep>
): StairFlightAnalysis {
  const evidence: string[] = [];
  const nativeValues = record.entity === "IFCSTAIRFLIGHT" ? Object.fromEntries(
    (Object.keys(FIELD_ARGS) as StairFieldName[]).map((field) => [field, parseOptionalNumber(record.args[FIELD_ARGS[field]])])
  ) as Partial<Record<StairFieldName, number>> : {};
  const existing = Object.fromEntries(
    (Object.keys(FIELD_ARGS) as StairFieldName[]).map((field) => [field, nativeValues[field] ?? validFallbackValue(field, flightPsetValues[field])])
  ) as Partial<Record<StairFieldName, number>>;
  const geometryValues = calculateGeometryValues(geometry, tolerance, evidence);
  const tessellatedValues = calculateTessellatedCounts(record, model, tolerance, parentValues.riserHeight, evidence, record.entity === "IFCBUILDINGELEMENTPROXY" ? parentValues : undefined);
  const fields = {} as Record<StairFieldName, StairFieldAnalysis>;

  for (const field of Object.keys(FIELD_ARGS) as StairFieldName[]) {
    const current = nativeValues[field];
    const geometric = tessellatedValues[field] ?? geometryValues[field];
    const parentValue = parentValues[field];
    const flightPsetValue = validFallbackValue(field, flightPsetValues[field]);
    const isCount = field === "numberOfRisers" || field === "numberOfTreads";
    const correctsExtraBoundary = isCount
      && siblingFlightCount === 1
      && geometric !== undefined
      && parentValue !== undefined
      && geometric === parentValue + 1;
    const geometricCandidate = correctsExtraBoundary ? parentValue : geometric;
    if (correctsExtraBoundary) {
      evidence.push(`${FIELD_LABELS[field]} uses single-flight parent value ${parentValue}; tessellated faces include one extra boundary level.`);
    }
    if (current !== undefined) {
      const comparison = geometricCandidate ?? flightPsetValue ?? ((field === "riserHeight" || field === "treadLength") ? parentValue : undefined);
      fields[field] = fieldResult(current, current, "EXISTING", "High", comparison, tolerance, field);
      continue;
    }
    if (flightPsetValue !== undefined) {
      const comparison = geometricCandidate ?? ((field === "riserHeight" || field === "treadLength") ? parentValue : undefined);
      fields[field] = fieldResult(flightPsetValue, flightPsetValue, "FLIGHT_PSET", "High", comparison, tolerance, field);
      evidence.push(`${FIELD_LABELS[field]} already exists in Pset_StairFlightCommon with value ${flightPsetValue}.`);
      continue;
    }
    const isDimension = field === "riserHeight" || field === "treadLength";
    if (isDimension && parentValue === undefined) {
      // Riser height and tread length follow the parent IfcStair. Without a parent value the
      // field stays empty instead of being guessed from geometry.
      fields[field] = { calculated: geometricCandidate, source: "UNRESOLVED", confidence: "None" };
      evidence.push(`${FIELD_LABELS[field]} is not set on the parent stair and is left out.`);
      continue;
    }
    if (geometricCandidate !== undefined) {
      const comparison = isDimension ? parentValue : undefined;
      const confirmedByParent = comparison !== undefined && valuesMatch(field, geometricCandidate, comparison, tolerance);
      const source = correctsExtraBoundary
        ? "PARENT_CONFIRMED"
        : tessellatedValues[field] !== undefined
        ? "TESSELLATED_GEOMETRY"
        : confirmedByParent
        ? "PARENT_CONFIRMED"
        : field === "numberOfTreads"
          ? "DERIVED"
          : "GEOMETRY";
      // A confirmed dimension takes the parent's exact value rather than the mesh approximation.
      const value = isDimension && confirmedByParent && comparison !== undefined ? comparison : geometricCandidate;
      fields[field] = fieldResult(undefined, value, source, "High", comparison, tolerance, field);
      if (isDimension && confirmedByParent) fields[field].calculated = geometricCandidate;
      continue;
    }
    if ((field === "riserHeight" || field === "treadLength") && parentValue !== undefined) {
      fields[field] = { calculated: parentValue, value: parentValue, source: "PARENT_FALLBACK", confidence: "Medium" };
      evidence.push(`${FIELD_LABELS[field]} uses parent Pset_StairCommon value ${parentValue}.`);
      continue;
    }
    fields[field] = { source: "UNRESOLVED", confidence: "None" };
  }

  const conflicts = Object.values(fields).some((field) => field.conflict);
  const missingFields = (Object.keys(fields) as StairFieldName[]).filter((field) => existing[field] === undefined);
  const repairableFields = missingFields.filter((field) => fields[field].value !== undefined && fields[field].confidence !== "None" && !fields[field].conflict);
  const unresolved = missingFields.filter((field) => fields[field].value === undefined);
  const noParent = !parent;
  let status: StairFlightAnalysis["status"];
  if (conflicts) status = "Conflict";
  else if (missingFields.length === 0) status = "Already Complete";
  else if (repairableFields.length === missingFields.length) status = "Ready to Repair";
  else if (repairableFields.length > 0) status = "Partial";
  else if (noParent || geometry) status = "Manual Review";
  else status = "Cannot Calculate";
  if (noParent) evidence.push("Flight is not related to an IfcStair through IfcRelAggregates.");
  if (!geometry) evidence.push("No usable triangulated geometry was available for this flight.");
  if (unresolved.length) evidence.push(`Unresolved: ${unresolved.map((field) => FIELD_LABELS[field]).join(", ")}.`);

  return {
    expressId: record.id,
    globalId: unquoteStep(record.args[0] ?? ""),
    name: unquoteStep(record.args[2] ?? "") || `#${record.id}`,
    sourceEntity: record.entity as StairFlightAnalysis["sourceEntity"],
    parentStairId: parent?.id,
    parentStairName: parent ? unquoteStep(parent.args[2] ?? "") || `#${parent.id}` : "Unassigned",
    landingCount,
    fields,
    status,
    evidence,
    repairableFields,
    inheritedProperties: []
  };
}

function calculateTessellatedCounts(
  flight: ReturnType<typeof parseStep>["records"] extends Map<number, infer T> ? T : never,
  model: ReturnType<typeof parseStep>,
  tolerance: StairTolerance,
  parentRiserHeight: number | undefined,
  evidence: string[],
  proxyParentValues?: Partial<Record<StairFieldName, number>>
): Partial<Record<StairFieldName, number>> {
  const upwardLevels = withoutNarrowStartFace(extractHorizontalFaces(flight, model, tolerance, true), tolerance, evidence);
  if (upwardLevels.length === 0) return {};
  // Archicad meshes carry a joint face a few mm below the top tread where the flight meets a
  // landing or floor slab. Without a parent riser height that face would count as an extra
  // step, so estimate the riser spacing from the mesh itself and merge levels closer than it.
  const riserSpacing = parentRiserHeight ?? estimateRiserSpacing(upwardLevels, tolerance);
  if (parentRiserHeight === undefined && riserSpacing !== undefined) {
    evidence.push(`Estimated riser spacing ${formatEvidenceNumber(riserSpacing)} from tread levels to merge joint faces.`);
  }
  const mergeDistance = riserSpacing === undefined
    ? tolerance.elevation
    : Math.max(tolerance.elevation, riserSpacing * 0.25);
  let levels = clusterNumericLevels(upwardLevels, mergeDistance);
  if (parentRiserHeight !== undefined && levels.length >= 3) {
    const filtered: number[] = [levels[0]];
    for (let index = 1; index < levels.length - 1; index += 1) {
      const previous = filtered.at(-1)!;
      const current = levels[index];
      const next = levels[index + 1];
      const shortGap = current - previous < parentRiserHeight * 0.5;
      const bridged = Math.abs((next - previous) - parentRiserHeight) <= Math.max(tolerance.dimension, parentRiserHeight * 0.1);
      if (shortGap && bridged) {
        evidence.push(`Ignored internal horizontal face at ${formatEvidenceNumber(current)} because adjacent levels confirm the parent riser spacing.`);
        continue;
      }
      filtered.push(current);
    }
    filtered.push(levels.at(-1)!);
    levels = filtered;
  }
  if (levels.length === 0) return {};
  if (proxyParentValues) {
    const expectedRisers = proxyParentValues.numberOfRisers;
    const expectedTreads = proxyParentValues.numberOfTreads;
    const intervalsMatch = parentRiserHeight !== undefined && consecutiveDiffs(levels).every((gap) => valuesMatch("riserHeight", gap, parentRiserHeight, tolerance));
    if (expectedRisers !== undefined && expectedTreads !== undefined && levels.length - 1 === expectedRisers && levels.length === expectedTreads && intervalsMatch) {
      evidence.push(`Proxy geometry contains ${levels.length} regular horizontal stages and confirms all parent stair values; conversion to IfcStairFlight is supported.`);
      return { ...proxyParentValues };
    }
    evidence.push("Proxy geometry does not fully confirm the four parent stair values; automatic conversion is blocked.");
    return {};
  }
  const numberOfTreads = levels.length;
  const numberOfRisers = numberOfTreads + 1;
  evidence.push(`Tessellated stair faces contain ${numberOfTreads} upward tread level${numberOfTreads === 1 ? "" : "s"}; inferred ${numberOfRisers} risers.`);
  return { numberOfRisers, numberOfTreads };
}

function estimateRiserSpacing(upwardLevels: number[], tolerance: StairTolerance): number | undefined {
  const gaps = consecutiveDiffs(clusterNumericLevels(upwardLevels, tolerance.elevation)).filter((gap) => gap > tolerance.elevation);
  if (gaps.length < 2) return undefined;
  const median = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
  const metres = median * tolerance.unitScaleToMetres;
  if (metres < 0.05 || metres > 0.4) return undefined;
  // Trust the estimate only when most gaps agree with it, so an irregular mesh keeps the plain merge.
  const consistent = gaps.filter((gap) => Math.abs(gap - median) <= median * 0.1).length;
  return consistent * 2 > gaps.length ? median : undefined;
}

/**
 * Archicad starts a flight mesh with a narrow strip (about one nosing deep) at the level it rises
 * from. That strip is not a tread, so the lowest level is dropped when its faces are far smaller
 * than a typical tread.
 */
function withoutNarrowStartFace(faces: Array<{ level: number; area: number }>, tolerance: StairTolerance, evidence: string[]): number[] {
  const levels = faces.map((face) => face.level);
  const groups: Array<{ level: number; area: number }> = [];
  for (const face of [...faces].sort((a, b) => a.level - b.level)) {
    const group = groups.at(-1);
    if (group && Math.abs(face.level - group.level) <= tolerance.elevation) group.area += face.area;
    else groups.push({ ...face });
  }
  if (groups.length < 3) return levels;
  const otherAreas = groups.slice(1).map((group) => group.area).sort((a, b) => a - b);
  const typicalArea = otherAreas[Math.floor(otherAreas.length / 2)];
  const start = groups[0];
  if (start.area >= typicalArea * 0.25) return levels;
  evidence.push(`Ignored narrow start face at ${formatEvidenceNumber(start.level)}; it is ${Math.round((start.area / typicalArea) * 100)}% of a typical tread and is not a step.`);
  return levels.filter((level) => Math.abs(level - start.level) > tolerance.elevation);
}

function extractHorizontalLevels(
  product: ReturnType<typeof parseStep>["records"] extends Map<number, infer T> ? T : never,
  model: ReturnType<typeof parseStep>,
  tolerance: StairTolerance,
  upwardOnly: boolean
): number[] {
  return extractHorizontalFaces(product, model, tolerance, upwardOnly).map((face) => face.level);
}

function extractHorizontalFaces(
  product: ReturnType<typeof parseStep>["records"] extends Map<number, infer T> ? T : never,
  model: ReturnType<typeof parseStep>,
  tolerance: StairTolerance,
  upwardOnly: boolean
): Array<{ level: number; area: number }> {
  const representationId = parseRef(product.args[6] ?? "");
  const representation = representationId === undefined ? undefined : model.records.get(representationId);
  if (representation?.entity !== "IFCPRODUCTDEFINITIONSHAPE") return [];
  const faces: Array<{ level: number; area: number }> = [];
  for (const shapeId of parseRefList(representation.args[2] ?? "")) {
    const shape = model.records.get(shapeId);
    if (shape?.entity !== "IFCSHAPEREPRESENTATION") continue;
    for (const itemId of parseRefList(shape.args[3] ?? "")) {
      const faceSet = model.records.get(itemId);
      if (faceSet?.entity !== "IFCPOLYGONALFACESET") continue;
      const pointListId = parseRef(faceSet.args[0] ?? "");
      const pointList = pointListId === undefined ? undefined : model.records.get(pointListId);
      if (pointList?.entity !== "IFCCARTESIANPOINTLIST3D") continue;
      const points = parsePointList3D(pointList.args[0] ?? "");
      for (const faceId of parseRefList(faceSet.args[2] ?? "")) {
        const face = model.records.get(faceId);
        if (face?.entity !== "IFCINDEXEDPOLYGONALFACE") continue;
        const indices = parseIndexList(face.args[0] ?? "");
        const vertices = indices.map((index) => points[index - 1]).filter((point): point is { x: number; y: number; z: number } => Boolean(point));
        if (vertices.length < 3) continue;
        let minZ = Number.POSITIVE_INFINITY;
        let maxZ = Number.NEGATIVE_INFINITY;
        for (const point of vertices) {
          if (point.z < minZ) minZ = point.z;
          if (point.z > maxZ) maxZ = point.z;
        }
        if (maxZ - minZ > tolerance.elevation) continue;
        const normalZ = polygonNormalZ(vertices);
        const minimumArea = tolerance.dimension * tolerance.dimension;
        if (upwardOnly ? normalZ <= minimumArea : Math.abs(normalZ) <= minimumArea) continue;
        faces.push({ level: average(vertices.map((point) => point.z)), area: Math.abs(normalZ) });
      }
    }
  }
  const offset = productPlacementZ(product, model);
  return faces.map((face) => ({ level: face.level + offset, area: face.area }));
}

function productPlacementZ(product: ReturnType<typeof parseStep>["records"] extends Map<number, infer T> ? T : never, model: ReturnType<typeof parseStep>): number {
  const placementId = parseRef(product.args[5] ?? "");
  if (placementId === undefined) return 0;
  const visited = new Set<number>();
  let currentId: number | undefined = placementId;
  let z = 0;
  while (currentId !== undefined && !visited.has(currentId)) {
    visited.add(currentId);
    const placement = model.records.get(currentId);
    if (placement?.entity !== "IFCLOCALPLACEMENT") break;
    const axisId = parseRef(placement.args[1] ?? "");
    const axis = axisId === undefined ? undefined : model.records.get(axisId);
    const pointId = axis?.entity === "IFCAXIS2PLACEMENT3D" || axis?.entity === "IFCAXIS2PLACEMENT2D" ? parseRef(axis.args[0] ?? "") : undefined;
    const point = pointId === undefined ? undefined : model.records.get(pointId);
    if (point?.entity === "IFCCARTESIANPOINT") {
      const coordinates = parseNumberTuple(point.args[0] ?? "");
      z += coordinates[2] ?? 0;
    }
    currentId = parseRef(placement.args[0] ?? "");
  }
  return z;
}

function parseNumberTuple(value: string): number[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return [];
  return splitStepArgs(trimmed.slice(1, -1)).map(Number).filter(Number.isFinite);
}

function countLandingTransitionRisers(
  landingIds: number[],
  parentRiserHeight: number | undefined,
  model: ReturnType<typeof parseStep>,
  tolerance: StairTolerance,
  cache: Map<string, number>
): number {
  if (parentRiserHeight === undefined || landingIds.length < 2) return 0;
  const cacheKey = `${parentRiserHeight}:${landingIds.join(",")}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;
  const topLevels = landingIds.flatMap((id) => {
    const landing = model.records.get(id);
    if (!landing) return [];
    const levels = clusterNumericLevels(extractHorizontalLevels(landing, model, tolerance, false), tolerance.elevation);
    return levels.length ? [Math.max(...levels)] : [];
  });
  const distinctTopLevels = clusterNumericLevels(topLevels, tolerance.elevation);
  const result = consecutiveDiffs(distinctTopLevels).filter((gap) => valuesMatch("riserHeight", gap, parentRiserHeight, tolerance)).length;
  cache.set(cacheKey, result);
  return result;
}

function parsePointList3D(value: string): Array<{ x: number; y: number; z: number }> {
  const trimmed = value.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return [];
  return splitStepArgs(trimmed.slice(1, -1)).map((tuple) => {
    const inner = tuple.trim().replace(/^\(/, "").replace(/\)$/, "");
    const values = splitStepArgs(inner).map(Number);
    return { x: values[0], y: values[1], z: values[2] };
  }).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z));
}

function parseIndexList(value: string): number[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return [];
  return splitStepArgs(trimmed.slice(1, -1)).map(Number).filter(Number.isInteger);
}

function polygonNormalZ(vertices: Array<{ x: number; y: number }>): number {
  let value = 0;
  for (let index = 0; index < vertices.length; index += 1) {
    const current = vertices[index];
    const next = vertices[(index + 1) % vertices.length];
    value += current.x * next.y - next.x * current.y;
  }
  return value / 2;
}

function clusterNumericLevels(values: number[], tolerance: number): number[] {
  const groups: number[][] = [];
  for (const value of [...values].sort((a, b) => a - b)) {
    let group: number[] | undefined;
    for (let index = groups.length - 1; index >= 0; index -= 1) {
      if (Math.abs(average(groups[index]) - value) <= tolerance) {
        group = groups[index];
        break;
      }
    }
    if (group) group.push(value);
    else groups.push([value]);
  }
  return groups.map(average);
}

function calculateGeometryValues(
  geometry: StairGeometryEvidence | undefined,
  tolerance: StairTolerance,
  evidence: string[]
): Partial<Record<StairFieldName, number>> {
  if (!geometry || geometry.vertexCount < 3 || geometry.horizontalLevels.length < 2) return {};
  const levels = [...geometry.horizontalLevels].sort((a, b) => a - b);
  const riserDiffs = consecutiveDiffs(levels).filter((value) => value > tolerance.elevation);
  const riserHeight = stableMedian(riserDiffs, tolerance);
  if (riserHeight === undefined) {
    evidence.push("Horizontal elevations are not regular enough for a straight-flight calculation.");
    return {};
  }
  const riserHeightMetres = riserHeight * tolerance.unitScaleToMetres;
  if (riserHeightMetres < 0.05 || riserHeightMetres > 0.4) {
    evidence.push(`Ignored implausible geometry riser spacing ${formatEvidenceNumber(riserHeight)}; expected 50-400 mm.`);
    return {};
  }
  const totalRise = geometry.maxZ - geometry.minZ;
  const riserRatio = totalRise / riserHeight;
  const numberOfRisers = Math.round(riserRatio);
  const validRiserCount = numberOfRisers > 0 && Math.abs(riserRatio - numberOfRisers) <= Math.max(0.08, numberOfRisers * tolerance.relative);

  const centres = [...geometry.levelCentres].sort((a, b) => a.z - b.z);
  const vectors = centres.slice(1).map((point, index) => ({ x: point.x - centres[index].x, y: point.y - centres[index].y }));
  const lengths = vectors.map((vector) => Math.hypot(vector.x, vector.y)).filter((value) => value > tolerance.dimension);
  const treadLength = stableMedian(lengths, tolerance);
  const treadLengthMetres = treadLength === undefined ? undefined : treadLength * tolerance.unitScaleToMetres;
  const plausibleTreadLength = treadLengthMetres !== undefined && treadLengthMetres >= 0.1 && treadLengthMetres <= 2;
  const straight = plausibleTreadLength && vectorsAreStraight(vectors, tolerance.straightDirectionCosine);

  evidence.push(`Geometry rise ${formatEvidenceNumber(totalRise)}; repeated riser spacing ${formatEvidenceNumber(riserHeight)}.`);
  if (plausibleTreadLength && treadLength !== undefined) evidence.push(`Repeated horizontal spacing ${formatEvidenceNumber(treadLength)} across ${centres.length} tread levels.`);
  else if (treadLength !== undefined) evidence.push(`Ignored implausible geometry tread spacing ${formatEvidenceNumber(treadLength)}; expected 100-2000 mm.`);
  if (!straight && lengths.length > 1) evidence.push("Horizontal step directions or spacing are irregular; tread calculations require manual review.");

  const result: Partial<Record<StairFieldName, number>> = { riserHeight };
  if (validRiserCount) result.numberOfRisers = numberOfRisers;
  if (straight && treadLength !== undefined) {
    result.treadLength = treadLength;
    if (validRiserCount && numberOfRisers > 1) result.numberOfTreads = numberOfRisers - 1;
  }
  return result;
}

function fieldResult(
  existing: number | undefined,
  value: number,
  source: StairValueSource,
  confidence: StairConfidence,
  comparison: number | undefined,
  tolerance: StairTolerance,
  field: StairFieldName
): StairFieldAnalysis {
  const result: StairFieldAnalysis = { existing, calculated: existing === undefined ? value : comparison, value, source, confidence };
  const matches = comparison === undefined || valuesMatch(field, value, comparison, tolerance);
  if (comparison !== undefined && !matches) {
    result.conflict = `${FIELD_LABELS[field]} ${value} conflicts with ${comparison}.`;
  }
  return result;
}

function buildParentLinks(model: ReturnType<typeof parseStep>, parentEntity = "IFCSTAIR") {
  const childToParent = new Map<number, number>();
  const parentToChildren = new Map<number, number[]>();
  for (const record of model.records.values()) {
    if (record.entity !== "IFCRELAGGREGATES") continue;
    const parent = parseRef(record.args[4] ?? "");
    if (parent === undefined || model.records.get(parent)?.entity !== parentEntity) continue;
    const children = parseRefList(record.args[5] ?? "");
    parentToChildren.set(parent, [...(parentToChildren.get(parent) ?? []), ...children]);
    for (const child of children) childToParent.set(child, parent);
  }
  return { childToParent, parentToChildren };
}

type NamedProperty = { property: StepRecord; propertySet: string; value: string | undefined };
type InheritedValues = Record<StairInheritedPropertyName, NamedProperty | undefined>;

function findNamedProperties(psetIds: number[], model: StepModel, propertyName: string): NamedProperty[] {
  const found: NamedProperty[] = [];
  for (const psetId of psetIds) {
    const pset = model.records.get(psetId);
    if (pset?.entity !== "IFCPROPERTYSET") continue;
    for (const propertyId of parseRefList(pset.args[4] ?? "")) {
      const property = model.records.get(propertyId);
      if (property?.entity !== "IFCPROPERTYSINGLEVALUE" && property?.entity !== "IFCPROPERTYENUMERATEDVALUE") continue;
      if (unquoteStep(property.args[0] ?? "") !== propertyName) continue;
      found.push({ property, propertySet: unquoteStep(pset.args[2] ?? ""), value: propertyTextValue(property) });
    }
  }
  return found;
}

/** The first property with a real value wins; a placeholder is returned only when no set has a value. */
function findNamedProperty(psetIds: number[], model: StepModel, propertyName: string): NamedProperty | undefined {
  const found = findNamedProperties(psetIds, model, propertyName);
  return found.find((item) => item.value !== undefined) ?? found[0];
}

function readInheritedValues(psetIds: number[], model: StepModel): InheritedValues {
  return Object.fromEntries(INHERITED_PROPERTIES.map(({ name }) => [name, findNamedProperty(psetIds, model, name)])) as InheritedValues;
}

function propertyTextValue(property: StepRecord): string | undefined {
  let raw = (property.args[2] ?? "$").trim();
  // IfcPropertyEnumeratedValue holds a list of values; the first one is the selected value.
  if (property.entity === "IFCPROPERTYENUMERATEDVALUE") {
    if (!raw.startsWith("(")) return undefined;
    raw = splitStepArgs(raw.slice(1, -1))[0]?.trim() ?? "$";
  }
  const typed = parseTypedValue(raw);
  if (typed.empty) return undefined;
  const value = typed.value.trim();
  return PLACEHOLDER_TEXT_VALUES.has(value) ? undefined : value;
}

function analyseInheritedProperties(flightPsets: number[], parentValues: InheritedValues, model: StepModel): StairInheritedProperty[] {
  return INHERITED_PROPERTIES.map(({ name, defaultPropertySet }) => {
    const parent = parentValues[name];
    const found = findNamedProperties(flightPsets, model, name);
    // A value in the set the mapping names wins; a value elsewhere is moved there.
    const inTarget = found.find((item) => item.propertySet === defaultPropertySet && item.value !== undefined);
    const existing = inTarget ?? found.find((item) => item.value !== undefined) ?? found[0];
    const result: StairInheritedProperty = {
      name,
      propertySet: defaultPropertySet,
      parentValue: parent?.value,
      parentPropertyId: parent?.value === undefined ? undefined : parent.property.id,
      existingValue: existing?.value,
      existingPropertyId: existing?.property.id,
      existingPropertySet: existing?.propertySet,
      action: "Inherit"
    };
    if (existing?.value !== undefined && existing.propertySet !== defaultPropertySet) result.action = "Move to Mapping Set";
    else if (parent?.value === undefined) result.action = "Parent Missing";
    else if (existing?.value === undefined) result.action = "Inherit";
    else if (existing.value.toUpperCase() === parent.value.toUpperCase()) result.action = "Already Matches";
    else result.action = "Kept (differs from parent)";
    return result;
  });
}

function validateInheritedProperties(model: StepModel, changes: StairRepairResult["report"]["propertyChanges"]): string[] {
  const psets = buildPropertyIndex(model);
  const errors: string[] = [];
  for (const change of changes) {
    const inSet = findNamedProperties(psets.get(change.expressId) ?? [], model, change.property).filter((item) => item.propertySet === change.propertySet);
    if (inSet.length !== 1 || inSet[0].value !== change.newValue) {
      const how = change.source === "user" ? "written from the value you entered" : change.source === "moved" ? `moved from ${change.fromPropertySet}` : `copied from parent stair #${change.parentStairId}`;
      errors.push(`#${change.expressId} ${change.property} was not ${how} correctly.`);
    }
    if (change.source === "moved") {
      const left = findNamedProperties(psets.get(change.expressId) ?? [], model, change.property).filter((item) => item.propertySet === change.fromPropertySet && item.value === change.newValue);
      if (left.length) errors.push(`#${change.expressId} ${change.property} is still in ${change.fromPropertySet} after moving it to ${change.propertySet}.`);
    }
  }
  return errors;
}

function buildStoreyIndex(model: ReturnType<typeof parseStep>) {
  const result = new Map<number, string>();
  for (const record of model.records.values()) {
    if (record.entity !== "IFCRELCONTAINEDINSPATIALSTRUCTURE") continue;
    const containerId = parseRef(record.args[5] ?? "");
    const container = containerId === undefined ? undefined : model.records.get(containerId);
    const name = container ? unquoteStep(container.args[2] ?? "") : "";
    for (const id of parseRefList(record.args[4] ?? "")) result.set(id, name || (containerId ? `#${containerId}` : "Unknown"));
  }
  return result;
}

function reconcileMultiFlightCounts(
  links: ReturnType<typeof buildParentLinks>,
  flights: StairFlightAnalysis[],
  psets: Map<number, number[]>,
  model: ReturnType<typeof parseStep>,
  tolerance: StairTolerance,
  landingTransitionCache: Map<string, number>
) {
  const byId = new Map(flights.map((flight) => [flight.expressId, flight]));
  for (const [parentId, children] of links.parentToChildren) {
    const parentFlights = children.map((id) => byId.get(id)).filter((flight): flight is StairFlightAnalysis => Boolean(flight));
    if (parentFlights.length < 2) continue;
    const expected = readStairProperties(psets.get(parentId) ?? [], model);
    if (expected.numberOfRisers === undefined || expected.numberOfTreads === undefined) continue;
    const risers = parentFlights.map((flight) => flight.fields.numberOfRisers.value);
    const treads = parentFlights.map((flight) => flight.fields.numberOfTreads.value);
    if (risers.some((value) => value === undefined) || treads.some((value) => value === undefined)) continue;
    const landingCount = children.filter((id) => model.records.get(id)?.entity === "IFCSLAB" && parseEnum(model.records.get(id)!.args[8] ?? "") === "LANDING").length;
    const landingIds = children.filter((id) => model.records.get(id)?.entity === "IFCSLAB" && parseEnum(model.records.get(id)!.args[8] ?? "") === "LANDING");
    const riserTotal = (risers as number[]).reduce((sum, value) => sum + value, 0);
    const treadTotal = (treads as number[]).reduce((sum, value) => sum + value, 0);
    const landingTransitionRisers = riserTotal < expected.numberOfRisers
      ? countLandingTransitionRisers(landingIds, expected.riserHeight, model, tolerance, landingTransitionCache)
      : 0;
    if (riserTotal + landingTransitionRisers !== expected.numberOfRisers + 1 || treadTotal - 1 + landingCount !== expected.numberOfTreads) continue;
    const finalFlight = parentFlights.at(-1)!;
    for (const field of ["numberOfRisers", "numberOfTreads"] as const) {
      const item = finalFlight.fields[field];
      if (item.existing !== undefined || item.value === undefined || item.source !== "TESSELLATED_GEOMETRY") continue;
      item.calculated = item.value - 1;
      item.value -= 1;
      item.source = "PARENT_CONFIRMED";
    }
    finalFlight.evidence.push("Removed one terminal mesh boundary from the final flight because the complete child sequence and landing count now match the parent stair totals exactly.");
  }
}

function detachProxyType(model: ReturnType<typeof parseStep>, objectId: number, deleted: Set<number>) {
  for (const relation of model.records.values()) {
    if (relation.entity !== "IFCRELDEFINESBYTYPE") continue;
    const ids = parseRefList(relation.args[4] ?? "");
    if (!ids.includes(objectId)) continue;
    const typeId = parseRef(relation.args[5] ?? "");
    if (typeId === undefined || model.records.get(typeId)?.entity !== "IFCBUILDINGELEMENTPROXYTYPE") continue;
    const remaining = ids.filter((id) => id !== objectId);
    if (remaining.length) relation.args[4] = formatRefList(remaining);
    else deleted.add(relation.id);
  }
}

function buildPropertyIndex(model: ReturnType<typeof parseStep>): Map<number, number[]> {
  const index = new Map<number, number[]>();
  for (const record of model.records.values()) {
    if (record.entity !== "IFCRELDEFINESBYPROPERTIES") continue;
    const pset = parseRef(record.args[5] ?? "");
    if (pset === undefined) continue;
    for (const objectId of parseRefList(record.args[4] ?? "")) index.set(objectId, [...(index.get(objectId) ?? []), pset]);
  }
  return index;
}

function readStairProperties(psetIds: number[], model: ReturnType<typeof parseStep>): Partial<Record<StairFieldName, number>> {
  return readNamedStairProperties(psetIds, model, "Pset_StairCommon");
}

function readStairFlightProperties(psetIds: number[], model: ReturnType<typeof parseStep>): Partial<Record<StairFieldName, number>> {
  return readNamedStairProperties(psetIds, model, "Pset_StairFlightCommon");
}

function readNamedStairProperties(
  psetIds: number[],
  model: ReturnType<typeof parseStep>,
  propertySetName: "Pset_StairCommon" | "Pset_StairFlightCommon"
): Partial<Record<StairFieldName, number>> {
  const result: Partial<Record<StairFieldName, number>> = {};
  const mapping: Record<string, StairFieldName> = {
    NumberOfRiser: "numberOfRisers",
    NumberOfRisers: "numberOfRisers",
    NumberOfTreads: "numberOfTreads",
    RiserHeight: "riserHeight",
    TreadLength: "treadLength"
  };
  for (const psetId of psetIds) {
    const pset = model.records.get(psetId);
    if (!pset || unquoteStep(pset.args[2] ?? "") !== propertySetName) continue;
    for (const propertyId of parseRefList(pset.args[4] ?? "")) {
      const property = model.records.get(propertyId);
      if (property?.entity !== "IFCPROPERTYSINGLEVALUE") continue;
      const field = mapping[unquoteStep(property.args[0] ?? "")];
      const numeric = parseTypedValue(property.args[2] ?? "$" ).numeric;
      if (field && numeric !== undefined) result[field] = numeric;
    }
  }
  return result;
}

function buildParentValidations(
  model: ReturnType<typeof parseStep>,
  links: ReturnType<typeof buildParentLinks>,
  flights: StairFlightAnalysis[],
  psets: Map<number, number[]>,
  tolerance: StairTolerance,
  landingTransitionCache: Map<string, number>
): StairParentValidation[] {
  const byId = new Map(flights.map((flight) => [flight.expressId, flight]));
  const storeys = buildStoreyIndex(model);
  const results: StairParentValidation[] = [];
  for (const [parentId, children] of links.parentToChildren) {
    const parent = model.records.get(parentId)!;
    const flightIds = children.filter((id) => byId.has(id));
    const landingIds = children.filter((id) => model.records.get(id)?.entity === "IFCSLAB" && parseEnum(model.records.get(id)!.args[8] ?? "") === "LANDING");
    const parentValues = readStairProperties(psets.get(parentId) ?? [], model);
    const expectedRisers = parentValues.numberOfRisers;
    const expectedTreads = parentValues.numberOfTreads;
    const values = flightIds.map((id) => byId.get(id)?.fields.numberOfRisers.value);
    const treadValues = flightIds.map((id) => byId.get(id)?.fields.numberOfTreads.value);
    const hasFlights = flightIds.length > 0;
    const risersComplete = hasFlights && values.every((value) => value !== undefined);
    const treadsComplete = hasFlights && treadValues.every((value) => value !== undefined);
    const flightRisers = risersComplete ? (values as number[]).reduce((sum, value) => sum + value, 0) : undefined;
    const landingTransitionRisers = expectedRisers !== undefined && flightRisers !== undefined && flightRisers < expectedRisers
      ? countLandingTransitionRisers(landingIds, parentValues.riserHeight, model, tolerance, landingTransitionCache)
      : 0;
    const calculatedRisers = flightRisers === undefined ? undefined : flightRisers + landingTransitionRisers;
    const calculatedTreads = treadsComplete ? (treadValues as number[]).reduce((sum, value) => sum + value, 0) : undefined;
    const calculatedHorizontalStages = calculatedTreads === undefined ? undefined : calculatedTreads + landingIds.length;
    let status: StairParentValidation["status"] = "No parent data";
    let message = "Parent stair count properties are not available.";
    const hasParentCounts = expectedRisers !== undefined || expectedTreads !== undefined;
    const incomplete = (expectedRisers !== undefined && calculatedRisers === undefined) || (expectedTreads !== undefined && calculatedHorizontalStages === undefined);
    const risersConflict = expectedRisers !== undefined && calculatedRisers !== undefined && expectedRisers !== calculatedRisers;
    const treadsConflict =
      expectedTreads !== undefined &&
      calculatedTreads !== undefined &&
      expectedTreads !== calculatedTreads &&
      expectedTreads !== calculatedHorizontalStages;
    if (hasParentCounts && incomplete) {
      status = "Incomplete";
      message = hasFlights
        ? "One or more child flight counts remain unresolved, so the parent totals cannot be fully checked."
        : "No IfcStairFlight children are aggregated under this parent, so its totals cannot be checked or repaired.";
    } else if (risersConflict || treadsConflict) {
      status = "Conflict";
      message = `Child totals: ${calculatedRisers ?? "unresolved"} risers${landingTransitionRisers ? ` (${flightRisers} in flights + ${landingTransitionRisers} between landing levels)` : ""}, ${calculatedTreads ?? "unresolved"} treads, and ${calculatedHorizontalStages ?? "unresolved"} horizontal stages including landings; parent reports ${expectedRisers ?? "not set"} risers and ${expectedTreads ?? "not set"} treads.`;
    } else if (hasParentCounts) {
      status = "Pass";
      const treadConvention =
        expectedTreads === undefined
          ? "treads not checked"
          : expectedTreads === calculatedTreads
            ? `${calculatedTreads} flight treads (landings excluded)`
            : `${calculatedHorizontalStages} horizontal stages (landings included)`;
      message = `Child totals match the parent: ${calculatedRisers ?? "risers not checked"} risers${landingTransitionRisers ? ` (${flightRisers} in flights + ${landingTransitionRisers} between landing levels)` : ""} and ${treadConvention}.`;
    }
    results.push({ expressId: parentId, globalId: unquoteStep(parent.args[0] ?? ""), name: unquoteStep(parent.args[2] ?? "") || `#${parentId}`, storeyName: storeys.get(parentId) ?? flightIds.map((id) => byId.get(id)?.storeyName).find(Boolean), flightIds, landingIds, expectedRisers, calculatedRisers, landingTransitionRisers, expectedTreads, calculatedTreads, calculatedHorizontalStages, status, message });
  }
  return results;
}

function detectLengthUnit(model: ReturnType<typeof parseStep>): { label: "mm" | "m"; scaleToMetres: number } {
  const project = [...model.records.values()].find((record) => record.entity === "IFCPROJECT");
  const assignmentId = parseRef(project?.args[8] ?? "");
  const assignment = assignmentId === undefined ? undefined : model.records.get(assignmentId);
  const unitIds = assignment?.entity === "IFCUNITASSIGNMENT" ? parseRefList(assignment.args[0] ?? "") : [];
  for (const unitId of unitIds) {
    const record = model.records.get(unitId);
    if (!record) continue;
    if (record.entity !== "IFCSIUNIT" || parseEnum(record.args[1] ?? "") !== "LENGTHUNIT") continue;
    const prefix = parseEnum(record.args[2] ?? "");
    const name = parseEnum(record.args[3] ?? "");
    if (name === "METRE" && prefix === "MILLI") return { label: "mm", scaleToMetres: 0.001 };
    if (name === "METRE" && (record.args[2]?.trim() === "$" || !prefix)) return { label: "m", scaleToMetres: 1 };
  }
  return { label: "m", scaleToMetres: 1 };
}

function validateStairRepair(
  originalText: string,
  repairedText: string,
  changes: StairRepairResult["report"]["changes"],
  originals: Map<number, string[]>,
  convertedIds: Set<number>
): [ValidationResult, StepModel | undefined] {
  const blockingErrors: string[] = [];
  const checks: string[] = [];
  const warnings: string[] = [];
  let repaired: ReturnType<typeof parseStep>;
  try {
    repaired = parseStep(repairedText);
    checks.push("Repaired IFC STEP data parsed successfully.");
  } catch (error) {
    return [{ passed: false, blockingErrors: [error instanceof Error ? error.message : String(error)], warnings, checks }, undefined];
  }
  const original = parseStep(originalText);
  const repairedPsets = buildPropertyIndex(repaired);
  for (const [id, oldArgs] of originals) {
    const before = original.records.get(id);
    const after = repaired.records.get(id);
    if (!before || !after || after.entity !== "IFCSTAIRFLIGHT") {
      blockingErrors.push(`#${id} is missing or no longer an IfcStairFlight.`);
      continue;
    }
    const preservedCount = convertedIds.has(id) ? 8 : Math.max(oldArgs.length, after.args.length);
    for (let index = 0; index < preservedCount; index += 1) {
      const isTarget = Object.values(FIELD_ARGS).includes(index);
      if (!isTarget && oldArgs[index] !== after.args[index]) blockingErrors.push(`#${id} changed unrelated argument ${index + 1}.`);
    }
  }
  for (const change of changes) {
    const value = parseOptionalNumber(repaired.records.get(change.expressId)?.args[FIELD_ARGS[change.field]]);
    if (value === undefined || Math.abs(value - change.newValue) > 1e-8) blockingErrors.push(`#${change.expressId} ${FIELD_LABELS[change.field]} was not written correctly.`);
    const propertyValue = readStairFlightProperties(repairedPsets.get(change.expressId) ?? [], repaired)[change.field];
    if (propertyValue === undefined || Math.abs(propertyValue - change.newValue) > 1e-8) blockingErrors.push(`#${change.expressId} ${FIELD_LABELS[change.field]} was not written to Pset_StairFlightCommon correctly.`);
  }
  if (changes.length === 0) warnings.push("No missing fields had sufficient evidence to repair.");
  else checks.push(`${changes.length} repaired IfcStairFlight values were re-read from both native attributes and Pset_StairFlightCommon.`);
  return [{ passed: blockingErrors.length === 0, blockingErrors, warnings, checks }, repaired];
}

function validateStairRepairInMemory(
  repaired: ReturnType<typeof parseStep>,
  changes: StairRepairResult["report"]["changes"],
  originals: Map<number, string[]>,
  convertedIds: Set<number>
): ValidationResult {
  const blockingErrors: string[] = [];
  const warnings: string[] = [];
  const checks = ["Large-file repair was validated against the in-memory STEP model without creating duplicate full-file parse trees."];
  const repairedPsets = buildPropertyIndex(repaired);
  for (const [id, oldArgs] of originals) {
    const after = repaired.records.get(id);
    if (!after || after.entity !== "IFCSTAIRFLIGHT") {
      blockingErrors.push(`#${id} is missing or was not converted to IfcStairFlight.`);
      continue;
    }
    const preservedCount = convertedIds.has(id) ? 8 : Math.max(oldArgs.length, after.args.length);
    for (let index = 0; index < preservedCount; index += 1) {
      const isTarget = Object.values(FIELD_ARGS).includes(index);
      if (!isTarget && oldArgs[index] !== after.args[index]) blockingErrors.push(`#${id} changed unrelated argument ${index + 1}.`);
    }
  }
  for (const change of changes) {
    const value = parseOptionalNumber(repaired.records.get(change.expressId)?.args[FIELD_ARGS[change.field]]);
    if (value === undefined || Math.abs(value - change.newValue) > 1e-8) blockingErrors.push(`#${change.expressId} ${FIELD_LABELS[change.field]} was not written correctly.`);
    const propertyValue = readStairFlightProperties(repairedPsets.get(change.expressId) ?? [], repaired)[change.field];
    if (propertyValue === undefined || Math.abs(propertyValue - change.newValue) > 1e-8) blockingErrors.push(`#${change.expressId} ${FIELD_LABELS[change.field]} was not written to Pset_StairFlightCommon correctly.`);
  }
  if (changes.length === 0) warnings.push("No missing fields had sufficient evidence to repair.");
  else checks.push(`${changes.length} repaired values were verified in native attributes and Pset_StairFlightCommon.`);
  return { passed: blockingErrors.length === 0, blockingErrors, warnings, checks };
}

function parseOptionalNumber(value: string | undefined): number | undefined {
  if (!value || isMissing(value)) return undefined;
  const numeric = Number(value.trim());
  return Number.isFinite(numeric) ? numeric : parseTypedValue(value).numeric;
}

function isMissing(value: string | undefined): boolean {
  return !value || value.trim() === "$" || value.trim() === "*";
}

function consecutiveDiffs(values: number[]): number[] {
  return values.slice(1).map((value, index) => value - values[index]);
}

function stableMedian(values: number[], tolerance: StairTolerance): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const allowed = Math.max(tolerance.dimension, Math.abs(median) * tolerance.relative);
  return values.every((value) => Math.abs(value - median) <= allowed) ? average(values) : undefined;
}

function vectorsAreStraight(vectors: Array<{ x: number; y: number }>, cosineThreshold: number): boolean {
  const usable = vectors.filter((vector) => Math.hypot(vector.x, vector.y) > 0);
  if (usable.length < 1) return false;
  const base = usable[0];
  const baseLength = Math.hypot(base.x, base.y);
  return usable.every((vector) => (base.x * vector.x + base.y * vector.y) / (baseLength * Math.hypot(vector.x, vector.y)) >= cosineThreshold);
}

function approximatelyEqual(a: number, b: number, tolerance: StairTolerance): boolean {
  return Math.abs(a - b) <= Math.max(tolerance.dimension, Math.max(Math.abs(a), Math.abs(b)) * tolerance.relative);
}

function valuesMatch(field: StairFieldName, a: number, b: number, tolerance: StairTolerance): boolean {
  return field === "numberOfRisers" || field === "numberOfTreads" ? Math.abs(a - b) <= 0.01 : approximatelyEqual(a, b, tolerance);
}

function validFallbackValue(field: StairFieldName, value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  if ((field === "numberOfRisers" || field === "numberOfTreads") && !Number.isInteger(value)) return undefined;
  return value;
}

function average(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatStepNumber(value: number, integer: boolean): string {
  if (integer) return String(Math.round(value));
  const rounded = Math.round(value * 1e9) / 1e9;
  return Number.isInteger(rounded) ? `${rounded}.` : String(rounded);
}

function formatEvidenceNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

function detectSchema(text: string): string {
  return text.match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i)?.[1]?.toUpperCase() ?? "";
}
