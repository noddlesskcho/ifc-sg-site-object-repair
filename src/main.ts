import { CATEGORY_ORDER, CONVERSION_MAPPINGS } from "./ifc-config";
import { checkRequiredProperties, inspectIfc, matchSpaces, repairIfc } from "./ifc-engine";
import { analyseStairFlights, flightHasRepairWork, repairStairFlights, stairMissingParentValues, stairRepairPreconditionError, type StairUserValues } from "./stair-engine";
import { AMENDMENT_STATUS_NOTE, STATUS_NOTE, ENABLED_RECLASSIFY_COMPONENTS, mappingAcceptedValues, matchAccepted, reclassifyTargetOptions } from "./mapping";
import { KEEP_AS_IS, applyReclassify, entityLabel, listReclassifyElements, listReclassifyEntities, previewReclassify, suggestionReason } from "./reclassify-engine";
import type {
  IfcInspection,
  MatchResult,
  PropertyCheckResult,
  ReclassifyAnswers,
  ReclassifyElementRow,
  ReclassifyEntityCount,
  ReclassifyPreview,
  ReclassifyQuestion,
  ReclassifyReport,
  ReclassifyResult,
  RepairCategory,
  RepairResult,
  RepairSelection,
  StairAnalysisResult,
  StairFieldAnalysis,
  StairFieldName,
  StairInheritedPropertyName,
  StairRepairResult,
  StatusKind
} from "./types";
import { IfcWorkerClient } from "./worker-client";
import "./styles.css";
import { LARGE_FILE_THRESHOLD_BYTES } from "./constants";

const worker = typeof Worker !== "undefined" ? new IfcWorkerClient() : undefined;

type ReclassColumn = "name" | "objectType" | "predefinedType" | "classification" | "layer" | "typeName" | "material" | "storey" | "tag" | "globalId";

const RECLASS_COLUMNS: Array<[ReclassColumn, string]> = [
  ["name", "Name"],
  ["objectType", "ObjectType"],
  ["predefinedType", "PredefinedType"],
  ["classification", "Classification"],
  ["layer", "Layer"],
  ["typeName", "Type name"],
  ["material", "Material"],
  ["storey", "Storey"],
  ["tag", "Tag"],
  ["globalId", "GlobalId"]
];
const RECLASS_STEPS = ["Current entity", "Target", "Select elements", "Preview", "Questions", "Fix and check"];
const RECLASS_PAGE_SIZE = 100;
const RECLASS_PREVIEW_PAGE_SIZE = 25;
const RECLASS_GROUP_THRESHOLD = 200;

interface ReclassState {
  step: number;
  entities?: ReclassifyEntityCount[];
  entity?: string;
  targetKey?: string;
  rows?: ReclassifyElementRow[];
  selected: number[];
  search: string;
  filters: Partial<Record<ReclassColumn, string>>;
  groupBy: ReclassColumn | "";
  page: number;
  propertyName: string;
  propertyValue: string;
  preview?: ReclassifyPreview;
  previewPage: number;
  previewDetails: boolean;
  answers: ReclassifyAnswers;
  result?: ReclassifyResult;
  batches: ReclassifyReport[];
  download?: { content: ArrayBuffer | string; filename: string };
}

function emptyReclass(): ReclassState {
  return { step: 0, selected: [], search: "", filters: {}, groupBy: "", page: 0, propertyName: "", propertyValue: "", previewPage: 0, previewDetails: false, answers: {}, batches: [] };
}

interface AppState {
  mode: "home" | "site" | "stairs" | "reclass";
  stage: number;
  status: StatusKind;
  message: string;
  file?: File;
  loadingFileName: string;
  loadingProgress: number;
  sourceText: string;
  inspection?: IfcInspection;
  searches: Record<RepairCategory, string>;
  skipped: RepairCategory[];
  selected: Partial<Record<RepairCategory, number[]>>;
  matches: MatchResult[];
  propertyChecks: PropertyCheckResult[];
  warningsAccepted: boolean;
  openPropertyGroups: Record<string, boolean>;
  repair?: RepairResult;
  stairAnalysis?: StairAnalysisResult;
  stairRepair?: StairRepairResult;
  /** Values typed for parent stairs that have none, keyed by parent IfcStair id. */
  stairUserValues: StairUserValues;
  reclass: ReclassState;
}

let state: AppState = {
  mode: "home",
  stage: 0,
  status: "waiting",
  message: "Select an IFC4 STEP file to begin.",
  loadingFileName: "",
  loadingProgress: 0,
  sourceText: "",
  searches: { siteCoverage: "", siteBoundary: "", plantingAreas: "" },
  skipped: [],
  selected: {},
  matches: [],
  propertyChecks: [],
  warningsAccepted: false,
  openPropertyGroups: {},
  stairUserValues: {},
  reclass: emptyReclass()
};

const app = document.querySelector<HTMLDivElement>("#app")!;

function setState(patch: Partial<AppState>) {
  state = { ...state, ...patch };
  render();
}

function render() {
  // Full re-render: keep the caret in the field the user is typing in.
  const active = document.activeElement as HTMLInputElement | null;
  const focusId = active?.id;
  const selection = active && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : undefined;
  app.innerHTML = `
    <main class="shell">
      <header class="topbar">
        <div class="header-graphic">${headerGraphic()}</div>
        <div class="topbar-text">
          <p class="eyebrow">IFC+SG Utility</p>
          <h1>ArchiCAD IFC Repair Tool</h1>
          <p class="subtitle">Repair missing IFC+SG site information, native stair-flight attributes and element classes from Archicad models.</p>
        </div>
        <div class="status ${state.status}">${iconForStatus(state.status)}<span>${statusLabel(state.status)}</span></div>
      </header>
      ${state.mode === "home" ? renderModeChooser() : renderModeTabs()}
      ${state.mode === "site" ? renderStepper() : ""}
      ${state.mode === "home" || (state.mode === "site" && state.stage === 4) ? "" : renderNotice()}
      ${state.mode === "home" ? "" : state.mode === "site" ? renderStage() : state.mode === "stairs" ? renderStairWorkflow() : renderReclassWorkflow()}
    </main>`;
  bindEvents();
  if (focusId) {
    const element = document.getElementById(focusId) as HTMLInputElement | null;
    if (element) {
      element.focus();
      try {
        if (selection && selection[0] !== null) element.setSelectionRange(selection[0], selection[1] ?? selection[0]);
      } catch {
        // Selects and number inputs have no caret.
      }
    }
  }
}

function renderModeTabs() {
  const label = state.mode === "site" ? "Fix Missing IFC Information" : state.mode === "stairs" ? "Fix Missing IfcStairFlight" : "Element Reclassify";
  return `<nav class="mode-tabs selected-mode" aria-label="Repair function">
    <strong>${label}</strong>
    <button class="ghost" data-mode="home">Change repair type</button>
  </nav>`;
}

function renderModeChooser() {
  return `<section class="mode-chooser" aria-label="Choose a repair function">
    <button class="mode-choice" data-mode="site"><strong>Fix Missing IFC Information</strong><span>Repair IFC+SG site coverage, site boundary and planting-area information.</span></button>
    <button class="mode-choice" data-mode="stairs"><strong>Fix Missing IfcStairFlight</strong><span>Analyse and repair missing native ArchicAD stair-flight attributes.</span></button>
    <button class="mode-choice" data-mode="reclass"><strong>Element Reclassify</strong><span>Change an element to the correct IFC entity and property sets, based on the CX Pilot Mapping.</span></button>
  </section>`;
}

function renderNotice() {
  const showProgress = (state.status === "reading" || state.status === "processing") && state.loadingProgress > 0;
  return `<section class="notice ${showProgress ? "with-progress" : ""} ${state.status === "error" || state.status === "validation-failed" ? "danger" : state.status === "warning" ? "warn" : ""}">
    ${iconForStatus(state.status)}
    <div class="notice-body">
      <span>${state.message}</span>
      ${showProgress ? progressBar(state.loadingProgress) : ""}
    </div>
  </section>`;
}

function renderStepper() {
  const labels = ["Upload", "Match", "IFC+SG Check", "Review", "Download"];
  const items = labels
    .map((label, index) => {
      const stepState = index < state.stage ? "completed" : index === state.stage ? "current" : "upcoming";
      const disabled = canVisit(index) ? "" : "disabled";
      return `<li class="stepper-item ${stepState}">
        <button class="stepper-control" data-stage="${index}" ${disabled} aria-current="${index === state.stage ? "step" : "false"}" aria-label="Step ${index + 1} of ${labels.length}: ${label}">
          <span class="stepper-dot">${stepState === "completed" ? CheckIcon() : index + 1}</span>
          <span class="stepper-label">${label}</span>
        </button>
      </li>`;
    })
    .join("");
  return `
    <nav class="stepper" aria-label="Workflow progress">
      <ol class="stepper-list">${items}</ol>
      <p class="stepper-compact">Step ${state.stage + 1} of ${labels.length} — ${labels[state.stage]}</p>
    </nav>`;
}

function headerGraphic() {
  return `<svg viewBox="0 0 460 200" preserveAspectRatio="xMaxYMid slice" focusable="false" aria-hidden="true">
    <path d="M50 168 L50 66 L128 26 L206 66 L206 168" />
    <path d="M50 66 L128 104 L206 66" />
    <path d="M128 26 L128 104 L128 168" />
    <path class="accent" d="M206 66 L284 26 L362 66 L362 168 L284 208 L206 168" />
    <path class="accent" d="M284 26 L284 104 L362 66" />
    <path d="M362 66 L410 90" />
    <circle cx="50" cy="66" r="3.5" />
    <circle cx="128" cy="26" r="3.5" />
    <circle cx="206" cy="66" r="3.5" />
    <circle cx="128" cy="104" r="3.5" />
    <circle cx="284" cy="26" r="3.5" />
    <circle cx="362" cy="66" r="3.5" />
    <circle cx="284" cy="104" r="3.5" />
    <circle cx="410" cy="90" r="3.5" />
  </svg>`;
}

function renderStage() {
  if (state.stage === 0) return renderSelect();
  if (state.stage === 1) return renderMatch();
  if (state.stage === 2) return renderProperties();
  if (state.stage === 3) return renderReview();
  return renderDownload();
}

function renderSelect() {
  const warning = state.file && state.file.size > LARGE_FILE_THRESHOLD_BYTES ? `<p class="warning"><strong>Large-file mode:</strong> analysis uses IFC relationships and property data without loading a WebIFC geometry model. Processing may take longer, but memory-intensive duplicate file copies are disabled.</p>` : "";
  const loaded = Boolean(state.inspection);
  const loading = state.status === "reading" || (state.status === "processing" && state.loadingProgress > 0);
  return `
    <section class="panel">
      <div class="upload ${loaded ? "compact" : ""} ${loading ? "loading" : ""}">
        ${FileUpIcon()}
        <div>
          <strong>${loading ? "Loading IFC file" : loaded ? "IFC file loaded" : "Choose IFC file"}</strong>
          <p>${
            loading
              ? `${escapeHtml(state.loadingFileName)} is being read and inspected.`
              : loaded
                ? `${escapeHtml(state.inspection!.filename)} is ready for matching.`
                : "Your IFC file is processed locally in your browser. It is not uploaded or stored online."
          }</p>
          ${loading ? progressBar(state.loadingProgress) : ""}
        </div>
        <label class="file-button" for="file">${loaded ? "Change file" : "Choose IFC file"}</label>
        <input id="file" class="hidden-file" type="file" accept=".ifc" />
        ${warning}
      </div>
      ${state.inspection ? inspectionSummary(state.inspection) : ""}
    </section>`;
}

function renderStairWorkflow() {
  if (!state.inspection) return renderSelect();
  const analysis = state.stairAnalysis;
  const repaired = state.stairRepair;
  return `<section class="panel stair-workflow">
    <div class="section-head">
      <div><h2>IfcStairFlight Analysis</h2><p>Calculates only missing native attributes using straight-flight geometry and parent stair evidence.</p></div>
      <button class="ghost" data-action="change-file">${FileUpIcon()} Change file</button>
      <input id="file" class="hidden-file" type="file" accept=".ifc" />
    </div>
    <div class="stair-file-strip">
      <strong>${escapeHtml(state.inspection.filename)}</strong>
      <span>${formatBytes(state.inspection.fileSize)} | ${escapeHtml(state.inspection.schema)} | ${state.inspection.entityCount.toLocaleString()} entities</span>
    </div>
    ${!analysis ? renderStairEmpty() : renderStairAnalysis(analysis)}
    ${repaired ? renderStairRepairResult(repaired) : ""}
  </section>`;
}

function renderStairEmpty() {
  if (state.status === "processing") {
    return `<div class="stair-empty">
      <h3>Analysing stair flights...</h3>
      <p>Checking flight properties, parent stair relationships, units and straight-flight geometry.</p>
    </div>`;
  }
  return `<div class="stair-empty"><h3>No stair analysis is available</h3><p>Choose another IFC4 file to start the analysis automatically.</p></div>`;
}

function renderStairAnalysis(analysis: StairAnalysisResult) {
  const repairable = analysis.flights.filter(flightHasRepairWork);
  const conflicts = analysis.flights.filter((flight) => flight.status === "Conflict");
  const incomplete = analysis.flights.filter((flight) => ["Partial", "Manual Review", "Cannot Calculate"].includes(flight.status));
  const blocked = analysis.flights.filter((flight) => flight.status === "Blocked");
  const hasDiagnostics = conflicts.length > 0 || incomplete.length > 0 || analysis.blockers.length > 0 || analysis.parents.some((parent) => parent.status === "Conflict" || parent.status === "Incomplete");
  const typedValues = Object.values(state.stairUserValues).some((values) => Object.values(values ?? {}).some((value) => value?.trim()));
  const canRepair = !analysis.repairBlocked && (repairable.length > 0 || typedValues);
  const repairLabel = analysis.repairBlocked ? "Repair Blocked - No IfcStair" : !canRepair ? "Nothing to Repair" : "Repair Missing IfcStairFlight Information";
  return `<div class="stair-results">
    <div class="stair-scope-note">
      ${ShieldIcon()}
      <p><strong>Only information missing from both the stair flight and Pset_StairFlightCommon will be repaired.</strong> Risers and treads are calculated for each flight. RiserHeight, TreadLength, Status, ConstructionMethod, MaterialGrade and AmendmentStatus follow the parent IfcStair. Existing values are never overwritten. Property sets follow the CX Pilot Mapping: Status, ConstructionMethod and AmendmentStatus in SGPset_StairFlight, MaterialGrade in SGPset_Material; a value found in another set is moved there. Orange values are proposed repairs; blue values already exist in the model.</p>
    </div>
    ${renderStairBlockers(analysis)}
    ${analysis.repairBlocked ? "" : renderStairParentInputs(analysis)}
    <div class="summary-grid stair-summary">
      ${metric("Ready to repair", String(repairable.length))}
      ${metric("Conflict", String(conflicts.length))}
      ${metric("Incomplete", String(incomplete.length))}
      ${metric("Blocked", String(blocked.length))}
    </div>
    <div class="actions stair-primary-actions">
      ${hasDiagnostics ? `<button class="secondary" data-action="download-stair-log">${DownloadIcon()} Export Diagnostic Log</button>` : ""}
      <button data-action="repair-stairs" ${canRepair ? "" : "disabled"}>${WrenchIcon()} ${repairLabel}</button>
    </div>
    ${analysis.flights.length === 0 ? `<p class="warning">No IfcStairFlight entities were found in this file.</p>` : `
      <details class="stair-disclosure"><summary><span class="chevron">${ChevronIcon()}</span>Native fields and proposed repairs (${analysis.flights.length})</summary><div class="table-wrap stair-table-wrap"><table class="stair-table">
        <thead><tr><th>Stair</th><th>Stair flight</th><th>Risers</th><th>Riser height</th><th>Treads</th><th>Tread length</th><th>Source</th><th>Status</th></tr></thead>
        <tbody>${analysis.flights.map((flight) => `<tr>
          <td>${escapeHtml(flight.parentStairName)}</td>
          <td><details class="flight-details"><summary><strong>${escapeHtml(flight.name)}</strong><small>#${flight.expressId}</small></summary>${renderFlightDetails(flight, analysis.lengthUnit)}</details></td>
          <td>${renderStairValue(flight.fields.numberOfRisers, "")}</td>
          <td>${renderStairValue(flight.fields.riserHeight, analysis.lengthUnit)}</td>
          <td>${renderStairValue(flight.fields.numberOfTreads, "")}</td>
          <td>${renderStairValue(flight.fields.treadLength, analysis.lengthUnit)}</td>
          <td>${escapeHtml([...new Set(Object.values(flight.fields).map((field) => sourceLabel(field.source)))].join(" + "))}</td>
          <td><span class="badge ${stairStatusClass(flight.status)}">${stairStatusLabel(flight.status)}</span></td>
        </tr>`).join("")}</tbody>
      </table></div></details>`}
    ${analysis.parents.length ? `<details class="stair-disclosure parent-validations"><summary><span class="chevron">${ChevronIcon()}</span>Parent stair validation (${analysis.parents.length})</summary><div class="parent-validation-scroll">${analysis.parents.map((parent) => `<div class="parent-check ${parent.status.toLowerCase().replace(/\s+/g, "-")}"><strong>#${parent.expressId} ${escapeHtml(parent.name)}</strong><span class="badge ${parent.status === "Pass" ? "badge-success" : parent.status === "Conflict" ? "badge-danger" : "badge-neutral"}">${parent.status}</span><p>${escapeHtml(parent.message)} ${parent.landingIds.length} landing${parent.landingIds.length === 1 ? "" : "s"} found.</p></div>`).join("")}</div></details>` : ""}
  </div>`;
}

function renderFlightDetails(flight: StairAnalysisResult["flights"][number], unit: string) {
  const fields = Object.entries(flight.fields) as Array<[StairFieldName, StairFieldAnalysis]>;
  return `<div class="flight-detail-body">
    <dl>${fields.map(([name, field]) => `<div><dt>${stairFieldLabel(name)}</dt><dd>Existing: ${field.existing ?? "Missing"} | Result: ${field.value === undefined ? "Unresolved" : `${formatStairNumber(field.value)}${name === "riserHeight" || name === "treadLength" ? ` ${unit}` : ""}`} | ${sourceLabel(field.source)} | ${field.confidence}</dd></div>`).join("")}</dl>
    ${flight.inheritedProperties.length ? `<strong>Parent stair properties</strong><ul>${flight.inheritedProperties.map((property) => `<li>${property.name} (${escapeHtml(property.propertySet)}): ${escapeHtml(inheritedPropertySummary(property))}</li>`).join("")}</ul>` : ""}
    ${flight.evidence.length ? `<strong>Evidence</strong><ul>${flight.evidence.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : ""}
  </div>`;
}

function renderStairBlockers(analysis: StairAnalysisResult) {
  if (!analysis.blockers.length) return "";
  return analysis.blockers.map((blocker) => `<div class="stair-blocker">
    <strong>${blocker.code === "NO_IFCSTAIR" ? "No IfcStair found - repair blocked" : blocker.code === "STAIRFLIGHT_AS_PARENT" ? "IfcStairFlight used as parent stair - reported only" : "Stair flights without a parent IfcStair - reported only"}</strong>
    <p>${escapeHtml(blocker.message)}</p>
    ${blocker.elements.length ? `<details><summary>${blocker.elements.length} element${blocker.elements.length === 1 ? "" : "s"}</summary><ul>${blocker.elements.map((element) => `<li>#${element.expressId} ${escapeHtml(element.name)}${element.storeyName ? ` | ${escapeHtml(element.storeyName)}` : ""} | ${escapeHtml(element.globalId)}</li>`).join("")}</ul></details>` : ""}
  </div>`).join("");
}

const STAIR_INPUT_PROPERTIES: StairInheritedPropertyName[] = ["ConstructionMethod", "MaterialGrade", "Status", "AmendmentStatus"];

function renderStairParentInputs(analysis: StairAnalysisResult) {
  const parents = stairMissingParentValues(analysis);
  if (!parents.length) return "";
  const lists = STAIR_INPUT_PROPERTIES.map((name) => `<datalist id="stair-values-${name}">${mappingAcceptedValues("IfcStairFlight", name, "Staircase").map((value) => `<option value="${escapeHtml(value)}"></option>`).join("")}</datalist>`).join("");
  return `<details class="stair-disclosure stair-parent-inputs" open><summary><span class="chevron">${ChevronIcon()}</span>Parent stairs without a value (${parents.length}) - optional</summary>
    <p class="muted">These parent IfcStair objects have no value to copy. Choose or type a value to write it to their flights, or leave it blank: blank writes nothing and does not stop the repair. A flight that already has its own value keeps it.</p>
    ${lists}
    ${parents.map((parent) => `<div class="stair-parent-input">
      <strong>${escapeHtml(parent.parentName || `#${parent.parentId}`)}</strong><small>#${parent.parentId} | ${parent.flightCount} flight${parent.flightCount === 1 ? "" : "s"}</small>
      <div class="stair-parent-fields">${STAIR_INPUT_PROPERTIES.filter((name) => parent.properties.includes(name)).map((name) => stairParentField(parent.parentId, name)).join("")}</div>
    </div>`).join("")}
  </details>`;
}

function stairParentField(parentId: number, name: StairInheritedPropertyName) {
  const value = state.stairUserValues[parentId]?.[name] ?? "";
  const accepted = mappingAcceptedValues("IfcStairFlight", name, "Staircase");
  const outside = value.trim() && accepted.length && !matchAccepted(value, accepted);
  const note = name === "Status" ? STATUS_NOTE : name === "AmendmentStatus" ? AMENDMENT_STATUS_NOTE : "";
  return `<label class="stair-parent-field">
    <span>${name}</span>
    <input id="stair-${parentId}-${name}" list="stair-values-${name}" data-stair-parent="${parentId}" data-stair-property="${name}" value="${escapeHtml(value)}" placeholder="Leave blank to skip" autocomplete="off" />
    <small class="value-negative" data-stair-warning ${outside ? "" : "hidden"}>Not in the accepted list; it may fail the CX check.</small>
    ${note ? `<small class="muted">${escapeHtml(note)}</small>` : ""}
  </label>`;
}

function inheritedPropertySummary(property: StairAnalysisResult["flights"][number]["inheritedProperties"][number]) {
  if (property.action === "Move to Mapping Set") return `move "${property.existingValue}" from ${property.existingPropertySet} to ${property.propertySet}`;
  if (property.action === "Inherit") return `copy "${property.parentValue}" from parent${property.existingValue === undefined && property.existingPropertyId !== undefined ? " (replaces empty placeholder)" : ""}`;
  if (property.action === "Already Matches") return `already "${property.existingValue}"`;
  if (property.action === "Kept (differs from parent)") return `kept "${property.existingValue}"; parent has "${property.parentValue}"`;
  if (property.existingValue !== undefined) return `kept "${property.existingValue}"; not set on parent stair`;
  return "not set on parent stair; you can enter a value above";
}

function renderStairValue(field: StairFieldAnalysis, unit: string) {
  if (field.value === undefined) return `<span class="value-missing">Unresolved</span>`;
  const changed = field.existing === undefined;
  return `<span class="${changed ? "value-calculated" : "value-existing"}">${formatStairNumber(field.value)}${unit ? ` ${unit}` : ""}</span><small class="cell-source">${changed ? "Proposed from " : ""}${sourceLabel(field.source)}</small>`;
}

function renderStairRepairResult(result: StairRepairResult) {
  const passed = result.report.validation.passed;
  return `<div class="stair-download ${passed ? "passed" : "failed"}">
    <strong>${passed ? "Repair completed and validated" : "Post-repair validation failed"}</strong>
    <p>${result.report.fieldsWritten} resolved field${result.report.fieldsWritten === 1 ? "" : "s"} written to native attributes and ${result.report.propertyValuesWritten} missing Pset value${result.report.propertyValuesWritten === 1 ? "" : "s"} across ${result.report.flightsRepaired} flight${result.report.flightsRepaired === 1 ? "" : "s"}. ${stairPropertyChangeSummary(result)} ${result.report.entitiesConverted} proxy element${result.report.entitiesConverted === 1 ? "" : "s"} converted.</p>
    ${passed ? "" : errorList(result.report.validation.blockingErrors)}
    <div class="actions"><button class="secondary" data-action="download-stair-json">${FileJsonIcon()} Download JSON report</button><button data-action="download-stair-ifc" ${passed ? "" : "disabled"}>${DownloadIcon()} Download repaired IFC</button></div>
  </div>`;
}

function stairPropertyChangeSummary(result: StairRepairResult) {
  const count = (source: string) => result.report.propertyChanges.filter((change) => change.source === source).length;
  const parts = [
    `${count("parent")} parent stair propert${count("parent") === 1 ? "y" : "ies"} copied`,
    count("user") ? `${count("user")} value${count("user") === 1 ? "" : "s"} you entered written` : "",
    count("moved") ? `${count("moved")} value${count("moved") === 1 ? "" : "s"} moved to the mapping's property set` : ""
  ].filter(Boolean);
  return `${parts.join(", ")}.`;
}

function sourceLabel(source: StairFieldAnalysis["source"]) {
  return ({
    EXISTING: "Existing",
    FLIGHT_PSET: "Flight property",
    GEOMETRY: "Geometry",
    TESSELLATED_GEOMETRY: "Tessellated stair faces",
    PARENT_CONFIRMED: "Geometry + Parent",
    PARENT_FALLBACK: "Parent fallback",
    DERIVED: "Geometry derived",
    UNRESOLVED: "Unresolved"
  })[source];
}

function stairStatusClass(status: StairAnalysisResult["flights"][number]["status"]) {
  if (status === "Already Complete") return "badge-success";
  if (status === "Ready to Repair" || status === "Partial") return "badge-repair";
  return "badge-danger";
}

function stairStatusLabel(status: StairAnalysisResult["flights"][number]["status"]) {
  if (status === "Ready to Repair") return "Native Fields Missing";
  if (status === "Partial") return "Some Native Fields Missing";
  return status;
}

function stairFieldLabel(field: StairFieldName) {
  return ({ numberOfRisers: "NumberOfRisers", numberOfTreads: "NumberOfTreads", riserHeight: "RiserHeight", treadLength: "TreadLength" })[field];
}

function formatStairNumber(value: number) {
  return String(Math.round(value * 1000) / 1000);
}

function renderMatch() {
  return `
    <section class="panel">
      <div class="section-head">
        <h2>Match Source IfcSpace Objects</h2>
        <p>Enter the Archicad Zone Name used for each area. The app will match this against the IFC LongName.</p>
      </div>
      <div class="match-grid">
        ${CATEGORY_ORDER.map((category) => renderMatchCard(category)).join("")}
      </div>
      <div class="actions">
        <button class="ghost" data-action="back">${BackIcon()} Back to review</button>
        <button data-action="to-properties" ${selectedRepairs().length === 0 || hasUnresolvedDuplicateAssignment() ? "disabled" : ""}>Check IFC+SG Information</button>
      </div>
    </section>`;
}

function renderMatchCard(category: RepairCategory) {
  const mapping = CONVERSION_MAPPINGS[category];
  const match = state.matches.find((item) => item.category === category);
  const skipped = state.skipped.includes(category);
  const spaces = match?.matches ?? [];
  const selectedIds = state.selected[category] ?? [];
  const selectedSpaces = selectedIds
    .map((id) => state.inspection?.spaces.find((space) => space.expressId === id))
    .filter((space): space is NonNullable<typeof space> => Boolean(space));
  const badge = matchBadge(match, skipped, selectedSpaces.length, state.searches[category]);
  return `
    <article class="match-card">
      <div class="match-title">
        <h3>${mapping.label}</h3>
        <span class="badge ${badge.cls}">${badge.label}</span>
      </div>
      <input data-search="${category}" value="${escapeHtml(state.searches[category])}" placeholder="Archicad Zone Name" ${skipped ? "disabled" : ""} />
      <div class="mini-actions">
        <button class="icon-text ghost" data-action="search" data-category="${category}">${SearchIcon()} Search Again</button>
        <button class="ghost" data-action="${skipped ? "unskip" : "skip"}" data-category="${category}">${skipped ? "Restore" : "Skip"}</button>
      </div>
      <p class="muted">Match count: <strong>${spaces.length}</strong>. Selected: <strong class="${selectedSpaces.length > 0 ? "count-active" : ""}">${selectedSpaces.length}</strong>. Same IfcSpace cannot be assigned twice.</p>
      ${renderSelectedSpaces(category, selectedSpaces)}
      ${renderMatchSelection(category, spaces, match, selectedIds)}
      ${availableLongNames(category)}
    </article>`;
}

function matchBadge(match: MatchResult | undefined, skipped: boolean, selectedCount: number, searchValue: string) {
  if (skipped) return { label: "Skipped", cls: "badge-neutral" };
  if (!searchValue.trim() && selectedCount > 0) {
    return { label: `${selectedCount} Selected`, cls: "badge-success" };
  }
  const status = match?.status ?? "Waiting";
  return { label: status, cls: matchBadgeClass(match?.status) };
}

function matchBadgeClass(status?: MatchResult["status"]) {
  if (status === "Found") return "badge-success";
  if (status === "Multiple matches") return "badge-warning";
  if (status === "Not found" || status === "Duplicate assignment") return "badge-danger";
  if (status === "Skipped") return "badge-neutral";
  return "";
}

function renderSelectedSpaces(category: RepairCategory, spaces: IfcInspection["spaces"]) {
  if (spaces.length === 0) return "";
  return `<div class="selected-list">
    <strong class="subsection-label">Selected objects</strong>
    ${spaces.map((space) => renderSelectedPill(category, space)).join("")}
  </div>`;
}

function renderSelectedPill(category: RepairCategory, space: IfcInspection["spaces"][number]) {
  return `<div class="selected-pill">
    <span><span class="pill-check" aria-hidden="true">${CheckIcon()}</span><strong>#${space.expressId}</strong> ${escapeHtml(space.longName || "No LongName")}</span>
    <small>GlobalId ${escapeHtml(space.globalId)} | Storey ${escapeHtml(space.storeyName || "Unknown")} | Area ${escapeHtml(space.area || "Not found")}</small>
    <button class="ghost small-button" data-remove-selected="${category}" data-id="${space.expressId}" aria-label="Remove #${space.expressId}">Remove</button>
  </div>`;
}

function renderMatchSelection(category: RepairCategory, spaces: MatchResult["matches"], match: MatchResult | undefined, selectedIds: number[]) {
  if (!match || match.status === "Not found" || match.status === "Skipped" || match.status === "Found") return "";
  const remaining = spaces.filter((space) => !selectedIds.includes(space.expressId));
  if (remaining.length === 0) {
    return `<p class="muted">All objects matching this LongName are already selected above.</p>`;
  }
  return `<p class="warning">Multiple objects use this LongName. Select any additional objects to include.</p>${remaining
    .map((space) => renderSpaceChoice(category, space))
    .join("")}`;
}

function renderSpaceChoice(category: RepairCategory, space: { expressId: number; globalId: string; name: string; longName: string; storeyName?: string; area?: string }) {
  return `
    <label class="space-row">
      <input type="checkbox" name="${category}" data-select="${category}" value="${space.expressId}" />
      <span><strong>#${space.expressId}</strong> ${escapeHtml(space.longName || "No LongName")}</span>
      <small>GlobalId ${escapeHtml(space.globalId)} | Name ${escapeHtml(space.name || "Empty")} | Storey ${escapeHtml(space.storeyName || "Unknown")} | Area ${escapeHtml(space.area || "Not found")}</small>
    </label>`;
}

function renderProperties() {
  const warnings = state.propertyChecks.filter((check) => check.status !== "Passed" && check.status !== "Advisory");
  return `
    <section class="panel">
      <div class="section-head">
        <h2>IFC+SG Property Required Information</h2>
        <p>This check warns only. It does not create, populate, or change property values.</p>
      </div>
      <div class="property-columns">${CATEGORY_ORDER.map((category) => propertyCategoryCard(category)).join("")}</div>
      ${
        warnings.length
          ? `<div class="confirm">
              <p>Some IFC+SG required property information is missing, empty or incorrectly typed. This repair tool will not create or populate these values. Confirm that you want to continue.</p>
              <label><input type="checkbox" id="acceptWarnings" ${state.warningsAccepted ? "checked" : ""} /> I confirm that the missing, empty or incorrectly typed information is intended.</label>
            </div>`
          : `<p class="success">All applicable IFC+SG property checks passed.</p>`
      }
      <div class="actions">
        <button class="ghost" data-action="back">${BackIcon()} Back to review</button>
        <button data-action="to-review" ${warnings.length && !state.warningsAccepted ? "disabled" : ""}>Continue Repair</button>
      </div>
    </section>`;
}

function renderReview() {
  return `
    <section class="panel">
      <div class="section-head">
        <h2>Review Repair</h2>
        <p>No IFC changes are made until you click Repair IFC.</p>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Category</th><th>Matched LongName</th><th>GlobalId</th><th>Current entity</th><th>Repaired entity</th><th>PredefinedType</th><th>ObjectType / IFC SubType</th><th>Warnings</th></tr></thead>
          <tbody>${selectedRepairs()
            .map((selection) => {
              const space = state.inspection!.spaces.find((item) => item.expressId === selection.expressId)!;
              const mapping = CONVERSION_MAPPINGS[selection.category];
              const warningCount = state.propertyChecks.filter(
                (check) => check.category === selection.category && check.expressId === selection.expressId && check.status !== "Passed" && check.status !== "Advisory"
              ).length;
              return `<tr><td>${mapping.label}</td><td>${escapeHtml(space.longName)}</td><td class="mono">${escapeHtml(space.globalId)}</td><td>IfcSpace</td><td>${mapping.entityLabel}</td><td>${changeArrow(space.predefinedType || "Empty", mapping.predefinedType)}</td><td>${changeArrow(space.objectType || "Empty", mapping.objectType)}</td><td>${warningCount}</td></tr>`;
            })
            .join("")}</tbody>
        </table>
      </div>
      <div class="actions">
        <button class="ghost" data-action="back">${BackIcon()} Back to review</button>
        <button data-action="repair">${WrenchIcon()} Repair IFC</button>
      </div>
    </section>`;
}

function renderDownload() {
  const report = state.repair?.report;
  const passed = Boolean(report?.validation.passed);
  return `
    <section class="panel">
      <h2 class="visually-hidden">Download</h2>
      ${report ? completionPanel(report, passed) : ""}
      ${report && !passed ? errorList(report.validation.blockingErrors) : ""}
      ${report ? summaryBar(report) : ""}
      ${report ? reportSummary(report) : ""}
      <div class="actions actions-download">
        <button class="ghost" data-action="back">${BackIcon()} Back to review</button>
        <div class="actions-download-right">
          <button class="secondary" data-action="download-json">${FileJsonIcon()} Download JSON report</button>
          <button data-action="download-ifc" ${passed ? "" : "disabled"}>${DownloadIcon()} Download repaired IFC</button>
        </div>
      </div>
    </section>`;
}

function completionPanel(report: RepairResult["report"], passed: boolean) {
  return `<div class="completion-panel ${passed ? "success" : "failed"}">
    <span class="completion-icon">${passed ? CheckIcon() : AlertIcon()}</span>
    <div>
      <strong>${passed ? "Repair completed" : "Validation failed"}</strong>
      <p>${passed ? `${report.objectsRepaired} objects repaired and validation passed.` : "Review the blocking errors below before downloading."}</p>
    </div>
  </div>`;
}

function errorList(errors: string[]) {
  if (errors.length === 0) return "";
  return `<div class="error-list">${errors.map((error) => `<p>${escapeHtml(error)}</p>`).join("")}</div>`;
}

function summaryBar(report: RepairResult["report"]) {
  return `<div class="summary-bar">
    <div class="summary-bar-item">
      <span>Original file</span>
      <strong title="${escapeHtml(report.originalFilename)}">${escapeHtml(report.originalFilename)}</strong>
    </div>
    <div class="summary-bar-item">
      <span>Objects repaired</span>
      <strong>${report.objectsRepaired}</strong>
    </div>
    <div class="summary-bar-item">
      <span>Validation</span>
      <strong class="${report.validation.passed ? "value-positive" : "value-negative"}">${report.validation.passed ? CheckIcon() : AlertIcon()}${report.validation.passed ? "Passed" : "Failed"}</strong>
    </div>
  </div>
  <p class="muted output-filename">File will download as <span>${escapeHtml(report.outputFilename)}</span></p>`;
}

function changeArrow(oldValue: string, newValue: string) {
  return `<span class="change"><span class="change-from">${escapeHtml(oldValue)}</span><span class="change-sep" aria-hidden="true">&#8594;</span><span class="change-to">${escapeHtml(newValue)}</span></span>`;
}

// ---------------------------------------------------------------------------------------------
// Element Reclassify
// ---------------------------------------------------------------------------------------------

function setReclass(patch: Partial<ReclassState>, appPatch: Partial<AppState> = {}) {
  setState({ ...appPatch, reclass: { ...state.reclass, ...patch } });
}

function renderReclassWorkflow() {
  if (!state.inspection) return renderSelect();
  const r = state.reclass;
  return `<section class="panel reclass-workflow">
    <div class="section-head">
      <div><h2>Element Reclassify</h2><p>Change an element to the correct IFC entity and sub type, and move its information into the property sets the CX Pilot Mapping names. Nothing is removed: information the new entity cannot hold is kept as properties.</p></div>
      <button class="ghost" data-action="change-file">${FileUpIcon()} Change file</button>
      <input id="file" class="hidden-file" type="file" accept=".ifc" />
    </div>
    <div class="stair-file-strip">
      <strong>${escapeHtml(state.inspection.filename)}</strong>
      <span>${formatBytes(state.inspection.fileSize)} | ${escapeHtml(state.inspection.schema)} | ${state.inspection.entityCount.toLocaleString()} entities${r.batches.length ? ` | ${r.batches.length} batch${r.batches.length === 1 ? "" : "es"} fixed` : ""}</span>
    </div>
    ${r.download && r.step !== 5 ? `<div class="reclass-select-bar reclass-download-bar"><span>${r.batches.length} batch${r.batches.length === 1 ? "" : "es"} fixed so far. Download once when you are done.</span>
      <button class="secondary" data-action="reclass-download-json">${FileJsonIcon()} Download report</button>
      <button data-action="reclass-download-ifc">${DownloadIcon()} Download fixed IFC</button></div>` : ""}
    ${renderReclassStepper()}
    ${[renderReclassEntityStep, renderReclassTargetStep, renderReclassSelectStep, renderReclassPreviewStep, renderReclassQuestionStep, renderReclassResultStep][r.step]()}
  </section>`;
}

function renderReclassStepper() {
  const current = state.reclass.step;
  return `<nav class="stepper reclass-stepper" aria-label="Element Reclassify progress">
    <ol class="stepper-list">${RECLASS_STEPS.map((label, index) => {
      const stepState = index < current ? "completed" : index === current ? "current" : "upcoming";
      const allowed = index < current && current !== 5;
      return `<li class="stepper-item ${stepState}"><button class="stepper-control" data-reclass-step="${index}" ${allowed ? "" : "disabled"} aria-current="${index === current ? "step" : "false"}" aria-label="Step ${index + 1} of ${RECLASS_STEPS.length}: ${label}">
        <span class="stepper-dot">${stepState === "completed" ? CheckIcon() : index + 1}</span><span class="stepper-label">${label}</span></button></li>`;
    }).join("")}</ol>
    <p class="stepper-compact">Step ${current + 1} of ${RECLASS_STEPS.length} — ${RECLASS_STEPS[current]}</p>
  </nav>`;
}

function renderReclassEntityStep() {
  const entities = state.reclass.entities;
  if (!entities) return `<div class="stair-empty"><h3>Reading the elements in this file...</h3></div>`;
  if (!entities.length) return `<div class="stair-empty"><h3>No elements this release can convert were found</h3><p>Element Reclassify works on building elements such as IfcBuildingElementProxy and IfcSlab.</p></div>`;
  return `<div class="reclass-step">
    <h3>1. Which entity are the elements now?</h3>
    <p class="muted">Only entities found in this file are listed.</p>
    <div class="reclass-choice-grid">${entities.map((item) => `<button class="mode-choice reclass-choice ${state.reclass.entity === item.entity ? "chosen" : ""}" data-reclass-entity="${item.entity}"><strong>${escapeHtml(item.label)}</strong><span>${item.count.toLocaleString()} element${item.count === 1 ? "" : "s"}</span></button>`).join("")}</div>
  </div>`;
}

function renderReclassTargetStep() {
  const options = reclassifyTargetOptions();
  return `<div class="reclass-step">
    <h3>2. What should they become?</h3>
    <p class="muted">Targets come from the CX Pilot Mapping. This release has ${ENABLED_RECLASSIFY_COMPONENTS.map(escapeHtml).join(", ")} switched on; more components are added after they are tested.</p>
    <div class="reclass-choice-grid">${options.map((option) => `<button class="mode-choice reclass-choice ${state.reclass.targetKey === option.key ? "chosen" : ""}" data-reclass-target="${escapeHtml(option.key)}">
      <strong>${escapeHtml(option.component)}</strong>
      <span>${escapeHtml(option.entity)} | PredefinedType ${escapeHtml(option.subType.predefinedType)}${option.subType.objectType ? ` | ObjectType ${escapeHtml(option.subType.objectType)}` : ""}</span>
      <small>${option.properties.map((property) => `${escapeHtml(property.propertySet)}.${escapeHtml(property.name)}`).join(", ")}</small>
    </button>`).join("")}</div>
    <p class="reclass-request">Need another element? <a class="text-link" href="${reclassRequestMailto()}">Request an element by email</a> and tell us what it is now and what it should become.</p>
    <div class="actions"><button class="secondary" data-reclass-step="0">${BackIcon()} Back</button></div>
  </div>`;
}

const RECLASS_REQUEST_EMAIL = "pnyxsg@gmail.com";

function reclassRequestMailto() {
  const subject = "Element Reclassify: request a new element";
  const body = [
    "Hello,",
    "",
    "Please add this element to Element Reclassify.",
    "",
    `Current IFC entity: ${state.reclass.entity ?? ""}`,
    "Should become (component in the CX Pilot Mapping): ",
    "Notes: ",
    ""
  ].join("\n");
  return `mailto:${RECLASS_REQUEST_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

function reclassTarget() {
  return reclassifyTargetOptions().find((option) => option.key === state.reclass.targetKey);
}

function reclassVisibleColumns(rows: ReclassifyElementRow[]) {
  return RECLASS_COLUMNS.filter(([column]) => column === "name" || column === "globalId" || rows.some((row) => row[column]));
}

function reclassFilteredRows(): ReclassifyElementRow[] {
  const r = state.reclass;
  const search = normalizeForFilter(r.search);
  const filters = Object.entries(r.filters).filter(([, value]) => value) as Array<[ReclassColumn, string]>;
  const propertyValue = normalizeForFilter(r.propertyValue);
  return (r.rows ?? []).filter((row) => {
    if (search && !RECLASS_COLUMNS.some(([column]) => normalizeForFilter(row[column]).includes(search)) && !Object.values(row.properties).some((value) => normalizeForFilter(value).includes(search))) return false;
    for (const [column, value] of filters) if (!normalizeForFilter(row[column]).includes(normalizeForFilter(value))) return false;
    if (r.propertyName) {
      const value = row.properties[r.propertyName];
      if (value === undefined || (propertyValue && !normalizeForFilter(value).includes(propertyValue))) return false;
    }
    return true;
  });
}

function renderReclassSelectStep() {
  const r = state.reclass;
  const rows = r.rows;
  if (!rows) return `<div class="stair-empty"><h3>Listing ${escapeHtml(entityLabel(r.entity ?? ""))} elements...</h3></div>`;
  const target = reclassTarget();
  const component = target?.component ?? "";
  const columns = reclassVisibleColumns(rows);
  const filtered = reclassFilteredRows();
  const selected = new Set(r.selected);
  const suggested = rows.filter((row) => suggestionReason(row, component));
  const propertyNames = [...new Set(rows.flatMap((row) => Object.keys(row.properties)))].sort();
  const pages = Math.max(1, Math.ceil(filtered.length / RECLASS_PAGE_SIZE));
  const page = Math.min(r.page, pages - 1);
  const toolbar = `<div class="reclass-toolbar">
    <label class="reclass-search">${SearchIcon()}<input id="reclass-search" data-reclass-search value="${escapeHtml(r.search)}" placeholder="Search all columns and properties" autocomplete="off" /></label>
    <label>Group by <select id="reclass-group" data-reclass-group><option value="">No grouping</option>${columns.filter(([column]) => column !== "globalId").map(([column, label]) => `<option value="${column}" ${r.groupBy === column ? "selected" : ""}>${label}</option>`).join("")}</select></label>
    <label>Property <select id="reclass-property-name" data-reclass-property-name><option value="">Any</option>${propertyNames.map((name) => `<option value="${escapeHtml(name)}" ${r.propertyName === name ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}</select></label>
    ${r.propertyName ? `<input id="reclass-property-value" data-reclass-property-value value="${escapeHtml(r.propertyValue)}" placeholder="value contains" autocomplete="off" />` : ""}
  </div>
  <div class="reclass-select-bar">
    <span><strong>${filtered.length.toLocaleString()}</strong> shown of ${rows.length.toLocaleString()} | <strong>${selected.size.toLocaleString()}</strong> selected</span>
    <button class="secondary" data-action="reclass-select-suggested" ${suggested.length ? "" : "disabled"}>Select all suggested (${suggested.length})</button>
    <button class="secondary" data-action="reclass-select-shown" ${filtered.length ? "" : "disabled"}>Select all shown</button>
    <button class="ghost" data-action="reclass-clear" ${selected.size ? "" : "disabled"}>Clear selection</button>
    ${Object.values(r.filters).some(Boolean) || r.search || r.propertyName ? `<button class="ghost" data-action="reclass-clear-filters">Clear filters</button>` : ""}
  </div>`;
  const body = r.groupBy ? renderReclassGroups(filtered, r.groupBy, selected) : renderReclassTable(filtered.slice(page * RECLASS_PAGE_SIZE, (page + 1) * RECLASS_PAGE_SIZE), columns, selected, component);
  const pager = !r.groupBy && pages > 1 ? `<div class="reclass-pager"><button class="ghost" data-action="reclass-page-prev" ${page === 0 ? "disabled" : ""}>Previous</button><span>Page ${page + 1} of ${pages}</span><button class="ghost" data-action="reclass-page-next" ${page >= pages - 1 ? "disabled" : ""}>Next</button></div>` : "";
  return `<div class="reclass-step">
    <h3>3. Select the ${escapeHtml(entityLabel(r.entity ?? ""))} elements to change to ${escapeHtml(component)}</h3>
    <p class="muted">Rows marked <span class="badge badge-repair">Suggested</span> have a name, ObjectType, classification, layer or type name like "${escapeHtml(component)}". Nothing is ticked for you.</p>
    ${toolbar}${body}${pager}
    <div class="actions"><button class="secondary" data-reclass-step="1">${BackIcon()} Back</button><button data-action="reclass-preview" ${selected.size ? "" : "disabled"}>Preview ${selected.size.toLocaleString()} selected</button></div>
  </div>`;
}

function renderReclassTable(rows: ReclassifyElementRow[], columns: Array<[ReclassColumn, string]>, selected: Set<number>, component: string) {
  const r = state.reclass;
  return `<div class="table-wrap reclass-table-wrap"><table class="reclass-table">
    <thead>
      <tr><th class="reclass-tick"></th>${columns.map(([, label]) => `<th>${label}</th>`).join("")}<th>Suggested</th></tr>
      <tr class="reclass-filter-row"><th></th>${columns.map(([column, label]) => `<th><input id="reclass-filter-${column}" data-reclass-filter="${column}" value="${escapeHtml(r.filters[column] ?? "")}" placeholder="Filter ${label}" aria-label="Filter ${label}" autocomplete="off" /></th>`).join("")}<th></th></tr>
    </thead>
    <tbody>${rows.length ? rows.map((row) => {
      const reason = suggestionReason(row, component);
      return `<tr class="${selected.has(row.expressId) ? "selected" : ""}">
        <td class="reclass-tick"><input type="checkbox" data-reclass-row="${row.expressId}" ${selected.has(row.expressId) ? "checked" : ""} aria-label="Select #${row.expressId}" /></td>
        ${columns.map(([column]) => `<td>${escapeHtml(row[column]) || `<span class="muted">-</span>`}${column === "name" ? ` <small class="muted">#${row.expressId}</small>` : ""}</td>`).join("")}
        <td>${reason ? `<span class="badge badge-repair" title="${escapeHtml(reason)}">Suggested</span><small class="cell-source">${escapeHtml(reason)}</small>` : ""}</td>
      </tr>`;
    }).join("") : `<tr><td colspan="${columns.length + 2}" class="muted">No element matches the filters.</td></tr>`}</tbody>
  </table></div>`;
}

function renderReclassGroups(rows: ReclassifyElementRow[], column: ReclassColumn, selected: Set<number>) {
  const groups = new Map<string, ReclassifyElementRow[]>();
  for (const row of rows) groups.set(row[column], [...(groups.get(row[column]) ?? []), row]);
  const label = RECLASS_COLUMNS.find(([key]) => key === column)?.[1] ?? column;
  return `<div class="table-wrap reclass-table-wrap"><table class="reclass-table">
    <thead><tr><th class="reclass-tick"></th><th>${label}</th><th>Elements</th><th>Selected</th><th></th></tr></thead>
    <tbody>${[...groups.entries()].sort((a, b) => b[1].length - a[1].length).map(([value, items]) => {
      const count = items.filter((row) => selected.has(row.expressId)).length;
      return `<tr class="${count === items.length ? "selected" : ""}">
        <td class="reclass-tick"><input type="checkbox" data-reclass-group-toggle="${escapeHtml(value)}" ${count === items.length ? "checked" : ""} aria-label="Select group ${escapeHtml(value || "(empty)")}" /></td>
        <td>${escapeHtml(value) || `<span class="muted">(empty)</span>`}</td><td>${items.length.toLocaleString()}</td><td>${count.toLocaleString()}</td>
        <td><button class="ghost" data-reclass-show-group="${escapeHtml(value)}">Show elements</button></td>
      </tr>`;
    }).join("")}</tbody>
  </table></div>`;
}

function renderReclassPreviewStep() {
  const preview = state.reclass.preview;
  if (!preview) return `<div class="stair-empty"><h3>Preparing the preview...</h3></div>`;
  const pages = Math.max(1, Math.ceil(preview.elements.length / RECLASS_PREVIEW_PAGE_SIZE));
  const page = Math.min(state.reclass.previewPage, pages - 1);
  const shown = preview.elements.slice(page * RECLASS_PREVIEW_PAGE_SIZE, (page + 1) * RECLASS_PREVIEW_PAGE_SIZE);
  const required = preview.questions.filter((question) => question.required).length;
  return `<div class="reclass-step">
    <h3>4. Preview: ${escapeHtml(preview.component)} as ${escapeHtml(preview.entity)} ${escapeHtml(preview.subType)}</h3>
    <div class="summary-grid stair-summary">
      ${metric("To be fixed", String(preview.elements.length))}
      ${metric("Not fixed", String(preview.notFixed.length))}
      ${metric("Questions", String(preview.questions.length))}
      ${metric("Answers still needed", String(preview.unanswered.length))}
    </div>
    ${renderReclassNotFixed(preview.notFixed)}
    ${preview.elements.length ? `<p class="reclass-request"><button class="text-link" data-action="reclass-toggle-details">${state.reclass.previewDetails ? "Hide element details" : `Check element details (${preview.elements.length})`}</button></p>` : ""}
    ${state.reclass.previewDetails ? renderReclassPreviewDetails(preview, shown, page, pages) : ""}
    <div class="actions"><button class="secondary" data-reclass-step="2">${BackIcon()} Back to selection</button><button data-reclass-step="4" ${preview.elements.length ? "" : "disabled"}>Next: questions (${preview.questions.length}${required ? `, ${required} to answer` : ""})</button></div>
  </div>`;
}

function renderReclassPreviewDetails(preview: ReclassifyPreview, shown: ReclassifyPreview["elements"], page: number, pages: number) {
  return `<p class="muted">Main set ${escapeHtml(preview.mainSet)}, dimension set ${escapeHtml(preview.dimensionSet)}. Lengths stay in the file's unit (${escapeHtml(preview.lengthUnit)}). <span class="reclass-legend"><span class="state-changed">changed</span> <span class="state-new">new</span> <span class="state-kept">kept</span> <span class="state-question">needs an answer</span></span></p>
    ${shown.map((element, index) => `<details class="stair-disclosure reclass-element" ${index === 0 && page === 0 ? "open" : ""}>
      <summary><span class="chevron">${ChevronIcon()}</span>#${element.expressId} ${escapeHtml(element.name || "(no name)")} <small class="muted">${escapeHtml(element.globalId)}</small></summary>
      <div class="table-wrap"><table class="reclass-preview-table"><thead><tr><th>Existing</th><th>To be fixed / new</th></tr></thead>
      <tbody>${element.rows.map((row) => `<tr class="state-${row.state}"><td>${escapeHtml(row.existing)}</td><td>${escapeHtml(row.result)}</td></tr>`).join("")}</tbody></table></div>
    </details>`).join("")}
    ${pages > 1 ? `<div class="reclass-pager"><button class="ghost" data-action="reclass-preview-prev" ${page === 0 ? "disabled" : ""}>Previous</button><span>Elements ${page * RECLASS_PREVIEW_PAGE_SIZE + 1}-${Math.min(preview.elements.length, (page + 1) * RECLASS_PREVIEW_PAGE_SIZE)} of ${preview.elements.length}</span><button class="ghost" data-action="reclass-preview-next" ${page >= pages - 1 ? "disabled" : ""}>Next</button></div>` : ""}`;
}

function renderReclassNotFixed(items: Array<{ expressId: number; name: string; reason: string }>) {
  if (!items.length) return "";
  return `<div class="stair-blocker"><strong>${items.length} element${items.length === 1 ? " is" : "s are"} left as ${items.length === 1 ? "it is" : "they are"}</strong>
    <ul>${items.map((item) => `<li>#${item.expressId} ${escapeHtml(item.name || "(no name)")}: ${escapeHtml(item.reason)}</li>`).join("")}</ul></div>`;
}

function renderReclassQuestionStep() {
  const preview = state.reclass.preview;
  if (!preview) return "";
  const answers = state.reclass.answers;
  const open = preview.questions.filter((question) => question.required && !answers[question.id]).length;
  const count = preview.elements.length;
  return `<div class="reclass-step">
    <h3>5. Questions</h3>
    ${preview.questions.length ? `<p class="muted">Optional boxes can stay blank: blank writes nothing. Only values that do not match the COP need a choice, and "keep as it is" is always one of the choices.</p>` : `<p>No questions. Everything can be fixed as shown in the preview.</p>`}
    <div class="reclass-questions">${preview.questions.map(renderReclassQuestion).join("")}</div>
    <div class="actions">
      <button class="secondary" data-reclass-step="3">${BackIcon()} Back to preview</button>
      ${preview.questions.length ? `<button class="secondary" data-action="reclass-refresh-preview">Update preview with my answers</button>` : ""}
      <button data-action="reclass-apply" ${open || !count ? "disabled" : ""}>${WrenchIcon()} Fix ${count} element${count === 1 ? "" : "s"}${open ? ` (${open} answer${open === 1 ? "" : "s"} needed)` : ""}</button>
    </div>
  </div>`;
}

function renderReclassQuestion(question: ReclassifyQuestion) {
  const value = state.reclass.answers[question.id] ?? "";
  const id = `reclass-answer-${question.id.replace(/[^a-z0-9]+/gi, "-")}`;
  let control: string;
  if (question.kind === "mismatch") {
    control = `<select id="${id}" data-reclass-answer="${escapeHtml(question.id)}"><option value="">Choose...</option><option value="${KEEP_AS_IS}" ${value === KEEP_AS_IS ? "selected" : ""}>Keep "${escapeHtml(question.existingValue ?? "")}" as it is</option>${question.options.map((option) => `<option value="${escapeHtml(option)}" ${value === option ? "selected" : ""}>${escapeHtml(option)}</option>`).join("")}</select>`;
  } else if (question.options.length) {
    control = `<select id="${id}" data-reclass-answer="${escapeHtml(question.id)}"><option value="">${question.kind === "unconvertible" ? "Keep the original as it is" : "Leave blank"}</option>${question.options.map((option) => `<option value="${escapeHtml(option)}" ${value === option ? "selected" : ""}>${escapeHtml(option)}</option>`).join("")}</select>`;
  } else {
    const numeric = ["Length", "Real", "Integer", "Area", "Volume"].includes(question.valueType);
    control = `<input id="${id}" data-reclass-answer="${escapeHtml(question.id)}" ${numeric ? `inputmode="decimal"` : ""} value="${escapeHtml(value)}" placeholder="${question.kind === "unconvertible" ? "Leave blank to keep the original" : "Leave blank to skip"}" autocomplete="off" />${question.unit ? `<span class="muted">${escapeHtml(question.unit)}</span>` : ""}`;
  }
  return `<div class="reclass-question ${question.required ? "required" : ""} ${question.required && !value ? "unanswered" : ""}">
    <div><strong>${escapeHtml(question.property)}</strong> <span class="muted">to ${escapeHtml(question.propertySet)}</span> ${question.required ? `<span class="badge badge-danger">Needs a choice</span>` : `<span class="badge badge-neutral">Optional</span>`}</div>
    <p>${escapeHtml(question.message)}</p>
    ${question.note ? `<p class="reclass-note">${escapeHtml(question.note)}</p>` : ""}
    <label class="reclass-answer">${control}</label>
    <small class="muted">Applies to ${question.elementIds.length} element${question.elementIds.length === 1 ? "" : "s"}.</small>
  </div>`;
}

function renderReclassResultStep() {
  const result = state.reclass.result;
  if (!result) return `<div class="stair-empty"><h3>Fixing and checking...</h3><p>Converting the elements, then re-reading the file to check that nothing was lost.</p></div>`;
  const report = result.report;
  const passed = report.validation.passed && report.converted.length > 0;
  return `<div class="reclass-step">
    <div class="stair-download ${passed ? "passed" : "failed"}">
      <strong>${passed ? "Fixed and checked" : report.converted.length ? "The check failed; nothing was changed" : "Nothing was fixed"}</strong>
      <p>${passed ? `${report.converted.length} element${report.converted.length === 1 ? "" : "s"} changed to ${escapeHtml(report.targetEntity)} ${escapeHtml(report.subType)}. Every property, quantity and kept attribute was found in its new place.` : report.converted.length ? "The fixed file did not pass the checks, so the original file is still loaded and nothing was downloaded." : "No selected element could be fixed. See the reasons below."}</p>
      ${report.validation.blockingErrors.length ? errorList(report.validation.blockingErrors) : ""}
      ${passed ? `<ul class="check-list">${report.validation.checks.map((check) => `<li>${CheckIcon()} ${escapeHtml(check)}</li>`).join("")}</ul>` : ""}
    </div>
    ${renderReclassNotFixed(report.notFixed)}
    ${passed ? `<details class="stair-disclosure"><summary><span class="chevron">${ChevronIcon()}</span>Moved from / moved to (${report.converted.length} element${report.converted.length === 1 ? "" : "s"})</summary>
      ${report.converted.map((item) => `<div class="reclass-moves"><strong>#${item.expressId} ${escapeHtml(item.name)}</strong> <span class="muted">${escapeHtml(item.oldEntity)} to ${escapeHtml(item.newEntity)}</span>
        <div class="table-wrap"><table class="reclass-preview-table"><thead><tr><th>Moved from</th><th>Moved to</th></tr></thead><tbody>${item.moves.map((move) => `<tr><td>${escapeHtml(move.from)}</td><td>${escapeHtml(move.to)}</td></tr>`).join("")}</tbody></table></div></div>`).join("")}
    </details>` : ""}
    <div class="actions">
      <button class="secondary" data-action="reclass-download-json" ${state.reclass.batches.length || !passed ? "" : "disabled"}>${FileJsonIcon()} Download report</button>
      <button data-action="reclass-download-ifc" ${state.reclass.download ? "" : "disabled"}>${DownloadIcon()} Download fixed IFC</button>
      <button class="secondary" data-action="reclass-next-batch">Fix another batch</button>
    </div>
    ${state.reclass.batches.length ? `<p class="muted">The download holds every batch fixed so far (${state.reclass.batches.length}). The fixed file stays loaded for the next batch.</p>` : ""}
  </div>`;
}

async function loadReclassEntities() {
  if (!state.inspection || !state.sourceText) return;
  setReclass({ ...emptyReclass(), batches: state.reclass.batches, download: state.reclass.download }, { status: "processing", message: "Reading the elements in this file..." });
  try {
    const entities = worker ? await worker.reclassEntities(state.sourceText) : listReclassifyEntities(state.sourceText);
    setReclass({ entities }, { status: "waiting", message: entities.length ? "Choose the entity the elements are now." : "No elements this release can convert were found." });
  } catch (error) {
    setReclass({ entities: [] }, { status: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

async function loadReclassRows() {
  const entity = state.reclass.entity;
  if (!entity) return;
  setReclass({ rows: undefined, selected: [], page: 0, search: "", filters: {}, propertyName: "", propertyValue: "", step: 2 }, { status: "processing", message: `Listing ${entityLabel(entity)} elements...` });
  try {
    const rows = worker ? await worker.reclassElements(state.sourceText, entity) : listReclassifyElements(state.sourceText, entity);
    const groupBy: ReclassColumn | "" = rows.length > RECLASS_GROUP_THRESHOLD ? (rows.some((row) => row.classification) ? "classification" : rows.some((row) => row.layer) ? "layer" : "") : "";
    setReclass({ rows, groupBy }, { status: "waiting", message: `${rows.length.toLocaleString()} ${entityLabel(entity)} element${rows.length === 1 ? "" : "s"} found. Tick the ones to change.` });
  } catch (error) {
    setReclass({ rows: [] }, { status: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

async function runReclassPreview(step: number) {
  const r = state.reclass;
  if (!r.targetKey || !r.selected.length) return;
  setReclass({ preview: undefined, step, previewPage: 0, previewDetails: false }, { status: "processing", message: "Preparing the preview..." });
  try {
    const preview = worker ? await worker.reclassPreview(state.sourceText, r.targetKey, r.selected, r.answers) : previewReclassify(state.sourceText, r.targetKey, r.selected, r.answers);
    setReclass({ preview }, { status: preview.notFixed.length ? "warning" : "waiting", message: `${preview.elements.length} element${preview.elements.length === 1 ? "" : "s"} ready. Check the preview, then answer the questions.` });
  } catch (error) {
    setReclass({ step: 2 }, { status: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

async function runReclassApply() {
  const r = state.reclass;
  if (!state.inspection || !r.targetKey || !r.preview) return;
  setReclass({ result: undefined, step: 5 }, { status: "processing", loadingProgress: 20, message: "Fixing the elements and checking that nothing was lost..." });
  startRepairProgress();
  try {
    const filename = state.inspection.filename;
    const ids = r.preview.elements.map((element) => element.expressId);
    const result = worker ? await worker.reclassApply(state.sourceText, filename, r.targetKey, ids, r.answers) : applyReclassify(state.sourceText, filename, r.targetKey, ids, r.answers);
    stopRepairProgress();
    const passed = result.report.validation.passed && result.report.converted.length > 0;
    const appPatch: Partial<AppState> = {
      loadingProgress: 100,
      status: passed ? "validation-passed" : result.report.converted.length ? "validation-failed" : "warning",
      message: passed ? `Fixed ${result.report.converted.length} element${result.report.converted.length === 1 ? "" : "s"}. Download the IFC, or fix another batch on the same file.` : result.report.converted.length ? "The check failed, so nothing was changed." : "No element was fixed."
    };
    if (passed) {
      // The fixed file is the working file from now on; other modes must re-read it.
      if (!worker) appPatch.sourceText = result.ifcText;
      if (result.inspection) appPatch.inspection = { ...result.inspection, filename };
      appPatch.stairAnalysis = undefined;
      appPatch.stairRepair = undefined;
      appPatch.repair = undefined;
    }
    setReclass({
      result,
      batches: passed ? [...r.batches, result.report] : r.batches,
      download: passed ? { content: result.ifcBytes ?? result.ifcText, filename: result.outputFilename } : r.download
    }, appPatch);
  } catch (error) {
    stopRepairProgress();
    setReclass({ step: 4 }, { status: "error", loadingProgress: 0, message: error instanceof Error ? error.message : String(error) });
  }
}

let reclassRenderTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleReclassRender() {
  if (reclassRenderTimer !== undefined) clearTimeout(reclassRenderTimer);
  reclassRenderTimer = setTimeout(() => {
    reclassRenderTimer = undefined;
    render();
  }, 250);
}

function bindReclassEvents() {
  document.querySelectorAll<HTMLButtonElement>("[data-reclass-step]").forEach((button) =>
    button.addEventListener("click", () => {
      const step = Number(button.dataset.reclassStep);
      if (step === 0 && !state.reclass.entities) void loadReclassEntities();
      else setReclass({ step });
    })
  );
  document.querySelectorAll<HTMLButtonElement>("[data-reclass-entity]").forEach((button) =>
    button.addEventListener("click", () => {
      const entity = button.dataset.reclassEntity!;
      setReclass({ entity, step: 1, rows: entity === state.reclass.entity ? state.reclass.rows : undefined, preview: undefined });
    })
  );
  document.querySelectorAll<HTMLButtonElement>("[data-reclass-target]").forEach((button) =>
    button.addEventListener("click", async () => {
      state.reclass = { ...state.reclass, targetKey: button.dataset.reclassTarget, preview: undefined, answers: {} };
      if (state.reclass.rows && state.reclass.step === 1 && state.reclass.rows.length) setReclass({ step: 2 });
      else await loadReclassRows();
    })
  );
  const text = (selector: string, apply: (value: string) => void) =>
    document.querySelectorAll<HTMLInputElement>(selector).forEach((input) =>
      input.addEventListener("input", () => {
        apply(input.value);
        state.reclass.page = 0;
        scheduleReclassRender();
      })
    );
  text("[data-reclass-search]", (value) => (state.reclass.search = value));
  text("[data-reclass-property-value]", (value) => (state.reclass.propertyValue = value));
  document.querySelectorAll<HTMLInputElement>("[data-reclass-filter]").forEach((input) =>
    input.addEventListener("input", () => {
      state.reclass.filters = { ...state.reclass.filters, [input.dataset.reclassFilter as ReclassColumn]: input.value };
      state.reclass.page = 0;
      scheduleReclassRender();
    })
  );
  document.querySelector<HTMLSelectElement>("[data-reclass-group]")?.addEventListener("change", (event) => setReclass({ groupBy: (event.target as HTMLSelectElement).value as ReclassColumn | "", page: 0 }));
  document.querySelector<HTMLSelectElement>("[data-reclass-property-name]")?.addEventListener("change", (event) => setReclass({ propertyName: (event.target as HTMLSelectElement).value, propertyValue: "", page: 0 }));
  document.querySelectorAll<HTMLInputElement>("[data-reclass-row]").forEach((input) =>
    input.addEventListener("change", () => {
      const id = Number(input.dataset.reclassRow);
      const selected = new Set(state.reclass.selected);
      if (input.checked) selected.add(id);
      else selected.delete(id);
      setReclass({ selected: [...selected], preview: undefined });
    })
  );
  document.querySelectorAll<HTMLInputElement>("[data-reclass-group-toggle]").forEach((input) =>
    input.addEventListener("change", () => {
      const column = state.reclass.groupBy as ReclassColumn;
      const ids = reclassFilteredRows().filter((row) => row[column] === input.dataset.reclassGroupToggle).map((row) => row.expressId);
      const selected = new Set(state.reclass.selected);
      for (const id of ids) {
        if (input.checked) selected.add(id);
        else selected.delete(id);
      }
      setReclass({ selected: [...selected], preview: undefined });
    })
  );
  document.querySelectorAll<HTMLButtonElement>("[data-reclass-show-group]").forEach((button) =>
    button.addEventListener("click", () => {
      const column = state.reclass.groupBy as ReclassColumn;
      setReclass({ groupBy: "", filters: { ...state.reclass.filters, [column]: button.dataset.reclassShowGroup ?? "" }, page: 0 });
    })
  );
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-reclass-answer]").forEach((input) =>
    input.addEventListener(input.tagName === "SELECT" ? "change" : "input", () => {
      state.reclass.answers = { ...state.reclass.answers, [input.dataset.reclassAnswer!]: input.value };
      if (input.tagName === "SELECT") render();
      else scheduleReclassRender();
    })
  );
  // Stair inputs are stored without a full re-render, so the value list and a following click keep working.
  document.querySelectorAll<HTMLInputElement>("[data-stair-parent]").forEach((input) =>
    input.addEventListener("input", () => {
      const parentId = Number(input.dataset.stairParent);
      const name = input.dataset.stairProperty as StairInheritedPropertyName;
      state.stairUserValues = { ...state.stairUserValues, [parentId]: { ...state.stairUserValues[parentId], [name]: input.value } };
      const accepted = mappingAcceptedValues("IfcStairFlight", name, "Staircase");
      const warning = input.parentElement?.querySelector<HTMLElement>("[data-stair-warning]");
      if (warning) warning.hidden = !(input.value.trim() && accepted.length && !matchAccepted(input.value, accepted));
      const button = document.querySelector<HTMLButtonElement>('[data-action="repair-stairs"]');
      if (button && state.stairAnalysis && !state.stairAnalysis.repairBlocked) {
        const enabled = Object.keys(cleanStairUserValues()).length > 0 || state.stairAnalysis.flights.some(flightHasRepairWork);
        button.disabled = !enabled;
        button.lastChild!.textContent = enabled ? " Repair Missing IfcStairFlight Information" : " Nothing to Repair";
      }
    })
  );
}

async function handleReclassAction(action: string) {
  const r = state.reclass;
  if (action === "reclass-select-suggested") {
    const component = reclassTarget()?.component ?? "";
    setReclass({ selected: [...new Set([...r.selected, ...(r.rows ?? []).filter((row) => suggestionReason(row, component)).map((row) => row.expressId)])], preview: undefined });
  }
  if (action === "reclass-select-shown") setReclass({ selected: [...new Set([...r.selected, ...reclassFilteredRows().map((row) => row.expressId)])], preview: undefined });
  if (action === "reclass-clear") setReclass({ selected: [], preview: undefined });
  if (action === "reclass-clear-filters") setReclass({ search: "", filters: {}, propertyName: "", propertyValue: "", page: 0 });
  if (action === "reclass-page-prev") setReclass({ page: Math.max(0, r.page - 1) });
  if (action === "reclass-page-next") setReclass({ page: r.page + 1 });
  if (action === "reclass-toggle-details") setReclass({ previewDetails: !r.previewDetails });
  if (action === "reclass-preview-prev") setReclass({ previewPage: Math.max(0, r.previewPage - 1) });
  if (action === "reclass-preview-next") setReclass({ previewPage: r.previewPage + 1 });
  if (action === "reclass-preview") await runReclassPreview(3);
  if (action === "reclass-refresh-preview") await runReclassPreview(3);
  if (action === "reclass-apply") await runReclassApply();
  if (action === "reclass-next-batch") await loadReclassEntities();
  if (action === "reclass-download-ifc" && r.download) downloadText(r.download.content, r.download.filename, "application/x-step");
  if (action === "reclass-download-json") {
    const name = (r.download?.filename ?? state.inspection?.filename ?? "reclassify.ifc").replace(/\.ifc$/i, "") + "_report.json";
    const batches = r.batches.length ? r.batches : r.result ? [r.result.report] : [];
    downloadText(JSON.stringify({ tool: "Element Reclassify", mapping: "CX Pilot Mapping", batches }, null, 2), name, "application/json");
  }
}

function bindEvents() {
  bindReclassEvents();
  document.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((button) =>
    button.addEventListener("click", async () => {
      const mode = button.dataset.mode as AppState["mode"];
      setState({ mode, status: "waiting", message: mode === "site" ? "IFC+SG site-object repair is ready." : mode === "stairs" && state.inspection ? "Analysing the loaded file for missing stair-flight information." : mode === "reclass" && state.inspection ? "Reading the elements in this file..." : "Select an IFC4 STEP file to begin." });
      if (mode === "stairs" && state.inspection?.schema.toUpperCase() === "IFC4" && state.sourceText && !state.stairAnalysis) {
        await runStairAnalysis();
      }
      if (mode === "reclass" && state.inspection?.schema.toUpperCase() === "IFC4" && state.sourceText && !state.reclass.entities) {
        await loadReclassEntities();
      }
    })
  );
  document.querySelector<HTMLInputElement>("#file")?.addEventListener("change", async (event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;
    setState({
      file,
      status: "reading",
      message: `Reading ${file.name}...`,
      loadingFileName: file.name,
      loadingProgress: 5,
      sourceText: "",
      inspection: undefined,
      stage: 0,
      searches: emptySearches(),
      skipped: [],
      selected: {},
      matches: [],
      propertyChecks: [],
      warningsAccepted: false,
      openPropertyGroups: {},
      repair: undefined,
      stairAnalysis: undefined,
      stairRepair: undefined,
      stairUserValues: {},
      reclass: emptyReclass()
    });
    try {
      const bytes = await readFileWithProgress(file);
      setState({ status: "processing", loadingProgress: 75, message: `Opening ${file.name} with web-ifc...` });
      const value = await (async () => {
        if (worker) return worker.inspectBuffer(bytes, file.name, file.size);
        // Decode once and reuse it -- decoding the same (potentially 100MB+) buffer twice
        // was pure wasted work in the no-Worker fallback path.
        const decoded = new TextDecoder().decode(bytes);
        return { inspection: inspectIfc(decoded, file.name, file.size), text: decoded };
      })();
      setState({
        sourceText: value.text,
        inspection: value.inspection,
        stage: 0,
        loadingFileName: "",
        loadingProgress: 100,
        status: value.inspection.schema.toUpperCase() === "IFC4" ? "waiting" : "error",
        message: value.inspection.message ?? `Loaded ${value.inspection.spaces.length} IfcSpace objects from ${file.name}.`
      });
      if (state.mode === "stairs" && value.inspection.schema.toUpperCase() === "IFC4") await runStairAnalysis();
      if (state.mode === "reclass" && value.inspection.schema.toUpperCase() === "IFC4") await loadReclassEntities();
    } catch (error) {
      setState({ loadingProgress: 0, loadingFileName: "", inspection: undefined, sourceText: "", status: "error", message: error instanceof Error ? error.message : String(error) });
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-stage]").forEach((button) =>
    button.addEventListener("click", async () => {
      const stage = Number(button.dataset.stage);
      if (stage === 2) {
        await goToProperties();
        return;
      }
      setState({ stage });
    })
  );
  document.querySelectorAll<HTMLInputElement>("[data-search]").forEach((input) =>
    input.addEventListener("input", () => {
      const category = input.dataset.search as RepairCategory;
      state.searches[category] = input.value;
      // filteredLongNameSpaces scans every IfcSpace on each call; for a very large model,
      // debounce the (lightweight, non-full-page) LongName list patch so fast typing
      // doesn't re-filter the whole list on every keystroke.
      scheduleLongNameUpdate(category);
    })
  );
  document.querySelectorAll<HTMLInputElement>("[data-select]").forEach((input) =>
    input.addEventListener("change", async () => {
      const category = input.dataset.select as RepairCategory;
      if (input.checked) {
        const id = Number(input.value);
        state.selected[category] = uniqueIds([...(state.selected[category] ?? []), id]);
      }
      await runMatch();
    })
  );
  document.querySelector<HTMLInputElement>("#acceptWarnings")?.addEventListener("change", (event) => {
    const checked = (event.target as HTMLInputElement).checked;
    setState({ warningsAccepted: checked });
  });
  document.querySelectorAll<HTMLDetailsElement>(".property-object[data-group-key]").forEach((details) => {
    const summary = details.querySelector("summary");
    summary?.addEventListener("click", () => {
      const key = details.dataset.groupKey!;
      // The native open/close toggle runs as part of this same click, but after
      // listeners fire, so defer the read until it has applied. We deliberately do
      // NOT call setState/render here -- the native DOM already reflects the correct
      // open/closed state, and forcing a synchronous re-render on toggle both jumps
      // the page and can retrigger the details' own toggle event on re-insertion.
      // We only record the value so a LATER, unrelated re-render (e.g. ticking the
      // confirm checkbox) can reproduce it instead of resetting every group.
      setTimeout(() => {
        state.openPropertyGroups[key] = details.open;
      }, 0);
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((button) => button.addEventListener("click", () => handleAction(button.dataset.action!, button.dataset.category as RepairCategory)));
  document.querySelectorAll<HTMLButtonElement>("[data-remove-selected]").forEach((button) =>
    button.addEventListener("click", async () => {
      const category = button.dataset.removeSelected as RepairCategory;
      const id = Number(button.dataset.id);
      state.selected[category] = (state.selected[category] ?? []).filter((selectedId) => selectedId !== id);
      await runMatch();
    })
  );
  document.querySelectorAll<HTMLButtonElement>("[data-pick-longname]").forEach((button) =>
    button.addEventListener("click", async () => {
      const category = button.dataset.pickLongname as RepairCategory;
      state.searches[category] = button.dataset.value ?? "";
      await runMatch();
    })
  );
}

async function handleAction(action: string, category?: RepairCategory) {
  if (action === "change-file") document.querySelector<HTMLInputElement>("#file")?.click();
  if (action === "back") setState({ stage: Math.max(0, state.stage - 1) });
  if (action === "start-match") {
    setState({ stage: 1 });
    await runMatch();
  }
  if (action === "search" && category) await runMatch();
  if (action === "skip" && category) {
    setState({ skipped: [...new Set([...state.skipped, category])] });
    await runMatch();
  }
  if (action === "unskip" && category) {
    setState({ skipped: state.skipped.filter((item) => item !== category) });
    await runMatch();
  }
  if (action === "to-properties") {
    await goToProperties();
  }
  if (action === "to-review") setState({ stage: 3, status: "waiting", message: "Review the entity and relationship changes before repair." });
  if (action === "repair") await runRepair();
  if (action === "download-ifc" && state.repair) downloadText(state.repair.ifcBytes ?? state.repair.ifcText, state.repair.outputFilename, "application/x-step");
  if (action === "download-json" && state.repair) downloadText(JSON.stringify(state.repair.report, null, 2), state.repair.outputFilename.replace(/\.ifc$/i, ".json"), "application/json");
  if (action.startsWith("reclass-")) await handleReclassAction(action);
  if (action === "analyse-stairs") await runStairAnalysis();
  if (action === "repair-stairs") await runStairRepair();
  if (action === "download-stair-ifc" && state.stairRepair) downloadText(state.stairRepair.ifcBytes ?? state.stairRepair.ifcText, state.stairRepair.outputFilename, "application/x-step");
  if (action === "download-stair-json" && state.stairRepair) downloadText(JSON.stringify(state.stairRepair.report, null, 2), state.stairRepair.outputFilename.replace(/\.ifc$/i, ".json"), "application/json");
  if (action === "download-stair-log" && state.stairAnalysis) downloadText(buildStairDiagnosticLog(state.stairAnalysis), state.stairAnalysis.filename.replace(/\.ifc$/i, "") + "_stair_diagnostic.txt", "text/plain");
}

async function runStairAnalysis() {
  if (!state.inspection || !state.sourceText) return;
  setState({ status: "processing", message: "Analysing stair relationships, properties, units and geometry...", loadingProgress: 18, stairRepair: undefined, stairUserValues: {} });
  startRepairProgress();
  try {
    const analysis = worker
      ? await worker.analyseStairs(state.sourceText, state.inspection.filename)
      : analyseStairFlights(state.sourceText, state.inspection.filename);
    const repairable = analysis.flights.filter(flightHasRepairWork).length;
    stopRepairProgress();
    const blockerNote = analysis.blockers.length ? ` ${analysis.blockers.map((blocker) => blocker.message).join(" ")}` : "";
    const message = analysis.repairBlocked
      ? analysis.blockers[0].message
      : analysis.flights.length
        ? `Analysed ${analysis.flights.length} stair flights or convertible stair components; ${repairable} can be repaired automatically.${blockerNote}`
        : "No repairable stair-flight components were found.";
    setState({ stairAnalysis: analysis, status: analysis.flights.length && !analysis.blockers.length ? "waiting" : "warning", loadingProgress: 100, message });
  } catch (error) {
    stopRepairProgress();
    setState({ status: "error", loadingProgress: 0, message: error instanceof Error ? error.message : String(error) });
  }
}

async function runStairRepair() {
  if (!state.inspection || !state.stairAnalysis) return;
  const preconditionError = stairRepairPreconditionError(state.stairAnalysis);
  if (preconditionError) {
    setState({ status: "warning", message: preconditionError });
    return;
  }
  setState({ status: "processing", loadingProgress: 25, message: "Writing missing stair-flight attributes and validating the repaired IFC..." });
  startRepairProgress();
  try {
    const repaired = worker
      ? await worker.repairStairs(state.sourceText, state.inspection.filename, state.stairAnalysis, cleanStairUserValues())
      : repairStairFlights(state.sourceText, state.inspection.filename, state.stairAnalysis, false, cleanStairUserValues());
    stopRepairProgress();
    if (repaired.report.validation.passed) downloadText(repaired.ifcBytes ?? repaired.ifcText, repaired.outputFilename, "application/x-step");
    setState({ stairRepair: repaired, loadingProgress: 100, status: repaired.report.validation.passed ? "validation-passed" : "validation-failed", message: repaired.report.validation.passed ? `Repair complete. ${repaired.report.fieldsWritten} values were written and the validated IFC was downloaded automatically.` : "Repair finished, but post-repair validation found blocking errors." });
  } catch (error) {
    stopRepairProgress();
    setState({ status: "error", loadingProgress: 0, message: error instanceof Error ? error.message : String(error) });
  }
}

function cleanStairUserValues(): StairUserValues {
  const clean: StairUserValues = {};
  for (const [parentId, values] of Object.entries(state.stairUserValues)) {
    const kept = Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [name, value?.trim() ?? ""]).filter(([, value]) => value));
    if (Object.keys(kept).length) clean[Number(parentId)] = kept;
  }
  return clean;
}

function buildStairDiagnosticLog(analysis: StairAnalysisResult) {
  const lines = [
    "ArchiCAD IFC Repair Tool - Stair Diagnostic Log",
    `File: ${analysis.filename}`,
    `Analysed: ${analysis.analysedAt}`,
    ""
  ];
  for (const blocker of analysis.blockers) {
    lines.push(`BLOCKER ${blocker.code}`, `Reason: ${blocker.message}`);
    for (const element of blocker.elements) lines.push(`  #${element.expressId} ${element.name} | GUID: ${element.globalId || "Unknown"} | Level: ${element.storeyName || "Unknown"}`);
    lines.push("");
  }
  for (const parent of analysis.parents.filter((item) => item.status === "Conflict" || item.status === "Incomplete")) {
    lines.push(`PARENT #${parent.expressId}`, `Element: ${parent.name}`, `GUID: ${parent.globalId || "Unknown"}`, `Level: ${parent.storeyName || "Unknown"}`, `Status: ${parent.status}`, `Reason: ${parent.message}`, "");
  }
  for (const flight of analysis.flights.filter((item) => ["Conflict", "Blocked", "Partial", "Manual Review", "Cannot Calculate"].includes(item.status))) {
    lines.push(`ELEMENT #${flight.expressId}`, `Element: ${flight.name}`, `GUID: ${flight.globalId || "Unknown"}`, `Level: ${flight.storeyName || "Unknown"}`, `Status: ${flight.status}`, `Reason: ${flight.evidence.join(" ") || "Required values could not be resolved."}`, "");
  }
  return lines.join("\r\n");
}

async function runMatch() {
  if (!state.inspection) return;
  const matches = worker ? await worker.match(state.inspection.spaces, state.searches, state.skipped, state.selected) : matchSpaces(state.inspection.spaces, state.searches, new Set(state.skipped), state.selected);
  const selected = { ...state.selected };
  const searches = { ...state.searches };
  for (const match of matches) {
    selected[match.category] = uniqueIds(match.selectedIds).filter((id) => state.inspection!.spaces.some((space) => space.expressId === id));
    if (match.status === "Found") {
      // A single unambiguous match just locked in above as a selected pill — clear the box
      // so the user can immediately search for another object under the same category.
      searches[match.category] = "";
    }
  }
  const unresolved = matches.some((match) => {
    if (state.skipped.includes(match.category)) return false;
    if (match.status === "Duplicate assignment") return true;
    return (selected[match.category] ?? []).length === 0;
  });
  setState({
    selected,
    searches,
    matches,
    status: unresolved ? "warning" : "waiting",
    message: "Matching complete. Resolve any missing, multiple, or duplicate assignments."
  });
}

let repairProgressTimer: ReturnType<typeof setInterval> | undefined;

function startRepairProgress() {
  stopRepairProgress();
  repairProgressTimer = setInterval(() => {
    const next = Math.min(92, state.loadingProgress + Math.random() * 7 + 3);
    setState({ loadingProgress: next });
  }, 220);
}

function stopRepairProgress() {
  if (repairProgressTimer !== undefined) {
    clearInterval(repairProgressTimer);
    repairProgressTimer = undefined;
  }
}

async function runRepair() {
  setState({ status: "processing", message: "Repairing relationships and validating the output in memory...", loadingProgress: 8 });
  startRepairProgress();
  try {
    const repair = worker
      ? await worker.repair(state.sourceText, state.inspection!.filename, selectedRepairs(), state.warningsAccepted)
      : repairIfc(state.sourceText, state.inspection!.filename, selectedRepairs(), state.warningsAccepted);
    stopRepairProgress();
    setState({
      repair,
      stage: 4,
      loadingProgress: 0,
      status: repair.report.validation.passed ? "validation-passed" : "validation-failed",
      message: repair.report.validation.passed ? "Repair completed and structural validation passed." : "Repair completed but structural validation found blocking errors."
    });
  } catch (error) {
    stopRepairProgress();
    setState({ status: "error", loadingProgress: 0, message: error instanceof Error ? error.message : String(error) });
  }
}

function selectedRepairs(): RepairSelection[] {
  return CATEGORY_ORDER.flatMap((category) => {
    if (state.skipped.includes(category)) return [];
    const stored = state.selected[category] ?? [];
    if (stored.length > 0) return stored.map((expressId) => ({ category, expressId }));
    const foundMatch = state.matches.find((match) => match.category === category && match.status === "Found");
    return foundMatch?.matches[0] ? [{ category, expressId: foundMatch.matches[0].expressId }] : [];
  });
}

function uniqueIds(ids: number[]) {
  return [...new Set(ids)];
}

// A "Duplicate assignment" match means the same IfcSpace is still selected under two
// categories at once. matchSpaces() flags this but deliberately leaves the id assigned to
// both categories so the user can see and resolve it -- it must not be allowed to reach
// repairIfc that way, since repairIfc converts each selection's record in place, and the
// second category to run would silently overwrite the first category's conversion.
function hasUnresolvedDuplicateAssignment(): boolean {
  return state.matches.some((match) => !state.skipped.includes(match.category) && match.status === "Duplicate assignment");
}

async function goToProperties() {
  if (hasUnresolvedDuplicateAssignment()) {
    setState({ stage: 1, status: "warning", message: "Resolve the duplicate object assignment before checking IFC+SG information -- the same object cannot be selected under two categories." });
    return;
  }
  const selections = selectedRepairs();
  if (selections.length === 0) {
    setState({ stage: 1, status: "warning", message: "Select or match at least one IFC space before checking IFC+SG information." });
    return;
  }
  setState({ status: "processing", message: "Checking IFC+SG property relationships..." });
  try {
    // Route through the worker when available, same as match() and repair() -- this
    // re-parses state.sourceText, which can be 100MB+, and doing that synchronously on
    // the main thread would freeze the UI for the duration of the parse.
    const checks = worker ? await worker.properties(state.sourceText, selections) : checkRequiredProperties(state.sourceText, selections);
    setState({
      propertyChecks: checks,
      openPropertyGroups: {},
      stage: 2,
      status: checks.some((check) => check.status !== "Passed" && check.status !== "Advisory") ? "warning" : "waiting",
      message: "Property review is ready."
    });
  } catch (error) {
    setState({ stage: 1, status: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

function inspectionSummary(inspection: IfcInspection) {
  return `<div class="summary-grid">
    ${metric("Filename", inspection.filename)}
    ${metric("File size", formatBytes(inspection.fileSize))}
    ${metric("Detected schema", inspection.schema)}
    ${metric("IFC exporter", inspection.exporter)}
    ${metric("Total entities", String(inspection.entityCount))}
    ${metric("IfcSpace objects", String(inspection.spaces.length))}
  </div>
  <div class="actions"><button data-action="${state.mode === "site" ? "start-match" : "analyse-stairs"}" ${inspection.schema.toUpperCase() !== "IFC4" ? "disabled" : ""}>${state.mode === "site" ? "Start Matching" : "Analyse Stair Flights"}</button></div>`;
}

function propertyCategoryCard(category: RepairCategory) {
  const mapping = CONVERSION_MAPPINGS[category];
  const checks = state.propertyChecks.filter((check) => check.category === category);
  if (category === "siteCoverage") {
    return `<article class="property-card">
      <h3>${mapping.label}</h3>
      <div class="property-item passed">
        <strong>Entity mapping</strong>
        <span>IfcSpace -> ${mapping.entityLabel}</span>
        <small>PredefinedType: USERDEFINED | ObjectType: ${mapping.objectType}</small>
      </div>
      <p class="muted">No additional IFC+SG property values are checked for Site Coverage.</p>
    </article>`;
  }
  return `<article class="property-card">
    <h3>${mapping.label}</h3>
    ${groupChecksByObject(checks)
      .map((group) => {
        const issueCount = group.checks.filter((check) => check.status !== "Passed" && check.status !== "Advisory").length;
        const groupKey = `${category}-${group.expressId}`;
        return `<details class="property-object ${issueCount > 0 ? "has-issues" : ""}" data-group-key="${groupKey}" ${state.openPropertyGroups[groupKey] ? "open" : ""}>
          <summary class="object-label">
            <span class="object-label-text">
              <strong>#${group.expressId} ${escapeHtml(group.longName || "No LongName")}</strong>
              <small>GlobalId ${escapeHtml(group.globalId || "Unknown")}</small>
            </span>
            <span class="badge ${issueCount > 0 ? "badge-warning" : "badge-success"}">${issueCount > 0 ? `${issueCount} issue${issueCount === 1 ? "" : "s"}` : "All passed"}</span>
            <span class="chevron" aria-hidden="true">${ChevronIcon()}</span>
          </summary>
          <div class="property-object-body">
            ${group.checks
              .map((check) => {
                const missing = check.status !== "Passed" && check.status !== "Advisory";
                const valueText = missing ? missingValueText(check) : `Current value: ${escapeHtml(check.currentValue)}`;
                return `<div class="property-item ${missing ? "missing" : "passed"}">
                  <div class="property-line"><strong>${check.property}</strong><span class="badge ${propertyBadgeClass(check.status)}">${check.status}</span></div>
                  <span>${valueText}</span>
                  <small>${check.propertySet} | ${check.expectedType} | Current type: ${check.currentType}</small>
                </div>`;
              })
              .join("")}
          </div>
        </details>`;
      })
      .join("")}
  </article>`;
}

function propertyBadgeClass(status: PropertyCheckResult["status"]) {
  if (status === "Passed") return "badge-success";
  if (status === "Advisory") return "badge-neutral";
  return "badge-warning";
}

function groupChecksByObject(checks: PropertyCheckResult[]) {
  const groups = new Map<number, { expressId: number; globalId: string; longName: string; checks: PropertyCheckResult[] }>();
  for (const check of checks) {
    const group = groups.get(check.expressId) ?? {
      expressId: check.expressId,
      globalId: check.globalId,
      longName: check.longName,
      checks: []
    };
    group.checks.push(check);
    groups.set(check.expressId, group);
  }
  return [...groups.values()];
}

function missingValueText(check: PropertyCheckResult) {
  if (check.status === "Missing property set") return `Missing value: property set ${check.propertySet} not found`;
  if (check.status === "Missing property") return `Missing value: ${check.property} not found`;
  if (check.status === "No value") return "Missing value: empty or unknown";
  if (check.status === "Wrong data type") return `Value needs review: ${escapeHtml(check.currentValue)} has type ${check.currentType}`;
  return `Value needs review: ${escapeHtml(check.currentValue)}`;
}

function reportSummary(report: RepairResult["report"]) {
  return `<h2 class="section-title">Repair summary</h2>
  <div class="table-wrap"><table><thead><tr><th>Category</th><th>GlobalId</th><th>Entity</th><th>PredefinedType</th><th>ObjectType / IFC SubType</th></tr></thead><tbody>${report.entityChanges
    .map(
      (change) =>
        `<tr><td>${change.category}</td><td class="mono">${escapeHtml(change.globalId)}</td><td>${changeArrow(change.oldEntity, change.newEntity)}</td><td>${changeArrow(change.oldPredefinedType, change.newPredefinedType)}</td><td>${changeArrow(change.oldObjectType, change.newObjectType)}</td></tr>`
    )
    .join("")}</tbody></table></div>
  <details class="report-disclosure">
    <summary><span class="chevron">${ChevronIcon()}</span><span>Relationship and property report</span></summary>
    <div class="report-body"><pre>${escapeHtml(JSON.stringify(report, null, 2))}</pre></div>
  </details>`;
}

function availableLongNames(category: RepairCategory) {
  if (!state.inspection) return "";
  const spaces = filteredLongNameSpaces(category);
  return `<details class="available" open>
    <summary>Available IfcSpace.LongName values <span data-longname-count="${category}">${longNameCountLabel(spaces.length)}</span></summary>
    <div class="longname-list" data-longname-list="${category}">${renderLongNameButtons(category, spaces)}</div>
  </details>`;
}

function emptySearches(): Record<RepairCategory, string> {
  return { siteCoverage: "", siteBoundary: "", plantingAreas: "" };
}

function filteredLongNameSpaces(category: RepairCategory) {
  if (!state.inspection) return [];
  const filter = state.searches[category].trim();
  if (!filter) return state.inspection.spaces;
  const normalFilter = normalizeForFilter(filter);
  return state.inspection.spaces.filter((space) => {
    const longName = space.longName || "";
    return longName.toLowerCase().includes(filter.toLowerCase()) || normalizeForFilter(longName).includes(normalFilter);
  });
}

// Large models can have thousands of IfcSpace objects; rendering every one as a DOM button
// (especially with an empty search, which matches everything) is needless work and a huge
// DOM for the browser to manage. Cap what's actually rendered and tell the user to narrow
// their search instead of silently truncating.
const LONGNAME_RENDER_LIMIT = 200;

function renderLongNameButtons(category: RepairCategory, spaces: IfcInspection["spaces"]) {
  if (spaces.length === 0) return `<p class="muted empty-list">No LongName values match this keyword.</p>`;
  const visible = spaces.slice(0, LONGNAME_RENDER_LIMIT);
  const buttons = visible
    .map((space) => `<button class="longname" data-pick-longname="${category}" data-value="${escapeHtml(space.longName)}">#${space.expressId} ${escapeHtml(space.longName || "Empty LongName")}</button>`)
    .join("");
  if (spaces.length <= LONGNAME_RENDER_LIMIT) return buttons;
  return `${buttons}<p class="muted empty-list">Showing the first ${LONGNAME_RENDER_LIMIT} of ${spaces.length} matches. Refine your search to narrow the list.</p>`;
}

function longNameCountLabel(total: number) {
  return total > LONGNAME_RENDER_LIMIT ? `${LONGNAME_RENDER_LIMIT} of ${total} shown` : `${total} shown`;
}

const longNameUpdateTimers: Partial<Record<RepairCategory, ReturnType<typeof setTimeout>>> = {};

function scheduleLongNameUpdate(category: RepairCategory) {
  const existing = longNameUpdateTimers[category];
  if (existing) clearTimeout(existing);
  longNameUpdateTimers[category] = setTimeout(() => {
    delete longNameUpdateTimers[category];
    updateLongNameList(category);
  }, 120);
}

function updateLongNameList(category: RepairCategory) {
  const list = document.querySelector<HTMLDivElement>(`[data-longname-list="${category}"]`);
  const count = document.querySelector<HTMLSpanElement>(`[data-longname-count="${category}"]`);
  if (!list) return;
  const spaces = filteredLongNameSpaces(category);
  list.innerHTML = renderLongNameButtons(category, spaces);
  if (count) count.textContent = longNameCountLabel(spaces.length);
  list.querySelectorAll<HTMLButtonElement>("[data-pick-longname]").forEach((button) =>
    button.addEventListener("click", async () => {
      const pickedCategory = button.dataset.pickLongname as RepairCategory;
      state.searches[pickedCategory] = button.dataset.value ?? "";
      await runMatch();
    })
  );
}

function normalizeForFilter(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function progressBar(value: number) {
  const bounded = Math.max(0, Math.min(100, Math.round(value)));
  return `<div class="progress" aria-label="IFC loading progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${bounded}" role="progressbar">
    <span style="width: ${bounded}%"></span>
  </div>
  <small>${bounded}% complete</small>`;
}

function readFileWithProgress(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onprogress = (event) => {
      if (!event.lengthComputable) {
        setState({ loadingProgress: 35 });
        return;
      }
      const readProgress = Math.round((event.loaded / event.total) * 65);
      setState({ loadingProgress: Math.max(5, readProgress), message: `Reading ${file.name}...` });
    };
    reader.onerror = () => reject(reader.error ?? new Error("The selected file could not be read."));
    reader.onload = () => {
      setState({ loadingProgress: 70, message: `Finished reading ${file.name}. Inspecting IFC records...` });
      resolve(reader.result as ArrayBuffer);
    };
    reader.readAsArrayBuffer(file);
  });
}

function canVisit(index: number) {
  if (index === 0) return true;
  if (!state.inspection || state.inspection.schema.toUpperCase() !== "IFC4") return false;
  if (index === 1) return true;
  if (index === 2) return selectedRepairs().length > 0 && !hasUnresolvedDuplicateAssignment();
  if (index === 3) return state.propertyChecks.length > 0;
  return Boolean(state.repair);
}

function downloadText(content: string | ArrayBuffer, filename: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function metric(label: string, value: string) {
  return `<div class="metric"><span>${label}</span><strong>${escapeHtml(value)}</strong></div>`;
}

function formatBytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function statusLabel(status: StatusKind) {
  return status.replace(/-/g, " ");
}

function iconForStatus(status: StatusKind) {
  if (status === "error" || status === "validation-failed") return AlertIcon();
  if (status === "warning") return AlertIcon();
  if (status === "validation-passed" || status === "repair-completed") return CheckIcon();
  return ShieldIcon();
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[char]!);
}

const FileUpIcon = () => icon("icon-file-up");
const SearchIcon = () => icon("icon-search");
const WrenchIcon = () => icon("icon-wrench");
const DownloadIcon = () => icon("icon-download");
const FileJsonIcon = () => icon("icon-json");
const AlertIcon = () => icon("icon-alert");
const CheckIcon = () => icon("icon-check");
const ShieldIcon = () => icon("icon-shield");
const BackIcon = () => icon("icon-arrow-left");
const ChevronIcon = () => icon("icon-chevron");

function icon(id: string) {
  return `<svg aria-hidden="true"><use href="#${id}"></use></svg>`;
}

document.body.insertAdjacentHTML(
  "beforeend",
  `<svg class="icon-defs" xmlns="http://www.w3.org/2000/svg">
    <symbol id="icon-file-up" viewBox="0 0 24 24"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M12 12v6"/><path d="m15 15-3-3-3 3"/></symbol>
    <symbol id="icon-search" viewBox="0 0 24 24"><path d="m21 21-4.3-4.3"/><circle cx="11" cy="11" r="8"/></symbol>
    <symbol id="icon-wrench" viewBox="0 0 24 24"><path d="M14.7 6.3a4 4 0 0 0-5 5L3 18l3 3 6.7-6.7a4 4 0 0 0 5-5l-2.4 2.4-2.8-2.8z"/></symbol>
    <symbol id="icon-download" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></symbol>
    <symbol id="icon-json" viewBox="0 0 24 24"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 12a2 2 0 0 0-2 2v1a2 2 0 0 1-2 2 2 2 0 0 1 2 2v1a2 2 0 0 0 2 2"/><path d="M14 12a2 2 0 0 1 2 2v1a2 2 0 0 0 2 2 2 2 0 0 0-2 2v1a2 2 0 0 1-2 2"/></symbol>
    <symbol id="icon-alert" viewBox="0 0 24 24"><path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></symbol>
    <symbol id="icon-check" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></symbol>
    <symbol id="icon-shield" viewBox="0 0 24 24"><path d="M20 13c0 5-3.5 7.5-7.7 8.9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></symbol>
    <symbol id="icon-arrow-left" viewBox="0 0 24 24"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></symbol>
    <symbol id="icon-chevron" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></symbol>
  </svg>`
);

render();
