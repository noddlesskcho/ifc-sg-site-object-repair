import mappingData from "./data/cx-mapping.json";

export interface MappingProperty {
  propertySet: string;
  name: string;
  /** Label, Boolean, Length, Real, Integer, Area, Volume, ... as written in the mapping. */
  type: string;
  unit: string;
  accepted: string[];
  /** Sub types this row applies to; empty means every sub type of the entity. */
  subTypes: string[];
}

export interface MappingTarget {
  entity: string;
  subTypes: string[];
  agencies: string[];
  archicad: string[];
  disciplines: string[];
  properties: MappingProperty[];
}

export interface MappingComponent {
  name: string;
  targets: MappingTarget[];
}

export interface CxMapping {
  source: string;
  sheet: string;
  components: MappingComponent[];
}

export const CX_MAPPING = mappingData as CxMapping;

/** Components switched on for Element Reclassify in this release. Each group is enabled after it has been tested. */
export const ENABLED_RECLASSIFY_COMPONENTS = ["Accessible Route"];

/** Target entities whose attribute layout and relationship rules the reclassify engine supports. */
export const SUPPORTED_RECLASSIFY_ENTITIES = new Set(["IFCSPACE"]);

export interface SubTypeChoice {
  /** The text in the mapping, e.g. "*ACCESSIBLEROUTE" or "STRAIGHT". */
  raw: string;
  predefinedType: string;
  objectType?: string;
}

/** `*NAME` means USERDEFINED with ObjectType NAME; `NAME` is the PredefinedType itself. */
export function parseSubType(raw: string): SubTypeChoice {
  const text = raw.trim();
  if (text.startsWith("*")) return { raw: text, predefinedType: "USERDEFINED", objectType: text.slice(1).trim() };
  return { raw: text, predefinedType: text.toUpperCase() };
}

export function targetKey(component: string, entity: string, subType: string) {
  return `${component}|${entity}|${subType}`;
}

export interface ReclassifyTargetOption {
  key: string;
  component: string;
  entity: string;
  subType: SubTypeChoice;
  properties: MappingProperty[];
}

/** Every component, entity and sub type combination that can be picked as a target in this release. */
export function reclassifyTargetOptions(mapping: CxMapping = CX_MAPPING, enabled = ENABLED_RECLASSIFY_COMPONENTS): ReclassifyTargetOption[] {
  const options: ReclassifyTargetOption[] = [];
  for (const component of mapping.components) {
    if (!enabled.includes(component.name)) continue;
    for (const target of component.targets) {
      if (!SUPPORTED_RECLASSIFY_ENTITIES.has(target.entity.toUpperCase())) continue;
      const subTypes = target.subTypes.length ? target.subTypes : ["N.A"];
      for (const raw of subTypes) {
        const subType = raw === "N.A" ? { raw, predefinedType: "NOTDEFINED" } : parseSubType(raw);
        const properties = target.properties.filter((property) => property.subTypes.length === 0 || property.subTypes.includes(raw));
        options.push({ key: targetKey(component.name, target.entity, raw), component: component.name, entity: target.entity, subType, properties });
      }
    }
  }
  return options;
}

export function findReclassifyTarget(key: string, mapping: CxMapping = CX_MAPPING): ReclassifyTargetOption | undefined {
  return reclassifyTargetOptions(mapping).find((option) => option.key === key);
}

/** The property set the mapping names for a property of an entity, e.g. IfcStairFlight Status -> SGPset_StairFlight. */
export function mappingPropertySet(entity: string, propertyName: string, fallback: string, component?: string): string {
  const wanted = entity.toUpperCase();
  for (const item of CX_MAPPING.components) {
    if (component && item.name !== component) continue;
    for (const target of item.targets) {
      if (target.entity.toUpperCase() !== wanted) continue;
      const property = target.properties.find((candidate) => candidate.name === propertyName);
      if (property) return property.propertySet;
    }
  }
  return fallback;
}

/** Accepted values the mapping lists for a property of an entity. */
export function mappingAcceptedValues(entity: string, propertyName: string, component?: string): string[] {
  const wanted = entity.toUpperCase();
  for (const item of CX_MAPPING.components) {
    if (component && item.name !== component) continue;
    for (const target of item.targets) {
      if (target.entity.toUpperCase() !== wanted) continue;
      const property = target.properties.find((candidate) => candidate.name === propertyName && candidate.accepted.length);
      if (property) return property.accepted;
    }
  }
  return [];
}

/** The checker compares spelling but not capital letters. */
export function matchAccepted(value: string, accepted: string[]): string | undefined {
  const wanted = value.trim().toLowerCase();
  return accepted.find((item) => item.trim().toLowerCase() === wanted);
}

export const AMENDMENT_STATUS_NOTE =
  "AmendmentStatus is only for amendment submissions. If your project is an amendment submission, choose a value. Otherwise leave it blank.";

export const STATUS_NOTE =
  "For normal components and elements you do not need to fill in Status. Fill it in only when you need to tell the agency that an element, design or component is existing, proposed and so on, for example NParks planting: Existing, Proposed, To be Removed, To be Transplanted.";
