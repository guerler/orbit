import { GalaxyValidationError } from "@galaxyproject/galaxy-ops/browser";

export type Mate = "forward" | "reverse" | "unpaired";
export type Value = string | number | boolean | null;

/** A sample sheet column, as Galaxy's `column_definitions` describe it. */
export interface Column {
  name: string;
  type: "string" | "int" | "float" | "boolean" | "element_identifier";
  optional?: boolean;
  description?: string;
  restrictions?: Value[];
}

/**
 * One dataset's place in a collection, as Galaxy's rule builder puts it: its identifier at each
 * list level, outermost first, its mate and the tags its element carries.
 */
export interface ElementRow {
  dataset: string;
  identifiers: string[];
  mate?: Mate;
  tags?: string[];
  columns?: Record<string, Value>;
}

export interface Element {
  name: string;
  src: string;
  id?: string;
  tags?: string[];
  collection_type?: string;
  element_identifiers?: Element[];
}

export interface Planned {
  structure: string;
  rows: ElementRow[];
  elements: Element[];
  column_definitions?: (Column & { optional: boolean })[];
  sheet?: Record<string, Value[]>;
}

const MATES: Mate[] = ["forward", "reverse", "unpaired"];
export const NAME_SAMPLE = 10;

/** Up to ten names after a label and their count, for messages. */
export const listed = (label: string, names: string[]) =>
  names.length
    ? ` ${label} (${names.length}): ${names.slice(0, NAME_SAMPLE).join(", ")}` +
      `${names.length > NAME_SAMPLE ? ", ..." : ""}.`
    : "";

export const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const repeated = (values: string[]) => [
  ...new Set(values.filter((value, index) => values.indexOf(value) !== index)),
];

const path = (row: ElementRow) => row.identifiers.join("/");

/** Rows by their first value under `key`, in the order the values first appear. */
function grouped(rows: ElementRow[], key: (row: ElementRow) => string): [string, ElementRow[]][] {
  const groups = new Map<string, ElementRow[]>();
  for (const row of rows) {
    groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  }
  return [...groups];
}

/**
 * The collection type rows describe: a list per identifier level, then the kind of mates; a
 * sample sheet in place of the list when the rows fill columns.
 */
export function described(rows: ElementRow[], sheet = false): string {
  const depth = rows[0]?.identifiers.length ?? 1;
  const leaf = !rows.some((row) => row.mate)
    ? ""
    : rows.some((row) => row.mate === "unpaired")
      ? "paired_or_unpaired"
      : "paired";
  const lists = Array(depth).fill("list");
  if (sheet) {
    lists[0] = "sample_sheet";
  }
  return [...lists, leaf].filter(Boolean).join(":");
}

const COLUMN_NAME = /^[\w\- ?]*$/;
const fits: Record<Column["type"], (value: Value) => boolean> = {
  string: (value) => typeof value === "string",
  int: (value) => Number.isInteger(value),
  float: (value) => typeof value === "number",
  boolean: (value) => typeof value === "boolean",
  element_identifier: (value) => typeof value === "string",
};

/** Problems with sample sheet columns and the values each element gives them. */
function sheetProblems(columns: Column[], elements: [string, ElementRow[]][]): string[] {
  const problems: string[] = [];
  const names = columns.map((column) => column.name);
  const badNames = names.filter((name) => !name.trim() || !COLUMN_NAME.test(name));
  if (badNames.length) {
    problems.push(
      "Column names take letters, digits, spaces, '-', '_' and '?'." + listed("Columns", badNames),
    );
  }
  const twice = repeated(names);
  if (twice.length) {
    problems.push("Column names must be unique." + listed("Repeated", twice));
  }
  const identifiers = new Set(elements.map(([name]) => name));
  const found = new Map<string, string[]>();
  const note = (problem: string, element: string) =>
    found.set(problem, [...(found.get(problem) ?? []), element]);
  for (const [element, group] of elements) {
    const given = group.map((row) => row.columns ?? {});
    for (const name of new Set(given.flatMap((values) => Object.keys(values)))) {
      if (!names.includes(name)) {
        note(`No column is named ${JSON.stringify(name)}.`, element);
      } else if (
        new Set(given.filter((v) => name in v).map((v) => JSON.stringify(v[name]))).size > 1
      ) {
        note(`The rows of one element give ${JSON.stringify(name)} different values.`, element);
      }
    }
    for (const column of columns) {
      const value = given.find((values) => column.name in values)?.[column.name] ?? null;
      if (value === null) {
        if (!column.optional) {
          note(`Column ${JSON.stringify(column.name)} needs a value.`, element);
        }
      } else if (!fits[column.type](value)) {
        note(`Column ${JSON.stringify(column.name)} takes ${column.type} values.`, element);
      } else if (column.type === "element_identifier" && !identifiers.has(String(value))) {
        note(`Column ${JSON.stringify(column.name)} names an element of this sheet.`, element);
      } else if (column.restrictions && !column.restrictions.includes(value)) {
        note(
          `Column ${JSON.stringify(column.name)} takes one of ` +
            `${column.restrictions.map((r) => JSON.stringify(r)).join(", ")}.`,
          element,
        );
      }
    }
  }
  for (const [problem, where] of found) {
    problems.push(problem + listed("Elements", where));
  }
  return problems;
}

/**
 * The collection rows describe, checked as Galaxy checks element identifiers: the same number of
 * identifiers in every row, no dataset twice, mates on every row or none, and within each
 * element one dataset, a forward and a reverse, or for paired_or_unpaired a single unpaired one.
 * The type follows from the rows; a requested type must be the one they describe. `label` names
 * a dataset in messages and pairs.
 */
export function planRows(
  rows: ElementRow[],
  structure: string | null | undefined,
  label: (id: string) => string,
  columns?: Column[] | null,
): Planned {
  const problems: string[] = [];
  const depths = [...new Set(rows.map((row) => row.identifiers.length))];
  if (depths.length > 1) {
    problems.push(
      "Every row needs the same number of identifiers, one per list level." +
        listed(
          "Rows",
          rows.map((row) => `${label(row.dataset)} ${JSON.stringify(row.identifiers)}`),
        ),
    );
  }
  const blank = rows.filter((row) => row.identifiers.some((name) => !String(name).trim()));
  if (blank.length) {
    problems.push(
      "Identifiers cannot be empty." +
        listed(
          "Rows",
          blank.map((row) => label(row.dataset)),
        ),
    );
  }
  const untagged = rows.filter((row) => (row.tags ?? []).some((tag) => !String(tag).trim()));
  if (untagged.length) {
    problems.push(
      "Tags cannot be empty." +
        listed(
          "Rows",
          untagged.map((row) => label(row.dataset)),
        ),
    );
  }
  const twice = repeated(rows.map((row) => row.dataset));
  if (twice.length) {
    problems.push("A dataset can be placed once." + listed("Placed twice", twice.map(label)));
  }
  const mated = rows.some((row) => row.mate);
  if (mated && rows.some((row) => !row.mate)) {
    problems.push(
      "Either every row names its mate or none does." +
        listed(
          "Without a mate",
          rows.filter((row) => !row.mate).map((row) => label(row.dataset)),
        ),
    );
  }
  const sheet = Boolean(columns?.length) || Boolean(structure?.startsWith("sample_sheet"));
  if (!sheet && rows.some((row) => row.columns && Object.keys(row.columns).length)) {
    problems.push("Rows fill columns only in a sample sheet; define its columns.");
  }
  if (sheet && depths.some((depth) => depth !== 1)) {
    problems.push("A sample sheet takes one identifier per row, the element's name.");
  }
  const seen = described(rows, sheet);
  const widened = Boolean(structure) && structure === seen.replace(/paired$/, "paired_or_unpaired");
  const shape = widened ? structure! : seen;
  const depth = depths.length === 1 ? depths[0] : 1;
  if (rows.length && depth === 0 && shape !== "paired") {
    problems.push("Rows without identifiers form a single pair: one forward and one reverse row.");
  }
  if (rows.length && structure && structure !== "auto" && structure !== shape) {
    problems.push(
      `collection_type is ${JSON.stringify(structure)}, but the rows describe a ${shape || "list"} collection.`,
    );
  }
  const leaves = grouped(rows, path);
  if (mated) {
    const unpaired = shape.endsWith("paired_or_unpaired");
    const incomplete = leaves.filter(([, group]) => {
      const mates = group.map((row) => row.mate).sort();
      const pair = mates.join() === "forward,reverse";
      return !(pair || (unpaired && mates.join() === "unpaired"));
    });
    if (incomplete.length) {
      problems.push(
        (unpaired
          ? "Each element needs one forward and one reverse row, or one unpaired row."
          : "Each element needs exactly one forward and one reverse row.") +
          listed(
            "Elements",
            incomplete.map(([name]) => name || "(the pair)"),
          ),
      );
    }
  } else {
    const duplicated = repeated(rows.map(path));
    if (duplicated.length) {
      problems.push("Identifiers must be unique." + listed("Repeated", duplicated));
    }
  }
  if (sheet && depth === 1 && !problems.length) {
    problems.push(...sheetProblems(columns ?? [], leaves));
  }
  if (problems.length) {
    throw new GalaxyValidationError(`The elements do not form a collection. ${problems.join(" ")}`);
  }

  const parts = shape.split(":");
  const tagged = (row: ElementRow) => (row.tags?.length ? { tags: [...row.tags] } : {});
  const dataset = (name: string, row: ElementRow): Element => ({
    name,
    src: "hda",
    id: row.dataset,
    ...tagged(row),
  });
  const mates = (group: ElementRow[]) =>
    MATES.flatMap((mate) => group.filter((row) => row.mate === mate)).map((row) =>
      dataset(row.mate!, row),
    );
  const level = (members: ElementRow[], at: number): Element[] =>
    grouped(members, (row) => row.identifiers[at]).map(([name, group]) =>
      at < depth - 1
        ? {
            name,
            src: "new_collection",
            collection_type: parts.slice(at + 1).join(":"),
            element_identifiers: level(group, at + 1),
          }
        : mated
          ? {
              name,
              src: "new_collection",
              collection_type: parts[depth],
              element_identifiers: mates(group),
            }
          : dataset(name, group[0]),
    );
  const elements = depth === 0 ? mates(rows) : level(rows, 0);
  const definitions = (columns ?? []).map((column) => ({
    ...column,
    optional: Boolean(column.optional),
  }));
  return {
    structure: shape,
    rows,
    elements,
    ...(sheet && definitions.length
      ? {
          column_definitions: definitions,
          sheet: Object.fromEntries(
            leaves.map(([name, group]) => [
              name,
              definitions.map(
                (column) =>
                  group.find((row) => row.columns && column.name in row.columns)?.columns?.[
                    column.name
                  ] ?? null,
              ),
            ]),
          ),
        }
      : {}),
  };
}

/** The datasets elements place, in element order. */
export function placed(elements: Element[]): string[] {
  return elements.flatMap((element) =>
    element.element_identifiers ? placed(element.element_identifiers) : [element.id!],
  );
}
