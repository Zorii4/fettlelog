import { describe, expect, it } from "vitest";
import { parseProductsCsv } from "../src/imports/products-csv.js";

const header =
  "product_id,name,sku,category,brand,description,image_url,attributes_json";
const csv = (body: string) => new TextEncoder().encode(`${header}\n${body}`);

describe("canonical product CSV", () => {
  it("keeps string IDs, handles BOM and semicolons, and validates JSON objects", () => {
    const data = new TextEncoder().encode(
      '\ufeffproduct_id;name;sku;category;brand;description;image_url;attributes_json\n001;Товар;;;;;;"{""color"":""red""}"',
    );
    expect(parseProductsCsv(data).rows[0]?.product).toMatchObject({
      externalId: "001",
      attributes: { color: "red" },
    });
  });
  it("rejects conflicting IDs, collapses identical rows and retains line errors", () => {
    const parsed = parseProductsCsv(
      csv("1,A,,,,,,\n1,B,,,,,,\n2,C,,,,,,\n2,C,,,,,,\n3,,,,,,,\n4,D,,,,,,[]"),
    );
    expect(parsed.rows.map((row) => row.product.externalId)).toEqual(["2"]);
    expect(parsed.duplicates).toBe(1);
    expect(parsed.errors.map((error) => [error.line, error.reason])).toEqual([
      [2, "conflicting_id"],
      [3, "conflicting_id"],
      [6, "required_fields"],
      [7, "invalid_attributes"],
    ]);
  });
  it("rejects malformed encoding and structural errors", () => {
    expect(() => parseProductsCsv(new Uint8Array([0xff]))).toThrow(
      "invalid_encoding",
    );
    expect(() => parseProductsCsv(csv('1,"unclosed'))).toThrow("invalid_csv");
    expect(() =>
      parseProductsCsv(new TextEncoder().encode("wrong,header\na,b")),
    ).toThrow("invalid_headers");
  });
  it("preserves 998 valid rows when two of 1000 rows are invalid", () => {
    const rows = Array.from(
      { length: 1000 },
      (_, i) => `${i},${i < 2 ? "" : `Product ${i}`},,,,,,`,
    );
    const parsed = parseProductsCsv(csv(rows.join("\n")));
    expect(parsed.rows).toHaveLength(998);
    expect(parsed.errors).toHaveLength(2);
  });
});

it("reports physical lines across blanks and multiline fields", () => {
  const parsed = parseProductsCsv(csv('\n1,"Multi\nline",,,,,,\n2,,,,,,,'));
  expect(parsed.rows[0]?.line).toBe(3);
  expect(parsed.errors[0]?.line).toBe(5);
});
it("keeps a valid row when another row has NUL or an oversized ID", () => {
  const longId = "a".repeat(3000);
  const parsed = parseProductsCsv(
    csv(`ok,Valid,,,,,,\n${longId},Too long,,,,,,\nbad,Ba\0d,,,,,,`),
  );
  expect(parsed.rows.map((row) => row.product.externalId)).toEqual(["ok"]);
  expect(parsed.errors.map((error) => error.reason)).toEqual([
    "id_too_long",
    "invalid_character",
  ]);
  expect(JSON.stringify(parsed.errors)).not.toContain("\\u0000");
});

it("rejects invalid Unicode in nested JSON keys and values without losing valid rows", () => {
  const parsed = parseProductsCsv(
    csv(String.raw`ok,Valid,,,,,,
bad1,Invalid,,,,,,"{""nested"": [""\ud800""]}"
bad2,Invalid,,,,,,"{""\udc00"": 1}"
good,Valid,,,,,,"{""emoji"": ""\ud83d\ude00""}"`),
  );
  expect(parsed.rows.map((row) => row.product.externalId)).toEqual([
    "ok",
    "good",
  ]);
  expect(parsed.errors.map((error) => error.reason)).toEqual([
    "invalid_attributes",
    "invalid_attributes",
  ]);
});

it("preserves decimal values and rejects unsafe numbers in individual rows", () => {
  const row = (id: string, json: string) =>
    `${id},Product,,,,,,"${json.replaceAll('"', '""')}"`;
  const valid =
    '{"nested":[0.1,1.20,12e-1,5e-324,-0,9007199254740991,-9007199254740991],"string":"9007199254740993 1e400","zero":0e9999}';
  const bad = [
    '{"n":9007199254740992}',
    '{"n":-9007199254740993}',
    '{"n":1e400}',
    '{"n":1e-400}',
    '{"n":1.0000000000000001}',
    '{"n":[{"value":9007199254740993}]}',
    '{"n":9007199254740993,"n":1}',
    '{"n":1e20}',
  ];
  const parsed = parseProductsCsv(
    csv(
      [
        row("good", valid),
        ...bad.map((v, i) => row(`bad${i}`, v)),
        row("last", '{"n":1e-7}'),
      ].join("\n"),
    ),
  );
  expect(parsed.rows.map((r) => r.product.externalId)).toEqual([
    "good",
    "last",
  ]);
  expect(parsed.errors).toHaveLength(bad.length);
  expect(
    parsed.errors.every((e) => e.reason === "invalid_attribute_number"),
  ).toBe(true);
  const attributes = parsed.rows[0]!.product.attributes!;
  expect(attributes.string).toBe("9007199254740993 1e400");
  expect(attributes.nested).toEqual([
    0.1, 1.2, 1.2, 5e-324, 0, 9007199254740991, -9007199254740991,
  ]);
  expect(Object.is((attributes.nested as number[])[4], -0)).toBe(false);
});
