// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { fileURLToPath } from "node:url";
import ts from "typescript";

const runnerPort = fileURLToPath(new URL("../../src/ports/runner.ts", import.meta.url));
const sessionManager = fileURLToPath(new URL("../../src/core/engine/sessions.ts", import.meta.url));
const maxCoreLines = 520;

export default {
  rules: {
    "small-core-module": {
      meta: {
        messages: {
          tooLarge: "Core module has {{lines}} lines (limit {{limit}}). Split it by responsibility into smaller modules.",
        },
      },
      create(context) {
        return {
          Program(node) {
            const lines = context.sourceCode.text.trimEnd().split(/\r\n|[\n\r\u2028\u2029]/u).length;
            if (lines > maxCoreLines) {
              context.report({ node, messageId: "tooLarge", data: { lines, limit: maxCoreLines } });
            }
          },
        };
      },
    },
    "single-session-launch": {
      meta: {
        messages: {
          outsideLaunch: "Only SessionManager.launch may use AgentRunner.start. Route this start through SessionManager.launch so it shares the reservation and failure bookkeeping.",
          duplicate: "AgentRunner.start is used more than once in SessionManager.launch. Pass caller-specific preparation into launch and keep a single runner start there.",
        },
      },
      create(context) {
        const { program, esTreeNodeToTSNodeMap } = context.sourceCode.parserServices;
        const checker = program.getTypeChecker();
        let seenStart = false;

        function check(node, receiver) {
          // Match the AgentRunner port declaration, not just its method shape.
          // A structural type that redeclares start hides the port member.
          const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
          const start = checker.getPropertyOfType(type, "start");
          if (!start?.declarations?.some((decl) => ts.isMethodSignature(decl) &&
            ts.isInterfaceDeclaration(decl.parent) && decl.parent.name.text === "AgentRunner" &&
            decl.getSourceFile().fileName === runnerPort)) return;

          const method = ts.findAncestor(esTreeNodeToTSNodeMap.get(node), ts.isMethodDeclaration);
          const insideLaunch = context.filename === sessionManager && method &&
            ts.isIdentifier(method.name) && method.name.text === "launch" &&
            ts.isClassDeclaration(method.parent) && method.parent.name?.text === "SessionManager";
          if (!insideLaunch) context.report({ node, messageId: "outsideLaunch" });
          else if (seenStart) context.report({ node, messageId: "duplicate" });
          else seenStart = true;
        }

        function isStartKey(key, computed) {
          if (!computed && key.type === "Identifier") return key.name === "start";
          const type = checker.getTypeAtLocation(esTreeNodeToTSNodeMap.get(key));
          return type.isStringLiteral() && type.value === "start";
        }

        return {
          MemberExpression(node) {
            if (isStartKey(node.property, node.computed)) check(node, esTreeNodeToTSNodeMap.get(node.object));
          },
          "ObjectPattern > Property"(node) {
            if (isStartKey(node.key, node.computed)) check(node, esTreeNodeToTSNodeMap.get(node.parent));
          },
        };
      },
    },
  },
};
