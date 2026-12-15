import { GalaxyValidationError } from "@galaxyproject/galaxy-ops/browser";

import {
  byCodePoint,
  planRows,
  repeated,
  type Column,
  type ElementRow,
  type Mate,
  type Planned,
} from "./collection-rows";

type Dataset = Record<string, any>;

/** What inference reads from one dataset's name. */
interface Row {
  dataset: Dataset;
  dirs: string[];
  file: string;
  named: string;
  sample: string;
  outer?: string;
  mate?: Mate;
  marker?: string;
  explicit: boolean;
  reads: boolean;
}

/** A plan, and what inference left out of it or found unclear. */
export type Grouping = Planned & {
  inferred: boolean;
  unmatched: string[];
  /** Unpaired datasets of the pairs' own datatypes, which paired_or_unpaired would keep. */
  unpaired_peers: number;
  out_of_scope: string[];
  ambiguity: { duplicate_mates: string[]; mixed_markers: string[] };
};

/** A mate marker is its own segment. */
const EXPLICIT_MATE = /^(?:R|read)([12])$/i;
const WORD_MATE = /^(?:(forward|fwd)|(reverse|rev))$/i;
const WEAK_MATE = /^([12FR])$/;
const READS = /\.(?:fastq|fq)(?:\.(?:gz|bz2))?$/i;
const SEP = /[._\-\s]+/;
const PIECES = /([._\-\s]+)/;
const COMPRESSION = [".gz", ".bz2", ".zip"];
/** File extensions stripped from names besides the dataset's own datatype. */
const EXTENSIONS = new Set([
  ...["fastq", "fq", "fasta", "fa", "fna", "faa", "txt", "tsv", "csv", "tabular", "json"],
  ...["gff", "gff3", "gtf", "bed", "vcf", "bam", "sam", "cram", "mzml", "h5ad"],
  ...["fastqsanger", "fastqillumina", "fastqsolexa", "fastqcssanger"],
]);

const contentType = (d: Dataset) =>
  "history_content_type" in d ? d.history_content_type : "dataset";

/** (directories, filename) for an archive member. */
function parts(name: unknown): [string[], string] {
  const segments = String(name)
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "")
    .split("/");
  const base = segments.pop() as string;
  return [segments, base];
}

/** A name without its compression and its file extension, as Galaxy's builders name elements. */
export function stem(name: string, datatype?: string): string {
  const compression = COMPRESSION.find((ext) => name.toLowerCase().endsWith(ext));
  const out = compression ? name.slice(0, -compression.length) : name;
  const dot = out.lastIndexOf(".");
  const extension = out.slice(dot + 1).toLowerCase();
  const own = String(datatype || "")
    .toLowerCase()
    .replace(/\.(gz|bz2)$/, "");
  return dot > 0 && (extension === own || EXTENSIONS.has(extension)) ? out.slice(0, dot) : out;
}

/** The name without one of its segments and the separator before it, other separators kept. */
function without(name: string, index: number): string {
  const pieces = name.split(PIECES);
  pieces.splice(index === 0 ? 0 : 2 * index - 1, 2);
  return pieces.join("");
}

/** [mate, explicit, marker] for one path segment. */
function mateOf(segment: string): [Mate | undefined, boolean, string | undefined] {
  let m = EXPLICIT_MATE.exec(segment);
  if (m) {
    return [m[1] === "1" ? "forward" : "reverse", true, "R1/R2"];
  }
  m = WORD_MATE.exec(segment);
  if (m) {
    return [m[1] ? "forward" : "reverse", true, "forward/reverse"];
  }
  m = WEAK_MATE.exec(segment);
  if (m) {
    const digit = /\d/.test(m[1]);
    return [m[1] === "1" || m[1] === "F" ? "forward" : "reverse", false, digit ? "1/2" : "F/R"];
  }
  return [undefined, false, undefined];
}

/** [sample, mate, explicit, marker] for a read name; a caller's pattern counts as explicit evidence. */
function splitMate(
  name: string,
  datatype?: string,
  pattern?: RegExp,
  path?: string,
): [string, Mate | undefined, boolean, string | undefined] {
  const base = stem(name, datatype);
  if (pattern) {
    const found = pattern.exec(path ?? name);
    if (!found) {
      return [base, undefined, false, undefined];
    }
    const groups = found.groups ?? {};
    if (groups.mate === undefined) {
      const [sample, mate, explicit, marker] = splitMate(name, datatype);
      return [groups.sample || sample, mate, explicit, marker];
    }
    return [groups.sample || base, mateOf(groups.mate)[0], true, "sample_regex"];
  }
  const segments = base.split(SEP);
  // An explicit marker outranks a bare 1/2, which is then a run number; never the first
  // segment for a bare 1/2: a leading digit is a sample number.
  for (const strict of [true, false]) {
    for (let i = segments.length - 1; i >= 0; i--) {
      const [mate, explicit, marker] = mateOf(segments[i]);
      if (mate && explicit === strict && (explicit || i > 0)) {
        return [without(base, i), mate, explicit, marker];
      }
    }
  }
  return [base, undefined, false, undefined];
}

/** The caller's Python-style pattern as a RegExp. */
function compile(sampleRegex?: string): RegExp | undefined {
  if (!sampleRegex) {
    return undefined;
  }
  try {
    return new RegExp(sampleRegex.replaceAll("(?P<", "(?<").replace(/\(\?P=(\w+)\)/g, "\\k<$1>"));
  } catch (exc) {
    throw new GalaxyValidationError(
      `sample_regex is not a valid regular expression: ${(exc as Error).message}`,
    );
  }
}

/** Values prefixed by their directories where `key` collides. */
function qualified(rows: Row[], value: (row: Row) => string, key = value): string[] {
  const keys = rows.map(key);
  const unique = new Set(keys).size === keys.length;
  return rows.map((r) => (unique ? value(r) : [...r.dirs, value(r)].join("_")));
}

/** What each name says: its sample, mate and, with an `outer` group, its outer list. */
function identify(datasets: Dataset[], pattern?: RegExp): Row[] {
  const rows = datasets.map((d): Row => {
    const raw = String(d.name || d.id);
    const [dirs, base] = parts(raw);
    const datatype = d.extension ? String(d.extension) : undefined;
    const path = raw.replaceAll("\\", "/");
    const [sample, mate, explicit, marker] = splitMate(base, datatype, pattern, path);
    return {
      dataset: d,
      dirs,
      file: base,
      named: stem(base, datatype),
      sample,
      outer: pattern?.exec(path)?.groups?.outer,
      mate,
      marker,
      explicit,
      reads: d.extension ? String(d.extension).startsWith("fastq") : READS.test(base),
    };
  });
  const samples = qualified(
    rows,
    (r) => r.sample,
    (r) => JSON.stringify([r.outer ?? null, r.sample, r.mate ?? null]),
  );
  const files = qualified(rows, (r) => r.file);
  return rows.map((r, i) => ({ ...r, sample: samples[i], file: files[i] }));
}

/** Python's fnmatch: a shell glob over the whole name. */
function fnmatch(name: string, glob: string): boolean {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      out += ".*";
    } else if (c === "?") {
      out += ".";
    } else if (c === "[") {
      let start = i + 1;
      start += glob[start] === "!" ? 1 : 0;
      start += glob[start] === "]" ? 1 : 0;
      const close = glob.indexOf("]", start);
      if (close === -1) {
        out += "\\[";
        continue;
      }
      let body = glob.slice(i + 1, close).replaceAll("\\", "\\\\");
      body = body.startsWith("!") ? `^${body.slice(1)}` : body.startsWith("^") ? `\\${body}` : body;
      out += `[${body}]`;
      i = close;
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`, "s").test(name);
}

const matches = (name: string, include?: string) =>
  !include || include === "*" || fnmatch(name, include);

export interface GroupOptions {
  datasets?: Dataset[];
  structure?: string | null;
  include?: string | null;
  sampleRegex?: string | null;
}

/**
 * Partition datasets into collection elements plus whatever did not fit.
 *
 * `auto` pairs only on evidence: an explicit marker (R1/read2/forward) on its own, a bare
 * 1/2 or F/R when both mates are reads or once a second sample shows the same convention.
 * Elements keep the order of `datasets`, a pair the place of its first mate. Names give one
 * list level, two with an `outer` group in `sampleRegex`; the requested type's last part says
 * whether to pair, and a bare `paired` asks for one pair.
 */
export function groupDatasets({
  datasets = [],
  structure,
  include,
  sampleRegex,
}: GroupOptions = {}): Grouping {
  const pattern = compile(sampleRegex ?? undefined);
  const levels = pattern && /\(\?<outer>/.test(pattern.source) ? 2 : 1;
  const asked = structure || "auto";
  const askedParts = asked.split(":");
  const last = askedParts[askedParts.length - 1];
  const leaf =
    asked === "auto" ? "auto" : ["paired", "paired_or_unpaired"].includes(last) ? last : "list";
  const depth = askedParts.length - (["auto", "list"].includes(leaf) ? 0 : 1);
  if (asked.startsWith("sample_sheet")) {
    throw new GalaxyValidationError("A sample sheet takes its rows from elements.");
  }
  const known = askedParts.every(
    (part, n) => part === "list" || (n === askedParts.length - 1 && leaf !== "list"),
  );
  if (asked !== "auto" && !known) {
    throw new GalaxyValidationError(
      `collection_type ${JSON.stringify(asked)} is not one this builds from names: lists, ` +
        "ending in paired or paired_or_unpaired for pairs. Give elements row by row for other types.",
    );
  }
  if (asked !== "auto" && depth !== levels && !(depth === 0 && levels === 1)) {
    throw new GalaxyValidationError(
      `collection_type ${JSON.stringify(asked)} has ${depth} list level(s), but names give ` +
        `${levels}${levels === 1 ? ", or 2 with an `outer` group in sample_regex" : ""}. ` +
        "Give elements row by row for other types.",
    );
  }
  const identified = identify(datasets || [], pattern);

  // A history holding a collection lists the collection too.
  const inScope: Row[] = [];
  const outOfScope: Row[] = [];
  for (const row of identified) {
    const isDataset = contentType(row.dataset) === "dataset";
    const placed = levels === 1 || row.outer !== undefined;
    const name = parts(row.dataset.name || "")[1];
    (isDataset && placed && matches(name, include ?? undefined) ? inScope : outOfScope).push(row);
  }

  const key = (r: Row) => JSON.stringify([r.outer ?? null, r.sample]);
  const pairs = new Map<string, Map<Mate, Row[]>>();
  for (const r of inScope.filter((r) => r.mate)) {
    const mates = pairs.get(key(r)) ?? new Map<Mate, Row[]>();
    pairs.set(key(r), mates);
    mates.set(r.mate!, [...(mates.get(r.mate!) ?? []), r]);
  }

  // Exactly one dataset per mate, or the marker was a run number rather than a mate.
  const complete = new Map<string, Map<Mate, Row>>();
  for (const [sample, mates] of pairs) {
    if (mates.size === 2 && [...mates.values()].every((r) => r.length === 1)) {
      complete.set(sample, new Map([...mates].map(([mate, r]) => [mate, r[0]])));
    }
  }
  const paired = [...complete.values()].flatMap((m) => [...m.values()]);
  const name = (r: Row) => (r.outer === undefined ? r.sample : `${r.outer}/${r.sample}`);
  const ambiguity = {
    duplicate_mates: [...pairs.values()]
      .filter((mates) => [...mates.values()].some((r) => r.length > 1))
      .map((mates) => name([...mates.values()][0][0]))
      .sort(byCodePoint),
    mixed_markers: [...new Set(paired.map((r) => r.marker))]
      .filter((marker): marker is string => Boolean(marker))
      .sort(byCodePoint),
  };
  if (ambiguity.mixed_markers.length < 2) {
    ambiguity.mixed_markers = [];
  }
  const explicitSeen = paired.some((r) => r.explicit);
  const readsPaired = [...complete.values()].some((m) => [...m.values()].every((r) => r.reads));
  // Two independent guards: more than half the files of the paired files' datatypes sit in
  // complete pairs, so unrelated datasets in the history do not outvote them, and the marker
  // means what we think.
  const kind = (d: Dataset) => {
    const base = parts(d.name || "")[1];
    return String(d.extension || base.slice(stem(base).length).toLowerCase());
  };
  const pairedKinds = new Set(paired.map((r) => kind(r.dataset)));
  const peers = inScope.filter((r) => pairedKinds.has(kind(r.dataset))).length;
  const majority = complete.size * 2 > peers / 2;
  const evidenced = explicitSeen || readsPaired || complete.size >= 2;
  const left = inScope.filter((r) => !complete.has(key(r)));
  const unmatched = left.map((r) => r.file).sort(byCodePoint);

  const ids = (r: Row, single: string) => (r.outer === undefined ? [single] : [r.outer, r.sample]);
  const mates = (pair: Map<Mate, Row>, identifiers: string[]) =>
    (["forward", "reverse"] as const).map((mate): ElementRow => ({
      dataset: pair.get(mate)!.dataset.id,
      identifiers,
      mate,
    }));
  const pairing =
    leaf === "paired" ||
    leaf === "paired_or_unpaired" ||
    (leaf === "auto" && complete.size > 0 && majority && evidenced);
  let rows: ElementRow[];
  if (depth === 0) {
    if (complete.size !== 1 || unmatched.length) {
      throw new GalaxyValidationError(
        `A paired collection holds one forward and one reverse dataset, but the datasets in ` +
          `scope form ${complete.size} pair(s)` +
          (unmatched.length ? ` and leave ${unmatched.length} unpaired.` : ".") +
          " Select the two datasets with dataset_ids, or give elements.",
      );
    }
    rows = mates([...complete.values()][0], []);
  } else if (pairing) {
    const seen = new Set<string>();
    rows = inScope.flatMap((r): ElementRow[] => {
      const pair = complete.get(key(r));
      if (!pair) {
        return leaf === "paired_or_unpaired"
          ? [{ dataset: r.dataset.id, identifiers: ids(r, r.named), mate: "unpaired" }]
          : [];
      }
      if (seen.has(key(r))) {
        return [];
      }
      seen.add(key(r));
      return mates(pair, ids(r, r.sample));
    });
  } else {
    // Elements drop the extension unless that makes names collide.
    const stems = qualified(inScope, (r) => r.named);
    const names = repeated(stems).length ? inScope.map((r) => r.file) : stems;
    rows = inScope.map((r, i) => ({ dataset: r.dataset.id, identifiers: ids(r, names[i]) }));
  }
  const files = new Map(inScope.map((r) => [r.dataset.id, r.file]));
  const dropped = pairing && leaf !== "paired_or_unpaired";
  return {
    ...planRows(rows, asked === "auto" ? null : asked, (id) => files.get(id) ?? id),
    inferred: leaf === "auto",
    unmatched: dropped ? unmatched : [],
    unpaired_peers: dropped ? left.filter((r) => pairedKinds.has(kind(r.dataset))).length : 0,
    out_of_scope: outOfScope.map((r) => r.file),
    ambiguity,
  };
}

/** The grouping explicit rows make, named by the datasets they place. */
export function groupRows(
  rows: ElementRow[],
  structure: string | null | undefined,
  datasets: Dataset[],
  columns?: Column[] | null,
): Grouping {
  const names = new Map(datasets.map((d) => [d.id, String(d.name ?? d.id)]));
  return {
    ...planRows(rows, structure, (id) => names.get(id) ?? id, columns),
    inferred: false,
    unmatched: [],
    unpaired_peers: 0,
    out_of_scope: [],
    ambiguity: { duplicate_mates: [], mixed_markers: [] },
  };
}

/** Split a list into batches a single request can carry. */
export function chunkItems<T>(items: T[] = [], size = 1000): T[][] {
  const step = Math.max(1, Math.trunc(size || 1000));
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += step) {
    batches.push(items.slice(i, i + step));
  }
  return batches;
}
