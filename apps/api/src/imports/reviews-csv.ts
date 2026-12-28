import { parse } from "csv-parse/sync";
import { z } from "zod";

export const reviewHeaders = [
  "review_id",
  "product_id",
  "date",
  "rating",
  "text",
  "pros",
  "cons",
] as const;
export type ReviewInput = {
  externalId: string;
  productExternalId: string;
  publishedAt: string;
  publicationKind: "date" | "datetime";
  publicationDate: string | null;
  rating: number | null;
  body: string;
  pros: string;
  cons: string;
};
export type ReviewRow = { line: number; fields: string[]; review: ReviewInput };
export type ReviewError = {
  line: number;
  fields: string[];
  id: string;
  reason: string;
};

export function parseReviewsCsv(bytes: Uint8Array) {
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
    records[0]!.record.length !== reviewHeaders.length ||
    reviewHeaders.some((v, i) => records[0]!.record[i] !== v)
  )
    throw new Error("invalid_headers");
  if (records.length - 1 > 50000) throw new Error("too_many_rows");
  const errors: ReviewError[] = [];
  const groups = new Map<string, ReviewRow[]>();
  const invalidIds = new Set<string>();
  for (const entry of records.slice(1)) {
    const fields = entry.record;
    const line =
      entry.info.lines -
      fields.reduce((n, f) => n + (f.match(/\r\n|\r|\n/g)?.length ?? 0), 0);
    const [
      rawId = "",
      rawProduct = "",
      rawDate = "",
      rawRating = "",
      body = "",
      pros = "",
      cons = "",
    ] = fields;
    const id = rawId.trim(),
      productExternalId = rawProduct.trim(),
      date = rawDate.trim(),
      ratingText = rawRating.trim();
    const rating = ratingText === "" ? null : Number(ratingText);
    let reason = "";
    if (
      !id ||
      !productExternalId ||
      !date ||
      (rating === null && !body.trim() && !pros.trim() && !cons.trim())
    )
      reason = "required_fields";
    else if (
      Buffer.byteLength(id, "utf8") > 1024 ||
      Buffer.byteLength(productExternalId, "utf8") > 1024
    )
      reason = "id_too_long";
    else if (fields.some((v) => v.includes("\0"))) reason = "invalid_character";
    else if (ratingText && !/^[1-5]$/.test(ratingText))
      reason = "invalid_rating";
    else if (
      date.startsWith("0000-") ||
      (!z.iso.date().safeParse(date).success &&
        !z.iso.datetime({ offset: true }).safeParse(date).success)
    )
      reason = "invalid_date";
    const safeFields = fields.map((f) => f.replaceAll("\0", "\uFFFD"));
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
    const review: ReviewInput = {
      externalId: id,
      productExternalId,
      publishedAt: new Date(date).toISOString(),
      publicationKind: date.length === 10 ? "date" : "datetime",
      publicationDate: date.length === 10 ? date : null,
      rating,
      body,
      pros,
      cons,
    };
    const group = groups.get(id) ?? [];
    group.push({ line, fields, review });
    groups.set(id, group);
  }
  const rows: ReviewRow[] = [];
  let duplicates = 0;
  for (const group of groups.values()) {
    if (
      new Set(group.map((row) => JSON.stringify(row.review))).size > 1 ||
      invalidIds.has(group[0]!.review.externalId)
    ) {
      for (const row of group)
        errors.push({
          line: row.line,
          fields: row.fields.map((f) => f.replaceAll("\0", "\uFFFD")),
          id: row.review.externalId,
          reason: "conflicting_id",
        });
    } else {
      rows.push(group[0]!);
      duplicates += group.length - 1;
    }
  }
  return { rows, errors: errors.sort((a, b) => a.line - b.line), duplicates };
}
