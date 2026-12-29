import { parse } from "csv-parse/sync";

export const productHeaders = [
  "product_id",
  "name",
  "sku",
  "category",
  "brand",
  "description",
  "image_url",
  "attributes_json",
] as const;
export type ProductInput = {
  externalId: string;
  name: string;
  sku: string;
  category: string;
  brand: string;
  description: string;
  imageUrl: string;
  attributes: Record<string, unknown> | null;
};
export type ProductRow = {
  line: number;
  fields: string[];
  product: ProductInput;
};
export type ProductError = {
  line: number;
  fields: string[];
  id: string;
  reason: string;
};
export type ParsedProducts = {
  rows: ProductRow[];
  errors: ProductError[];
  duplicates: number;
};

function validJsonStrings(value: unknown): boolean {
  if (typeof value === "string")
    return (
      !value.includes("\0") &&
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(
        value,
      )
    );
  if (Array.isArray(value)) return value.every(validJsonStrings);
  if (value && typeof value === "object")
    return Object.entries(value).every(
      ([key, item]) => validJsonStrings(key) && validJsonStrings(item),
    );
  return true;
}

// Compare decimal values, not their spelling (e.g. 1.20 and 12e-1).
function decimalIdentity(source: string): string {
  const [mantissa = "", exponent = "0"] = source.toLowerCase().split("e");
  const negative = mantissa.startsWith("-");
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const [whole = "", fraction = ""] = unsigned.split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const significant = digits.replace(/0+$/, "");
  const power =
    Number(exponent) - fraction.length + digits.length - significant.length;
  return `${negative ? "-" : ""}${significant}e${power}`;
}

function validJsonNumbers(source: string): boolean {
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '"') {
      for (i++; i < source.length && source[i] !== '"'; i++) {
        if (source[i] === "\\") i++;
      }
    } else if (source[i] === "-" || /\d/.test(source[i]!)) {
      number.lastIndex = i;
      const token = number.exec(source)?.[0];
      if (!token) return false;
      const value = Number(token);
      if (
        !Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
        decimalIdentity(token) !== decimalIdentity(String(value))
      )
        return false;
      i = number.lastIndex - 1;
    }
  }
  return true;
}

// All inputs are bounded before parsing. No original file is retained.
export function parseProductsCsv(bytes: Uint8Array): ParsedProducts {
  if (bytes.byteLength > 25 * 1024 * 1024) throw new Error("file_too_large");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("invalid_encoding");
  }
  const header = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/, 1)[0] ?? "";
  const delimiter = header.includes(";") && !header.includes(",") ? ";" : ",";
  let records: Array<{ record: string[]; info: { lines: number } }>;
  try {
    records = parse(text, {
      bom: true,
      delimiter,
      info: true,
      skip_empty_lines: true,
      max_record_size: 128 * 1024,
    }) as unknown as typeof records;
  } catch {
    throw new Error("invalid_csv");
  }
  if (
    !records.length ||
    records[0]!.record.length !== productHeaders.length ||
    productHeaders.some((v, i) => records[0]!.record[i] !== v)
  )
    throw new Error("invalid_headers");
  if (records.length - 1 > 10000) throw new Error("too_many_rows");
  const groups = new Map<string, ProductRow[]>();
  const errors: ProductError[] = [];
  const invalidIds = new Set<string>();
  for (const entry of records.slice(1)) {
    const fields = entry.record;
    const line =
      entry.info.lines -
      fields.reduce(
        (count, field) => count + (field.match(/\r\n|\r|\n/g)?.length ?? 0),
        0,
      );
    const safeFields = fields.map((field) => field.replaceAll("\0", "\uFFFD"));
    const [
      id = "",
      name = "",
      sku = "",
      category = "",
      brand = "",
      description = "",
      imageUrl = "",
      attributesJson = "",
    ] = fields.map((v) => v.trim());
    let reason = "";
    let attributes: Record<string, unknown> | null = null;
    if (!id || !name) reason = "required_fields";
    if (Buffer.byteLength(id, "utf8") > 1024) reason = "id_too_long";
    if (fields.some((v) => v.includes("\0"))) reason = "invalid_character";
    if (attributesJson) {
      try {
        const value: unknown = JSON.parse(
          attributesJson,
          (_key, item: unknown) =>
            typeof item === "number" && Object.is(item, -0) ? 0 : item,
        );
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error();
        if (!validJsonStrings(value)) throw new Error();
        if (!validJsonNumbers(attributesJson))
          reason = "invalid_attribute_number";
        else attributes = value as Record<string, unknown>;
      } catch {
        reason = "invalid_attributes";
      }
    }
    if (reason) {
      errors.push({
        line,
        fields: safeFields,
        id: id.replaceAll("\0", "\uFFFD"),
        reason,
      });
      if (id) invalidIds.add(id);
      continue;
    }
    const product = {
      externalId: id,
      name,
      sku,
      category,
      brand,
      description,
      imageUrl,
      attributes,
    };
    const group = groups.get(id) ?? [];
    group.push({ line, fields, product });
    groups.set(id, group);
  }
  const rows: ProductRow[] = [];
  let duplicates = 0;
  for (const group of groups.values()) {
    const signatures = new Set(group.map((row) => JSON.stringify(row.product)));
    if (signatures.size > 1 || invalidIds.has(group[0]!.product.externalId)) {
      for (const row of group)
        errors.push({
          line: row.line,
          fields: row.fields.map((field) => field.replaceAll("\0", "\uFFFD")),
          id: row.product.externalId,
          reason: "conflicting_id",
        });
    } else {
      rows.push(group[0]!);
      duplicates += group.length - 1;
    }
  }
  return { rows, errors: errors.sort((a, b) => a.line - b.line), duplicates };
}
