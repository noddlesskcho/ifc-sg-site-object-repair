import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { reclassifyTargetOptions } from "../src/mapping";
import { KEEP_AS_IS, applyReclassify, listReclassifyElements, listReclassifyEntities, previewReclassify, suggestionReason } from "../src/reclassify-engine";
import { parseStep } from "../src/step-parser";

const ROUTE = "Accessible Route|IfcSpace|*ACCESSIBLEROUTE";

// Modelled on an Archicad export: an accessible route drawn as a building element proxy.
function routeIfc(extra = "", status = "IFCLABEL('EXISTING')") {
  return `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');
FILE_NAME('Route.ifc','2026-12-16T00:00:00',(''),(''),'test','Vitest Exporter','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1= IFCPROJECT('PROJECT',$,'Project',$,$,$,$,$,#4);
#2= IFCOWNERHISTORY($,$,$,.ADDED.,$,$,$,0);
#3= IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
#4= IFCUNITASSIGNMENT((#3));
#10= IFCLOCALPLACEMENT($,$);
#11= IFCLOCALPLACEMENT(#10,$);
#12= IFCLOCALPLACEMENT(#10,$);
#20= IFCSHAPEREPRESENTATION($,'Body','Tessellation',());
#21= IFCPRODUCTDEFINITIONSHAPE($,$,(#20));
#22= IFCPRESENTATIONLAYERASSIGNMENT('- Accessibility Route.BCA_BP',$,(#20),$);
#30= IFCBUILDINGSTOREY('STOREY',#2,'1ST STOREY',$,$,#10,$,$,.ELEMENT.,0.);
#81= IFCBUILDINGELEMENTPROXY('ROUTE_A',#2,'Accessible Route',$,$,#11,#21,'TAG-A',.USERDEFINED.);
#82= IFCBUILDINGELEMENTPROXY('ROUTE_B',#2,'Accessible Route',$,$,#12,$,'TAG-B',.USERDEFINED.);
#83= IFCBUILDINGELEMENTPROXY('OTHER',#2,'Bench',$,$,#12,$,$,.USERDEFINED.);
#101= IFCRELCONTAINEDINSPATIALSTRUCTURE('CONTAIN',#2,$,$,(#81,#82,#83),#30);
#110= IFCMATERIAL('Accessibility Route -1500',$,$);
#94= IFCRELASSOCIATESMATERIAL('MAT',#2,$,$,(#81),#110);
#111= IFCCLASSIFICATIONREFERENCE($,'Accessible Route',$,$,$,$);
#95= IFCRELASSOCIATESCLASSIFICATION('CLASS',#2,'Archicad Classification',$,(#81),#111);
#120= IFCPROPERTYSINGLEVALUE('Reference',$,IFCLABEL('R1'),$);
#121= IFCPROPERTYSET('TYPE_PSET',#2,'Pset_BuildingElementProxyCommon',$,(#120));
#112= IFCBUILDINGELEMENTPROXYTYPE('TYPE',#2,'Railing Type',$,$,(#121),$,$,$,.USERDEFINED.);
#96= IFCRELDEFINESBYTYPE('TYPE_REL',#2,$,$,(#81),#112);
#131= IFCPROPERTYSINGLEVALUE('BarrierFreeAccessibility',$,IFCBOOLEAN(.T.),$);
#113= IFCPROPERTYSET('P1',#2,'SGPset_BuildingElementProxy',$,(#131));
#97= IFCRELDEFINESBYPROPERTIES('R1',#2,$,$,(#81),#113);
#132= IFCPROPERTYSINGLEVALUE('Length',$,IFCLENGTHMEASURE(8097.6),$);
#133= IFCPROPERTYSINGLEVALUE('Width',$,IFCLENGTHMEASURE(1500.),$);
#114= IFCPROPERTYSET('P2',#2,'SGPset_BuildingElementProxyDimension',$,(#132,#133));
#98= IFCRELDEFINESBYPROPERTIES('R2',#2,$,$,(#81),#114);
#182= IFCPROPERTYENUMERATION('PEnum_ElementStatus',(IFCLABEL('NEW'),IFCLABEL('EXISTING')),$);
#134= IFCPROPERTYENUMERATEDVALUE('Status',$,(${status}),#182);
#135= IFCPROPERTYSINGLEVALUE('LoadBearing',$,IFCBOOLEAN(.F.),$);
#115= IFCPROPERTYSET('P3',#2,'Pset_BuildingElementProxyCommon',$,(#134,#135));
#99= IFCRELDEFINESBYPROPERTIES('R3',#2,$,$,(#81),#115);
#136= IFCQUANTITYVOLUME('NetVolume',$,$,18.2,$);
#137= IFCQUANTITYLENGTH('Perimeter',$,$,19.2,$);
#116= IFCELEMENTQUANTITY('Q1',#2,'Qto_BuildingElementProxyQuantities',$,'Archicad BIM Base Quantities',(#136,#137));
#100= IFCRELDEFINESBYPROPERTIES('R4',#2,$,$,(#81),#116);
${extra}
ENDSEC;
END-ISO-10303-21;`;
}

function propertiesOf(text: string, id: number) {
  const model = parseStep(text);
  const result: Record<string, string> = {};
  for (const rel of model.records.values()) {
    if (rel.entity !== "IFCRELDEFINESBYPROPERTIES") continue;
    if (!new RegExp(`[(,]#${id}[,)]`).test(rel.args[4])) continue;
    const set = model.records.get(Number(rel.args[5].slice(1)))!;
    const listArg = set.entity === "IFCELEMENTQUANTITY" ? 5 : 4;
    for (const ref of set.args[listArg].slice(1, -1).split(",")) {
      const item = model.records.get(Number(ref.trim().slice(1)))!;
      result[`${set.args[2].slice(1, -1)}.${item.args[0].slice(1, -1)}`] = item.args.slice(2).join(",");
    }
  }
  return result;
}

describe("CX mapping data", () => {
  it("offers Accessible Route as IfcSpace USERDEFINED with ObjectType ACCESSIBLEROUTE", () => {
    const options = reclassifyTargetOptions();
    expect(options.map((option) => option.key)).toEqual([ROUTE]);
    expect(options[0].subType).toEqual({ raw: "*ACCESSIBLEROUTE", predefinedType: "USERDEFINED", objectType: "ACCESSIBLEROUTE" });
    expect(options[0].properties.map((property) => `${property.propertySet}.${property.name}`)).toEqual([
      "SGPset_Space.AmendmentStatus",
      "SGPset_SpaceDimension.Width",
      "SGPset_Space.BarrierFreeAccessibility",
      "SGPset_Space.Status"
    ]);
  });
});

describe("Element Reclassify selection", () => {
  it("lists only element entities, with counts", () => {
    expect(listReclassifyEntities(routeIfc())).toEqual([{ entity: "IFCBUILDINGELEMENTPROXY", label: "IfcBuildingElementProxy", count: 3 }]);
  });

  it("describes each element for filtering and suggests the ones named like the target", () => {
    const rows = listReclassifyElements(routeIfc(), "IFCBUILDINGELEMENTPROXY");
    const route = rows.find((row) => row.expressId === 81)!;
    expect(route).toMatchObject({
      name: "Accessible Route",
      classification: "Accessible Route",
      layer: "- Accessibility Route.BCA_BP",
      typeName: "Railing Type",
      material: "Accessibility Route -1500",
      storey: "1ST STOREY",
      tag: "TAG-A",
      predefinedType: "USERDEFINED"
    });
    expect(route.properties["SGPset_BuildingElementProxy.BarrierFreeAccessibility"]).toBe("TRUE");
    expect(suggestionReason(route, "Accessible Route")).toBe('Name contains "Accessible Route"');
    expect(suggestionReason(rows.find((row) => row.expressId === 83)!, "Accessible Route")).toBeUndefined();
  });
});

describe("Element Reclassify conversion", () => {
  it("converts a proxy to IfcSpace ACCESSIBLEROUTE and keeps every piece of information", () => {
    const text = routeIfc();
    const preview = previewReclassify(text, ROUTE, [81]);
    expect(preview.notFixed).toEqual([]);
    expect(preview.unanswered).toEqual([]);
    expect(preview.questions.map((question) => question.id)).toEqual(["fill|SGPset_Space|AmendmentStatus"]);
    expect(preview.questions[0].note).toMatch(/only for amendment submissions/);

    const result = applyReclassify(text, "Route.ifc", ROUTE, [81], {});
    expect(result.report.validation.passed).toBe(true);
    expect(result.ifcText).toContain("#81= IFCSPACE('ROUTE_A',#2,'Accessible Route',$,'ACCESSIBLEROUTE',#11,#21,$,.ELEMENT.,.USERDEFINED.,$);");
    const props = propertiesOf(result.ifcText, 81);
    expect(props).toEqual({
      "SGPset_Space.BarrierFreeAccessibility": "IFCBOOLEAN(.T.),$",
      "SGPset_Space.Status": "IFCLABEL('EXISTING'),$",
      "SGPset_Space.LoadBearing": "IFCBOOLEAN(.F.),$",
      "SGPset_Space.Reference": "IFCLABEL('R1'),$",
      "SGPset_Space.Tag": "IFCLABEL('TAG-A'),$",
      "SGPset_Space.TypeName": "IFCLABEL('Railing Type'),$",
      "SGPset_Space.Material": "IFCLABEL('Accessibility Route -1500'),$",
      "SGPset_SpaceDimension.Width": "IFCLENGTHMEASURE(1500.),$",
      "SGPset_SpaceDimension.Length": "IFCLENGTHMEASURE(8097.6),$",
      "Qto_SpaceBaseQuantities.NetVolume": "$,18.2,$",
      "Qto_BuildingElementProxyQuantities.Perimeter": "$,19.2,$"
    });
    // Spaces are aggregated, not contained; the other elements stay contained.
    expect(result.ifcText).toContain("#101= IFCRELCONTAINEDINSPATIALSTRUCTURE('CONTAIN',#2,$,$,(#82,#83),#30);");
    expect(result.ifcText).toMatch(/IFCRELAGGREGATES\('[^']+',#2,\$,\$,#30,\(#81\)\);/);
    // Links IfcSpace does not allow are gone; the type, material and classification records stay.
    expect(result.ifcText).not.toContain("'MAT'");
    expect(result.ifcText).not.toContain("'TYPE_REL'");
    expect(result.ifcText).toContain("#110= IFCMATERIAL('Accessibility Route -1500',$,$);");
    expect(result.ifcText).toContain("#112= IFCBUILDINGELEMENTPROXYTYPE(");
    expect(result.ifcText).toContain("#121= IFCPROPERTYSET('TYPE_PSET'");
    expect(result.ifcText).toContain("#95= IFCRELASSOCIATESCLASSIFICATION('CLASS',#2,'Archicad Classification',$,(#81),#111);");
    // The old proxy sets are removed only after their content was copied.
    expect(result.ifcText).not.toContain("'SGPset_BuildingElementProxy'");
    expect(result.ifcText).not.toContain("'Pset_BuildingElementProxyCommon',$,(#134");
    expect(result.report.converted[0].moves).toContainEqual({ from: "SGPset_BuildingElementProxyDimension.Length", to: "SGPset_SpaceDimension.Length = 8097.6" });
  });

  it("writes AmendmentStatus only when the user gives a value", () => {
    const result = applyReclassify(routeIfc(), "Route.ifc", ROUTE, [81], { "fill|SGPset_Space|AmendmentStatus": "Added" });
    expect(propertiesOf(result.ifcText, 81)["SGPset_Space.AmendmentStatus"]).toBe("IFCLABEL('Added'),$");
    expect(result.report.validation.passed).toBe(true);
  });

  it("keeps a Status that matches the COP in any capital letters, without asking", () => {
    const preview = previewReclassify(routeIfc("", "IFCLABEL('existing')"), ROUTE, [81]);
    expect(preview.questions.some((question) => question.kind === "mismatch")).toBe(false);
    const result = applyReclassify(routeIfc("", "IFCLABEL('existing')"), "Route.ifc", ROUTE, [81], {});
    expect(propertiesOf(result.ifcText, 81)["SGPset_Space.Status"]).toBe("IFCLABEL('existing'),$");
  });

  it("asks about a Status that does not match the COP and never changes it without an answer", () => {
    const text = routeIfc("", "IFCLABEL('NEW')");
    const preview = previewReclassify(text, ROUTE, [81]);
    const question = preview.questions.find((item) => item.kind === "mismatch")!;
    expect(question).toMatchObject({ property: "Status", existingValue: "NEW", required: true, options: ["Existing", "Proposed", "Demolished"] });
    expect(question.message).toContain("does not match the COP requirements");
    expect(preview.unanswered).toEqual([question.id]);

    const unanswered = applyReclassify(text, "Route.ifc", ROUTE, [81], {});
    expect(unanswered.report.converted).toEqual([]);
    expect(unanswered.report.notFixed[0].reason).toMatch(/need an answer/);
    expect(unanswered.ifcText).toContain("#81= IFCBUILDINGELEMENTPROXY(");

    const kept = applyReclassify(text, "Route.ifc", ROUTE, [81], { [question.id]: KEEP_AS_IS });
    expect(propertiesOf(kept.ifcText, 81)["SGPset_Space.Status"]).toBe("IFCLABEL('NEW'),$");

    const picked = applyReclassify(text, "Route.ifc", ROUTE, [81], { [question.id]: "Proposed" });
    const props = propertiesOf(picked.ifcText, 81);
    expect(props["SGPset_Space.Status"]).toBe("IFCLABEL('Proposed'),$");
    // The old value is not lost: it is kept under a name that shows where it came from.
    expect(props["SGPset_Space.Status (Pset_BuildingElementProxyCommon)"]).toBe("(IFCLABEL('NEW')),#182");
    expect(picked.report.validation.passed).toBe(true);
  });

  it("keeps a value that cannot be converted when the user leaves the question blank", () => {
    const text = routeIfc().replace("IFCLENGTHMEASURE(1500.)", "IFCLABEL('1500mm')");
    const preview = previewReclassify(text, ROUTE, [81]);
    expect(preview.questions.find((item) => item.kind === "unconvertible")).toMatchObject({ property: "Width", existingValue: "1500mm", required: false });
    const blank = applyReclassify(text, "Route.ifc", ROUTE, [81], {});
    const props = propertiesOf(blank.ifcText, 81);
    expect(props["SGPset_Space.Width"]).toBe("IFCLABEL('1500mm'),$");
    expect(props["SGPset_SpaceDimension.Width"]).toBeUndefined();
    expect(blank.report.validation.passed).toBe(true);

    const typed = applyReclassify(text, "Route.ifc", ROUTE, [81], { "convert|SGPset_SpaceDimension|Width|1500mm": "1500" });
    expect(propertiesOf(typed.ifcText, 81)["SGPset_SpaceDimension.Width"]).toBe("IFCLENGTHMEASURE(1500.),$");
  });

  it("copies a property set shared with an element that is not converted", () => {
    const text = routeIfc().replace("#97= IFCRELDEFINESBYPROPERTIES('R1',#2,$,$,(#81),#113);", "#97= IFCRELDEFINESBYPROPERTIES('R1',#2,$,$,(#81,#83),#113);");
    const result = applyReclassify(text, "Route.ifc", ROUTE, [81], {});
    expect(result.report.validation.passed).toBe(true);
    expect(result.ifcText).toContain("#97= IFCRELDEFINESBYPROPERTIES('R1',#2,$,$,(#83),#113);");
    expect(result.ifcText).toContain("#113= IFCPROPERTYSET('P1',#2,'SGPset_BuildingElementProxy',$,(#131));");
    expect(propertiesOf(result.ifcText, 81)["SGPset_Space.BarrierFreeAccessibility"]).toBe("IFCBOOLEAN(.T.),$");
  });

  it("keeps a value once when the element and its type hold the same name and value", () => {
    const text = routeIfc().replace("#135= IFCPROPERTYSINGLEVALUE('LoadBearing',$,IFCBOOLEAN(.F.),$);", "#135= IFCPROPERTYSINGLEVALUE('Reference',$,IFCLABEL('R1'),$);");
    const result = applyReclassify(text, "Route.ifc", ROUTE, [81], {});
    const references = Object.keys(propertiesOf(result.ifcText, 81)).filter((key) => key.includes("Reference"));
    expect(references).toEqual(["SGPset_Space.Reference"]);
  });

  it("puts elements of one storey under one aggregation link", () => {
    const result = applyReclassify(routeIfc(), "Route.ifc", ROUTE, [81, 82], {});
    expect(result.report.converted.map((item) => item.expressId)).toEqual([81, 82]);
    expect(result.ifcText.match(/IFCRELAGGREGATES\('[^']+',#2,\$,\$,#30,\(#81,#82\)\);/g)).toHaveLength(1);
    expect(result.ifcText).toContain("#101= IFCRELCONTAINEDINSPATIALSTRUCTURE('CONTAIN',#2,$,$,(#83),#30);");
    expect(result.report.validation.passed).toBe(true);
  });

  it("leaves an element it cannot convert safely untouched and still converts the others", () => {
    const text = routeIfc(`#140= IFCOPENINGELEMENT('OPEN',#2,'Opening',$,$,#12,$,$,.OPENING.);
#141= IFCRELVOIDSELEMENT('VOID',#2,$,$,#82,#140);`);
    const result = applyReclassify(text, "Route.ifc", ROUTE, [81, 82], {});
    expect(result.report.converted.map((item) => item.expressId)).toEqual([81]);
    expect(result.report.notFixed).toEqual([expect.objectContaining({ expressId: 82, reason: expect.stringContaining("IfcRelVoidsElement") })]);
    expect(result.ifcText).toContain("#82= IFCBUILDINGELEMENTPROXY('ROUTE_B'");
    expect(result.report.validation.passed).toBe(true);
  });

  it("refuses targets that are not switched on in this release", () => {
    expect(() => previewReclassify(routeIfc(), "Tank|IfcTank|N.A", [81])).toThrow(/Unknown or disabled target/);
  });
});

const SUPPLIED_BFA = "C:/Users/ISS/Downloads/BFA.ifc";

describe.skipIf(!existsSync(SUPPLIED_BFA))("supplied BFA.ifc", () => {
  it("converts the Archicad accessible route and passes the checks", () => {
    const text = readFileSync(SUPPLIED_BFA, "utf8");
    const rows = listReclassifyElements(text, "IFCBUILDINGELEMENTPROXY");
    const route = rows.find((row) => suggestionReason(row, "Accessible Route"))!;
    expect(route.expressId).toBe(81);
    const result = applyReclassify(text, "BFA.ifc", ROUTE, [81], {});
    expect(result.report.validation.passed).toBe(true);
    const props = propertiesOf(result.ifcText, 81);
    expect(props["SGPset_SpaceDimension.Width"]).toBe("IFCLENGTHMEASURE(1500.),$");
    expect(props["SGPset_SpaceDimension.Length"]).toMatch(/^IFCLENGTHMEASURE\(8097\.59/);
    expect(props["SGPset_Space.BarrierFreeAccessibility"]).toBe("IFCBOOLEAN(.T.),$");
    expect(props["SGPset_Space.Status"]).toBe("IFCLABEL('EXISTING'),$");
    expect(props["SGPset_Space.LoadBearing"]).toBe("IFCBOOLEAN(.F.),$");
  });
});
