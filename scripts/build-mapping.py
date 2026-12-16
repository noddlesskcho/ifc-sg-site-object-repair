"""Convert the CORENET X "CX Pilot Mapping" sheet into src/data/cx-mapping.json.

Usage:
    python scripts/build-mapping.py <industry-mapping.xlsx> [src/data/cx-mapping.json]

Only columns A-R are read; the unheaded columns after R are internal review notes.
The sheet's own inconsistencies are cleaned while converting:
  * property-set names that differ only in capital letters are merged;
  * exact duplicate rows are dropped;
  * "Please refer to property sets below" rows only record that a sub type exists.
"""

import json
import sys
from collections import Counter, OrderedDict, defaultdict
from pathlib import Path

import openpyxl

SHEET = "CX Pilot Mapping"
REFER_TEXT = "please refer to"


def clean(value):
    return "" if value is None else " ".join(str(value).split())


def split_list(value):
    text = clean(value)
    if not text or text.upper() in {"N.A", "N.A.", "NA"}:
        return []
    return [item.strip() for item in text.split(",") if item.strip()]


def accepted_values(value, property_type):
    items = split_list(value)
    if property_type == "Boolean":
        return []
    if len(items) == 1 and items[0].upper() in {"TRUE/FALSE", "TRUE / FALSE"}:
        return []
    return items


def canonical_names(names):
    """Pick one spelling for names that differ only in capital letters."""
    by_key = defaultdict(Counter)
    for name in names:
        by_key[name.lower()][name] += 1
    result = {}
    for key, spellings in by_key.items():
        def score(item):
            name, count = item
            # Prefer the conventional prefixes, then the most frequent spelling.
            prefix = name.startswith("SGPset_") or name.startswith("Pset_") or name.startswith("Qto_")
            return (prefix, count)
        result[key] = max(spellings.items(), key=score)[0]
    return result


def main():
    source = Path(sys.argv[1])
    output_path = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("src/data/cx-mapping.json")
    sheet = openpyxl.load_workbook(source, read_only=True, data_only=True)[SHEET]

    rows = []
    seen = set()
    for raw in sheet.iter_rows(min_row=2, values_only=True):
        cells = [clean(cell) for cell in raw[:18]]
        cells += [""] * (18 - len(cells))
        if not cells[2] or not cells[9]:
            continue
        key = tuple(cells[1:18])
        if key in seen:
            continue
        seen.add(key)
        rows.append(cells)

    pset_names = canonical_names(cells[11] for cells in rows if cells[11] and REFER_TEXT not in cells[11].lower())

    components = OrderedDict()
    for cells in rows:
        (_sn, agency, component, _parameter, _revit, archicad, _tekla, _obd, discipline,
         entity, sub_type, pset, prop, prop_type, unit, _material, accepted, _sample) = cells
        targets = components.setdefault(component, OrderedDict())
        target = targets.setdefault(entity, {
            "entity": entity,
            "subTypes": [],
            "agencies": [],
            "archicad": [],
            "disciplines": [],
            "properties": [],
        })
        sub_types = split_list(sub_type)
        for item in sub_types:
            if item not in target["subTypes"]:
                target["subTypes"].append(item)
        for field, value in (("agencies", agency), ("archicad", archicad), ("disciplines", discipline)):
            if value and value != "N.A" and value not in target[field]:
                target[field].append(value)
        if not pset or REFER_TEXT in pset.lower() or not prop or REFER_TEXT in prop.lower():
            continue
        property_set = pset_names[pset.lower()]
        existing = next((item for item in target["properties"] if item["propertySet"] == property_set and item["name"] == prop), None)
        if existing:
            for item in sub_types:
                if item not in existing["subTypes"]:
                    existing["subTypes"].append(item)
            continue
        target["properties"].append({
            "propertySet": property_set,
            "name": prop,
            "type": prop_type if prop_type and prop_type != "N.A" else "Label",
            "unit": unit if unit and unit != "N.A" else "",
            "accepted": accepted_values(accepted, prop_type),
            "subTypes": sub_types,
        })

    output = {
        "source": source.name,
        "sheet": SHEET,
        "components": [
            {"name": name, "targets": list(targets.values())}
            for name, targets in components.items()
        ],
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(output, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    property_count = sum(len(t["properties"]) for c in output["components"] for t in c["targets"])
    print(f"{len(rows)} rows, {len(output['components'])} components, {property_count} properties -> {output_path}")


if __name__ == "__main__":
    main()
