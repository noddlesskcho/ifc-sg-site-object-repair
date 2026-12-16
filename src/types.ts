export type RepairCategory = "siteCoverage" | "siteBoundary" | "plantingAreas";

export type StatusKind =
  | "waiting"
  | "reading"
  | "processing"
  | "warning"
  | "error"
  | "repair-completed"
  | "validation-passed"
  | "validation-failed";

export interface ConversionMapping {
  category: RepairCategory;
  label: string;
  entity: "IFCBUILDINGELEMENTPROXY" | "IFCGEOGRAPHICELEMENT";
  entityLabel: "IfcBuildingElementProxy" | "IfcGeographicElement";
  predefinedType: "USERDEFINED";
  objectType: "SITECOVERAGE" | "SITEBOUNDARY" | "PLANTINGAREAS";
}

export interface SpaceInfo {
  expressId: number;
  globalId: string;
  name: string;
  longName: string;
  objectType: string;
  predefinedType: string;
  storeyId?: number;
  storeyName?: string;
  area?: string;
}

export interface IfcInspection {
  filename: string;
  fileSize: number;
  schema: string;
  exporter: string;
  entityCount: number;
  spaces: SpaceInfo[];
  status: StatusKind;
  message?: string;
}

export interface MatchResult {
  category: RepairCategory;
  searchValue: string;
  status: "Found" | "Not found" | "Multiple matches" | "Skipped" | "Duplicate assignment";
  matches: SpaceInfo[];
  selectedIds: number[];
}

export interface RequiredProperty {
  category: RepairCategory;
  propertySet: string;
  property: string;
  expectedType: string;
}

export interface PropertyCheckResult extends RequiredProperty {
  expressId: number;
  globalId: string;
  longName: string;
  currentType: string;
  currentValue: string;
  status:
    | "Passed"
    | "Missing property set"
    | "Missing property"
    | "No value"
    | "Wrong data type"
    | "Incorrect property name capitalisation"
    | "Advisory";
  explanation: string;
}

export interface RepairSelection {
  category: RepairCategory;
  expressId: number;
}

export interface RepairReport {
  originalFilename: string;
  outputFilename: string;
  detectedSchema: string;
  objectsRepaired: number;
  repairedCategories: string[];
  skippedCategories: string[];
  matchedLongNames: Record<string, string[]>;
  entityChanges: Array<{
    category: string;
    expressId: number;
    globalId: string;
    oldEntity: string;
    newEntity: string;
    oldPredefinedType: string;
    newPredefinedType: string;
    oldObjectType: string;
    newObjectType: string;
  }>;
  relationshipChanges: string[];
  removedIncompatibleSets: string[];
  retainedPropertySets: string[];
  propertyWarnings: PropertyCheckResult[];
  warningsAccepted: boolean;
  validation: ValidationResult;
}

export interface ValidationResult {
  passed: boolean;
  blockingErrors: string[];
  warnings: string[];
  checks: string[];
}

export interface RepairResult {
  ifcText: string;
  ifcBytes?: ArrayBuffer;
  outputFilename: string;
  report: RepairReport;
}

export type StairFieldName = "numberOfRisers" | "numberOfTreads" | "riserHeight" | "treadLength";
export type StairValueSource =
  | "EXISTING"
  | "FLIGHT_PSET"
  | "GEOMETRY"
  | "TESSELLATED_GEOMETRY"
  | "PARENT_CONFIRMED"
  | "PARENT_FALLBACK"
  | "DERIVED"
  | "UNRESOLVED";
export type StairConfidence = "High" | "Medium" | "None";
export type StairAnalysisStatus = "Already Complete" | "Ready to Repair" | "Partial" | "Conflict" | "Manual Review" | "Cannot Calculate" | "Blocked";

export type StairBlockerCode = "NO_IFCSTAIR" | "STAIRFLIGHT_AS_PARENT" | "UNASSIGNED_FLIGHT";

export interface StairBlocker {
  code: StairBlockerCode;
  message: string;
  elements: Array<{ expressId: number; globalId: string; name: string; storeyName?: string }>;
}

/** Text properties a child IfcStairFlight takes over from its parent IfcStair. */
export type StairInheritedPropertyName = "Status" | "ConstructionMethod" | "MaterialGrade" | "AmendmentStatus";

export interface StairInheritedProperty {
  name: StairInheritedPropertyName;
  propertySet: string;
  parentValue?: string;
  parentPropertyId?: number;
  existingValue?: string;
  existingPropertyId?: number;
  /** Property set the existing value was found in; differs from propertySet when it must be moved. */
  existingPropertySet?: string;
  action: "Inherit" | "Already Matches" | "Kept (differs from parent)" | "Parent Missing" | "Move to Mapping Set";
}

export interface StairGeometryEvidence {
  expressId: number;
  horizontalLevels: number[];
  levelCentres: Array<{ x: number; y: number; z: number }>;
  minZ: number;
  maxZ: number;
  vertexCount: number;
  geometryCount: number;
}

export interface StairFieldAnalysis {
  existing?: number;
  calculated?: number;
  value?: number;
  source: StairValueSource;
  confidence: StairConfidence;
  conflict?: string;
}

export interface StairFlightAnalysis {
  expressId: number;
  globalId: string;
  name: string;
  sourceEntity: "IFCSTAIRFLIGHT" | "IFCBUILDINGELEMENTPROXY";
  storeyName?: string;
  parentStairId?: number;
  parentStairName: string;
  landingCount: number;
  fields: Record<StairFieldName, StairFieldAnalysis>;
  status: StairAnalysisStatus;
  evidence: string[];
  repairableFields: StairFieldName[];
  inheritedProperties: StairInheritedProperty[];
}

export interface StairParentValidation {
  expressId: number;
  globalId: string;
  name: string;
  storeyName?: string;
  flightIds: number[];
  landingIds: number[];
  expectedRisers?: number;
  calculatedRisers?: number;
  landingTransitionRisers?: number;
  expectedTreads?: number;
  calculatedTreads?: number;
  calculatedHorizontalStages?: number;
  status: "Pass" | "Conflict" | "Incomplete" | "No parent data";
  message: string;
}

export interface StairAnalysisResult {
  filename: string;
  schema: string;
  lengthUnit: "mm" | "m";
  unitScaleToMetres: number;
  flights: StairFlightAnalysis[];
  parents: StairParentValidation[];
  /** Whole-file or per-stair conditions that stop automatic repair; reported, never fixed. */
  blockers: StairBlocker[];
  /** True when no IfcStair exists, so nothing in the file may be repaired. */
  repairBlocked: boolean;
  analysedAt: string;
}

export interface StairRepairReport {
  originalFilename: string;
  outputFilename: string;
  flightsAnalysed: number;
  flightsRepaired: number;
  fieldsWritten: number;
  propertyValuesWritten: number;
  entitiesConverted: number;
  conversions: Array<{ expressId: number; globalId: string; name: string; oldEntity: string; newEntity: string }>;
  changes: Array<{ expressId: number; name: string; field: StairFieldName; oldValue: string; newValue: number; source: StairValueSource }>;
  inheritedPropertiesWritten: number;
  propertyChanges: Array<{
    expressId: number;
    name: string;
    propertySet: string;
    property: StairInheritedPropertyName;
    oldValue: string;
    newValue: string;
    parentStairId: number;
    /** parent: copied from the IfcStair; user: typed in the app; moved: existing value moved to the mapping's set. */
    source: "parent" | "user" | "moved";
    fromPropertySet?: string;
  }>;
  blockers: StairBlocker[];
  validation: ValidationResult;
}

export interface StairRepairResult {
  ifcText: string;
  ifcBytes?: ArrayBuffer;
  outputFilename: string;
  report: StairRepairReport;
}

// ----- Element Reclassify -----

export type ReclassifyAnswers = Record<string, string>;

export interface ReclassifyEntityCount {
  entity: string;
  label: string;
  count: number;
}

export interface ReclassifyElementRow {
  expressId: number;
  globalId: string;
  name: string;
  objectType: string;
  predefinedType: string;
  classification: string;
  layer: string;
  typeName: string;
  material: string;
  storey: string;
  tag: string;
  /** "PropertySet.Property" -> value text, for the property filter. */
  properties: Record<string, string>;
}

export interface ReclassifyPreviewRow {
  existing: string;
  result: string;
  state: "changed" | "new" | "kept" | "question";
}

export interface ReclassifyPreviewElement {
  expressId: number;
  name: string;
  globalId: string;
  rows: ReclassifyPreviewRow[];
}

export interface ReclassifyQuestion {
  id: string;
  /** mismatch: not in the accepted list; optional: no value yet; unconvertible: value is not of the mapping's type. */
  kind: "mismatch" | "optional" | "unconvertible";
  property: string;
  propertySet: string;
  existingValue?: string;
  message: string;
  note?: string;
  options: string[];
  valueType: string;
  unit: string;
  required: boolean;
  elementIds: number[];
}

export interface ReclassifyPreview {
  targetKey: string;
  component: string;
  entity: string;
  subType: string;
  mainSet: string;
  dimensionSet: string;
  lengthUnit: string;
  elements: ReclassifyPreviewElement[];
  questions: ReclassifyQuestion[];
  notFixed: Array<{ expressId: number; name: string; reason: string }>;
  /** Required questions that still need an answer. */
  unanswered: string[];
}

export interface ReclassifyMove {
  from: string;
  to: string;
}

export interface ReclassifyReport {
  originalFilename: string;
  outputFilename: string;
  component: string;
  targetEntity: string;
  subType: string;
  converted: Array<{ expressId: number; globalId: string; name: string; oldEntity: string; newEntity: string; moves: ReclassifyMove[] }>;
  notFixed: Array<{ expressId: number; name: string; reason: string }>;
  validation: ValidationResult;
}

export interface ReclassifyResult {
  ifcText: string;
  ifcBytes?: ArrayBuffer;
  outputFilename: string;
  report: ReclassifyReport;
  /** Inspection of the fixed file, so the next batch starts from it. */
  inspection?: IfcInspection;
}
