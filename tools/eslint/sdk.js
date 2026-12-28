// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { fileURLToPath } from "node:url";
import ts from "typescript";

const contextFile = fileURLToPath(new URL("../../src/core/context.ts", import.meta.url));
const defineFile = fileURLToPath(new URL("../../src/core/define.ts", import.meta.url));

// Match the SDK declaration even when the caller renames or destructures a method.
// A bus, engine, or unrelated object with the same method name is not the SDK.
function sdkMethod(declaration) {
  if (!declaration || !ts.isMethodSignature(declaration) || !ts.isIdentifier(declaration.name)) return;
  const { parent } = declaration;
  const name = declaration.name.text;
  const file = declaration.getSourceFile().fileName;
  if (ts.isInterfaceDeclaration(parent)) {
    if (file === contextFile && parent.name.text === "Waits" && (name === "event" || name === "signal")) return name;
    if (name === "publish" && ((file === contextFile && parent.name.text === "StateContext") ||
      (file === defineFile && parent.name.text === "JobContext"))) return name;
  }
  if (file === contextFile && name === "start" && ts.isTypeLiteralNode(parent)) {
    const member = parent.parent;
    if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.text === "routines" &&
      ts.isInterfaceDeclaration(member.parent) && member.parent.name.text === "StateContext") return name;
  }
}

export default {
  rules: {
    "prefer-handles": {
      meta: {
        messages: {
          topic: "Pass the topic definition from defineTopic, not its string name, so the SDK checks the payload or filter.",
          workflow: "Pass the workflow definition from defineWorkflow, not its string name, so the SDK checks the input.",
          signal: "Use defineSignal({ name, schema }) for a fixed signal with a schema. Pass the same handle to wait.signal and signalCommand.",
          generic: "Omit the explicit type arguments to wait.{{method}}. Infer the result from a {{definition}} handle{{alternative}} instead.",
        },
      },
      create(context) {
        const { program, esTreeNodeToTSNodeMap } = context.sourceCode.parserServices;
        const checker = program.getTypeChecker();
        return {
          CallExpression(node) {
            const call = esTreeNodeToTSNodeMap.get(node);
            const method = sdkMethod(checker.getResolvedSignature(call)?.declaration);
            if (!method) return;

            if ((method === "event" || method === "signal") && node.typeArguments) {
              context.report({ node: node.typeArguments, messageId: "generic", data: {
                method,
                definition: method === "event" ? "defineTopic" : "defineSignal",
                alternative: method === "event" ? "" : " (or from the schema for a computed name)",
              } });
              return;
            }

            const [ref, options] = call.arguments;
            if (!ref) return;
            const refType = checker.getTypeAtLocation(ref);
            const type = checker.getBaseConstraintOfType(refType) ?? refType;
            if (!(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)) && checker.isTypeAssignableTo(type, checker.getStringType())) {
              if (method !== "signal") {
                context.report({ node: node.arguments[0], messageId: method === "start" ? "workflow" : "topic" });
              } else if (type.isStringLiteral() && options) {
                // #9 (Typed Handles) keeps strings for computed names and schema-less waits.
                const schema = checker.getPropertyOfType(checker.getTypeAtLocation(options), "schema");
                if (schema && !(schema.flags & ts.SymbolFlags.Optional)) {
                  context.report({ node: node.arguments[0], messageId: "signal" });
                }
              }
            }
          },
        };
      },
    },
  },
};
