import { z } from "zod";
import { toJson, type Json } from "./json.ts";

/** JSON Schema of the data a validator accepts, or null if it cannot be expressed. */
export function jsonSchemaOf(schema: z.ZodType): Json {
  try {
    return toJson(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }));
  } catch {
    return null;
  }
}
